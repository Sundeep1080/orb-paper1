// ORB Retest - PAPER TRADING on Cloudflare (Worker + one Durable Object). No real orders are ever sent.
// Data: Sahi market-data API. Dashboard: /dashboard?k=<ADMIN_KEY>
import { DurableObject } from 'cloudflare:workers';
import {
  istParts, istMs, istLabel, istClock, minOfDay, sessionBounds, pickTargetExpiry, roundStrike, niftyFromSahiCsv, fromSahiCandles, aggregate,
  CandleBuilder, RetestStream, Book, DEFAULT_CFG, extractSahiQuote,
} from './lib.js';
import { renderDashboard } from './dash.js';

const SCRIP_URL = 'https://assets.sahi.com/external/instruments.csv';
const TFS = { '2m': { ms: 120000 }, '5m': { ms: 300000 } };
const KEYS = ['CE-2m', 'PE-2m', 'CE-5m', 'PE-5m'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (x) => Math.round(x * 100) / 100;
const errText = (e) => String((e && e.message) || e);

export default {
  async fetch(req, env) { return env.ENGINE.get(env.ENGINE.idFromName('main')).fetch(req); },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.ENGINE.get(env.ENGINE.idFromName('main')).fetch('https://engine/start', { headers: { 'x-cron': env.ADMIN_KEY || '' } }));
  },
};

export class TradeEngine extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env; this.tok = null; this.tokExp = 0; this.lastMint = 0; this.date = null; this.pick = null; this.indexId = null; this.manual = null;
    this.book = new Book(this.bookCfg()); this.engines = {}; this.builders = {}; this.lastT = {}; this.doneT = {};
    this.quotes = {}; this.preRes = {}; this.preSeen = {}; this.pre = []; this.audit = []; this.history = []; this.logs = [];
    this.nextAt = {}; this.polling = false; this.processing = {}; this.timers = null; this.finished = false;
    this.pollOkAt = 0; this.pollErr = 0; this.mintErr = ''; this.setupBusy = false; this.lastErr = { msg: '', at: 0 };
    ctx.blockConcurrencyWhile(async () => {
      const s = await ctx.storage.get(['date', 'pick', 'book', 'history', 'logs', 'tok', 'tokExp', 'pre', 'audit', 'manual']);
      this.date = s.get('date') || null; this.pick = s.get('pick') || null; this.history = s.get('history') || []; this.logs = s.get('logs') || [];
      this.tok = s.get('tok') || null; this.tokExp = s.get('tokExp') || 0; this.pre = s.get('pre') || []; this.audit = s.get('audit') || []; this.manual = s.get('manual') || null;
      if (s.get('book')) this.book = Book.from(s.get('book'), this.bookCfg());
    });
  }

  bookCfg() {
    const e = this.env || {}, num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
    return { maxPerStream: 6, targetPts: num(e.TARGET_POINTS, 150), lossRs: num(e.LOSS_LIMIT, 5000), slip: num(e.PAPER_SLIP, 0.5), brokerage: num(e.BROKERAGE, 20) };
  }
  hasCreds() { const e = this.env; return !!(e.SAHI_KEY_ID && e.SAHI_SECRET && e.SAHI_AUTH_BASE && e.SAHI_API_BASE); }
  holidays() { return new Set(String(this.env.HOLIDAYS || '').split(',').map((s) => s.trim()).filter(Boolean)); }
  inSession(now) { const p = istParts(now), m = p.h * 60 + p.mi; return p.dow >= 1 && p.dow <= 5 && m >= 9 * 60 + 14 && m <= 15 * 60 + 31; }
  authed(req) {
    const key = this.env.ADMIN_KEY; if (!key) return false;
    return req.headers.get('x-cron') === key || req.headers.get('x-admin-key') === key || new URL(req.url).searchParams.get('k') === key;
  }
  log(type, data = {}) {
    this.logs.push({ at: istLabel(Date.now()), type, ...data }); if (this.logs.length > 300) this.logs = this.logs.slice(-300);
    this.ctx.storage.put('logs', this.logs).catch(() => {});
  }
  logOnce(type, msg) { const now = Date.now(); if (this.lastErr.msg !== msg || now - this.lastErr.at > 300000) { this.lastErr = { msg, at: now }; this.log(type, { msg }); } }
  async save() { await this.ctx.storage.put({ book: this.book.toJSON(), pre: this.pre.slice(-300), audit: this.audit.slice(-100), date: this.date }); }
  meta(key) {
    const [side, tf] = key.split('-'), row = side === 'CE' ? this.pick.ce : this.pick.pe;
    return { stream: key, side, tf, symbol: row.symbol, token: row.id, lot: row.lot, periodMs: TFS[tf].ms };
  }

  async ensureToken(force = false) {
    const now = Date.now();
    if (!force && this.tok && this.tokExp > now + 60000) return this.tok;
    if (!this.hasCreds()) throw new Error('set SAHI_AUTH_BASE, SAHI_API_BASE, SAHI_KEY_ID and SAHI_SECRET in Cloudflare');
    if (now - this.lastMint < 60000) throw new Error('waiting before the next token request (limit: 1 a minute)');
    this.lastMint = now;
    const r = await fetch(this.env.SAHI_AUTH_BASE.trim().replace(/\/$/, '') + '/api/v1/apikeys/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept': 'application/json', 'user-agent': 'Mozilla/5.0' },
      body: JSON.stringify({ key_id: this.env.SAHI_KEY_ID.trim(), secret: this.env.SAHI_SECRET.trim(), scopes: ['marketdata.read'] }),
    });
    const raw = await r.text();
    let j = {}; try { j = JSON.parse(raw); } catch {}
    if (!r.ok) {
      const detail = `${j.code || ''} ${j.message || j.error || j.detail || ''}`.trim() || raw.slice(0, 200).replace(/\s+/g, ' ');
      this.mintErr = `token request ${r.status}: ${detail || '(empty reply)'}`;
      throw new Error(this.mintErr);
    }
    this.mintErr = '';
    this.tok = j.access_token; this.tokExp = Date.parse(j.expires_at) || now + (j.expires_in || 3600) * 1000;
    await this.ctx.storage.put({ tok: this.tok, tokExp: this.tokExp }); this.log('token', { ok: true, until: istLabel(this.tokExp) });
    return this.tok;
  }

  async api(path, params, kind) {
    const gap = kind === 'quotes' ? 1050 : 520, now = Date.now(), at = Math.max(now, this.nextAt[kind] || 0);
    this.nextAt[kind] = at + gap; if (at > now) await sleep(at - now);
    const base = (this.env.SAHI_API_BASE || '').trim().replace(/\/$/, ''); if (!base) throw new Error('SAHI_API_BASE is not set');
    const u = new URL(base + path); for (const [k, v] of Array.isArray(params) ? params : Object.entries(params || {})) u.searchParams.append(k, String(v));
    const call = async (force) => fetch(u, { headers: { Authorization: 'Bearer ' + (await this.ensureToken(force)), 'user-agent': 'Mozilla/5.0' } });
    let r = await call(false);
    if (r.status === 401) { this.tok = null; r = await call(true); }
    if (r.status === 429) { await sleep(Math.min(5, Number(r.headers.get('retry-after') || 1)) * 1000); throw new Error('rate limited by Sahi'); }
    if (!r.ok) throw new Error(`${r.status} ${path}: ${(await r.text()).slice(0, 160)}`);
    return r.json();
  }
  async getCandles(id, size, from, to) { const d = await this.api('/v1/marketdata/candles', { instrument_id: id, size, from, to }, 'candles'); return fromSahiCandles(d && d.candles); }

  async fetch(req) {
    const u = new URL(req.url);
    if (!this.authed(req)) return new Response('forbidden', { status: 403 });
    const k = encodeURIComponent(u.searchParams.get('k') || '');
    try {
      if (u.pathname === '/dashboard') return new Response(renderDashboard(this.snapshot()), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (u.pathname === '/api') return json(this.snapshot());
      if (u.pathname === '/log') return json(this.logs.slice(-150));
      if (u.pathname === '/start') { await this.startDay(); return json({ ok: true, date: this.date, pick: !!this.pick }); }
      if (u.pathname === '/mint') { await this.ensureToken(true); return json({ ok: true, until: istLabel(this.tokExp) }); }
      if (u.pathname === '/save-token' && req.method === 'POST') {
        const b = await req.json();
        if (!b.access_token) return json({ error: 'missing access_token' }, 400);
        this.tok = String(b.access_token).trim();
        this.tokExp = Date.parse(b.expires_at) || Date.now() + (Number(b.expires_in) || 43200) * 1000;
        this.mintErr = '';
        await this.ctx.storage.put({ tok: this.tok, tokExp: this.tokExp });
        this.log('token', { ok: true, src: 'browser', until: istLabel(this.tokExp) });
        return json({ ok: true, until: istLabel(this.tokExp) });
      }
      if (u.pathname === '/setup') { if (u.searchParams.get('redo')) { this.pick = null; this.engines = {}; await this.ctx.storage.delete('pick'); } await this.startDay(); return json({ pick: this.pick }); }
      if (u.pathname === '/levels') {
        const f = req.method === 'POST' ? await req.formData() : u.searchParams, high = Number(f.get('high')), low = Number(f.get('low'));
        if (!(high > low && low > 0)) return new Response('need high > low', { status: 400 });
        this.manual = { date: istParts(Date.now()).date, high, low, prevDate: 'manual' }; await this.ctx.storage.put('manual', this.manual); this.log('levels', this.manual);
        return new Response(`<meta http-equiv="refresh" content="1;url=/admin?k=${k}">saved`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (u.pathname === '/reset-today' && u.searchParams.get('confirm') === '1') {
        this.book = new Book(this.bookCfg()); this.pre = []; this.audit = []; await this.save(); this.log('reset', { note: "today's paper book cleared" }); return json({ ok: true });
      }
      if (u.pathname === '/admin') {
        const authUrl = (this.env.SAHI_AUTH_BASE || 'https://apis.sahi.com').trim().replace(/\/$/, '') + '/api/v1/apikeys/token';
        const keyId = (this.env.SAHI_KEY_ID || '').trim();
        const secret = (this.env.SAHI_SECRET || '').trim();
        return new Response(`<!doctype html><meta charset="utf-8"><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:14px;max-width:520px">
<h3>Sahi connection</h3><p>Credentials set: <b>${this.hasCreds() ? 'yes' : 'NO - add the 4 Sahi settings in Cloudflare'}</b><br>Token: <b>${this.tok && this.tokExp > Date.now() ? 'valid until ' + istLabel(this.tokExp) : 'none yet'}</b>${this.mintErr ? '<br>Last login problem: <b>' + this.mintErr.replace(/[<>&]/g, '') + '</b>' : ''}</p>
<p><button id="bmint" style="padding:10px 14px;font-weight:600;cursor:pointer">1-Tap Mint Token via My Phone/Browser IP</button> · <a href="/mint?k=${k}">cloud mint</a></p>
<div id="mstat" style="margin:8px 0;font-weight:600"></div>
<details style="margin:10px 0"><summary>Or paste access_token manually</summary>
<div style="margin-top:6px"><input id="ptok" placeholder="paste access_token here" style="padding:8px;width:70%"> <button id="psave" style="padding:8px 12px">Save Token</button></div></details>
<h3>Previous day Nifty levels (only if the automatic read fails)</h3><form method=post action="/levels?k=${k}"><input name=high placeholder="high" style="padding:8px"> <input name=low placeholder="low" style="padding:8px"> <button style="padding:8px 14px">Save</button></form>
<p><a href="/dashboard?k=${k}">DASHBOARD</a> · <a href="/setup?k=${k}">run setup</a> · <a href="/setup?k=${k}&redo=1">redo setup</a> · <a href="/log?k=${k}">log</a> · <a href="/api?k=${k}">json</a></p>
<script>
const st = document.getElementById('mstat');
async function saveTok(data) {
  const r = await fetch('/save-token?k=${k}', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(data) });
  const j = await r.json();
  if (j.ok) { st.style.color = 'green'; st.textContent = 'Token saved! Valid until ' + j.until + '. Reloading...'; setTimeout(() => location.reload(), 1200); }
  else { st.style.color = 'red'; st.textContent = 'Save failed: ' + (j.error || r.status); }
}
document.getElementById('bmint').onclick = async () => {
  st.style.color = '#333'; st.textContent = 'Contacting Sahi from your browser IP...';
  try {
    const r = await fetch(${JSON.stringify(authUrl)}, {
      method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ key_id: ${JSON.stringify(keyId)}, secret: ${JSON.stringify(secret)}, scopes: ['marketdata.read'] })
    });
    const j = await r.json();
    if (!r.ok || !j.access_token) { st.style.color = 'red'; st.textContent = 'Sahi error ' + r.status + ': ' + JSON.stringify(j); return; }
    await saveTok(j);
  } catch (e) { st.style.color = 'red'; st.textContent = 'Browser blocked or network error: ' + e.message; }
};
document.getElementById('psave').onclick = () => saveTok({ access_token: document.getElementById('ptok').value });
</script>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
    } catch (e) { this.log('error', { where: u.pathname, msg: errText(e) }); return json({ error: errText(e) }, 500); }
    return new Response('not found', { status: 404 });
  }

  snapshot() {
    const now = Date.now(), b = this.book, keys = this.pick ? KEYS : [];
    const streams = keys.map((key) => {
      const eng = this.engines[key], ind = eng ? eng.indicators() : {};
      return { key, entries: b.entries(key), open: b.openTrades(key).length, pts: r2(b.trades.filter((t) => t.stream === key && !t.open).reduce((a, t) => a + t.points, 0)),
        atr: ind.atr, vwma: ind.vwma, bars: ind.bars, lastBar: this.lastT[key] ? istClock(this.lastT[key]) : null, zones: eng ? eng.view() : [] };
    });
    const age = this.pollOkAt ? Math.round((now - this.pollOkAt) / 1000) : null;
    const state = !this.hasCreds() ? 'set the Sahi settings in Cloudflare' : !(this.tok && this.tokExp > now) ? 'waiting for a Sahi token (approve the key in the Sahi dashboard)'
      : !this.pick ? 'waiting for setup' : this.inSession(now) ? 'running' : 'idle (market closed)';
    return { now: istLabel(now), date: this.date, state, halted: b.halted, cfg: { ...b.cfg }, pick: this.pick, totals: { ...b.summary(), openRs: b.openRs() }, streams, trades: b.trades,
      pre: this.pre, audit: this.audit, history: this.history, logs: this.logs,
      feed: { text: `quotes ${age == null ? 'none yet' : age + 's ago'} · errors in a row: ${this.pollErr}${this.lastErr.msg ? ' · last problem: ' + this.lastErr.msg.slice(0, 120) : ''}` } };
  }

  async startDay() {
    const now = Date.now(), date = istParts(now).date;
    if (this.date !== date) {
      if (this.date && this.book.trades.length) await this.finishDay();
      this.date = date; this.pick = null; this.book = new Book(this.bookCfg()); this.engines = {}; this.builders = {}; this.lastT = {}; this.doneT = {};
      this.pre = []; this.audit = []; this.finished = false; this.quotes = {}; await this.ctx.storage.delete('pick'); await this.save(); this.log('day', { date });
    }
    this.ensureTimers();
    if (!this.pick && this.hasCreds()) { try { await this.setup(); } catch (e) { this.logOnce('setup-failed', errText(e)); } }
    await this.schedule();
  }
  async finishDay() {
    const s = this.book.summary(); this.history = this.history.filter((h) => h.date !== this.date).concat([{ date: this.date, ...s }]).slice(-30);
    await this.ctx.storage.put('history', this.history); this.log('day-finished', { date: this.date, ...s });
  }
  ensureTimers() {
    if (this.timers) return;
    this.timers = [setInterval(() => this.tick().catch(() => {}), 250), setInterval(() => this.poll().catch(() => {}), 1000)];
  }
  async schedule() {
    const now = Date.now(), close = sessionBounds(this.date || istParts(now).date).close;
    if (now > close + 10 * 60000) { if (!this.finished && this.date) { this.finished = true; await this.finishDay(); } return; }
    await this.ctx.storage.setAlarm(now + 15000);
  }
  async alarm() {
    const now = Date.now();
    try {
      if (istParts(now).date === this.date) {
        this.ensureTimers();
        const p = istParts(now), m = p.h * 60 + p.mi;
        if (!this.pick && this.hasCreds() && p.dow >= 1 && p.dow <= 5 && m >= 8 * 60 + 55 && m < 15 * 60) await this.setup();
        else if (this.pick && Object.keys(this.engines).length === 0) await this.warmup(now);
      }
    } catch (e) { this.logOnce('error', 'alarm: ' + errText(e)); }
    await this.schedule();
  }

  async prevDayLevels(date, indexId) {
    if (this.manual && this.manual.date === date) return this.manual;
    const now = Date.now(), cs = (await this.getCandles(indexId, '1d', now - 14 * 86400000, now)).filter((c) => istParts(c.t).date < date), prev = cs[cs.length - 1];
    if (!prev) throw new Error('no previous-day candle for the Nifty index - enter the levels on /admin');
    return { date: istParts(prev.t).date, high: prev.h, low: prev.l };
  }
  async setup() {
    if (this.setupBusy || this.pick) return; this.setupBusy = true;
    try {
      const now = Date.now(), date = istParts(now).date;
      const csv = await (await fetch(this.env.SAHI_SCRIP_URL || SCRIP_URL)).text();
      const { indexId, opts } = niftyFromSahiCsv(csv); this.indexId = indexId || Number(this.env.SAHI_INDEX_ID) || 10854;
      const lv = await this.prevDayLevels(date, this.indexId);
      const ex = pickTargetExpiry({ today: date, expiries: opts.map((o) => o.expiry), holidays: this.holidays() });
      if (!ex) throw new Error('target expiry not found in the instrument list');
      const peStrike = roundStrike(lv.high), ceStrike = roundStrike(lv.low);
      const pe = opts.find((o) => o.expiry === ex.target && o.strike === peStrike && o.type === 'PE');
      const ce = opts.find((o) => o.expiry === ex.target && o.strike === ceStrike && o.type === 'CE');
      if (!pe || !ce) throw new Error(`contracts not found: PE ${peStrike} / CE ${ceStrike} on ${ex.target}`);
      this.pick = { date, prevDate: lv.prevDate || lv.date, prevHigh: lv.high, prevLow: lv.low, peStrike, ceStrike, expiry: ex.target, immediate: ex.immediate, shiftDay: ex.shiftDay,
        pe: { id: pe.id, symbol: pe.symbol, lot: pe.lot }, ce: { id: ce.id, symbol: ce.symbol, lot: ce.lot } };
      await this.ctx.storage.put('pick', this.pick); this.log('pick', this.pick);
      await this.warmup(now);
    } finally { this.setupBusy = false; }
  }
  async warmup(now) {
    const from = now - 6 * 86400000, hist = {};
    for (const side of ['CE', 'PE']) {
      const row = side === 'CE' ? this.pick.ce : this.pick.pe;
      hist[side] = { '2m': aggregate(await this.getCandles(row.id, '1m', from, now), TFS['2m'].ms, now), '5m': (await this.getCandles(row.id, '5m', from, now)).filter((c) => c.t + TFS['5m'].ms <= now) };
    }
    for (const tf of Object.keys(TFS)) {
      for (const side of ['CE', 'PE']) {
        const key = `${side}-${tf}`, list = hist[side][tf];
        const eng = new RetestStream(DEFAULT_CFG); for (const c of list) eng.step(c, true);
        this.engines[key] = eng; this.builders[key] = new CandleBuilder(TFS[tf].ms); this.lastT[key] = list.length ? list[list.length - 1].t : null;
        this.log('warmup', { stream: key, candles: list.length, last: list.length ? istLabel(list[list.length - 1].t) : null });
      }
      this.doneT[tf] = Math.max(...['CE', 'PE'].map((s) => this.lastT[`${s}-${tf}`] || 0));
    }
  }

  async poll() {
    if (this.polling || !this.pick) return; const now = Date.now(); if (!this.inSession(now)) return;
    this.polling = true;
    try {
      const d = await this.api('/v1/marketdata/quotes', [['i', this.pick.ce.id], ['i', this.pick.pe.id]], 'quotes'), ev = [];
      for (const row of [this.pick.ce, this.pick.pe]) {
        const x = extractSahiQuote(d && d.data && d.data[String(row.id)]); if (!(x.ltp > 0)) continue;
        this.quotes[row.id] = { ...x, at: now };
        for (const key of KEYS) if (this.meta(key).token === row.id && this.builders[key]) { this.builders[key].price(now, x.ltp); this.builders[key].volume(x.vol); }
        this.book.mark(row.id, x.ltp, now, ev);
      }
      this.pollOkAt = now; this.pollErr = 0;
      if (ev.length) { this.report(ev); await this.save(); }
    } catch (e) { if (++this.pollErr % 20 === 1) this.logOnce('poll-error', errText(e)); }
    finally { this.polling = false; }
  }
  async tick() {
    const now = Date.now(); if (!this.pick || !this.inSession(now) || !Object.keys(this.engines).length) return;
    const { open, close } = sessionBounds(this.date);
    for (const [tf, def] of Object.entries(TFS)) {
      const p = def.ms, cur = open + Math.floor((now - open) / p) * p, prev = cur - p;
      if (now >= cur + p - 1000 && now < cur + p) for (const side of ['CE', 'PE']) {
        const key = `${side}-${tf}`, tag = key + cur; if (this.preSeen[tag]) continue; this.preSeen[tag] = 1;
        const f = this.builders[key] && this.builders[key].forming();
        if (f && f.t === cur) { const r = this.engines[key].step(f, false); this.preRes[key] = { t: cur, zone: r.zone, name: r.name }; }
      }
      if (prev >= open && now >= cur + 300 && this.doneT[tf] !== undefined && prev > this.doneT[tf] && !this.processing[tf] && prev + p <= close) {
        this.processing[tf] = true;
        this.processClose(tf, prev).catch((e) => this.logOnce('error', 'close ' + tf + ': ' + errText(e))).finally(() => { this.processing[tf] = false; });
      }
    }
    if (minOfDay(now) >= 15 * 60 && istParts(now).s >= 5 && this.book.openTrades().length) { const ev = this.book.closeAll('EOD', now); this.report(ev); await this.save(); }
  }
  async officialCandles(tf, t) {
    const p = TFS[tf].ms, out = {};
    for (const side of ['CE', 'PE']) {
      const row = side === 'CE' ? this.pick.ce : this.pick.pe;
      if (tf === '5m') out[side] = (await this.getCandles(row.id, '5m', t, t + p - 1)).find((c) => c.t === t) || null;
      else { const m = await this.getCandles(row.id, '1m', t, t + p - 1); out[side] = m.length >= p / 60000 ? aggregate(m, p, Infinity).find((c) => c.t === t) || null : null; }
    }
    return out;
  }
  async processClose(tf, t) {
    const def = TFS[tf], open = sessionBounds(this.date).open;
    for (let ct = Math.max(this.doneT[tf] + def.ms, open); ct <= t; ct += def.ms) await this.processOne(tf, ct, ct === t);
  }
  async processOne(tf, t, fresh) {
    const def = TFS[tf]; let off = null;
    for (let a = 0; a < 8; a++) { try { off = await this.officialCandles(tf, t); } catch (e) { off = null; } if (off && off.CE && off.PE) break; await sleep(400); }
    const delay = Date.now() - (t + def.ms);
    for (const side of ['CE', 'PE']) {
      const key = `${side}-${tf}`, live = this.builders[key] && this.builders[key].last && this.builders[key].last.t === t ? this.builders[key].last : null;
      let c = off && off[side], src = 'official';
      if (!c) { if (live) { c = live; src = 'live (official not ready)'; } else { this.log('missed-candle', { stream: key, at: istClock(t) }); continue; } }
      if (live && src === 'official') {
        const df = ['o', 'h', 'l', 'c'].filter((f) => Math.abs(live[f] - c[f]) > 0.051).map((f) => `${f} ${r2(live[f] - c[f])}`);
        if (c.v > 0 && live.v > 0 && Math.abs(live.v - c.v) / c.v > 0.1) df.push(`v ${Math.round(live.v - c.v)}`);
        this.audit.push({ at: Date.now(), stream: key, src: `official (+${Math.round(delay / 100) / 10}s)`, diff: df.length ? df.join(', ') : 'matches' });
      }
      const res = this.engines[key].step(c, true); this.lastT[key] = t;
      const pr = this.preRes[key];
      if (pr && pr.t === t && (pr.zone >= 0 || res.zone >= 0)) this.pre.push({ at: Date.now(), stream: key, pre: pr.name, final: res.name, agree: pr.zone === res.zone });
      const q = this.quotes[this.meta(key).token] || {}, trade = fresh && delay < 20000;
      if (res.zone >= 0 && !trade) this.log('missed-signal', { stream: key, level: res.name, at: istClock(t), note: 'signal found too late to take' });
      this.report(this.book.onClose(this.meta(key), c, res, { trade, ext: { bid: q.bid, ask: q.ask, mid: q.mid } }));
    }
    this.doneT[tf] = t; await this.save();
  }
  report(ev) {
    for (const e of ev) {
      if (e.type === 'entry') this.log('ENTRY', { id: e.t.id, stream: e.t.stream, level: e.t.zone, signal: e.t.sig, sl: r2(e.t.sl), r: r2(e.t.risk) });
      else if (e.type === 'exit') this.log('EXIT', { id: e.t.id, stream: e.t.stream, why: e.t.reason, pts: e.t.points });
      else if (e.type === 'tp') this.log('TP', { id: e.t.id, stream: e.t.stream, n: e.n, sl: r2(e.t.sl) });
      else if (e.type === 'halt') this.log('HALT', { why: e.why });
    }
  }
};

const json = (obj, status = 200) => new Response(JSON.stringify(obj, null, 2), { status, headers: { 'content-type': 'application/json' } });
