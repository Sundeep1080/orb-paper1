// lib.js - pure logic (no Cloudflare / broker calls): time, expiry rule, candles, the ORB-Retest engine and the paper trade book.
// The retest engine is a line-by-line port of orb_retest_options_v11.pine (retest entries only).

export const IST_OFFSET = 19800000;
const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');

export function istParts(ts) {
  const d = new Date(ts + IST_OFFSET);
  return { h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), dow: d.getUTCDay(),
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` };
}
export const istMs = (date, h = 0, mi = 0, s = 0) => { const [y, m, d] = date.split('-').map(Number); return Date.UTC(y, m - 1, d, h, mi, s) - IST_OFFSET; };
export const istLabel = (ts) => { const p = istParts(ts); return `${p.date} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`; };
export const istClock = (ts) => { const p = istParts(ts); return `${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`; };
export const minOfDay = (ts) => { const p = istParts(ts); return p.h * 60 + p.mi; };
export const sessionBounds = (date) => ({ open: istMs(date, 9, 15), close: istMs(date, 15, 30) });
export function bucketStart(ts, periodMs) {
  const { open, close } = sessionBounds(istParts(ts).date);
  if (ts < open || ts >= close) return null;
  return open + Math.floor((ts - open) / periodMs) * periodMs;
}
export const roundStrike = (x, step = 50) => Math.round(x / step) * step;

// ------------------------------------------------------------------ expiry rule
// Shift day = Monday (Tuesday if Monday is a holiday). Target = the 2nd upcoming expiry counted from the shift day
// (i.e. the weekly expiry AFTER the current one), kept Monday..Friday.
const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const dowOf = (date) => new Date(date + 'T00:00:00Z').getUTCDay();
export function pickTargetExpiry({ today, expiries, holidays }) {
  const hol = holidays instanceof Set ? holidays : new Set(holidays || []);
  const trading = (d) => { const w = dowOf(d); return w >= 1 && w <= 5 && !hol.has(d); };
  const monday = addDays(today, -((dowOf(today) + 6) % 7));
  let shift = monday;
  while (!trading(shift)) shift = addDays(shift, 1);
  if (shift > today) return pickTargetExpiry({ today: addDays(today, -7), expiries, holidays: hol }); // before this week's shift day: last week's target still applies
  const upcoming = [...new Set(expiries)].sort().filter((e) => e >= shift);
  if (upcoming.length < 2) return null;
  return { target: upcoming[1], immediate: upcoming[0], shiftDay: shift };
}

// ------------------------------------------------------------------ candles
export function aggregate(minutes, periodMs, upTo = Infinity) {
  const map = new Map();
  for (const m of minutes) {
    const b = bucketStart(m.t, periodMs); if (b == null) continue;
    const c = map.get(b);
    if (!c) map.set(b, { t: b, o: m.o, h: m.h, l: m.l, c: m.c, v: m.v });
    else { c.h = Math.max(c.h, m.h); c.l = Math.min(c.l, m.l); c.c = m.c; c.v += m.v; }
  }
  return [...map.values()].filter((c) => c.t + periodMs <= upTo).sort((a, b) => a.t - b.t);
}
export function mergeCandles(existing, incoming) {
  const map = new Map();
  for (const c of existing || []) map.set(c.t, c);
  for (const c of incoming || []) map.set(c.t, c);
  return [...map.values()].sort((a, b) => a.t - b.t);
}
// Sahi candles: [[ts_ms, o, h, l, c, volume], ...] with prices in PAISE -> rupees
export const fromSahiCandles = (arr) => (arr || []).map((k) => ({ t: k[0], o: k[1] / 100, h: k[2] / 100, l: k[3] / 100, c: k[4] / 100, v: k[5] || 0 })).sort((a, b) => a.t - b.t);

// Live candle builder: price ticks + cumulative-volume updates -> closed candles, aligned to 9:15.
export class CandleBuilder {
  constructor(periodMs, { graceMs = 300 } = {}) { this.p = periodMs; this.cur = null; this.last = null; this.lastVol = null; this.graceMs = graceMs; this.amended = 0; }
  price(ts, px) {
    const start = bucketStart(ts, this.p); if (start == null || !(px > 0)) return [];
    const out = [];
    if (this.cur && start > this.cur.t) out.push(this._close());
    if (!this.cur) {
      if (this.last && start < this.last.t) return out;
      if (this.last && start === this.last.t) { this._amend(px); return out; }
      this.cur = { t: start, o: px, h: px, l: px, c: px, v: 0 };
    } else if (start < this.cur.t) return out;
    const c = this.cur; if (px > c.h) c.h = px; if (px < c.l) c.l = px; c.c = px;
    return out;
  }
  volume(cum) { // cumulative day volume; the increase since the last reading is added to the forming candle
    if (cum == null) return;
    if (this.lastVol != null && cum >= this.lastVol && this.cur) this.cur.v += cum - this.lastVol;
    this.lastVol = cum;
  }
  flush(now) { return this.cur && now >= this.cur.t + this.p + this.graceMs ? [this._close()] : []; }
  forming() { return this.cur ? { ...this.cur } : null; }
  _close() { const c = this.cur; this.cur = null; this.last = c; return c; }
  _amend(px) { const c = this.last; if (px > c.h) c.h = px; if (px < c.l) c.l = px; c.c = px; this.amended++; }
}

// ------------------------------------------------------------------ the retest engine
export const DEFAULT_CFG = {
  atrLen: 14, vwLen: 9, rcVwBars: 2, rcVwFlat: 0.05, boBuf: 0.8, tbTol: 0.25, tbN: 5, tbCd: 5,
  wickMax: 0.25, bodyMin: 0.5, pinMin: 0.5, dojiMin: 0.15, minBody: 0.25, maxRng: 2.5, slBuf: 0.1,
  first: true, maxRisk: 0, maxPct: 0, rMult: 1.0, trail: true, mintick: 0.05,
  orStart: 9 * 60 + 15, or1Len: 120, or2Len: 30, avW: [15, 30, 60],
  entryFrom: 9 * 60 + 45,            // entries only from the candle that opens at 9:45
};
export const zoneNames = (c = DEFAULT_CFG) => [`BO${c.or1Len}`, `BO${c.or2Len}`, 'A-BO', `BD${c.or1Len}`, `BD${c.or2Len}`, 'A-BD'];

export class RetestStream {
  constructor(cfg = {}) { this.cfg = { ...DEFAULT_CFG, ...cfg }; this.S = this._fresh(); }
  _fresh() {
    return { n: 0, day: null, prevClose: null, trs: [], atr: null, haO: null, haC: null, win: [], vcs: [],
      prevIn1: false, prevIn2: false, or1: { hi: null, lo: null, day: null }, or2: { hi: null, lo: null, day: null },
      dd: { hi: null, lo: null, day: null }, av: { h: [null, null, null], l: [null, null, null], day: null }, avHiPrev: null, avLoPrev: null,
      bzOn: Array(6).fill(false), bzUp: Array(6).fill(false), bzL: Array(6).fill(null),
      txBar: Array(6).fill(-1), txLow: Array(6).fill(null), txLast: Array(6).fill(-1000), used: Array(6).fill(false), cur: Array(6).fill(null) };
  }
  // commit=true : a CLOSED candle (updates all state).  commit=false : a forming candle (nothing is changed) - used for the 119 s pre-check.
  step(c, commit = true) {
    const cfg = this.cfg, S = commit ? this.S : structuredClone(this.S);
    const idx = S.n, p = istParts(c.t), date = p.date, mo = p.h * 60 + p.mi, lv = c.c;
    const newDay = S.day !== null && S.day !== date;
    S.day = date;
    if (newDay) { S.bzOn.fill(false); S.bzUp.fill(false); S.txBar.fill(-1); S.used.fill(false); }

    // ATR (Wilder RMA seeded with the SMA), Heikin-Ashi close, VWMA of the HA close
    const tr = S.prevClose == null ? c.h - c.l : Math.max(c.h - c.l, Math.abs(c.h - S.prevClose), Math.abs(c.l - S.prevClose));
    if (S.atr == null) { S.trs.push(tr); if (S.trs.length >= cfg.atrLen) { S.atr = S.trs.reduce((a, b) => a + b, 0) / cfg.atrLen; S.trs = []; } }
    else S.atr = (S.atr * (cfg.atrLen - 1) + tr) / cfg.atrLen;
    const atr = S.atr == null ? 0 : S.atr;
    const haC = (c.o + c.h + c.l + c.c) / 4, haO = S.haO == null ? (c.o + c.c) / 2 : (S.haO + S.haC) / 2;
    S.haO = haO; S.haC = haC;
    S.win.push([haC, c.v]); if (S.win.length > cfg.vwLen) S.win.shift();
    let vc = null;
    if (S.win.length === cfg.vwLen) { const sv = S.win.reduce((a, w) => a + w[1], 0); if (sv > 0) vc = S.win.reduce((a, w) => a + w[0] * w[1], 0) / sv; }
    S.vcs.push(vc); if (S.vcs.length > 4) S.vcs.shift();
    const vc2 = S.vcs.length > cfg.rcVwBars ? S.vcs[S.vcs.length - 1 - cfg.rcVwBars] : null;
    const rcOk = vc != null && vc2 != null && vc - vc2 >= -atr * cfg.rcVwFlat;
    const tbVx = vc != null && c.c > vc && rcOk;

    const boK = cfg.boBuf / 100, tbZ = atr * cfg.tbTol, bzNew = Array(6).fill(false);
    let avHi = null, avLo = null;
    if (commit) {
      // opening ranges, running day high/low, average opening range (all on CLOSES: "Levels based on Close")
      const in1 = mo >= cfg.orStart && mo < cfg.orStart + cfg.or1Len, in2 = mo >= cfg.orStart && mo < cfg.orStart + cfg.or2Len;
      if (in1) { if (!S.prevIn1) { S.or1.hi = lv; S.or1.lo = lv; } else { S.or1.hi = Math.max(S.or1.hi, lv); S.or1.lo = Math.min(S.or1.lo, lv); } S.or1.day = date; }
      if (in2) { if (!S.prevIn2) { S.or2.hi = lv; S.or2.lo = lv; } else { S.or2.hi = Math.max(S.or2.hi, lv); S.or2.lo = Math.min(S.or2.lo, lv); } S.or2.day = date; }
      S.prevIn1 = in1; S.prevIn2 = in2;
      if (mo >= cfg.orStart) { if (S.dd.day !== date) { S.dd.day = date; S.dd.hi = lv; S.dd.lo = lv; } else { S.dd.hi = Math.max(S.dd.hi, lv); S.dd.lo = Math.min(S.dd.lo, lv); } }
      const avFirst = mo >= cfg.orStart && S.av.day !== date;
      if (avFirst) { S.av.day = date; S.av.h = [lv, lv, lv]; S.av.l = [lv, lv, lv]; }
      else if (S.av.day === date) for (let w = 0; w < 3; w++) if (mo >= cfg.orStart && mo < cfg.orStart + cfg.avW[w]) { S.av.h[w] = Math.max(S.av.h[w], lv); S.av.l[w] = Math.min(S.av.l[w], lv); }
      if (S.av.day === date) { avHi = (S.av.h[0] + S.av.h[1] + S.av.h[2] + (S.dd.hi ?? S.av.h[0])) / 4; avLo = (S.av.l[0] + S.av.l[1] + S.av.l[2] + (S.dd.lo ?? S.av.l[0])) / 4; }
      const avHiP = S.avHiPrev ?? avHi, avLoP = S.avLoPrev ?? avLo;
      const r1 = S.or1.day === date && mo >= cfg.orStart + cfg.or1Len, r2 = S.or2.day === date && mo >= cfg.orStart + cfg.or2Len;
      const rav = S.av.day === date && mo >= cfg.orStart + Math.max(...cfg.avW);
      const curL = [S.or1.hi, S.or2.hi, avHiP, S.or1.lo, S.or2.lo, avLoP], rdy = [r1, r2, rav, r1, r2, rav];
      S.cur = curL;
      for (let i = 0; i < 6; i++) {
        const cur = curL[i]; if (!rdy[i] || cur == null) continue;
        if (i < 3) {
          if (!S.bzOn[i] && c.c > cur * (1 + boK)) { S.bzOn[i] = true; S.bzUp[i] = true; S.bzL[i] = cur; bzNew[i] = true; }
          else if (S.bzOn[i] && c.c < S.bzL[i] - tbZ) { S.bzOn[i] = false; S.bzUp[i] = false; }
        } else if (!S.bzOn[i] && c.c < cur * (1 - boK)) { S.bzOn[i] = true; S.bzUp[i] = false; S.bzL[i] = cur; bzNew[i] = true; }
        else if (S.bzOn[i]) {
          if (!S.bzUp[i] && c.c > S.bzL[i] + tbZ) S.bzUp[i] = true;
          else if (S.bzUp[i] && c.c < S.bzL[i] - tbZ) { S.bzOn[i] = false; S.bzUp[i] = false; }
        }
      }
    }
    for (let i = 0; i < 6; i++) if (bzNew[i]) S.used[i] = false;

    // retest entries
    const rng = c.h - c.l;
    const q = rng > 0 && (c.h - c.c) <= cfg.wickMax * rng && ((c.c - c.o) >= cfg.bodyMin * rng || (Math.min(c.o, c.c) - c.l) >= cfg.pinMin * rng)
      && (c.c - c.o) >= cfg.dojiMin * rng && (c.c - c.o) >= cfg.minBody * atr && (cfg.maxRng <= 0 || rng <= cfg.maxRng * atr);
    const entOk = mo >= cfg.entryFrom, grn = c.c > c.o;
    const fires = Array(6).fill(false), sls = Array(6).fill(null), touches = Array(6).fill(false);
    for (let i = 0; i < 6; i++) {
      if (!(S.bzOn[i] && S.bzUp[i])) continue;
      const xL = S.bzL[i], xt = c.l <= xL + tbZ && c.o > xL && c.c >= xL - tbZ, xb = S.txBar[i];
      const recent = xb >= 0 && idx - xb <= cfg.tbN, xa = xt || recent;
      const xlow = xt ? (recent ? Math.min(S.txLow[i] ?? c.l, c.l) : c.l) : (S.txLow[i] ?? c.l);
      const xsl = Math.min(xlow, xL - tbZ) - atr * cfg.slBuf;
      const xq0 = (!cfg.first || !S.used[i]) && (cfg.maxRisk <= 0 || c.c - xsl <= cfg.maxRisk * atr) && (cfg.maxPct <= 0 || c.c - xsl <= c.c * cfg.maxPct / 100);
      const xf = entOk && grn && tbVx && (idx - S.txLast[i] > cfg.tbCd) && xa && c.c > xL + tbZ && q && xq0;
      fires[i] = xf; sls[i] = xsl; touches[i] = xt;
      if (commit) {
        if (xf) S.used[i] = true;
        if (xt) { if (xb < 0 || idx - xb > cfg.tbN) { S.txBar[i] = idx; S.txLow[i] = c.l; } else S.txLow[i] = Math.min(S.txLow[i] ?? c.l, c.l); }
        if (xf) S.txLast[i] = idx;
        if (xf || c.c < xL - tbZ) S.txBar[i] = -1;
      }
    }
    if (commit) { S.n++; S.prevClose = c.c; S.avHiPrev = avHi ?? S.avHiPrev; S.avLoPrev = avLo ?? S.avLoPrev; }
    const zone = fires.indexOf(true);                                   // the script takes the FIRST firing level only
    return { zone, name: zone >= 0 ? zoneNames(cfg)[zone] : null, sl: zone >= 0 ? sls[zone] : null, atr, vc, tbVx, q, fires, touches };
  }
  view() {
    const S = this.S, nm = zoneNames(this.cfg);
    return nm.map((n, i) => ({ name: n, level: S.bzOn[i] ? S.bzL[i] : S.cur[i], state: S.bzOn[i] ? (S.bzUp[i] ? 'support' : 'resistance') : 'waiting', used: S.used[i] }));
  }
  indicators() { return { atr: this.S.atr, vwma: this.S.vcs[this.S.vcs.length - 1] ?? null, bars: this.S.n }; }
}

// ------------------------------------------------------------------ paper trade book
export class Book {
  constructor(cfg = {}) {
    this.cfg = { maxPerStream: 6, targetPts: 150, lossRs: 5000, slip: 0.5, brokerage: 20, nonew: 14 * 60 + 45, squareOff: 15 * 60, mintick: 0.05, rMult: 1.0, trail: true, ...cfg };
    this.trades = []; this.nextId = 1; this.halted = null;
  }
  static from(json, cfg) { const b = new Book(cfg); Object.assign(b, { trades: json.trades || [], nextId: json.nextId || 1, halted: json.halted || null }); return b; }
  toJSON() { return { trades: this.trades, nextId: this.nextId, halted: this.halted }; }
  entries(stream) { return this.trades.filter((t) => t.stream === stream).length; }
  openTrades(stream) { return this.trades.filter((t) => t.open && (!stream || t.stream === stream)); }
  _exit(t, px, at, reason) {
    t.open = false; t.exitPx = px; t.exitAt = at; t.reason = reason;
    t.points = Math.round((px - this.cfg.slip - t.ent) * 100) / 100;
    t.rs = Math.round(t.points * t.lot * 100) / 100;
    t.net = Math.round((t.rs - this.cfg.brokerage) * 100) / 100;
  }
  // one CLOSED candle of one stream. meta = {stream, side, tf, symbol, token, lot, periodMs}; res = RetestStream.step() result.
  onClose(meta, c, res, { trade = true, ext = {} } = {}) {
    const ev = [], closeMin = minOfDay(c.t + meta.periodMs);
    if (closeMin >= this.cfg.squareOff) for (const t of this.openTrades(meta.stream)) { this._exit(t, c.c, c.t + meta.periodMs, 'EOD'); ev.push({ type: 'exit', t }); }
    for (const t of this.openTrades(meta.stream)) {
      const stp = t.step, n0 = t.n, tpNow = c.h >= t.sig + (n0 + 1) * stp;
      if (c.c < t.sl && !tpNow) { this._exit(t, c.c, c.t + meta.periodMs, n0 > 0 && this.cfg.trail ? 'TSL' : 'SL'); ev.push({ type: 'exit', t }); }
      else {
        let n1 = n0; while (n1 < 500 && c.h >= t.sig + (n1 + 1) * stp) n1++;
        if (n1 > n0) { t.n = n1; if (this.cfg.trail) { const nsl = t.sig + (n1 - 1) * stp; if (nsl > t.sl) t.sl = nsl; } ev.push({ type: 'tp', t, n: n1 }); }
      }
    }
    if (trade && res && res.zone >= 0 && !this.halted && closeMin <= this.cfg.nonew && closeMin < this.cfg.squareOff && this.entries(meta.stream) < this.cfg.maxPerStream) {
      const risk = Math.max(c.c - res.sl, this.cfg.mintick * 2);
      const t = { id: this.nextId++, stream: meta.stream, side: meta.side, tf: meta.tf, symbol: meta.symbol, token: meta.token, lot: meta.lot, zone: res.name,
        signalAt: c.t + meta.periodMs, sig: c.c, ent: Math.round((c.c + this.cfg.slip) * 100) / 100, sl: res.sl, sl0: res.sl, risk, step: risk * this.cfg.rMult, n: 0, open: true,
        last: c.c, bid: ext.bid ?? null, ask: ext.ask ?? null, mid: ext.mid ?? null };
      this.trades.push(t); ev.push({ type: 'entry', t });
    }
    this.check(ev, c.t + meta.periodMs);
    return ev;
  }
  mark(token, ltp, now, ev = []) {
    for (const t of this.trades) if (t.open && t.token === token) t.last = ltp;
    this.check(ev, now); return ev;
  }
  bookedPts() { return Math.round(this.trades.filter((t) => !t.open).reduce((a, t) => a + t.points, 0) * 100) / 100; }
  bookedRs() { return Math.round(this.trades.filter((t) => !t.open).reduce((a, t) => a + t.rs, 0) * 100) / 100; }
  openRs() { return Math.round(this.trades.filter((t) => t.open).reduce((a, t) => a + (t.last - this.cfg.slip - t.ent) * t.lot, 0) * 100) / 100; }
  netRs() { return Math.round(this.trades.filter((t) => !t.open).reduce((a, t) => a + t.net, 0) * 100) / 100; }
  closeAll(reason, now, ev = []) { for (const t of this.openTrades()) { this._exit(t, t.last ?? t.sig, now, reason); ev.push({ type: 'exit', t }); } return ev; }
  check(ev, now) {
    if (this.halted) return;
    if (this.bookedPts() >= this.cfg.targetPts) { this.closeAll('TARGET', now, ev); this.halted = 'TARGET'; ev.push({ type: 'halt', why: `booked ${this.bookedPts()} pts >= ${this.cfg.targetPts}` }); return; }
    const pnl = this.bookedRs() + this.openRs();
    if (pnl <= -this.cfg.lossRs) { this.closeAll('KILL', now, ev); this.halted = 'KILL'; ev.push({ type: 'halt', why: `loss Rs ${Math.round(pnl)} reached the limit` }); }
  }
  summary() {
    const closed = this.trades.filter((t) => !t.open);
    return { trades: this.trades.length, wins: closed.filter((t) => t.points > 0).length, losses: closed.filter((t) => t.points <= 0).length, open: this.openTrades().length,
      pts: this.bookedPts(), rs: this.bookedRs(), net: this.netRs(), halted: this.halted };
  }
}

// ------------------------------------------------------------------ Sahi scrip master (CSV) and market-data helpers
export function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur); return out;
}
export function normExp(v) {
  v = String(v || '').trim(); if (!v) return '';
  let m;
  if ((m = v.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = v.match(/^(\d{2})[-\/](\d{2})[-\/](\d{4})/))) return `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(v + (/\d{2}:\d{2}/.test(v) ? '' : ' 00:00:00') + ' +0530');
  return isNaN(d) ? v : istParts(d.getTime()).date;
}

// Sahi scrip master: https://assets.sahi.com/external/instruments.csv  (read columns by header name)
export function niftyFromSahiCsv(csv) {
  const lines = csv.split(/\r?\n/);
  const head = parseCsvLine(lines[0]).map((h) => h.trim());
  const ix = Object.fromEntries(head.map((h, i) => [h, i]));
  const opts = []; let indexId = null;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]; if (!l || !(l.includes('NIFTY') || l.includes('Nifty 50'))) continue;
    const f = parseCsvLine(l), type = (f[ix.instrument_type] || '').trim();
    if (type === 'IDX' && (f[ix.company_name] || '').trim() === 'Nifty 50') { indexId = Number(f[ix.id]); continue; }
    const ot = (f[ix.option_type] || '').trim();
    if (type !== 'OPTIDX' || (f[ix.underlying_symbol] || '').trim() !== 'NIFTY' || (ot !== 'CE' && ot !== 'PE')) continue;
    opts.push({ id: Number(f[ix.id]), symbol: (f[ix.symbol] || '').trim(), expiry: normExp(f[ix.expiry_date]), strike: Math.round(parseFloat(f[ix.strike_price])),
      type: ot, lot: parseInt(f[ix.lot_size], 10) || 65, tick: parseFloat(f[ix.tick_size]) || 0.05 });
  }
  return { indexId, opts };
}

// one entry of GET /v1/marketdata/quotes (prices in paise) -> rupees
export function extractSahiQuote(q) {
  if (!q || typeof q !== 'object') return {};
  const rs = (v) => (v == null || Number.isNaN(Number(v)) ? null : Number(v) / 100);
  const ltp = rs(q.last_trade_price);
  const bid = q.best_buys && q.best_buys[0] ? rs(q.best_buys[0].price) : null;
  const ask = q.best_sells && q.best_sells[0] ? rs(q.best_sells[0].price) : null;
  const mid = bid > 0 && ask > 0 ? Number((Math.round(((bid + ask) / 2) / 0.05) * 0.05).toFixed(2)) : null;
  return { ltp, bid, ask, mid, vol: q.volume_today == null ? null : Number(q.volume_today) };
}
