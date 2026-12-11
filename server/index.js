'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { createYardStore } = require('./yard');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ---- 时延倒挂模型 ------------------------------------------------------------
// 宽前缀（输入短）扫描面大 -> 慢；窄前缀/完整箱号（输入长） -> 快。
// 这是题目要求的“先慢后快”人为倒挂，用于暴露客户端乱序倒盖问题。
function baseLatencyByLength(len) {
  if (len <= 0) return 0;
  if (len === 1) return 780;
  if (len === 2) return 610;
  if (len === 3) return 455;
  if (len === 4) return 315;
  if (len === 5) return 215;
  if (len === 6) return 155;
  if (len === 7) return 118;
  return 96;
}

// 基于请求 id 的确定性抖动，稳定可复现但制造真实的到达乱序。
function jitterFor(seedStr) {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const frac = ((h >>> 0) % 1000) / 1000;
  return 1 + frac * 0.55; // 1.0x .. 1.55x
}

function predictSearchLatency(query, rid = '', scale = 1) {
  const q = String(query || '');
  if (!q.trim()) return 0;
  const base = baseLatencyByLength(q.length);
  return Math.round(base * jitterFor(q + '|' + rid) * scale);
}

// ---- 辅助 --------------------------------------------------------------------

function readJson(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 1e6) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => {
      if (!buf) return resolve({});
      try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel === '/legacy' || rel === '/legacy/') rel = '/legacy.html';
  rel = rel.replace(/\.\./g, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
    const ext = path.extname(filePath);
    const type = CONTENT_TYPES[ext] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache' };
    if (rel.endsWith('.html')) headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:";
    res.writeHead(200, headers);
    res.end(data);
  });
}

// ---- 应用 ---------------------------------------------------------------------

function createApp(options = {}) {
  const store = options.seed != null ? createYardStore({ seed: options.seed, gateDate: options.gateDate }) : createYardStore(options);
  const scale = options.latencyScale ?? Number(process.env.YARD_LATENCY_SCALE ?? 1);

  const metrics = {
    totalSearches: 0,
    inFlightSearches: 0,
    maxInFlightSearches: 0,
    completedSearches: 0,
    abortedSearches: 0,
    emptySearches: 0,
    lastQuery: '',
    latencyScale: scale,
  };

  function resetMetrics() {
    metrics.totalSearches = 0;
    metrics.maxInFlightSearches = metrics.inFlightSearches; // 保留当前在途水位作为基线
    metrics.completedSearches = 0;
    metrics.abortedSearches = 0;
    metrics.emptySearches = 0;
    metrics.lastQuery = '';
  }

  async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) return handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    return serveStatic(req, res, pathname);
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;

    if (p === '/api/overview' && req.method === 'GET') {
      return sendJson(res, 200, store.overview());
    }

    if (p === '/api/latency' && req.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const rid = url.searchParams.get('rid') || '';
      return sendJson(res, 200, { q, predictedMs: predictSearchLatency(q, rid, scale), scale, profile: 'wide-slow-narrow-fast' });
    }

    if (p === '/api/search' && req.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const rid = url.searchParams.get('rid') || '';
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 12)));

      if (!q.trim()) {
        metrics.emptySearches += 1;
        return sendJson(res, 200, { query: q, count: 0, results: [], rid, servedAt: Date.now() });
      }

      metrics.totalSearches += 1;
      metrics.inFlightSearches += 1;
      if (metrics.inFlightSearches > metrics.maxInFlightSearches) metrics.maxInFlightSearches = metrics.inFlightSearches;
      metrics.lastQuery = q;

      let done = false;
      let timer = null;

      const finish = () => {
        if (done) return;
        done = true;
        metrics.inFlightSearches = Math.max(0, metrics.inFlightSearches - 1);
        metrics.completedSearches += 1;
      };

      const onClose = () => {
        // 客户端主动掐断（AbortController / 页面离开）：及时释放，不计完成。
        if (res.writableEnded) return;
        done = true;
        metrics.inFlightSearches = Math.max(0, metrics.inFlightSearches - 1);
        metrics.abortedSearches += 1;
        if (timer) clearTimeout(timer);
      };
      res.on('close', onClose);

      const delay = predictSearchLatency(q, rid, scale);
      const payload = store.summarizeSearch(q, limit);
      payload.results = payload.results.slice(0, limit);
      timer = setTimeout(() => {
        if (done || res.writableEnded) return;
        finish();
        sendJson(res, 200, { ...payload, rid, latencyMs: delay, servedAt: Date.now() });
      }, delay);
      return;
    }

    if (p === '/api/demurrage' && req.method === 'GET') {
      const cno = url.searchParams.get('cno') || '';
      const row = store.snapshot(cno);
      if (!row) return sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      // 滞箱费试算也带一点轻时延，但不做宽窄倒挂；其对齐由客户端锁定态保证。
      return sendJson(res, 200, { ok: true, container: store.publicView(row) });
    }

    if (p === '/api/release' && req.method === 'POST') {
      let body;
      try { body = await readJson(req); } catch { return sendJson(res, 400, { ok: false, code: 'BAD_BODY' }); }
      const cno = body.cno || '';
      const outcome = store.release(cno, { version: body.version });
      const status = outcome.ok ? 200 : (outcome.code === 'NOT_FOUND' ? 404 : 409);
      return sendJson(res, status, outcome);
    }

    if (p === '/api/relocate' && req.method === 'POST') {
      let body;
      try { body = await readJson(req); } catch { return sendJson(res, 400, { ok: false, code: 'BAD_BODY' }); }
      const outcome = store.relocate(body.cno || '', body.newBay, body.newSlotSeq);
      return sendJson(res, outcome.ok ? 200 : 409, outcome);
    }

    if (p.startsWith('/api/voucher/') && req.method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/voucher/'.length));
      const v = store.getVoucher(id);
      if (!v) return sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      return sendJson(res, 200, { ok: true, voucher: v });
    }

    if (p.startsWith('/api/vouchers/') && req.method === 'GET') {
      const cno = decodeURIComponent(p.slice('/api/vouchers/'.length));
      return sendJson(res, 200, { ok: true, cno, vouchers: store.vouchersFor(cno) });
    }

    if (p === '/api/metrics' && req.method === 'GET') {
      return sendJson(res, 200, { ...metrics });
    }
    if (p === '/api/metrics/reset' && req.method === 'POST') {
      resetMetrics();
      return sendJson(res, 200, { ok: true, ...metrics });
    }

    if (p === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { ok: false, code: 'NO_ROUTE', path: p });
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'INTERNAL', message: String(err && err.message || err) });
      else res.end();
    });
  });

  return { server, store, metrics, resetMetrics, predictSearchLatency };
}

function start(port = 0, options = {}) {
  const app = createApp(options);
  return new Promise((resolve) => {
    app.server.listen(port, '127.0.0.1', () => {
      const addr = app.server.address();
      resolve({ ...app, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

module.exports = { createApp, start, predictSearchLatency, baseLatencyByLength };

if (require.main === module) {
  start(Number(process.env.PORT || 8099)).then((app) => {
    console.log(`堆场快查台已启动: ${app.url}`);
    console.log(`旧版痛点复现页: ${app.url}/legacy`);
  });
}
