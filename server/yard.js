'use strict';

// 堆场箱位台账：后端启动时依据确定性种子自备，仓内不落数据文件。
// 搜索接口按“前缀越宽命中越多、时延越倒挂”的方式人为制造先慢后快。
// 提箱放行：读取当刻最新台账（非客户端快照），海关布控/预约额度当场拦截，
// 同一箱号同一版本的首张凭证冻结封存，挪贝升版才另出新凭证。

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FREE_DWELL_DAYS = 4; // 免堆期
const DEFAULT_DAILY_FEE = 180; // 元/日

// 箱型 -> 尺寸/类型描述
const ISO_TYPES = [
  { iso: '45G1', type: '40HQ' },
  { iso: '22G1', type: '20GP' },
  { iso: '42G1', type: '40GP' },
  { iso: '22R1', type: '20RF' },
  { iso: '45R1', type: '40RF' },
];

const CONSIGNEES = [
  { name: '华东粮油', py: 'huadongliangyou' },
  { name: '宁波家电', py: 'ningbojiadian' },
  { name: '南疆棉纺', py: 'nanjiangmianfang' },
  { name: '海川化工', py: 'haichuanhuagong' },
  { name: '江海汽配', py: 'jianghaiqipei' },
  { name: '岭南果品', py: 'lingnanguopin' },
  { name: '北辰钢材', py: 'beichengangcai' },
  { name: '东海冷链', py: 'donghailenglian' },
  { name: '太湖机械', py: 'taihujixie' },
  { name: '蓉城电子', py: 'rongchengdianzi' },
];

const PREFIXES = ['MSCU', 'TGHU', 'OOLU', 'COSU', 'CMDU', 'SEGU', 'HLXU', 'ONEU', 'EGHU', 'BEAU', 'TCKU', 'TEMU'];
const BAYS = ['A', 'B', 'C', 'D'];
const VERIFY_STATES = ['VERIFIED', 'VERIFIED', 'VERIFIED', 'OVERRIDE', 'PENDING'];

function demurrageOf(dwellDays, dailyFee) {
  const chargeable = Math.max(0, dwellDays - FREE_DWELL_DAYS);
  return chargeable * dailyFee;
}

function buildLedger(seed = 20261211) {
  const rand = mulberry32(seed);
  const rows = [];
  let seq = 0;

  for (const prefix of PREFIXES) {
    const copies = prefix === 'MSCU' ? 9 : prefix === 'TGHU' ? 6 : 3;
    for (let i = 0; i < copies; i++) {
      seq += 1;
      const isoPick = ISO_TYPES[Math.floor(rand() * ISO_TYPES.length)];
      const consignee = CONSIGNEES[Math.floor(rand() * CONSIGNEES.length)];
      const bay = BAYS[Math.floor(rand() * BAYS.length)];
      const num = String(1000000 + Math.floor(rand() * 8999999));
      rows.push({
        cno: `${prefix}${num}`,
        prefix,
        iso: isoPick.iso,
        type: isoPick.type,
        status: rand() < 0.72 ? 'LADEN' : 'EMPTY', // 重箱居多
        inYard: true,
        bay: `${bay}${1 + Math.floor(rand() * 4)}-${String(1 + Math.floor(rand() * 20)).padStart(2, '0')}-${1 + Math.floor(rand() * 3)}`,
        slotSeq: 1 + Math.floor(rand() * 6),
        verify: VERIFY_STATES[Math.floor(rand() * VERIFY_STATES.length)],
        dwellDays: 1 + Math.floor(rand() * 16),
        dailyFee: DEFAULT_DAILY_FEE,
        customsHold: false,
        appointmentRemaining: 3 + Math.floor(rand() * 15),
        consignee: consignee.name,
        aliasPinyin: consignee.py,
        vessel: `V${String(202600 + Math.floor(rand() * 999)).padStart(6, '0')}`,
        version: 1,
        relocatedFrom: null,
      });
    }
  }

  // 关键在于把若干“专项样本”钉到固定箱号上，供放行与并发验证使用。
  const byCno = (cno) => rows.find((r) => r.cno === cno);
  const pin = (cno, patch) => {
    const hit = byCno(cno);
    if (hit) Object.assign(hit, patch);
  };

  // 固定样本箱号（用于冒烟与回归）
  rows[0].cno = 'MSCU1234567';
  rows[0].status = 'LADEN';
  rows[0].bay = 'B2-05-3';
  rows[0].slotSeq = 3;
  rows[0].verify = 'VERIFIED';
  rows[0].dwellDays = 7;
  rows[0].customsHold = false;
  rows[0].appointmentRemaining = 9;
  rows[0].consignee = '华东粮油';
  rows[0].aliasPinyin = 'huadongliangyou';

  rows[1].cno = 'MSCU7654321';
  rows[1].customsHold = true;               // 海关布控落锁
  rows[1].appointmentRemaining = 8;

  rows[2].cno = 'MSCU1112223';
  rows[2].customsHold = false;
  rows[2].appointmentRemaining = 0;          // 预约额度归零

  rows[3].cno = 'MSCU9998887';
  rows[3].verify = 'PENDING';
  rows[3].customsHold = false;
  rows[3].appointmentRemaining = 6;

  // 挪贝升版样本：初始无凭证、额度充裕、无布控
  rows[10].cno = 'TGHU3334445';
  rows[10].bay = 'C3-11-2';
  rows[10].slotSeq = 2;
  rows[10].customsHold = false;
  rows[10].appointmentRemaining = 12;
  rows[10].verify = 'VERIFIED';
  rows[10].status = 'LADEN';

  // 旧态迟读样本：另一只可放行箱
  rows[20].cno = 'OOLU5566778';
  rows[20].customsHold = false;
  rows[20].appointmentRemaining = 11;
  rows[20].verify = 'OVERRIDE';
  rows[20].status = 'LADEN';

  // 确保每个样本唯一（生成器可能撞号，固定覆盖后再去重）
  const seen = new Set();
  return rows.filter((r) => {
    if (seen.has(r.cno)) return false;
    seen.add(r.cno);
    return true;
  });
}

function createYardStore(options = {}) {
  const seed = options.seed ?? 20261211;
  const rows = buildLedger(seed);
  const byCno = new Map(rows.map((r) => [r.cno, r]));
  const vouchersByCno = new Map(); // cno -> [{...frozen}]
  const voucherById = new Map();
  let gateDate = options.gateDate ?? '2026-12-11';

  function list() { return rows; }

  function get(cno) { return byCno.get(String(cno || '').toUpperCase()) || null; }

  function snapshot(cno) {
    const r = get(cno);
    if (!r) return null;
    return { ...r, demurrage: demurrageOf(r.dwellDays, r.dailyFee), freeDwellDays: FREE_DWELL_DAYS };
  }

  function publicView(r) {
    return {
      cno: r.cno,
      iso: r.iso,
      type: r.type,
      status: r.status,
      inYard: r.inYard,
      bay: r.bay,
      slotSeq: r.slotSeq,
      verify: r.verify,
      dwellDays: r.dwellDays,
      dailyFee: r.dailyFee,
      demurrage: demurrageOf(r.dwellDays, r.dailyFee),
      freeDwellDays: FREE_DWELL_DAYS,
      customsHold: r.customsHold,
      appointmentRemaining: r.appointmentRemaining,
      consignee: r.consignee,
      vessel: r.vessel,
      version: r.version,
      relocatedFrom: r.relocatedFrom,
    };
  }

  // 前缀匹配：箱号前缀（ASCII）或货主拼音别名；中文直接匹配货主名。
  function search(query) {
    const raw = String(query || '').trim();
    if (!raw) return { query: raw, matches: [] };
    const up = raw.toUpperCase();
    const low = raw.toLowerCase();
    const isAscii = /^[A-Za-z0-9]+$/.test(raw);
    const hasCjk = /[一-鿿]/.test(raw);

    const matches = [];
    for (const r of rows) {
      if (!r.inYard) continue;
      let hit = false;
      if (isAscii) {
        if (r.cno.startsWith(up) || r.aliasPinyin.startsWith(low)) hit = true;
      }
      if (hasCjk && r.consignee.includes(raw)) hit = true;
      if (hit) matches.push(r);
    }

    matches.sort((a, b) => {
      if (a.cno === up) return -1;
      if (b.cno === up) return 1;
      if (a.cno.length !== b.cno.length) return a.cno.length - b.cno.length;
      return a.cno.localeCompare(b.cno);
    });

    return { query: raw, matches };
  }

  function summarizeSearch(query, q) {
    const { matches } = search(query);
    return {
      query,
      count: matches.length,
      results: matches.slice(0, 12).map(publicView),
    };
  }

  function overview() {
    const inYard = rows.filter((r) => r.inYard);
    return {
      gateId: 'GATE-07',
      gateDate,
      generatedAt: new Date().toISOString(),
      inYardCount: inYard.length,
      ladenCount: inYard.filter((r) => r.status === 'LADEN').length,
      emptyCount: inYard.filter((r) => r.status === 'EMPTY').length,
      customsHoldCount: inYard.filter((r) => r.customsHold).length,
      appointmentRemainingTotal: inYard.reduce((s, r) => s + r.appointmentRemaining, 0),
      freeDwellDays: FREE_DWELL_DAYS,
    };
  }

  function freezeVoucher(v) {
    return Object.freeze({ ...v });
  }

  // 放行：服务端在提交时刻读取最新台账，不接受客户端旧快照决定状态。
  // 返回 { ok, code, reason, voucher?, sealed?, replay? }
  function release(cno, opts = {}) {
    const r = get(cno);
    if (!r) return { ok: false, code: 'NOT_FOUND', reason: '箱号不在台账' };

    const requestedVersion = opts.version == null ? r.version : Number(opts.version);
    const list = vouchersByCno.get(r.cno) || [];
    const existing = list.find((v) => v.version === requestedVersion);

    // 已有凭证：锁死封存，原样奉还，绝不改写
    if (existing) {
      return { ok: true, code: 'SEALED_REPLAY', sealed: true, replay: true, voucher: existing };
    }

    if (requestedVersion < r.version) {
      return { ok: false, code: 'VERSION_SUPERSEDED', reason: '旧版本已失效，不得补发凭证', currentVersion: r.version };
    }
    if (requestedVersion > r.version) {
      return { ok: false, code: 'VERSION_NOT_CURRENT', reason: '请求版本尚未生效', currentVersion: r.version };
    }

    if (!r.inYard) return { ok: false, code: 'NOT_IN_YARD', reason: '箱不在场，无法放行' };
    if (r.customsHold) return { ok: false, code: 'CUSTOMS_HOLD', reason: '海关查验布控锁定，当场退单' };
    if (r.appointmentRemaining <= 0) return { ok: false, code: 'APPOINTMENT_FULL', reason: '闸口当日提箱预约额度已满，当场退单' };

    r.appointmentRemaining -= 1; // 成功放行消耗一份预约额度

    const voucher = freezeVoucher({
      voucherId: `REL-${r.cno}-V${r.version}-${list.length + 1}`,
      cno: r.cno,
      version: r.version,
      bay: r.bay,
      slotSeq: r.slotSeq,
      verify: r.verify,
      status: r.status,
      customsHoldAtIssue: r.customsHold,
      appointmentRemainingAfter: r.appointmentRemaining,
      gateDate,
      issuedAt: new Date().toISOString(),
      state: 'ISSUED',
      sealed: true,
    });
    if (!vouchersByCno.has(r.cno)) vouchersByCno.set(r.cno, []);
    vouchersByCno.get(r.cno).push(voucher);
    voucherById.set(voucher.voucherId, voucher);
    return { ok: true, code: 'ISSUED', voucher };
  }

  // 挪贝升版：递增版本、更新贝位/序号，旧凭证留存封存。
  function relocate(cno, newBay, newSlotSeq) {
    const r = get(cno);
    if (!r) return { ok: false, code: 'NOT_FOUND', reason: '箱号不在台账' };
    if (!newBay) return { ok: false, code: 'BAD_BAY', reason: '缺少新贝位' };
    const prevVersion = r.version;
    const prevBay = r.bay;
    r.version = prevVersion + 1;
    r.bay = String(newBay);
    r.slotSeq = Number(newSlotSeq ?? r.slotSeq);
    r.relocatedFrom = { version: prevVersion, bay: prevBay };
    return { ok: true, code: 'RELOCATED', container: publicView(r), previousVersion: prevVersion, previousBay: prevBay, sealedVouchers: (vouchersByCno.get(r.cno) || []).map((v) => v.voucherId) };
  }

  function getVoucher(id) {
    return voucherById.get(id) || null;
  }
  function vouchersFor(cno) {
    return (vouchersByCno.get(String(cno || '').toUpperCase()) || []).slice();
  }

  return { list, get, snapshot, publicView, search, summarizeSearch, overview, release, relocate, getVoucher, vouchersFor };
}

module.exports = { createYardStore, buildLedger, demurrageOf, FREE_DWELL_DAYS, DEFAULT_DAILY_FEE };
