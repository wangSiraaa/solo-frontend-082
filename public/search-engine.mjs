// 「检索演算包」——仅在激活箱号联想 / 展开滞箱费试算时被动态 import 拉入。
// 职责：代次校验、掐断在途、短窗防抖合并、轻量 LRU 缓存、把结果严格对齐最后一次有效输入。

const DEFAULT_DEBOUNCE = 120; // 收敛模式静默合并窗口（ms）
const CACHE_CAP = 32;
const CACHE_TTL = 3000; // ms，超过即不命中，避免旧贝位/旧版本污染
const DEMO_CACHE_CAP = 16;

let SEQ = 0;

function lruSet(map, key, value, cap) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function createEngine(opts = {}) {
  const onApply = opts.onApply || (() => {});
  const onPending = opts.onPending || (() => {});
  const onClear = opts.onClear || (() => {});
  const onDemurrage = opts.onDemurrage || (() => {});
  const onHighlight = opts.onHighlight || (() => {});
  const onLock = opts.onLock || (() => {});
  const onEcho = opts.onEcho || (() => {});

  const eng = {
    mode: opts.mode === 'instant' ? 'instant' : 'converged',
    debounceMs: opts.debounceMs ?? DEFAULT_DEBOUNCE,
    gen: 0,
    input: '',
    composing: false,
    cleared: true,
    debounceTimer: null,
    inFlight: new Set(),
    current: null, // { rid, gen, query, controller }
    cache: new Map(),
    applied: null, // { query, gen, results, appliedAt }
    appliedHistory: [], // 每次成功上屏的记录，供“零倒盖”校验
    highlightIndex: 0,
    locked: null,
    dem: { expanded: false, gen: 0, current: null, cache: new Map() },
    echo: { count: 0, samples: [], last: null, worst: 0 },
    metrics: { dispatched: 0, aborted: 0, droppedStale: 0, cacheHits: 0, applied: 0, demDispatched: 0, demDroppedStale: 0 },
  };

  // 同步回显：每键即时给出“已收到输入”的视觉反馈，不等网络；测得时应远快于急打 P95 阈值。
  function echoNow(query, extra) {
    const t0 = performance.now();
    try { onEcho(query, extra); } catch {}
    const dt = performance.now() - t0;
    eng.echo.count += 1;
    eng.echo.last = dt;
    if (dt > eng.echo.worst) eng.echo.worst = dt;
    eng.echo.samples.push(dt);
    if (eng.echo.samples.length > 500) eng.echo.samples.shift();
    return dt;
  }

  function setMode(mode) {
    eng.mode = mode === 'instant' ? 'instant' : 'converged';
  }

  function clearDebounce() {
    if (eng.debounceTimer) { clearTimeout(eng.debounceTimer); eng.debounceTimer = null; }
  }

  function abortInFlight() {
    if (eng.inFlight.size) {
      for (const c of eng.inFlight) { try { c.abort(); } catch {} }
      eng.inFlight.clear();
      eng.metrics.aborted += 1;
    }
    eng.current = null;
  }

  function abortDemurrage() {
    if (eng.dem.current) {
      try { eng.dem.current.controller.abort(); } catch {}
      eng.dem.current = null;
    }
    eng.dem.gen += 1;
  }

  // ---- 渲染/应用结果（带代次校验） ----
  function applyResults(query, gen, results, fromCache) {
    if (gen !== eng.gen) { eng.metrics.droppedStale += 1; return false; }
    if (eng.cleared) { eng.metrics.droppedStale += 1; return false; }
    if (eng.input !== query) { eng.metrics.droppedStale += 1; return false; }
    eng.applied = { query, gen, results, appliedAt: Date.now() };
    eng.appliedHistory.push({ query, gen, at: Date.now(), head: results.length ? results[0].cno : null, count: results.length });
    if (eng.appliedHistory.length > 200) eng.appliedHistory.shift();
    eng.highlightIndex = 0;
    eng.locked = null;
    eng.metrics.applied += 1;
    onLock(null);
    onApply(results, query, gen, { fromCache });
    if (results.length) {
      onHighlight(results[0], 0);
      if (eng.dem.expanded) fetchDemurrage(results[0], gen);
    } else {
      // 空结果：清掉高亮与滞箱费试算，避免残留上一批箱位的旧估算
      eng.dem.gen += 1;
      onDemurrage(null);
    }
    return true;
  }

  function cacheGet(query) {
    const hit = eng.cache.get(query);
    if (!hit) return null;
    if (Date.now() - hit.at > CACHE_TTL) { eng.cache.delete(query); return null; }
    // 刷新 LRU 次序
    eng.cache.delete(query);
    eng.cache.set(query, hit);
    return hit;
  }

  function dispatch(query, gen) {
    if (gen !== eng.gen || eng.cleared || eng.input !== query) return;
    const cached = cacheGet(query);
    if (cached) {
      eng.metrics.cacheHits += 1;
      applyResults(query, gen, cached.results, true);
      return;
    }
    const rid = `g${gen}-${++SEQ}`;
    const controller = new AbortController();
    eng.inFlight.add(controller);
    eng.current = { rid, gen, query, controller };
    eng.metrics.dispatched += 1;
    onPending(query, gen, rid);

    fetch(`/api/search?q=${encodeURIComponent(query)}&rid=${encodeURIComponent(rid)}`, { signal: controller.signal })
      .then((r) => r.json())
      .then((data) => {
        eng.inFlight.delete(controller);
        if (eng.current && eng.current.rid === rid) eng.current = null;
        // 代次/输入/清空三重校验，任一不符即静默丢弃
        if (gen !== eng.gen) { eng.metrics.droppedStale += 1; return; }
        if (eng.cleared) { eng.metrics.droppedStale += 1; return; }
        if (eng.input !== query) { eng.metrics.droppedStale += 1; return; }
        if (!data || data.rid !== rid) { eng.metrics.droppedStale += 1; return; }
        const results = Array.isArray(data.results) ? data.results : [];
        lruSet(eng.cache, query, { results, at: Date.now() }, CACHE_CAP);
        applyResults(query, gen, results, false);
      })
      .catch((err) => {
        eng.inFlight.delete(controller);
        if (err && err.name === 'AbortError') return; // 预期内的掐断
        if (gen === eng.gen && !eng.cleared && eng.input === query) {
          onPending(query, gen, null, { error: true });
        }
      });
  }

  // ---- 输入主流程 ----
  function scheduleDebounce(query, gen) {
    clearDebounce();
    eng.debounceTimer = setTimeout(() => {
      eng.debounceTimer = null;
      if (gen !== eng.gen || eng.cleared || eng.input !== query) return;
      abortInFlight(); // 发出新查前先掐断上一条，确保在途 <= 1
      dispatch(query, gen);
    }, eng.debounceMs);
  }

  function handleInput(value) {
    if (eng.composing) return; // 组合态未落字：绝不发查
    const v = String(value ?? '');
    if (v === eng.input && !eng.cleared) return; // 去重（组合结束后的重复 input）
    eng.input = v;

    if (v.trim() === '') {
      hardClear();
      return;
    }

    eng.cleared = false;
    eng.gen += 1; // 每次有效输入开启新代次
    if (eng.locked) { eng.locked = null; onLock(null); } // 新输入即刻作废旧锁定，放行端不得指向过时箱
    eng.highlightIndex = 0;
    abortDemurrage();
    clearDebounce();
    echoNow(v, { gen: eng.gen, mode: eng.mode }); // 同步回显本键已受理

    if (eng.mode === 'instant') {
      abortInFlight(); // 单键即掐断上一条并立刻发新查：体感最快
      dispatch(v, eng.gen);
    } else {
      scheduleDebounce(v, eng.gen); // 短窗合并：压低发包频次，多一段静默窗
    }
  }

  function hardClear() {
    eng.gen += 1;
    clearDebounce();
    abortInFlight();
    abortDemurrage();
    eng.cleared = true;
    eng.applied = null;
    eng.appliedHistory = [];
    eng.locked = null;
    eng.highlightIndex = 0;
    onLock(null);
    onClear();
  }

  function compositionStart() {
    eng.composing = true;
    clearDebounce();
    eng.gen += 1;      // 使任何组合开始前的在途响应失效
    abortInFlight();
    abortDemurrage();
  }

  function compositionEnd(value) {
    eng.composing = false;
    handleInput(value);
  }

  // ---- 高亮 / 锁定 ----
  function canNavigate() {
    return !!(eng.applied && eng.applied.gen === eng.gen && !eng.cleared);
  }

  function move(delta) {
    if (!canNavigate()) return null;
    const list = eng.applied.results;
    if (!list.length) return null;
    let idx = eng.highlightIndex + delta;
    if (idx < 0) idx = 0;
    if (idx >= list.length) idx = list.length - 1;
    eng.highlightIndex = idx;
    onHighlight(list[idx], idx);
    if (eng.dem.expanded) fetchDemurrage(list[idx], eng.gen);
    return list[idx];
  }

  function selectIndex(idx) {
    if (!canNavigate()) return null;
    const list = eng.applied.results;
    if (idx < 0 || idx >= list.length) return null;
    eng.highlightIndex = idx;
    onHighlight(list[idx], idx);
    if (eng.dem.expanded) fetchDemurrage(list[idx], eng.gen);
    return list[idx];
  }

  function lock() {
    if (!canNavigate()) return null;
    const c = eng.applied.results[eng.highlightIndex];
    if (!c) return null;
    eng.locked = { ...c, lockedGen: eng.gen, lockedQuery: eng.applied.query };
    onLock(eng.locked);
    return eng.locked;
  }

  function getLocked() { return eng.locked; }
  function getApplied() { return eng.applied ? { ...eng.applied } : null; }

  // ---- 滞箱费试算 ----
  function fetchDemurrage(container, gen) {
    if (!container) return;
    if (gen !== eng.gen || eng.cleared) return;
    const cno = container.cno;
    const dgen = ++eng.dem.gen;

    const cached = eng.dem.cache.get(cno);
    if (cached && Date.now() - cached.at < CACHE_TTL) {
      onDemurrage(cached.container);
      return;
    }

    if (eng.dem.current) { try { eng.dem.current.controller.abort(); } catch {} }
    const controller = new AbortController();
    eng.dem.current = { controller, dgen, cno };
    eng.metrics.demDispatched += 1;

    fetch(`/api/demurrage?cno=${encodeURIComponent(cno)}`, { signal: controller.signal })
      .then((r) => r.json())
      .then((data) => {
        if (eng.dem.current && eng.dem.current.dgen === dgen) eng.dem.current = null;
        if (dgen !== eng.dem.gen) { eng.metrics.demDroppedStale += 1; return; }
        if (gen !== eng.gen || eng.cleared || !eng.dem.expanded) { eng.metrics.demDroppedStale += 1; return; }
        const cur = eng.applied && eng.applied.results[eng.highlightIndex];
        if (!cur || cur.cno !== cno) { eng.metrics.demDroppedStale += 1; return; }
        if (!data || !data.ok) return;
        lruSet(eng.dem.cache, cno, { container: data.container, at: Date.now() }, DEMO_CACHE_CAP);
        onDemurrage(data.container);
      })
      .catch((err) => {
        if (err && err.name === 'AbortError') return;
      });
  }

  function setDemurrageExpanded(expanded) {
    eng.dem.expanded = !!expanded;
    if (!eng.dem.expanded) {
      eng.dem.gen += 1; // 关闭试算：作废任何在途试算响应
      abortDemurrage();
      onDemurrage(null);
      return;
    }
    const cur = eng.applied && eng.applied.results[eng.highlightIndex];
    if (cur) fetchDemurrage(cur, eng.gen);
  }

  function invalidateCache() {
    eng.cache.clear();
    eng.dem.cache.clear();
  }

  function resetMetrics() {
    Object.assign(eng.metrics, {
      dispatched: 0, aborted: 0, droppedStale: 0, cacheHits: 0, applied: 0,
      demDispatched: 0, demDroppedStale: 0,
    });
  }

  function state() {
    return {
      mode: eng.mode,
      gen: eng.gen,
      input: eng.input,
      composing: eng.composing,
      cleared: eng.cleared,
      applied: eng.applied ? { query: eng.applied.query, gen: eng.applied.gen, count: eng.applied.results.length } : null,
      appliedHistory: eng.appliedHistory.slice(),
      highlightIndex: eng.highlightIndex,
      lockedCno: eng.locked ? eng.locked.cno : null,
      lockedVersion: eng.locked ? eng.locked.version : null,
      clientInFlight: eng.inFlight.size,
      demExtended: eng.dem.expanded,
      echo: { count: eng.echo.count, last: eng.echo.last, worst: eng.echo.worst, samples: eng.echo.samples.slice() },
      metrics: { ...eng.metrics },
    };
  }

  // 测试缝：直接走与真实回包相同的守卫逻辑（代次/输入/清空三重校验），
  // 用于确定性地证明“即便过时回包抵达也会被静默丢弃”，而不依赖中止竞态。
  function debugApply(query, gen, results) {
    return applyResults(query, gen, results, false);
  }

  return {
    setMode, handleInput, compositionStart, compositionEnd, hardClear,
    move, selectIndex, lock, getLocked, getApplied, setDemurrageExpanded,
    invalidateCache, resetMetrics, state, debugApply,
    get cacheSize() { return eng.cache.size; },
    get input() { return eng.input; },
  };
}
