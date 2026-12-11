// 旧版痛点复现：每键裸发、不掐断、无代次、清空不清屏。
// 用于真机佐证“慢包倒盖快包 + 清空后被旧果回填”。

const input = document.getElementById('legacy-input');
const list = document.getElementById('legacy-candidates');
const status = document.getElementById('legacy-status');
const log = document.getElementById('legacy-log');
const clearBtn = document.getElementById('legacy-clear');

const stats = { dispatched: 0, applied: 0, stale: 0, inFlight: 0, peakInFlight: 0 };

function logLine(kind, text) {
  const d = document.createElement('div');
  d.className = `lg-${kind}`;
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  d.textContent = `[${t}] ${text}`;
  log.prepend(d);
  while (log.childElementCount > 200) log.removeChild(log.lastChild);
}

function render(matches, query, tag) {
  list.innerHTML = '';
  for (const c of matches.slice(0, 12)) {
    const li = document.createElement('li');
    li.className = 'candidate';
    li.dataset.cno = c.cno;
    li.innerHTML = `<span class="c-cno">${c.cno}</span><span class="c-meta">${c.type}</span><span class="c-bay">${c.bay}</span>`;
    list.appendChild(li);
  }
  status.textContent = `${matches.length} 个候选 · "${query}" ${tag}`;
  status.dataset.appliedQuery = query;
  stats.applied += 1;
  window.__legacyProbe = { ...stats, appliedQuery: query };
}

// 裸发：每个 input 事件直接发一次请求，没有防抖、没有 AbortController、没有代次。
function bareDispatch(query) {
  stats.dispatched += 1;
  stats.inFlight += 1;
  stats.peakInFlight = Math.max(stats.peakInFlight, stats.inFlight);
  const rid = `L${stats.dispatched}`;
  logLine('in', `发查 "${query}" (rid ${rid}) 在途=${stats.inFlight}`);
  fetch(`/api/search?q=${encodeURIComponent(query)}&rid=${rid}`)
    .then((r) => r.json())
    .then((data) => {
      stats.inFlight -= 1;
      stats.stale += 1;
      // 关键缺陷：无条件用这次回包覆盖当前画面，不看它是否过时。
      render(data.results || [], data.query, `(rid ${rid} 迟到 ${data.latencyMs}ms)`);
      logLine('out', `回包 ${rid} "${data.query}" 倒盖画面（在途=${stats.inFlight}）`);
      const cur = input.value.trim();
      if (cur === '' && (data.results || []).length) {
        logLine('clear', `清空后仍被旧果回填 "${data.query}"！`);
      }
    })
    .catch(() => { stats.inFlight -= 1; });
}

input.addEventListener('input', (e) => {
  if (e.isComposing) return;
  const q = e.target.value;
  if (!q.trim()) {
    // 旧版“清空”只清 DOM，不取消在途、不设代次，迟到包仍会回来覆盖。
    list.innerHTML = '';
    status.textContent = '';
    logLine('clear', '清空输入（但未取消在途、无代次校验）');
    return;
  }
  bareDispatch(q);
});

clearBtn.addEventListener('click', () => {
  input.value = '';
  list.innerHTML = '';
  status.textContent = '';
  logLine('clear', '点击清空（裸发实现依旧无法阻止迟到回包）');
});

window.__legacyProbe = { ...stats };
