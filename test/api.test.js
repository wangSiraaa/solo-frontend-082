'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, predictSearchLatency } = require('../server/index.js');

let app;

before(async () => {
  app = await start(0, { latencyScale: 0.35 });
});
after(() => { app.server.close(); });

async function api(path, opts) {
  const r = await fetch(app.url + path, opts);
  return { status: r.status, body: await r.json() };
}
async function post(path, body) {
  return api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('时延倒挂：宽前缀显著慢于窄前缀/完整箱号', () => {
  assert.ok(predictSearchLatency('M') > predictSearchLatency('MSCU') * 1.5);
  assert.ok(predictSearchLatency('MSCU') > predictSearchLatency('MSCU1234567'));
  assert.equal(predictSearchLatency(''), 0);
});

test('概览返回在场统计', async () => {
  const { body } = await api('/api/overview');
  assert.ok(body.inYardCount > 0);
  assert.ok(body.ladenCount <= body.inYardCount);
  assert.ok(body.customsHoldCount >= 1);
  assert.equal(body.freeDwellDays, 4);
});

test('宽前缀命中数多于完整箱号，且搜索结果带取箱字段', async () => {
  const wide = (await api('/api/search?q=MSCU&rid=w')).body;
  const full = (await api('/api/search?q=MSCU1234567&rid=f')).body;
  assert.ok(wide.count > full.count, '宽前缀应命中更多');
  assert.equal(full.count, 1);
  const row = full.results[0];
  for (const k of ['cno', 'bay', 'slotSeq', 'verify', 'dwellDays', 'demurrage', 'version']) {
    assert.ok(k in row, `结果应含字段 ${k}`);
  }
});

test('空查询不发散、返回零结果', async () => {
  const { body } = await api('/api/search?q=&rid=e');
  assert.equal(body.count, 0);
  assert.equal(body.results.length, 0);
});

test('中文与拼音别名均可命中货主', async () => {
  const cn = (await api('/api/search?q=' + encodeURIComponent('华东'))).body;
  const py = (await api('/api/search?q=huadong')).body;
  assert.ok(cn.count >= 1);
  assert.ok(py.count >= 1);
  assert.ok(cn.results.some((r) => r.cno === 'MSCU1234567'));
});

test('滞箱费试算：几何计费 = max(0, 在场-免堆) * 日费', async () => {
  const { body } = await api('/api/demurrage?cno=MSCU1234567');
  assert.ok(body.ok);
  const c = body.container;
  assert.equal(c.demurrage, Math.max(0, c.dwellDays - c.freeDwellDays) * c.dailyFee);
});

test('放行：无布控且额度充裕 -> 签发凭证并扣减预约', async () => {
  const before = (await api('/api/demurrage?cno=MSCU1234567')).body.container.appointmentRemaining;
  const r = await post('/api/release', { cno: 'MSCU1234567' });
  assert.equal(r.status, 200);
  assert.equal(r.body.code, 'ISSUED');
  assert.equal(r.body.voucher.bay, 'B2-05-3');
  assert.equal(r.body.voucher.sealed, true);
  const afterRow = (await api('/api/demurrage?cno=MSCU1234567')).body.container;
  assert.equal(afterRow.appointmentRemaining, before - 1);
});

test('放行：海关布控当场退单', async () => {
  const r = await post('/api/release', { cno: 'MSCU7654321' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'CUSTOMS_HOLD');
});

test('放行：预约额度归零当场退单', async () => {
  const r = await post('/api/release', { cno: 'MSCU1112223' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'APPOINTMENT_FULL');
});

test('放行：同版本重复请求 -> 封存原证原样奉还，不重复扣额', async () => {
  const first = await post('/api/release', { cno: 'MSCU1234567' });
  const replay = await post('/api/release', { cno: 'MSCU1234567' });
  assert.equal(replay.body.code, 'SEALED_REPLAY');
  assert.equal(replay.body.sealed, true);
  assert.equal(replay.body.voucher.voucherId, first.body.voucher.voucherId);
  // 原样奉还：所有字段逐一相等，凭证未被改写
  assert.deepEqual(replay.body.voucher, first.body.voucher);
  // 未重复扣减预约额度
  assert.equal(replay.body.voucher.appointmentRemainingAfter, first.body.voucher.appointmentRemainingAfter);
});

test('挪贝升版：旧版本请求被拒，新版本另出新凭证，首证保持封存', async () => {
  const cno = 'OOLU5566778';
  const before = (await api('/api/demurrage?cno=' + cno)).body.container;
  const origBay = before.bay;
  const v1 = await post('/api/release', { cno });
  assert.equal(v1.body.code, 'ISSUED');
  const v1Id = v1.body.voucher.voucherId;

  const loc = await post('/api/relocate', { cno, newBay: 'A4-02-2', newSlotSeq: 2 });
  assert.equal(loc.body.code, 'RELOCATED');
  assert.equal(loc.body.container.version, 2);
  assert.equal(loc.body.container.bay, 'A4-02-2');

  // 旧版迟到的放行请求：首证已封存，原样奉还且不改写，仍是旧贝
  const stale = await post('/api/release', { cno, version: 1 });
  assert.equal(stale.body.code, 'SEALED_REPLAY');
  assert.equal(stale.body.voucher.voucherId, v1Id);
  assert.equal(stale.body.voucher.bay, origBay);

  // 新版本另出新凭证
  const v2 = await post('/api/release', { cno, version: 2 });
  assert.equal(v2.body.code, 'ISSUED');
  assert.equal(v2.body.voucher.bay, 'A4-02-2');
  assert.equal(v2.body.voucher.version, 2);
  assert.notEqual(v2.body.voucher.voucherId, v1Id);

  // 查询封存的首证，仍保持旧贝
  const fetched = await api('/api/voucher/' + encodeURIComponent(v1Id));
  assert.equal(fetched.body.voucher.bay, origBay);
});

test('请求未来版本 -> 拒绝', async () => {
  const r = await post('/api/release', { cno: 'MSCU1234567', version: 99 });
  assert.equal(r.body.code, 'VERSION_NOT_CURRENT');
});

test('不存在的箱号 -> 404', async () => {
  const r = await post('/api/release', { cno: 'ZZZZ0000000' });
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'NOT_FOUND');
});

test('指标计数与重置可用', async () => {
  await post('/api/metrics/reset', {});
  const m = (await api('/api/metrics')).body;
  assert.equal(m.totalSearches, 0);
  await api('/api/search?q=MSCU&rid=m1');
  const m2 = (await api('/api/metrics')).body;
  assert.ok(m2.totalSearches >= 1);
});
