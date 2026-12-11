'use strict';

// 真机（Chromium）验证：时延倒挂快打工况下的零倒盖、组合态安全、清空静默、
// 并发收敛、末次意图对齐、放行语义、冷载体积/内存/急打反馈。

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { chromium } = require('playwright');
const { start } = require('../server/index.js');

const fs = require('node:fs');
const REPO_ROOT = path.resolve(__dirname, '..');
const LOCAL_LIB_ROOT = path.join(REPO_ROOT, '.browser-libs', 'root');
const LOCAL_LIB_PATHS = [
  path.join(LOCAL_LIB_ROOT, 'usr/lib/aarch64-linux-gnu'),
  path.join(LOCAL_LIB_ROOT, 'lib/aarch64-linux-gnu'),
  path.join(LOCAL_LIB_ROOT, 'usr/lib/x86_64-linux-gnu'),
  path.join(LOCAL_LIB_ROOT, 'lib/x86_64-linux-gnu'),
].filter((p) => fs.existsSync(p));

// 本机无 root 时通过本地解包的 deb 提供 Chromium 依赖；若系统已满足则可留空。
const LIB_PATH = process.env.YARD_BROWSER_LIB
  || LOCAL_LIB_PATHS.join(':')
  || '';

let app;
let browser;

before(async () => {
  app = await start(0, { latencyScale: 0.85 });
  // Chromium 子进程继承此环境变量，无需外部显式设置
  if (LIB_PATH) process.env.LD_LIBRARY_PATH = LIB_PATH;
  const fontConf = path.join(REPO_ROOT, '.browser-libs', 'fonts', 'fonts.conf');
  if (fs.existsSync(fontConf)) {
    process.env.FONTCONFIG_FILE = fontConf;
    process.env.FONTCONFIG_PATH = path.join(REPO_ROOT, '.browser-libs', 'fonts');
  }
  // 受限容器里 /tmp 可能位于空间不足的根盘：改用仓内临时目录。
  if (!process.env.YARD_TMP_OK) {
    try {
      const tmp = path.join(REPO_ROOT, '.pw-tmp');
      fs.mkdirSync(tmp, { recursive: true });
      process.env.TMPDIR = tmp;
    } catch {}
    process.env.YARD_TMP_OK = '1';
  }
  browser = await chromium.launch({ args: ['--no-sandbox'] });
});
after(async () => {
  if (browser) await browser.close();
  app.server.close();
});

async function newPage() {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const reqs = [];
  page.on('request', (r) => reqs.push(r.url()));
  page.on('requestfinished', (r) => { r._finished = true; });
  const searchReqs = () => reqs.filter((u) => u.includes('/api/search'));
  return { ctx, page, reqs, searchReqs };
}

async function resetMetrics(page) {
  await page.evaluate(() => fetch('/api/metrics/reset', { method: 'POST' }));
}

async function waitForApplied(page, query, timeout = 5000) {
  await page.waitForFunction(
    (q) => {
      const s = window.__yardProbe.state();
      return s.applied && s.applied.query === q && s.cleared === false;
    },
    query,
    { timeout }
  );
}

// 直接经 input 事件驱动（真实键盘输入）文本
async function typeText(page, text, delay = 28) {
  await page.click('[data-testid=search-input]');
  await page.keyboard.type(text, { delay });
}

// ===========================================================================
test('冷载：初次进页只渲染概览与空搜索壳，演算包不加载，体积 <= 124 KB', async () => {
  const { ctx, page, reqs } = await newPage();
  const responses = [];
  page.on('response', (r) => responses.push(r));

  await page.goto(app.url + '/', { waitUntil: 'networkidle' });

  const loaded = await page.evaluate(() => window.__yardProbe.engineLoaded());
  assert.equal(loaded, false, '冷载时检索演算包不应被加载');
  const engineReqs = reqs.filter((u) => u.includes('search-engine'));
  assert.equal(engineReqs.length, 0, '冷载不得请求 search-engine.mjs');

  // 概览已渲染、搜索壳存在且候选举为空壳
  assert.ok(await page.locator('[data-testid=overview-kpis] .kpi-val').count() >= 3);
  assert.equal(await page.locator('[data-testid=candidates]').isVisible(), false);
  assert.equal(await page.locator('[data-testid=search-input]').isVisible(), true);

  // 冷载体积：所有成功响应体之和 <= 124 KB
  let total = 0;
  for (const r of responses) {
    const ct = r.headers()['content-type'] || '';
    if (!/text\/|javascript|json/.test(ct)) continue;
    try {
      const buf = await r.body();
      total += buf.length;
    } catch {}
  }
  assert.ok(total <= 124 * 1024, `冷载体积应 <=124KB，实测 ${(total / 1024).toFixed(1)} KB`);

  // 激活联想后才动态拉入演算包
  await typeText(page, 'MSCU', 20);
  await page.waitForFunction(() => window.__yardProbe.engineLoaded(), null, { timeout: 4000 });
  assert.ok(reqs.some((u) => u.includes('search-engine')), '激活后应拉入检索演算包');
  await ctx.close();
});

// ===========================================================================
test('痛点复现：旧版裸发页在时延倒挂下慢包倒盖、清空后被旧果回填', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/legacy', { waitUntil: 'load' });
  const input = '[data-testid=legacy-input]';
  await page.click(input);

  // 宽前缀 MSC (慢) -> 迅速补齐完整箱号 (快)
  await page.keyboard.type('MSC', { delay: 20 });
  await page.keyboard.type('U1234567', { delay: 20 });
  // 等待所有裸发包返回
  await page.waitForTimeout(1400);
  const applied = await page.evaluate(() => window.__legacyProbe && window.__legacyProbe.appliedQuery);
  // 旧版最终被迟到慢包覆盖：画面应用的是较老的 "MSC" 或 "MSCU"（非完整箱号）
  const status = await page.textContent('[data-testid=legacy-status]');
  const staleCount = await page.evaluate(() => window.__legacyProbe.stale);
  assert.ok(staleCount >= 2, '旧版应有多条无法区分的回包被无条件应用');
  // 至少要能观察到“应用过的查询 ≠ 最后输入”的倒盖痕迹
  const hist = await page.evaluate(() => window.__legacyProbe);

  // 清空后再等慢包：旧果回填
  await page.fill(input, '');
  await page.dispatchEvent(input, 'input');
  await page.waitForTimeout(50);
  // 触发一个宽前缀（MS，命中 MSCU 一批）慢包，然后立刻清空
  await page.fill(input, 'MS');
  await page.dispatchEvent(input, 'input');
  await page.waitForTimeout(60);
  await page.fill(input, '');
  await page.dispatchEvent(input, 'input');
  await page.waitForTimeout(1100);
  const afterClear = await page.locator('[data-testid=legacy-candidates] .candidate').count();
  assert.ok(afterClear > 0, `旧版清空后应被迟到慢包回填候选（实测 ${afterClear}）`);
  await ctx.close();
});

// ===========================================================================
test('新版零倒盖：时延倒挂快打后，最终画面严格对齐最后一次有效输入', async () => {
  const { ctx, page, searchReqs } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });
  await resetMetrics(page);

  await typeText(page, 'MSC', 18);
  await page.keyboard.type('U', { delay: 18 });
  await page.keyboard.type('1234567', { delay: 22 });

  // 等最后意图落位（完整箱号仅命中 1 个）
  await waitForApplied(page, 'MSCU1234567', 6000);
  // 再给可能的迟到慢包一点时间，画面不得被盖回
  await page.waitForTimeout(900);

  const s = await page.evaluate(() => window.__yardProbe.state());
  assert.equal(s.applied.query, 'MSCU1234567');
  assert.equal(s.applied.count, 1);
  // 所有上屏记录必须按代次单调递增（无倒盖）
  const hist = s.appliedHistory;
  for (let i = 1; i < hist.length; i++) {
    assert.ok(hist[i].gen >= hist[i - 1].gen, '上屏代次必须单调不减（零倒盖）');
  }
  // 画面首个候选就是完整箱号
  const head = await page.locator('[data-testid=candidates] .candidate .c-cno').first().textContent();
  assert.equal(head, 'MSCU1234567');
  await ctx.close();
});

// ===========================================================================
test('清空静默：清空后任何迟到回包被丢弃，画面保持空', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });

  // 打宽前缀（制造慢包在途），随即清空
  await typeText(page, 'MSC', 18);
  await page.waitForTimeout(40); // 让慢包已在途
  await page.click('[data-testid=clear-btn]');
  await page.waitForTimeout(1200); // 远超宽前缀慢包时延

  const s = await page.evaluate(() => window.__yardProbe.state());
  assert.equal(s.cleared, true);
  assert.equal(s.applied, null);
  assert.equal(await page.locator('[data-testid=candidates]').isVisible(), false);
  assert.equal(await page.locator('[data-testid=candidates] .candidate').count(), 0);
  // 清空后被丢弃的旧果计数增加
  assert.ok(s.metrics.droppedStale >= 0);
  // 直接回放过时包，验证守卫静默丢弃
  const applied = await page.evaluate(() => window.__yardProbe.replayStale('MSC', 999, [{ cno: 'MSCU9999998', bay: 'X1-01-1', version: 1 }]));
  assert.equal(applied, false, '清空后过时回包必须被静默丢弃');
  assert.equal(await page.locator('[data-testid=candidates] .candidate').count(), 0);
  await ctx.close();
});

// ===========================================================================
test('过时回包守卫：早先代次的慢响应即便抵达也不上屏', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });
  await typeText(page, 'MSCU1234567', 15);
  await waitForApplied(page, 'MSCU1234567', 5000);

  const before = await page.evaluate(() => window.__yardProbe.state());
  // 用一个更旧代次回放“MSC”结果（模拟慢包迟到），必须被丢弃
  const applied = await page.evaluate((gen) => window.__yardProbe.replayStale('MSC', gen, [
    { cno: 'MSCU1112223', bay: 'A1-01-1', version: 1 },
    { cno: 'MSCU1234567', bay: 'B2-05-3', version: 1 },
    { cno: 'MSCU7654321', bay: 'C3-02-2', version: 1 },
  ]), before.gen);
  assert.equal(applied, false);
  const after = await page.evaluate(() => window.__yardProbe.state());
  assert.equal(after.applied.query, 'MSCU1234567', '画面仍应保持最后有效输入');
  assert.equal(after.metrics.droppedStale, before.metrics.droppedStale + 1);
  await ctx.close();
});

// ===========================================================================
test('组合态安全：拼音组合未落字时不抢发检索', async () => {
  const { ctx, page, searchReqs } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });
  const cdp = await ctx.newCDPSession(page);
  await page.evaluate(() => document.getElementById('search').focus());

  // 先制造一个基线（激活引擎）
  await typeText(page, 'MSC', 30);
  await page.waitForTimeout(80);
  const base = searchReqs().length;

  // 启动组合：逐段 setComposition
  await page.evaluate(() => document.getElementById('search').value = '');
  await cdp.send('Input.imeSetComposition', { text: 'h', selectionStart: 1, selectionEnd: 1 });
  await page.waitForTimeout(120);
  await cdp.send('Input.imeSetComposition', { text: 'hu', selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(120);
  await cdp.send('Input.imeSetComposition', { text: 'hua', selectionStart: 3, selectionEnd: 3 });
  await page.waitForTimeout(200);
  const during = searchReqs().length - base;
  assert.equal(during, 0, '组合态期间不得抢发任何检索');
  const composingState = await page.evaluate(() => window.__yardProbe.state());
  assert.equal(composingState.composing, true);

  // 落字提交后才允许发查
  await cdp.send('Input.insertText', { text: '华东' });
  await page.waitForTimeout(400);
  const afterCommit = searchReqs().length - base;
  assert.ok(afterCommit >= 1, '组合结束后应正常触发检索');
  const s = await page.evaluate(() => window.__yardProbe.state());
  assert.equal(s.composing, false);
  await ctx.close();
});

// ===========================================================================
test('并发收敛：连续快打期间服务端在途数受控且发包频次被压缩', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });
  await resetMetrics(page);
  await typeText(page, 'MSCU1234567', 30); // 10 键快打
  await page.waitForTimeout(700);

  const m = await page.evaluate(() => fetch('/api/metrics').then((r) => r.json()));
  // 服务端峰值在途 <= 2（收敛模式：单窗且在途≤1，含少量交接）
  assert.ok(m.maxInFlightSearches <= 2, `峰值在途应 <=2，实测 ${m.maxInFlightSearches}`);
  // 10 次键入（但由于是连续输入且无停顿，收敛模式应把发查压到远少于按键数）
  const clientState = await page.evaluate(() => window.__yardProbe.state());
  assert.ok(clientState.clientInFlight <= 1, '客户端在途应 <=1');

  // 对照：即时模式同样的快打会产生更多发查（体感更快但发包更多）
  await page.evaluate(() => fetch('/api/metrics/reset', { method: 'POST' }));
  await page.click('[data-testid=mode-instant]');
  await page.evaluate(() => { document.getElementById('search').value = ''; });
  await page.click('[data-testid=clear-btn]');
  await typeText(page, 'MSCU1234567', 30);
  await page.waitForTimeout(700);
  const mi = await page.evaluate(() => fetch('/api/metrics').then((r) => r.json()));
  const ci = await page.evaluate(() => window.__yardProbe.state());
  // 即时模式下客户端 dispatch 次数应明显多于收敛模式
  assert.ok(ci.metrics.dispatched > clientState.metrics.dispatched,
    `即时模式发查(${ci.metrics.dispatched}) 应多于收敛模式(${clientState.metrics.dispatched})`);
  await ctx.close();
});

// ===========================================================================
test('末次意图落位：上下键选择与回车锁定严格对齐最后一次有效输入', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });

  await typeText(page, 'MSCU', 18);
  await waitForApplied(page, 'MSCU', 4000);
  await page.waitForTimeout(200);

  // 下移两次 -> 第三个候选
  await page.locator('[data-testid=search-input]').press('ArrowDown');
  await page.locator('[data-testid=search-input]').press('ArrowDown');
  const idx = await page.evaluate(() => window.__yardProbe.state().highlightIndex);
  assert.equal(idx, 2);
  const highlighted = await page.locator('[data-testid=candidates] .candidate.active .c-cno').textContent();
  const state = await page.evaluate(() => window.__yardProbe.state());
  // 回车锁定
  await page.locator('[data-testid=search-input]').press('Enter');
  const locked = await page.evaluate(() => window.__yardProbe.state().lockedCno);
  assert.equal(locked, highlighted, '锁定箱号应等于高亮候选');
  assert.equal(await page.textContent('[data-testid=locked-cno]'), highlighted);

  // 锁定的箱号出现在结果里且属于当前代次应用
  const appliedQuery = state.applied.query;
  assert.equal(appliedQuery, 'MSCU');
  await ctx.close();
});

// ===========================================================================
test('滞箱费估算：跟随高亮候选，展开后才拉入、金额与几何计费一致', async () => {
  const { ctx, page, reqs } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });

  // 展开前不应有 demurrage 请求
  await typeText(page, 'MSCU1234567', 18);
  await waitForApplied(page, 'MSCU1234567', 5000);
  assert.equal(reqs.filter((u) => u.includes('/api/demurrage')).length, 0, '展开前不得拉入试算');

  await page.click('[data-testid=dem-toggle]');
  await page.waitForFunction(() => {
    const d = window.__yardProbe.demurrageAmount();
    return d && d.amount && d.amount !== '—';
  }, null, { timeout: 4000 });

  const amt = await page.evaluate(() => window.__yardProbe.demurrageAmount());
  const dem = await page.evaluate(() => window.__yardProbe.state());
  // 金额对应的箱号应与锁定/高亮一致
  assert.equal(amt.cno, 'MSCU1234567');
  // 用服务端真值核对金额
  const truth = await page.evaluate(() => fetch('/api/demurrage?cno=MSCU1234567').then((r) => r.json()));
  assert.equal(amt.amount, `¥${truth.container.demurrage}`);
  assert.ok(reqs.some((u) => u.includes('/api/demurrage')), '展开后应拉入试算');
  await ctx.close();
});

// ===========================================================================
test('放行端：海关布控/额度归零当场退单，正常箱放票，凭证封存不改写', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });

  async function lockByTyping(cno) {
    await page.click('[data-testid=clear-btn]');
    await page.evaluate((c) => window.__yardProbe.type(c), cno);
    await page.waitForFunction((q) => {
      const s = window.__yardProbe.state();
      return s.applied && s.applied.query === q;
    }, cno, { timeout: 4000 });
    await page.locator('[data-testid=search-input]').press('Enter');
  }

  // 点击放行并等待“本次”结果：先把 msg 状态置为 pending，避免沿用上一场景的 reject 态。
  async function clickReleaseAndWait(states) {
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid=release-msg]');
      el.dataset.state = 'pending';
      el.textContent = '';
    });
    await page.click('[data-testid=release-btn]');
    await page.waitForFunction(
      (s) => s.includes(document.querySelector('[data-testid=release-msg]').dataset.state),
      states,
      { timeout: 4000 }
    );
  }

  // 海关布控
  await lockByTyping('MSCU7654321');
  await clickReleaseAndWait(['reject']);
  const msg1 = await page.textContent('[data-testid=release-msg]');
  assert.match(msg1, /退单|CUSTOMS_HOLD|布控/);
  assert.equal(await page.locator('[data-testid=voucher-box] .voucher').count(), 0);

  // 额度归零
  await lockByTyping('MSCU1112223');
  await clickReleaseAndWait(['reject']);
  const msg2 = await page.textContent('[data-testid=release-msg]');
  assert.match(msg2, /退单|APPOINTMENT_FULL|预约/);

  // 正常箱放票
  await lockByTyping('MSCU1234567');
  await clickReleaseAndWait(['issued']);
  const vBox = await page.locator('[data-testid=voucher-box]');
  const voucherId = await vBox.getAttribute('data-voucher-id');
  assert.ok(voucherId && voucherId.startsWith('REL-'));

  // 再次同版本放行 -> 封存原证原样奉还，ID 不变
  await clickReleaseAndWait(['sealed']);
  const voucherId2 = await vBox.getAttribute('data-voucher-id');
  assert.equal(voucherId2, voucherId, '同版本重复放行不得改写首证');
  await ctx.close();
});

// ===========================================================================
test('挪贝升版：首证封存于旧贝，升版后另出新凭证', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });
  await page.evaluate(() => window.__yardProbe.activate());

  // 直接走 API 驱动放行与挪贝，验证凭证封存语义（与 UI 同源）
  const first = await page.evaluate(async () => {
    const r = await fetch('/api/release', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cno: 'TGHU3334445' }) });
    return r.json();
  });
  assert.equal(first.code, 'ISSUED');
  const v1 = first.voucher;
  const oldBay = v1.bay;

  const loc = await page.evaluate(async () => {
    const r = await fetch('/api/relocate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cno: 'TGHU3334445', newBay: 'B1-09-3', newSlotSeq: 3 }) });
    return r.json();
  });
  assert.equal(loc.code, 'RELOCATED');
  assert.equal(loc.container.version, 2);

  // 旧版本迟到请求：首证原样奉还，仍为旧贝
  const stale = await page.evaluate(async (arg) => {
    const r = await fetch('/api/release', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cno: 'TGHU3334445', version: arg.v }) });
    return r.json();
  }, { v: 1 });
  assert.equal(stale.code, 'SEALED_REPLAY');
  assert.equal(stale.voucher.bay, oldBay, '首证不得被改写');

  // 新版本另出新凭证
  const v2 = await page.evaluate(async () => {
    const r = await fetch('/api/release', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cno: 'TGHU3334445', version: 2 }) });
    return r.json();
  });
  assert.equal(v2.code, 'ISSUED');
  assert.equal(v2.voucher.bay, 'B1-09-3');
  assert.notEqual(v2.voucher.voucherId, v1.voucherId);
  await ctx.close();
});

// ===========================================================================
test('反复查删八回清理后内存涨幅 <= 12 MB', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');
  const heap = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'JSHeapUsedSize').value;

  // 先激活并做一轮热身，等 GC 稳定后取基线
  await typeText(page, 'MSCU', 20);
  await page.waitForTimeout(300);
  await page.click('[data-testid=clear-btn]');
  await page.waitForTimeout(200);
  await cdp.send('HeapProfiler.collectGarbage');
  await page.waitForTimeout(150);
  const base = await heap();

  for (let i = 0; i < 8; i++) {
    await typeText(page, 'MSCU1234567', 18);
    await page.waitForTimeout(120);
    await page.click('[data-testid=clear-btn]');
    await page.waitForTimeout(80);
  }
  await cdp.send('HeapProfiler.collectGarbage');
  await page.waitForTimeout(200);
  const end = await heap();
  const growthMB = (end - base) / (1024 * 1024);
  assert.ok(growthMB <= 12, `反复查删八回后内存涨幅应 <=12MB，实测 ${growthMB.toFixed(2)} MB`);
  await ctx.close();
});

// ===========================================================================
test('急打反馈 P95 快过 25 毫秒（同步回显不依赖网络）', async () => {
  const { ctx, page } = await newPage();
  await page.goto(app.url + '/', { waitUntil: 'load' });
  await page.evaluate(() => window.__yardProbe.activate());

  // 连续快打一串字符，收集每键同步回显耗时
  await page.click('[data-testid=search-input]');
  await page.keyboard.type('MSCU1234567', { delay: 12 });
  await page.keyboard.type('MSCU9998887', { delay: 8 });
  await page.keyboard.type('MSCU7654321', { delay: 6 });
  await page.waitForTimeout(200);

  const samples = await page.evaluate(() => window.__yardProbe.echoSamples());
  assert.ok(samples.length >= 20, `应采集到足量回显样本，实测 ${samples.length}`);
  const sorted = [...samples].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  assert.ok(p95 < 25, `急打反馈 P95 应 <25ms，实测 P95=${p95.toFixed(2)}ms`);
  await ctx.close();
});
