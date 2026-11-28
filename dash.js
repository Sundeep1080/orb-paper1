// dash.js - turns the engine snapshot into one mobile-friendly HTML page made of tables.
import { istLabel, istClock } from './lib.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = (x, d = 2) => (x == null || Number.isNaN(x) ? '–' : Number(x).toFixed(d));
const rs = (x) => (x == null ? '–' : (x < 0 ? '-' : '') + '₹' + Math.abs(Math.round(x)).toLocaleString('en-IN'));
const sgn = (x) => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');
const table = (head, rows, empty = 'nothing yet') =>
  `<div class="w"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>` +
  (rows.length ? rows.map((r) => `<tr>${r.map((c) => (c && typeof c === 'object' ? `<td class="${c.c || ''}">${esc(c.v)}</td>` : `<td>${esc(c)}</td>`)).join('')}</tr>`).join('')
    : `<tr><td colspan="${head.length}" class="mu">${esc(empty)}</td></tr>`) + '</tbody></table></div>';
const kv = (rows) => table(['', ''], rows.map(([a, b]) => [a, b]));

export function renderDashboard(s, refreshSec = 10) {
  const t = s.totals, p = s.pick;
  const status = [
    ['Mode', `PAPER (no real orders) · slippage ${s.cfg.slip} pt/side · charges ₹${s.cfg.brokerage}/trade`],
    ['Time (IST)', s.now],
    ['Bot', { v: s.halted ? `STOPPED: ${s.halted}` : s.state, c: s.halted ? 'neg' : 'pos' }],
    ['Feed', `${s.feed.text}`],
    ['Booked points', { v: `${num(t.pts)} / ${s.cfg.targetPts} target`, c: sgn(t.pts) }],
    ['Booked ₹ (gross)', { v: rs(t.rs), c: sgn(t.rs) }],
    ['Open ₹ (running)', { v: rs(t.openRs), c: sgn(t.openRs) }],
    ['Net after charges (booked)', { v: rs(t.net), c: sgn(t.net) }],
    ['Kill switch', `at -${rs(s.cfg.lossRs)} (booked + open)`],
  ];
  const setup = p ? [[
    p.prevDate, num(p.prevHigh), num(p.prevLow), p.peStrike, p.ceStrike, p.expiry, p.immediate, p.pe.symbol, p.ce.symbol, p.ce.lot,
  ]] : [];
  const streams = s.streams.map((x) => [x.key, `${x.entries} / ${s.cfg.maxPerStream}`, x.open, { v: num(x.pts), c: sgn(x.pts) }, num(x.atr, 3), num(x.vwma), x.bars, x.lastBar || '–']);
  const zones = [];
  for (const x of s.streams) for (const z of x.zones) zones.push([x.key, z.name, num(z.level), { v: z.state, c: z.state === 'support' ? 'pos' : z.state === 'resistance' ? 'neg' : 'mu' }, z.used ? 'used' : '']);
  const tr = (x) => [x.id, x.stream, x.zone, istClock(x.signalAt), num(x.ent), `${num(x.sl)} (was ${num(x.sl0)})`, num(x.risk), x.n,
    x.open ? { v: 'OPEN', c: 'pos' } : x.reason, x.open ? '' : istClock(x.exitAt), x.open ? num(x.last) : num(x.exitPx),
    { v: x.open ? num((x.last - s.cfg.slip) - x.ent) : num(x.points), c: sgn(x.open ? x.last - x.ent : x.points) }, x.open ? '' : { v: rs(x.rs), c: sgn(x.rs) },
    x.open ? '' : { v: rs(x.net), c: sgn(x.net) }, x.mid == null ? '–' : `${num(x.bid)} / ${num(x.ask)} (mid ${num(x.mid)})`];
  const tradeHead = ['#', 'Stream', 'Level', 'Signal', 'Entry', 'SL', '1R', 'TPs', 'Status', 'Exit', 'Px', 'Points', '₹ gross', '₹ net', 'Bid / Ask at signal'];
  const open = s.trades.filter((x) => x.open).map(tr), all = s.trades.slice().reverse().map(tr);
  const pre = s.pre.slice().reverse().slice(0, 30).map((r) => [istClock(r.at), r.stream, r.pre || '–', r.final || '–', { v: r.agree ? 'same' : 'DIFFERENT', c: r.agree ? 'pos' : 'neg' }]);
  const preAgree = s.pre.length ? Math.round(100 * s.pre.filter((r) => r.agree).length / s.pre.length) : null;
  const audit = s.audit.slice().reverse().slice(0, 20).map((r) => [istClock(r.at), r.stream, r.src, r.diff]);
  const hist = s.history.map((d) => [d.date, d.trades, d.wins, d.losses, { v: num(d.pts), c: sgn(d.pts) }, { v: rs(d.rs), c: sgn(d.rs) }, { v: rs(d.net), c: sgn(d.net) }, d.halted || '']);
  const hsum = s.history.reduce((a, d) => ({ n: a.n + d.trades, pts: a.pts + d.pts, rs: a.rs + d.rs, net: a.net + d.net }), { n: 0, pts: 0, rs: 0, net: 0 });
  if (s.history.length) hist.push([{ v: 'TOTAL', c: 'b' }, hsum.n, '', '', { v: num(hsum.pts), c: sgn(hsum.pts) }, { v: rs(hsum.rs), c: sgn(hsum.rs) }, { v: rs(hsum.net), c: sgn(hsum.net) }, '']);
  const logs = s.logs.slice().reverse().slice(0, 40).map((l) => [l.at.slice(11), l.type, JSON.stringify(Object.fromEntries(Object.entries(l).filter(([k]) => k !== 'at' && k !== 'type'))).slice(0, 220)]);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="${refreshSec}">
<title>ORB Retest paper</title><style>
:root{--bg:#fff;--fg:#1a1a1a;--mu:#777;--line:#ddd;--pos:#0a7f3f;--neg:#c62828;--hd:#f2f2f2}
@media(prefers-color-scheme:dark){:root{--bg:#121212;--fg:#e8e8e8;--mu:#999;--line:#333;--pos:#4cd07d;--neg:#ff6b6b;--hd:#1e1e1e}}
body{margin:0;padding:10px;background:var(--bg);color:var(--fg);font:14px system-ui,sans-serif}h1{font-size:18px;margin:4px 0}h2{font-size:15px;margin:18px 0 6px}
.w{overflow-x:auto;border:1px solid var(--line);border-radius:6px}table{border-collapse:collapse;width:100%}th,td{padding:5px 8px;border-bottom:1px solid var(--line);white-space:nowrap;text-align:left}
th{background:var(--hd);font-weight:600}.pos{color:var(--pos);font-weight:600}.neg{color:var(--neg);font-weight:600}.mu{color:var(--mu)}.b{font-weight:700}</style></head><body>
<h1>ORB Retest – paper trading</h1>
<h2>Status</h2>${kv(status)}
<h2>Today's setup (strikes from the previous day's Nifty levels)</h2>${table(['Prev day', 'Nifty high', 'Nifty low', 'PE strike (high)', 'CE strike (low)', 'Expiry traded', 'Current expiry', 'PE contract', 'CE contract', 'Lot'], setup, 'not picked yet')}
<h2>Streams (6 entries per day each)</h2>${table(['Stream', 'Entries', 'Open', 'Booked pts', 'ATR', 'VWMA', 'Candles', 'Last candle'], streams)}
<h2>Open trades</h2>${table(tradeHead, open, 'no open trades')}
<h2>All trades today</h2>${table(tradeHead, all, 'no trades yet')}
<h2>Levels the retest watches</h2>${table(['Stream', 'Level', 'Value', 'State', ''], zones)}
<h2>Day by day (paper week)</h2>${table(['Date', 'Trades', 'Wins', 'Losses', 'Points', '₹ gross', '₹ net', 'Stopped'], hist, 'no finished days yet')}
<h2>Pre-close check at T-1 s ${preAgree == null ? '' : `(agrees with the final close ${preAgree}% of the time)`}</h2>${table(['Time', 'Stream', 'At T-1 s', 'At close', 'Result'], pre, 'only logged when a level fires')}
<h2>Candle audit (live-built vs official INDstocks candle)</h2>${table(['Time', 'Stream', 'Used', 'Difference'], audit, 'nothing yet')}
<h2>Log</h2>${table(['Time', 'Event', 'Details'], logs)}
<p class="mu">Refreshes every ${refreshSec}s · generated ${esc(s.now)}</p></body></html>`;
}
