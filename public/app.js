// 主壳脚本：初次仅渲染闸口概览 + 空搜索壳。
// 检索演算包（search-engine.mjs）在用户激活箱号联想/展开滞箱费试算时才动态 import。

const $ = (id) => document.getElementById(id);

const UI = {
  input: $('search'),
  clearBtn: $('clear-btn'),
  candidates: $('candidates'),
  feedback: $('feedback'),
  pendingDot: $('pending-dot'),
  engineState: $('engine-state'),
  hlBay: $('hl-bay'),
  detailBody: $('detail-body'),
  demToggle: $('dem-toggle'),
  demPanel: $('dem-panel'),
  lockedCno: $('locked-cno'),
  lockState: $('lock-state'),
  releaseBtn: $('release-btn'),
  relocateBtn: $('relocate-btn'),
  voucherBox: $('voucher-box'),
  releaseMsg: $('release-msg'),
  modeConverged: $('mode-converged'),
  modeInstant: $('mode-instant'),
  metricsReset: $('metrics-reset'),
  diagRefresh: $('diag-refresh'),
  clock: $('clock'),
  overviewKpis: $('overview-kpis'),
  ovGate: $('ov-gate'),
};

const app = {
  engine: null,
  loading: null,
  mode: 'converged',
  locked: null,
  demData: null,
  activationPromise: null,
};

// ---------- 闸口概览 ----------
async function loadOverview() {
  try {
    const r = await fetch('/api/overview');
    const d = await r.json();
    UI.ovGate.textContent = `${d.gateId} · ${d.gateDate}`;
    UI.overviewKpis.innerHTML = '';
    const kpis = [
      ['在场箱', d.inYardCount, 'total'],
      ['重箱', d.ladenCount, 'laden'],
      ['海关布控', d.customsHoldCount, 'hold'],
      ['预约余额', d.appointmentRemainingTotal, 'appt'],
    ];
    for (const [label, val, kind] of kpis) {
      const el = document.createElement('div');
      el.className = `kpi ${kind}`;
      el.innerHTML = `<span class="kpi-val">${val}</span><span class="kpi-label">${label}</span>`;
      UI.overviewKpis.appendChild(el);
    }
  } catch (e) {
    UI.overviewKpis.innerHTML = '<div class="kpi err">概览加载失败</div>';
  }
}

// ---------- 检索演算包惰性加载 ----------
async function ensureEngine() {
  if (app.engine) return app.engine;
  if (app.loading) return app.loading;
  UI.engineState.textContent = '检索演算包：加载中…';
  const t0 = performance.now();
  app.loading = import('./search-engine.mjs').then(({ createEngine }) => {
    const eng = createEngine({
      mode: app.mode,
      debounceMs: 120,
      onApply: renderResults,
      onPending: renderPending,
      onClear: clearPanel,
      onDemurrage: renderDemurrage,
      onHighlight: renderHighlight,
      onLock: renderLock,
      onEcho: renderEcho,
    });
    app.engine = eng;
    const ms = Math.round(performance.now() - t0);
    UI.engineState.textContent = `检索演算包：已加载 (${ms}ms)`;
    UI.engineState.dataset.loaded = 'true';
    syncModeButtons();
    return eng;
  }).catch((err) => {
    UI.engineState.textContent = '检索演算包：加载失败';
    throw err;
  });
  return app.loading;
}

// ---------- 渲染：候选 ----------
function renderResults(results, query, gen, meta) {
  UI.pendingDot.hidden = true; // 本代次已上屏，熄灭检索中指示
  UI.input.setAttribute('aria-expanded', results.length ? 'true' : 'false');
  if (!results.length) {
    UI.candidates.hidden = true;
    UI.candidates.innerHTML = '';
    UI.feedback.textContent = `「${query}」无在场箱命中`;
    UI.feedback.dataset.state = 'empty';
    return;
  }
  UI.candidates.hidden = false;
  UI.candidates.innerHTML = '';
  results.forEach((c, idx) => {
    const li = document.createElement('li');
    li.className = `candidate${idx === 0 ? ' active' : ''}`;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
    li.dataset.cno = c.cno;
    li.dataset.index = String(idx);
    li.dataset.testid = 'candidate';
    li.innerHTML = `
      <span class="c-cno">${c.cno}</span>
      <span class="c-meta">${c.type}·${c.status === 'LADEN' ? '重箱' : '空箱'}</span>
      <span class="c-bay">${c.bay}</span>
      <span class="c-tags">
        ${c.customsHold ? '<em class="tag hold">布控</em>' : ''}
        <em class="tag ${c.verify === 'VERIFIED' ? 'ok' : 'warn'}">${c.verify}</em>
        <em class="tag appt ${c.appointmentRemaining <= 0 ? 'bad' : ''}">约 ${c.appointmentRemaining}</em>
      </span>`;
    UI.candidates.appendChild(li);
  });
  UI.feedback.textContent = `${results.length} 个候选 · 最近更新 #${gen}${meta && meta.fromCache ? '（缓存）' : ''}`;
  UI.feedback.dataset.state = 'ok';
  UI.feedback.dataset.gen = String(gen);
}

function renderPending(query, gen, rid, err) {
  if (err) { UI.feedback.textContent = '检索失败，请重试'; return; }
  UI.pendingDot.hidden = !rid;
}

function setActiveCandidate(idx) {
  const items = UI.candidates.querySelectorAll('.candidate');
  items.forEach((el, i) => {
    const on = i === idx;
    el.classList.toggle('active', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function renderHighlight(container, idx) {
  if (!container) return;
  setActiveCandidate(idx);
  UI.hlBay.textContent = `${container.bay} · #${container.slotSeq}`;
  UI.detailBody.classList.remove('empty');
  UI.detailBody.innerHTML = `
    <div class="detail-main">
      <div class="d-cno" data-testid="hl-cno">${container.cno}</div>
      <div class="d-row"><span>类型</span><b>${container.type} / ${container.status === 'LADEN' ? '重箱' : '空箱'}</b></div>
      <div class="d-row"><span>贝位</span><b data-testid="hl-detail-bay">${container.bay}</b></div>
      <div class="d-row"><span>箱位序号</span><b>${container.slotSeq}</b></div>
      <div class="d-row"><span>核验态</span><b>${container.verify}</b></div>
      <div class="d-row"><span>货主</span><b>${container.consignee}</b></div>
      <div class="d-row"><span>版本</span><b>v${container.version}</b></div>
    </div>`;
}

function clearPanel() {
  UI.candidates.hidden = true;
  UI.candidates.innerHTML = '';
  UI.feedback.textContent = '';
  UI.feedback.dataset.state = 'cleared';
  UI.hlBay.textContent = '—';
  UI.detailBody.classList.add('empty');
  UI.detailBody.innerHTML = '<p class="empty">尚未选中箱位。输入箱号后使用 ↑/↓ 选择，回车锁定。</p>';
  UI.pendingDot.hidden = true;
  app.demData = null;
  UI.demPanel.hidden = true;
  app.locked = null;
  renderLock(null);
}

// ---------- 滞箱费试算 ----------
function renderDemurrage(container) {
  if (!container) {
    app.demData = null;
    UI.demPanel.hidden = true;
    UI.demPanel.innerHTML = '';
    return;
  }
  app.demData = container;
  UI.demPanel.hidden = false;
  const free = container.freeDwellDays;
  const chargeable = Math.max(0, container.dwellDays - free);
  UI.demPanel.innerHTML = `
    <div class="dem-row"><span>箱号</span><b>${container.cno}</b></div>
    <div class="dem-row"><span>在场天数</span><b>${container.dwellDays} 天</b></div>
    <div class="dem-row"><span>免堆期</span><b>${free} 天</b></div>
    <div class="dem-row"><span>计费天数</span><b>${chargeable} 天</b></div>
    <div class="dem-row"><span>日费率</span><b>¥${container.dailyFee}</b></div>
    <div class="dem-total" data-testid="dem-total">
      <span>估算滞箱费</span>
      <b data-testid="dem-amount" data-cno="${container.cno}">¥${container.demurrage}</b>
    </div>`;
}

function renderLock(lock) {
  app.locked = lock;
  if (lock) {
    UI.lockedCno.textContent = lock.cno;
    UI.lockState.textContent = `已锁定 · v${lock.version}`;
    UI.lockState.dataset.locked = 'true';
    UI.releaseBtn.disabled = false;
    UI.relocateBtn.disabled = false;
  } else {
    UI.lockedCno.textContent = '—';
    UI.lockState.textContent = '未锁定';
    UI.lockState.dataset.locked = 'false';
    UI.releaseBtn.disabled = true;
    UI.relocateBtn.disabled = true;
  }
}

// 同步回显：本键已受理，视觉反馈立即出现，不等网络回包。
function renderEcho(query, meta) {
  UI.feedback.dataset.state = 'echo';
  UI.feedback.textContent = `已受理「${query}」· #${meta && meta.gen} ${app.mode === 'instant' ? '即时' : '合并'}`;
  UI.pendingDot.hidden = false;
}

// ---------- 输入事件绑定 ----------
function bindInput() {
  const input = UI.input;
  input.addEventListener('compositionstart', async () => {
    const eng = await ensureEngine();
    eng.compositionStart();
  });
  input.addEventListener('compositionend', async (e) => {
    const eng = await ensureEngine();
    eng.compositionEnd(e.target.value);
  });
  input.addEventListener('input', async (e) => {
    const eng = await ensureEngine(); // 首次键入时才拉入演算包
    if (e.isComposing || (e.inputType && e.inputType.startsWith('insertComposition'))) return;
    eng.handleInput(e.target.value);
  });

  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 组合态按键交还 IME
    if (!app.engine) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const c = app.engine.move(1);
      if (c) UI.feedback.dataset.nav = 'down';
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      app.engine.move(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const locked = app.engine.lock();
      if (locked) {
        UI.feedback.textContent = `已锁定 ${locked.cno}`;
        UI.feedback.dataset.state = 'locked';
        if (app.engine.state().demExtended) app.engine.setDemurrageExpanded(true);
      }
    } else if (e.key === 'Escape') {
      UI.clearBtn.click();
    }
  });
}

UI.clearBtn.addEventListener('click', async () => {
  const eng = await ensureEngine();
  UI.input.value = '';
  eng.hardClear();
  UI.input.focus();
});

UI.candidates.addEventListener('click', async (e) => {
  const li = e.target.closest('.candidate');
  if (!li || !app.engine) return;
  const idx = Number(li.dataset.index);
  app.engine.selectIndex(idx);
});

UI.demToggle.addEventListener('click', async () => {
  const eng = await ensureEngine(); // 展开试算也拉入演算包
  const expanded = UI.demToggle.getAttribute('aria-expanded') !== 'true';
  UI.demToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  UI.demToggle.textContent = expanded ? '收起滞箱费试算' : '展开滞箱费试算';
  eng.setDemurrageExpanded(expanded);
  if (!expanded) { UI.demPanel.hidden = true; }
});

// ---------- 放行 / 挪贝 ----------
async function doRelease() {
  if (!app.locked) return;
  UI.releaseMsg.textContent = '';
  const version = app.locked.version;
  try {
    const r = await fetch('/api/release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cno: app.locked.cno, version }),
    });
    const d = await r.json();
    renderReleaseResult(d, version);
  } catch (e) {
    UI.releaseMsg.textContent = '放行请求失败';
    UI.releaseMsg.dataset.state = 'error';
  }
}

function renderReleaseResult(d, requestedVersion) {
  UI.voucherBox.hidden = false;
  if (!d.ok) {
    UI.voucherBox.innerHTML = '';
    UI.releaseMsg.dataset.state = 'reject';
    UI.releaseMsg.textContent = `退单：${d.reason || d.code}（${d.code}）`;
    return;
  }
  const v = d.voucher;
  UI.voucherBox.dataset.voucherId = v.voucherId;
  UI.voucherBox.dataset.version = String(v.version);
  UI.voucherBox.dataset.sealed = String(v.sealed);
  UI.voucherBox.innerHTML = `
    <div class="voucher ${d.replay ? 'replay' : ''}">
      <div class="v-head">
        <span class="v-id" data-testid="voucher-id">${v.voucherId}</span>
        <em class="v-state">${d.replay ? '封存凭证（原样奉还）' : '已签发'}</em>
      </div>
      <div class="v-grid">
        <div><span>箱号</span><b>${v.cno}</b></div>
        <div><span>贝位</span><b>${v.bay}</b></div>
        <div><span>箱位序号</span><b>${v.slotSeq}</b></div>
        <div><span>核验态</span><b>${v.verify}</b></div>
        <div><span>版本</span><b>v${v.version}</b></div>
        <div><span>签发</span><b>${new Date(v.issuedAt).toLocaleTimeString()}</b></div>
      </div>
    </div>`;
  UI.releaseMsg.dataset.state = d.replay ? 'sealed' : 'issued';
  UI.releaseMsg.textContent = d.replay ? '该版本凭证已封存，未改写原凭证。' : `放行成功，剩余预约额度 ${v.appointmentRemainingAfter}。`;
}

async function doRelocate() {
  if (!app.locked) return;
  // 简单升版：生成一个新的贝位（演示用）
  const cur = app.locked.bay;
  const newBay = cur.replace(/\d+/, (m) => String((Number(m) % 4) + 1));
  try {
    const r = await fetch('/api/relocate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cno: app.locked.cno, newBay, newSlotSeq: 4 }),
    });
    const d = await r.json();
    if (!d.ok) { UI.releaseMsg.dataset.state = 'reject'; UI.releaseMsg.textContent = `挪贝失败：${d.reason}`; return; }
    // 升版后重新检索，使后续锁定对齐新版本
    UI.releaseMsg.dataset.state = 'relocated';
    UI.releaseMsg.textContent = `已挪贝升版 v${d.previousVersion} → v${d.container.version}（新贝 ${d.container.bay}）。`;
    if (app.engine) app.engine.invalidateCache();
    if (UI.input.value.trim()) app.engine.handleInput(UI.input.value);
  } catch (e) {
    UI.releaseMsg.textContent = '挪贝请求失败';
  }
}

UI.releaseBtn.addEventListener('click', doRelease);
UI.relocateBtn.addEventListener('click', doRelocate);

// ---------- 模式切换 ----------
function syncModeButtons() {
  const mode = app.engine ? app.engine.state().mode : app.mode;
  UI.modeConverged.classList.toggle('active', mode === 'converged');
  UI.modeInstant.classList.toggle('active', mode === 'instant');
}

async function setMode(mode) {
  app.mode = mode;
  if (app.engine) app.engine.setMode(mode);
  syncModeButtons();
  // 重新激活当前输入，使新模式立即生效
  if (app.engine && UI.input.value.trim()) app.engine.handleInput(UI.input.value);
}

UI.modeConverged.addEventListener('click', () => setMode('converged'));
UI.modeInstant.addEventListener('click', () => setMode('instant'));

// ---------- 诊断 ----------
async function refreshDiagnostics() {
  const local = app.engine ? app.engine.state() : null;
  if (local) {
    UI_diag('diag-client-inflight', local.clientInFlight);
    UI_diag('diag-client-dispatched', local.metrics.dispatched);
    UI_diag('diag-client-stale', local.metrics.droppedStale);
  }
  try {
    const r = await fetch('/api/metrics');
    const m = await r.json();
    UI_diag('diag-srv-total', m.totalSearches);
    UI_diag('diag-srv-inflight', m.inFlightSearches);
    UI_diag('diag-srv-peak', m.maxInFlightSearches);
  } catch {}
}
function UI_diag(id, v) { const el = $(id); if (el) el.textContent = String(v); }

UI.metricsReset.addEventListener('click', async () => {
  if (app.engine) app.engine.resetMetrics();
  try { await fetch('/api/metrics/reset', { method: 'POST' }); } catch {}
  refreshDiagnostics();
});
UI.diagRefresh.addEventListener('click', refreshDiagnostics);

// ---------- 时钟 ----------
function tickClock() {
  const n = new Date();
  UI.clock.textContent = `${n.toLocaleDateString('zh-CN')} ${n.toLocaleTimeString('zh-CN')}`;
}

// ---------- 启动 ----------
loadOverview();
tickClock();
setInterval(tickClock, 1000);
setInterval(refreshDiagnostics, 1000);
bindInput();

// 暴露给自动化测试的只读探针（不参与生产逻辑）
window.__yardProbe = {
  state: () => (app.engine ? app.engine.state() : { engineLoaded: false }),
  engineLoaded: () => !!app.engine,
  locked: () => app.locked,
  dem: () => app.demData,
  mode: () => app.mode,
  // 直接驱动输入，便于在真机测试中绕过合成器但仍走同一引擎路径
  type: async (v) => { await ensureEngine(); UI.input.value = v; app.engine.handleInput(v); },
  activate: () => ensureEngine(),
  // 回放一条“过时回包”，走真实守卫，验证零倒盖
  replayStale: (query, gen, results) => {
    if (!app.engine) return null;
    return app.engine.debugApply(query, gen, results || [{ cno: 'ZZZZ9999999', bay: 'STALE', version: 1 }]);
  },
  demurrageAmount: () => {
    const el = document.querySelector('[data-testid=dem-amount]');
    return el ? { amount: el.textContent, cno: el.dataset.cno } : null;
  },
  echoSamples: () => (app.engine ? app.engine.state().echo.samples : []),
};
