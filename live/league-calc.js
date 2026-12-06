// League standings (multi-phone only). Pure functions: the league page and the Node tests share this file.
// Each week is a normal session. A player's week stat is PD % = points won / points played. Ties: PD per game, then win %.
// Points view (official by default): each week, place p of N attendees earns round(10*(N-p+1)/N, 1) plus 2 for attending.
// Tiers view: All K weeks (crowns the champion), then Best K-1 ... Best 1, each combining a player's best weeks by summing
// points won and points played (never averaging percentages). Players appear only in tiers they qualify for.
(function (root) {
'use strict';
const Sched = () => root.PLScheduler || (typeof require === 'function' ? require('./scheduler') : null);
const INVIS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
const WS = /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu;
// Same cleanup as player names (engine.cleanName / server clean_name), then lower case: "  Sam  K. " -> "sam k."
function nameKey(v) { return Array.from(String(v == null ? '' : v).replace(/[<>]/g, '').replace(INVIS, '').replace(WS, ' ').trim()).slice(0, 30).join('').trim().toLowerCase(); }
const PTS_TOP = 10, PTS_ATTEND = 2;
const r9 = x => Math.round(x * 1e9) / 1e9;
const round1 = x => Math.round(x * 10) / 10;
function placePoints(place, n) { return n > 0 ? round1(PTS_TOP * (n - place + 1) / n) : 0; }
// merges: [{from, to}] name keys. Follows chains (a->b->c); a loop stops where it would repeat.
function resolver(merges) {
  const m = new Map();
  (Array.isArray(merges) ? merges : []).forEach(x => { if (x && x.from && x.to && x.from !== x.to) m.set(nameKey(x.from), nameKey(x.to)); });
  return k => { const seen = new Set([k]); let c = k; while (m.has(c) && !seen.has(m.get(c))) { c = m.get(c); seen.add(c); } return c; };
}
function finish(o) {
  o.pd = o.pf - o.pa; o.pp = o.pf + o.pa;
  o.pct = o.pp ? o.pf / o.pp : 0;           // PD % (points won share)
  o.pdg = o.gm ? o.pd / o.gm : 0;           // point differential per game
  o.win = (o.w + o.l) ? o.w / (o.w + o.l) : 0;
  return o;
}
const statCmp = (a, b) => r9(b.pct) - r9(a.pct) || r9(b.pdg) - r9(a.pdg) || r9(b.win) - r9(a.win);
// Standard competition ranking ("1224") on a sort key: rank = 1 + number of rows strictly ahead.
function compRank(rows, cmp) {
  rows.forEach(x => { x.rank = 1 + rows.filter(y => cmp(y, x) < 0).length; });
  return rows;
}
// Top-3 medals by rank, like the session medals: ties share, a tie for gold means the next one is bronze.
// A lone qualifier takes gold; two or more rows that are all tied get no medals (nobody to separate).
function medals(rows, cmp) {
  rows.forEach(x => { x.medal = null; });
  if (!rows.length || (rows.length > 1 && rows.every(x => cmp(x, rows[0]) === 0))) return rows;
  rows.forEach(x => { if (x.rank <= 3) x.medal = ['gold', 'silver', 'bronze'][x.rank - 1]; });
  return rows;
}
// One week's rows, merged identities applied. A player attended if they have at least one scored game.
function weekRows(week, resolve) {
  if (!week || week.status !== 'ok' || !week.data) return [];
  const S = Sched();
  const doc = { players: week.data.players || [], rounds: week.data.rounds || [], teams: week.data.teams || [], settings: Object.assign({}, week.data.settings || {}) };
  const st = S.computeStandings(doc);
  const by = new Map();
  for (const s of st) {
    if (!(s.gm > 0 || s.w + s.l > 0)) continue;
    const own = nameKey(s.name); if (!own) continue;
    const key = resolve(own);
    const o = by.get(key) || { key, name: s.name, nameIsKey: false, w: 0, l: 0, pf: 0, pa: 0, gm: 0, gp: 0 };
    if (own === key && !o.nameIsKey) { o.name = s.name; o.nameIsKey = true; }
    o.w += s.w; o.l += s.l; o.pf += s.pf; o.pa += s.pa; o.gm += s.gm; o.gp += s.gp;
    by.set(key, o);
  }
  const rows = [...by.values()].map(finish).sort((a, b) => statCmp(a, b) || a.name.localeCompare(b.name));
  compRank(rows, statCmp);
  const n = rows.length;
  rows.forEach(x => { x.place = x.rank; x.pts = placePoints(x.place, n); x.total = round1(x.pts + PTS_ATTEND); });
  medals(rows, statCmp);
  return rows;
}
const sumRows = list => finish(list.reduce((o, x) => { o.w += x.w; o.l += x.l; o.pf += x.pf; o.pa += x.pa; o.gm += x.gm; o.gp += x.gp; return o; }, { w: 0, l: 0, pf: 0, pa: 0, gm: 0, gp: 0 }));
// league: { weeks: [{ n, sid, status, name, data }], merges }
function compute(league) {
  const resolve = resolver(league && league.merges);
  const weeks = ((league && league.weeks) || []).map((w, i) => {
    const rows = weekRows(w, resolve);
    rows.forEach(r => { r.week = i + 1; });
    return { n: i + 1, sid: w.sid, name: w.name || '', status: w.status, ended: !!w.ended, rows, played: rows.length > 0 };
  });
  const played = weeks.filter(w => w.played);
  const K = played.length;
  // every player across played weeks
  const P = new Map();
  for (const w of played) for (const r of w.rows) {
    const p = P.get(r.key) || { key: r.key, name: r.name, nameIsKey: false, weeks: {} };
    if (r.nameIsKey || !p.nameIsKey) { p.name = r.name; p.nameIsKey = r.nameIsKey; } // latest week's spelling wins
    p.weeks[w.n] = r; P.set(r.key, p);
  }
  const players = [...P.values()];
  players.forEach(p => {
    const ws = Object.values(p.weeks);
    p.attended = ws.length;
    p.weekPts = Object.fromEntries(Object.entries(p.weeks).map(([n, r]) => [n, r.total]));
    p.total = round1(ws.reduce((t, r) => t + r.total, 0));
    p.all = sumRows(ws);
    p.best = ws.slice().sort((a, b) => statCmp(a, b) || (a.week || 0) - (b.week || 0));
  });
  // Points view: most total points; ties by the combined stat over all attended weeks.
  const ptsCmp = (a, b) => r9(b.total) - r9(a.total) || statCmp(a.all, b.all);
  const points = players.slice().sort((a, b) => ptsCmp(a, b) || a.name.localeCompare(b.name)).map(p => ({ key: p.key, name: p.name, total: p.total, attended: p.attended, weekPts: p.weekPts, pct: p.all.pct, pdg: p.all.pdg, win: p.all.win, pf: p.all.pf, pa: p.all.pa }));
  const pc = (a, b) => r9(b.total) - r9(a.total) || statCmp(a, b);
  compRank(points, pc); medals(points, pc);
  // Tiers view
  const tiers = [];
  for (let t = K; t >= 1; t--) {
    const rows = players.filter(p => p.attended >= t).map(p => {
      const best = p.best.slice(0, t);
      return Object.assign(sumRows(best), { key: p.key, name: p.name, attended: p.attended, used: best.map(r => r.week).filter(Boolean) });
    });
    rows.sort((a, b) => statCmp(a, b) || a.name.localeCompare(b.name));
    compRank(rows, statCmp); medals(rows, statCmp);
    tiers.push({ t, all: t === K, label: t === K ? (K === 1 ? 'Week results' : `All ${K} weeks`) : (t === 1 ? 'Best 1 week' : `Best ${t} weeks`), rows });
  }
  return { weeks, K, players, points, tiers };
}
// Every distinct name as entered (before merges), for the merge picker: [{ key, name, weeks }]
function rawNames(league) {
  const m = new Map();
  ((league && league.weeks) || []).forEach(w => {
    if (!w || w.status !== 'ok' || !w.data) return;
    const st = Sched().computeStandings({ players: w.data.players || [], rounds: w.data.rounds || [], teams: w.data.teams || [], settings: Object.assign({}, w.data.settings || {}) });
    st.forEach(s => { if (!(s.gm > 0 || s.w + s.l > 0)) return; const k = nameKey(s.name); if (!k) return; const o = m.get(k) || { key: k, name: s.name, weeks: 0 }; o.weeks++; o.name = s.name; m.set(k, o); });
  });
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
}
const api = { rawNames, nameKey, resolver, placePoints, weekRows, compute, statCmp, PTS_TOP, PTS_ATTEND };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PLLeagueCalc = api;
})(typeof window !== 'undefined' ? window : globalThis);
