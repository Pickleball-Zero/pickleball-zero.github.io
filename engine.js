(function (root) {
'use strict';
const S = typeof module !== 'undefined' && module.exports ? require('./scheduler') : root.PLScheduler;
const rid = (n = 6) => { const a = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; const r = new Uint8Array(n + 2); (root.crypto || require('crypto').webcrypto).getRandomValues(r); for (const x of r) s += a[x % a.length]; return s; };
// Names: trim, drop controls / invisible / zero-width / bidi controls, collapse whitespace, cap length (server does the same).
const INVIS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
const WS = /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu;
function cleanName(v, max) {
  const s = String(v == null ? '' : v).replace(/[<>]/g, '').replace(INVIS, '').replace(WS, ' ').trim();
  return Array.from(s).slice(0, max || 60).join('').trim();
}
const NAME_MAX = { session: 60, player: 30 };
// Self-reported skill / DUPR level: a number 2.000-8.000 with at most 3 decimals. null/''/undefined = NR (not rated).
// Returns null for NR, a number for a valid rating, or undefined when the input is not acceptable.
function normRating(v) {
  if (v == null || v === '' || (typeof v === 'string' && /^\s*(nr)?\s*$/i.test(v))) return null;
  const t = typeof v === 'number' ? String(v) : String(v).trim();
  if (!/^\d{1,2}(\.\d{1,3})?$/.test(t) && !/^\.\d{1,3}$/.test(t)) return undefined;
  const n = Number(t);
  return isFinite(n) && n >= 2 && n <= 8 ? Math.round(n * 1000) / 1000 : undefined;
}
function newSessionObj(id, adminKey, name, demo) {
  return {
    id, adminKey, name: name || 'Pickleball Zero', demo: !!demo, created: Date.now(), version: 1,
    settings: { gameTo: 11, winBy: 2, timeCapMin: 15, autoAdvance: false, preferMixed: true, smallCourt: 'auto', medalCounts: false, scoreMode: 'final', allowPlayerScores: true, format: 'rotate', courtOrder: [], rankBy: 'wins', bestOf: 1, bestOfMedal: 1 },
    players: [], teams: [], courts: [], rounds: [], nextMode: 'regular', log: [], medalFormat: null
  };
}
function publicView(s, admin) {
  const st = S.computeStandings(s);
  // perGame = the view actually in use (organizer's pick, else automatic while games played differ); perGameAuto = no pick yet
  const pgPick = s.settings && s.settings.perGame;
  const cs = champState(s);
  const o = { ...s, champ: { on: cs.on, need: cs.need, champion: cs.champion, streak: cs.streak }, standings: st, teamStandings: S.teamStandings(s, st), perGame: S.perGameOn(s, st), perGameAuto: pgPick !== true && pgPick !== false, serverTime: Date.now() };
  if (!admin) { delete o.adminKey; o.log = s.log.slice(-30); }
  return o;
}
// ---------- round helpers
const active = s => s.players.filter(p => p.active && !p.removed);
const activeTeams = s => { const a = new Set(active(s).map(p => p.id)); return s.teams.filter(t => a.has(t.p1) && a.has(t.p2)).map(t => [t.p1, t.p2]); };
const cur = s => s.rounds.find(r => r.status === 'playing');
const upc = s => s.rounds.find(r => r.status === 'upcoming');
// Best of 1 / 3 / 5: regular rounds use settings.bestOf, medal and finale games use settings.bestOfMedal.
const clampBest = v => [1, 3, 5].includes(+v) ? +v : 1;
const seriesLen = (s, medal) => clampBest(medal ? s.settings.bestOfMedal : s.settings.bestOf);
const bestOfOf = m => m.kind === 'cutthroat' ? 1 : clampBest(m.bestOf);
const winsNeeded = bo => Math.ceil(bo / 2);
function mkRound(s, type, res) {
  return { id: rid(), n: s.rounds.filter(r => r.status !== 'upcoming').length + 1, type, status: 'upcoming', createdAt: Date.now(), startedAt: null, notes: res.notes || [],
    sitting: res.sitting || [], matches: res.matches.map(m => ({ id: rid(), court: m.court, kind: m.kind, t1: m.t1, t2: m.t2, medal: m.medal || null, bestOf: m.kind === 'cutthroat' ? 1 : seriesLen(s, type === 'medal' || !!m.medal), s1: null, s2: null, scores: null, games: null, status: 'pending', capped: false, by: null, at: null })) };
}
const FORMATS = ['rotate', 'ladder', 'swiss', 'discovery'];
// Ladder family (court positions carry between them). The Discovery ladder is doubles only.
const LADDER_FMTS = ['ladder', 'discovery'];
const DOUBLES_ONLY_FMTS = ['discovery'];
const fmtOf = s => FORMATS.includes(s.settings && s.settings.format) ? s.settings.format : 'rotate';
const resultsDriven = f => LADDER_FMTS.includes(f) || f === 'swiss';
// Courts ordered top court first (the organizer's ladder order); courts not in the saved order go to the bottom, lowest number first.
function orderedCourts(s) {
  const have = new Set(s.courts);
  const ord = ((s.settings && s.settings.courtOrder) || []).map(Number).filter((c, i, a) => have.has(c) && a.indexOf(c) === i);
  return ord.concat(s.courts.filter(c => !ord.includes(c)).sort((a, b) => a - b));
}
// Signature of a round's results; a results-driven "up next" round is only valid for the results it was built from.
function roundSig(r) { return r ? r.id + ':' + r.matches.map(m => m.status === 'final' ? m.s1 + '-' + m.s2 : '_').join(',') : ''; }
const isSingles = s => !!(s && s.settings && s.settings.gameType === 'singles');
// ---------- Championship Court (ladder formats, doubles). Derived from the rounds every time, so score fixes are always reflected.
// Counts regular rounds played as Up & down or Discovery ladder; the top court is the round's first doubles match. The same two
// partners winning N scored games in a row there are crowned (first to N; counting stops). A different winner starts a new streak,
// an unscored or skipped top game changes nothing while the pair is still together on top, a regular round in another format resets,
// and bonus / medal rounds are ignored.
const champWinsOf = st => [2, 3, 4, 5].includes(+(st && st.champWins)) ? +st.champWins : 3;
function champState(s) {
  const st = s.settings || {}, need = champWinsOf(st);
  if (!st.champOn || isSingles(s)) return { on: false, need, champion: null, streak: null };
  const key = t => t.slice().sort().join('|');
  let pair = null, ids = null, n = 0;
  for (const r of s.rounds) {
    if (!(r.status === 'done' || r.status === 'playing') || r.type !== 'regular') continue;
    if (!LADDER_FMTS.includes(r.format)) { pair = null; n = 0; continue; }
    const top = r.matches.find(m => m.kind === 'doubles');
    if (!top) { pair = null; n = 0; continue; }
    if (top.status !== 'final' || top.s1 === top.s2) { if (pair && key(top.t1) !== pair && key(top.t2) !== pair) { pair = null; n = 0; } continue; }
    const w = top.s1 > top.s2 ? top.t1 : top.t2;
    if (key(w) === pair) n++; else { pair = key(w); ids = w.slice(); n = 1; }
    if (n >= need) return { on: true, need, champion: { ids: ids.slice(), wins: n, roundId: r.id, roundN: r.n, court: top.court }, streak: null };
  }
  return { on: true, need, champion: null, streak: pair ? { ids: ids.slice(), wins: n } : null };
}
// Log crown / un-crown once, and when champions are crowned in a Discovery session switch to the Up & down ladder from the next round
// so everyone splits (Discovery's bottom-court sit-outs stay on). A score fix that un-crowns them reverts the switch only if no round
// has been played since the crowning round.
function syncChampion(s) {
  const cs = champState(s), ch = cs.champion;
  const k = ch ? ch.ids.slice().sort().join('|') + '@' + ch.roundId : '';
  if (k === (s.champKey || '')) return cs;
  if (k) s.champKey = k; else delete s.champKey;
  s.log = s.log || [];
  const now = Date.now(), o = s.settings;
  const names = ids => ids.map(id => (s.players.find(p => p.id === id) || { name: '?' }).name).join(' & ');
  const before = o.format;
  if (ch) {
    s.log.push({ at: now, msg: '🏆 Champions: ' + names(ch.ids) + ' won ' + ch.wins + ' straight games on the Championship Court (round ' + ch.roundN + ').' });
    if (!s.champSwitch && o.format === 'discovery') {
      s.champSwitch = { roundId: ch.roundId, prev: 'discovery', bottomSit: o.bottomSit === true || o.bottomSit === false ? o.bottomSit : null };
      o.format = 'ladder'; if (o.bottomSit == null) o.bottomSit = true;
      s.log.push({ at: now, msg: 'Champions crowned: switched from the Discovery ladder to the Up & down ladder from the next round, so all pairs split.' });
    }
  } else {
    s.log.push({ at: now, msg: 'After a score change no team has the championship anymore.' });
    if (s.champSwitch) {
      const i = s.rounds.findIndex(r => r.id === s.champSwitch.roundId);
      const playedSince = i < 0 || s.rounds.slice(i + 1).some(r => r.status === 'done' || r.status === 'playing');
      if (!playedSince && o.format === 'ladder') {
        o.format = s.champSwitch.prev; if (s.champSwitch.bottomSit == null) delete o.bottomSit; else o.bottomSit = s.champSwitch.bottomSit;
        s.log.push({ at: now, msg: 'Format switched back to the Discovery ladder (no round was played since).' });
      } else s.log.push({ at: now, msg: 'Format stays the Up & down ladder: rounds were already played after the switch.' });
      delete s.champSwitch;
    }
  }
  const u = upc(s);
  if (o.format !== before && u && u.type === 'regular' && !s.ended) regenUpcoming(s);
  return cs;
}
// Start on the top court (round 1 of a ladder format): the drawn round is kept; the chosen pair is swapped into one side of a doubles
// match (never splitting a fixed team) and that match moves to the top court (courts are ordered top first).
function swapIds(res, x, y) { const sw = id => id === x ? y : id === y ? x : id; res.matches.forEach(m => { m.t1 = m.t1.map(sw); m.t2 = m.t2.map(sw); }); res.sitting = (res.sitting || []).map(sw); }
function seedTopCourt(res, seed, teams) {
  const [a, b] = seed;
  const ds = res.matches.filter(m => m.kind === 'doubles');
  if (!ds.length) return false;
  const teamOf = new Map(); teams.forEach(t => { teamOf.set(t[0], t[1]); teamOf.set(t[1], t[0]); });
  const fixedSide = sd => sd.length === 2 && teamOf.get(sd[0]) === sd[1];
  let m = ds.find(x => [x.t1, x.t2].some(t => t.includes(a) && t.includes(b)));
  if (!m) {
    const sides = []; ds.forEach(x => ['t1', 't2'].forEach(k => { if (!fixedSide(x[k])) sides.push([x, k]); }));
    if (!sides.length) return false;
    const has = ([x, k]) => x[k].some(id => id === a || id === b) ? 1 : 0;
    sides.sort((p, q) => has(q) - has(p) || ds.indexOf(p[0]) - ds.indexOf(q[0]));
    const [mm, k] = sides[0]; m = mm;
    for (const sd of [a, b]) { if (m[k].includes(sd)) continue; const y = m[k].find(id => id !== a && id !== b); swapIds(res, sd, y); }
  }
  const top = ds[0];
  if (m !== top) { const c = top.court; top.court = m.court; m.court = c; const i = res.matches.indexOf(m), j = res.matches.indexOf(top); res.matches[i] = top; res.matches[j] = m; }
  return true;
}
function genRound(s, mode, fmtOverride) {
  if (mode !== 'medal') syncChampion(s);
  if (mode === 'medal') {
    const res = S.medalMatches(s, s.medalFormat || 'individuals', s.courts.slice().sort((a, b) => a - b), new Set(active(s).map(p => p.id)));
    if (!res.matches.length) throw new Error(res.notes.join(' '));
    return mkRound(s, 'medal', res);
  }
  const format = mode === 'regular' ? (FORMATS.includes(fmtOverride) ? fmtOverride : fmtOf(s)) : null;
  const settings = Object.assign({}, s.settings, { format: format || 'rotate' });
  const ladderRounds = s.rounds.filter(r => r.type !== 'medal' && LADDER_FMTS.includes(r.format) && (r.status === 'done' || r.status === 'playing'));
  const inherit = {}; s.players.forEach(p => { if (p.replacing) inherit[p.id] = p.replacing; });
  const history = S.buildHistory(s);
  // Game limit (players[].maxGames, e.g. from a Find a time answer): once a player has played that many games (regular and
  // bonus matches; a best-of series is one game) they sit out like a checked-out player and everyone else is scheduled.
  const { pool, capped } = gameLimitSplit(s, history);
  const cappedIds = new Set(capped.map(p => p.id));
  const capNote = capped.length ? 'At their game limit (sitting out): ' + capped.map(p => p.name + ' (max ' + p.maxGames + ')').join(', ') + '.' : null;
  const capMsg = () => 'Not enough players left to play: ' + capped.length + (capped.length === 1 ? ' player has' : ' players have') + ' reached their game limit. Raise or clear a limit on the Players tab, check more players in, or end the session.';
  if (capped.length && pool.length < 2) throw new Error(capMsg());
  const teams = (isSingles(s) ? [] : activeTeams(s)).filter(t => !cappedIds.has(t[0]) && !cappedIds.has(t[1]));
  const res = S.generateRound({ players: pool, teams, lastRound: [...s.rounds].reverse().find(r => r.type !== 'medal' && (r.status === 'done' || r.status === 'playing')) || null, courts: format && format !== 'rotate' ? orderedCourts(s) : s.courts.slice(), settings, history, mode, standings: S.computeStandings(s), ladderRounds, inherit });
  if (!res.matches.length) throw new Error(capped.length ? capMsg() : (res.notes.join(' ') || 'Not enough players or courts.'));
  if (capped.length) { res.sitting = (res.sitting || []).filter(id => !cappedIds.has(id)).concat([...cappedIds]); res.notes = (res.notes || []).concat([capNote]); }
  const seed = s.settings.topSeed;
  if (mode === 'regular' && LADDER_FMTS.includes(format) && !isSingles(s) && Array.isArray(seed) && seed.length === 2 && !s.rounds.some(x => x.status !== 'upcoming')) {
    const nmOf = id => (s.players.find(p => p.id === id) || { name: '?' }).name, poolIds = new Set(pool.map(p => p.id));
    const badTeam = seed.some(id => teams.some(t => t.includes(id) && !(t.includes(seed[0]) && t.includes(seed[1]))));
    const ok = seed.every(id => poolIds.has(id)) && !badTeam && seedTopCourt(res, seed, teams);
    res.notes = (res.notes || []).concat([ok ? nmOf(seed[0]) + ' & ' + nmOf(seed[1]) + ' start together on the top court.' : 'Could not start ' + nmOf(seed[0]) + ' & ' + nmOf(seed[1]) + ' on the top court (checked out, at a game limit or on another fixed team).']);
  }
  if (mode === 'regular' && s.champSwitch) { const last = [...s.rounds].reverse().find(x => x.type === 'regular' && (x.status === 'done' || x.status === 'playing')); if (last && last.id === s.champSwitch.roundId) res.notes = (res.notes || []).concat(['Champions crowned: all pairs split from here (Up & down ladder).']); }
  const r = mkRound(s, mode, res);
  if (format) r.format = format;
  if (resultsDriven(format)) { r.provisional = true; r.basis = roundSig(cur(s)); }
  return r;
}
// Optional session date ("YYYY-MM-DD") and start time ("HH:MM", 24-hour), both local to the organizer.
// Game limit: a whole number 1-50 or null (no limit). Players who joined from a poll answer carry it; the organizer can change it.
function normMaxGames(v) {
  if (v == null || v === '' || v === 'any') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : undefined;
}
const maxGamesOf = p => { const m = p ? normMaxGames(p.maxGames) : null; return m === undefined ? null : m; };
// Splits the checked-in players into who can still be scheduled and who has reached their game limit.
function gameLimitSplit(s, history) {
  const h = history || S.buildHistory(s), pool = [], capped = [];
  for (const p of active(s)) { if (p.leaveAfter) continue; const m = maxGamesOf(p); if (m != null && (h.played.get(p.id) || 0) >= m) capped.push(p); else pool.push(p); }
  return { pool, capped };
}
function cleanDate(v) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '')); if (!m) return null; const d = new Date(+m[1], +m[2] - 1, +m[3]); return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] && +m[1] >= 2000 && +m[1] <= 2100 ? m[0] : null; }
function cleanTime(v) { const m = /^(\d{2}):(\d{2})$/.exec(String(v || '')); return m && +m[1] < 24 && +m[2] < 60 ? m[0] : null; }
function hasPlayed(s, pid) { return s.rounds.some(r => r.status !== 'upcoming' && r.matches.some(m => [...m.t1, ...m.t2].includes(pid))); }
// a Round 1 preview (seeded by skill) is showing and nothing has started
const round1Preview = s => !!(s.settings && s.settings.seedBySkill === true) && !cur(s) && !s.rounds.some(r => r.status !== 'upcoming');
function regenUpcoming(s) {
  if (s.ended) return;
  const u = upc(s);
  if (u && u.type === 'medal') return; // medal rounds stay as chosen
  if (u) s.rounds.splice(s.rounds.indexOf(u), 1);
  if (!cur(s) && !s.rounds.length) {
    // not started yet: keep a Round 1 preview only while "Seed Round 1 by skill" is on, so the organizer can see and adjust it
    if (!(s.settings && s.settings.seedBySkill === true) || !s.courts.length || active(s).length < 2) return;
  }
  if (s.nextMode === 'none') return;
  try { const r = genRound(s, s.nextMode || 'regular'); r.n = s.rounds.filter(x => x.status !== 'upcoming').length + 1; s.rounds.push(r); } catch (e) { s.lastNote = e.message; }
}
function upcomingStale(s, u) {
  const capped = new Set(gameLimitSplit(s).capped.map(p => p.id));
  if (u.type !== 'medal' && u.matches.some(m => [...m.t1, ...m.t2].some(id => capped.has(id)))) return true;
  const on = active(s).filter(p => !p.leaveAfter), a = new Set(on.map(p => p.id));
  const courts = new Set(s.courts);
  return u.matches.some(m => [...m.t1, ...m.t2].some(id => !a.has(id)) || !courts.has(m.court)) || on.some(p => !u.sitting.includes(p.id) && !u.matches.some(m => [...m.t1, ...m.t2].includes(p.id)));
}
// Valid losing scores for a winning score, under the session's game-to / win-by rules (the same rules validScore checks).
// capped (time cap, or an organizer override) allows any lower score.
function loserChoices(st, win, capped) {
  const gameTo = +st.gameTo || 11, winBy = +st.winBy || 1; win = +win;
  if (!Number.isInteger(win) || win < 1 || win > 99) return [];
  const out = [];
  if (capped) { for (let v = 0; v < win; v++) out.push(v); return out; }
  if (win < gameTo) return out;
  if (win === gameTo) { for (let v = 0; v <= gameTo - winBy; v++) out.push(v); return out; }
  if (win - winBy >= 0) out.push(win - winBy);
  return out;
}
function validScore(s, a, b, capped) {
  const { gameTo, winBy } = s.settings;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a > 99 || b > 99) return 'Scores must be whole numbers.';
  if (a === b) return 'A game cannot end tied.';
  if (capped) return null;
  const hi = Math.max(a, b), lo = Math.min(a, b);
  if (hi < gameTo) return `Games go to ${gameTo}. If time ran out, tick "Time cap".`;
  if (hi - lo < winBy) return `Must win by ${winBy}.`;
  if (hi > gameTo && hi - lo !== winBy) return `Past ${gameTo}, the winner should be ahead by exactly ${winBy}.`;
  return null;
}
// ---- Score history. Every change to a final score keeps the old and new score, who entered it and when (newest last, 20 max).
const HIST_MAX = 20;
const NOT_YOURS = 'Only players in this match or the organizer can change this score.';
const NEED_ME = 'Pick your name under "I am" first. Only players in this match or the organizer can change this score.';
function snapOf(m) {
  const o = { final: m.status === 'final' };
  if (m.s1 != null) o.s1 = m.s1;
  if (m.s2 != null) o.s2 = m.s2;
  if (Array.isArray(m.scores)) o.scores = m.scores.slice();
  if (Array.isArray(m.games) && m.games.length) o.games = m.games.map(g => g.slice());
  if (m.capped) o.capped = true;
  if (m.by) o.by = m.by;
  return o;
}
const snapKey = sn => { const c = Object.assign({}, sn); delete c.by; return JSON.stringify(c); };
function recordChange(m, old, who) {
  const nw = snapOf(m);
  if (!old.final && !nw.final) return;
  if (snapKey(old) === snapKey(nw)) return;
  const op = !old.final ? 'enter' : nw.final ? 'edit' : 'clear';
  pushHist(m, { at: Date.now(), by: who, op, from: op === 'enter' ? null : old, to: op === 'clear' && snapKey(nw) === '{"final":false}' ? null : nw });
}
function pushHist(m, e) { m.hist = (Array.isArray(m.hist) ? m.hist : []).concat([e]).slice(-HIST_MAX); }
function isEdited(m) { return Array.isArray(m.hist) && m.hist.some(h => h && h.op !== 'enter'); }
function inMatch(m, id) { return !!id && typeof id === 'string' && (m.t1.includes(id) || m.t2.includes(id)); }
function restoreSnap(m, sn) {
  m.s1 = sn.s1 == null ? null : sn.s1; m.s2 = sn.s2 == null ? null : sn.s2;
  m.scores = sn.scores ? sn.scores.slice() : null;
  m.games = sn.games ? sn.games.map(g => g.slice()) : null;
  m.capped = !!sn.capped; m.status = sn.final ? 'final' : 'pending';
  m.by = sn.by || 'Organizer'; m.at = sn.final ? Date.now() : null;
}
function findMatch(s, mid) { for (const r of s.rounds) for (const m of r.matches) if (m.id === mid) return { r, m }; return {}; }
// A series is entered game by game: a.games = [[a, b, capped?], ...]. Games are checked in order; the match is final
// (s1/s2 = games won) only once one side has the games it needs. Until then it stays pending and nothing is counted.
function scoreSeries(s, r, m, a, isAdmin) {
  const bo = bestOfOf(m), need = winsNeeded(bo);
  if (!Array.isArray(a.games)) throw new Error('This is a best-of-' + bo + ' match. Enter each game of the series.');
  if (a.games.length > bo) throw new Error('A best-of-' + bo + ' match has at most ' + bo + ' games.');
  const gs = a.games.map(g => [parseInt(g[0], 10), parseInt(g[1], 10), g[2] ? 1 : 0]);
  let w1 = 0, w2 = 0;
  gs.forEach((g, i) => {
    if (w1 >= need || w2 >= need) throw new Error('The series was already decided before game ' + (i + 1) + '.');
    const err = validScore(s, g[0], g[1], !!g[2] || (isAdmin && a.force));
    if (err) throw new Error('Game ' + (i + 1) + ': ' + err);
    g[0] > g[1] ? w1++ : w2++;
  });
  const same = Array.isArray(m.games) && m.games.length === gs.length && m.games.every((g, i) => g[0] === gs[i][0] && g[1] === gs[i][1]);
  if (!isAdmin && m.status === 'final' && a.baseAt !== m.at && !same) throw Object.assign(new Error('A score was already entered: ' + m.s1 + '-' + m.s2 + ' in games. Replace it?'), { code: 409, current: m });
  const who = String(a.by == null ? '' : a.by).replace(/[<>]/g, '').trim().slice(0, 40) || (isAdmin ? 'Organizer' : 'Player');
  if (!gs.length) { m.games = null; m.s1 = m.s2 = null; m.status = 'pending'; m.by = null; m.at = null; m.capped = false; return false; }
  m.games = gs; m.capped = gs.some(g => g[2]);
  const decided = w1 >= need || w2 >= need;
  s.log = s.log || [];
  if (!decided) {
    m.s1 = m.s2 = null; m.status = 'pending'; m.by = who; m.at = null;
    s.log.push({ at: Date.now(), msg: 'Court ' + m.court + ': game ' + gs.length + ' ' + gs[gs.length - 1][0] + '-' + gs[gs.length - 1][1] + ' entered by ' + who + ' (series ' + w1 + '-' + w2 + ')' });
    return false;
  }
  m.s1 = w1; m.s2 = w2; m.status = 'final'; m.by = who; m.at = Date.now();
  s.log.push({ at: Date.now(), msg: 'Court ' + m.court + ': series ' + w1 + '-' + w2 + ' (' + gs.map(g => g[0] + '-' + g[1]).join(', ') + ') entered by ' + who });
  return true;
}
// Future rounds only: an up-next round that has not started takes the new length; the round on court and finished rounds do not.
function applyBestOfToUpcoming(s) {
  const u = upc(s); if (!u) return;
  u.matches.forEach(m => { if (m.status === 'pending' && !(m.games && m.games.length)) m.bestOf = m.kind === 'cutthroat' ? 1 : seriesLen(s, u.type === 'medal' || !!m.medal); });
}
// a match counts as scored once it is final or has at least one series game saved
const hasScore = m => m.status === 'final' || !!(m.games && m.games.length);
function roundComplete(r) { return !!(r && r.matches.length && r.matches.every(m => m.status === 'final' || m.status === 'skipped')); }
// Ladder / by-record: rebuild "up next" once every score in the current round is in (and again if a score is fixed).
function refreshProvisional(s) {
  const u = upc(s), c = cur(s);
  if (u && u.provisional && roundComplete(c) && u.basis !== roundSig(c) && !u.edited) regenUpcoming(s);
}
function maybeAutoAdvance(s) {
  if (s.ended) return;
  const c = cur(s);
  if (s.settings.autoAdvance && c && c.matches.every(m => m.status === 'final')) advance(s, false);
}
function isUnplayedRound(r) {
  return !r || !r.matches || !r.matches.some(m => m.status === 'final');
}
function dropUnplayedRounds(s) {
  const kept = [], dropped = [];
  for (const r of s.rounds) (isUnplayedRound(r) ? dropped : kept).push(r);
  kept.forEach(r => {
    r.matches.forEach(m => { if (m.status === 'pending') m.status = 'skipped'; });
    r.status = 'done';
  });
  s.rounds = kept;
  return dropped;
}
function endSession(s) {
  if (s.ended) return;
  s.endedRestore = { rounds: JSON.parse(JSON.stringify(s.rounds)), nextMode: s.nextMode || 'regular' };
  const dropped = dropUnplayedRounds(s);
  s.ended = true;
  s.endedAt = Date.now();
  s.nextMode = 'none';
  s.log = s.log || [];
  s.log.push({ at: Date.now(), msg: dropped.length ? ('Session ended. Removed ' + dropped.length + ' unplayed round' + (dropped.length === 1 ? '' : 's') + '.') : 'Session ended.' });
}
function reopenSession(s) {
  if (!s.ended) return;
  if (s.endedRestore && Array.isArray(s.endedRestore.rounds)) {
    s.rounds = s.endedRestore.rounds;
    s.nextMode = s.endedRestore.nextMode || 'regular';
  } else {
    s.nextMode = 'regular';
  }
  s.ended = false;
  s.endedAt = null;
  delete s.endedRestore;
  s.log = s.log || [];
  s.log.push({ at: Date.now(), msg: 'Session reopened.' });
}
// "Leaving after this round" (set from a player's phone, see migration 020): once the round they were playing ends,
// they are checked out like an early leave. Stats stay; the organizer can check them back in.
function applyLeaves(s, c) {
  for (const p of s.players) {
    if (!p.leaveAfter) continue;
    delete p.leaveAfter;
    if (p.removed || !p.active) continue;
    p.active = false; p.leftAt = Date.now(); p.selfOut = true;
    s.log = s.log || []; s.log.push({ at: Date.now(), msg: p.name + ' left after round ' + (c ? c.n : '?') + ' (from their phone).' });
  }
}
function advance(s, force) {
  syncChampion(s);
  const c = cur(s);
  if (c) {
    const open = c.matches.filter(m => m.status !== 'final');
    if (open.length && !force) throw new Error(`${open.length} game(s) still need a score. Use "Advance anyway" to skip them.`);
    open.forEach(m => m.status = 'skipped');
    c.status = 'done'; c.endedAt = Date.now();
  }
  applyLeaves(s, c);
  let u = upc(s);
  if (u && u.type !== 'medal' && upcomingStale(s, u)) { s.rounds.splice(s.rounds.indexOf(u), 1); u = null; }
  if (u && u.type !== 'medal' && u.type !== s.nextMode && s.nextMode !== 'none') { s.rounds.splice(s.rounds.indexOf(u), 1); u = null; }
  if (u && u.type === 'regular' && (u.format || 'rotate') !== fmtOf(s)) { s.rounds.splice(s.rounds.indexOf(u), 1); u = null; }
  if (u && u.provisional && u.basis !== roundSig(c)) { s.rounds.splice(s.rounds.indexOf(u), 1); u = null; }
  if (!u) { u = genRound(s, s.nextMode === 'none' ? 'regular' : s.nextMode); s.rounds.push(u); }
  delete u.provisional; delete u.basis;
  u.status = 'playing'; u.startedAt = Date.now(); u.n = s.rounds.filter(r => r.status !== 'upcoming').length;
  if (u.type === 'medal') { s.nextMode = 'none'; return; }
  regenUpcoming(s);
}

function parseCourts(list) {
  return [...new Set((list || []).map(x => parseInt(x, 10)).filter(x => x > 0 && x < 1000))].sort((x, y) => x - y);
}
function courtChangePlan(s, newCourts) {
  const courts = parseCourts(Array.isArray(newCourts) ? newCourts : []);
  const c = cur(s);
  const plan = { courts, retiredInCurrent: [], currentHasScores: false, canRemap: false, remap: null, needsRebuild: false };
  if (!c) return plan;
  plan.currentHasScores = c.matches.some(hasScore);
  const used = [...new Set(c.matches.map(m => m.court))];
  const ns = new Set(courts);
  plan.retiredInCurrent = used.filter(x => !ns.has(x));
  const keptUsed = used.filter(x => ns.has(x));
  const added = courts.filter(x => !keptUsed.includes(x));
  if (plan.retiredInCurrent.length && added.length === plan.retiredInCurrent.length && c.matches.length === courts.length) {
    const remap = {};
    const ret = plan.retiredInCurrent.slice().sort((a, b) => a - b);
    const add = added.slice().sort((a, b) => a - b);
    ret.forEach((n, i) => { remap[n] = add[i]; });
    plan.canRemap = true;
    plan.remap = remap;
  } else if (!plan.currentHasScores && (plan.retiredInCurrent.length || c.matches.length !== courts.length)) {
    plan.needsRebuild = true;
  }
  return plan;
}
function rebuildPlayingRound(s) {
  const c = cur(s);
  if (!c) throw new Error('No current round to rebuild.');
  if (c.matches.some(hasScore)) throw new Error('Cannot rebuild a round that already has scores.');
  const idx = s.rounds.indexOf(c);
  const keep = { id: c.id, n: c.n, status: 'playing', startedAt: c.startedAt, createdAt: c.createdAt };
  s.rounds.splice(idx, 1);
  try {
    const r = genRound(s, c.type === 'bonus' ? 'bonus' : c.type === 'medal' ? 'medal' : 'regular', c.format);
    delete r.provisional; delete r.basis;
    r.id = keep.id; r.n = keep.n; r.status = 'playing'; r.startedAt = keep.startedAt || Date.now(); r.createdAt = keep.createdAt;
    s.rounds.splice(idx, 0, r);
  } catch (e) {
    s.rounds.splice(idx, 0, c);
    throw e;
  }
}
function applyCourtChange(s, list, reassignCurrent) {
  const plan = courtChangePlan(s, list);
  if ((cur(s) || s.rounds.some(r => r.status !== 'upcoming')) && !plan.courts.length) throw new Error('Keep at least one court while a session is in progress.');
  const before = orderedCourts(s);
  const gone = before.filter(x => !plan.courts.includes(x)), fresh = plan.courts.filter(x => !before.includes(x));
  if (s.settings.courtOrder && s.settings.courtOrder.length) {
    let ord = before.slice();
    if (gone.length === 1 && fresh.length === 1) ord = ord.map(x => x === gone[0] ? fresh[0] : x);
    s.settings.courtOrder = ord.filter(x => plan.courts.includes(x)).concat(plan.courts.filter(x => !ord.includes(x)));
  }
  s.courts = plan.courts;
  let msg = 'Courts set to ' + (plan.courts.length ? plan.courts.join(', ') : 'none') + '.';
  const c = cur(s);
  if (reassignCurrent && c && !plan.currentHasScores) {
    if (plan.canRemap && plan.remap) {
      c.matches.forEach(m => { if (plan.remap[m.court] != null) m.court = plan.remap[m.court]; });
      msg += ' Current round reassigned (' + Object.keys(plan.remap).map(k => k + '→' + plan.remap[k]).join(', ') + ').';
    } else {
      rebuildPlayingRound(s);
      msg += ' Current unplayed round was rebuilt for the new courts.';
    }
  } else if (c && plan.retiredInCurrent.length && plan.currentHasScores) {
    msg += ' Current round kept its courts because some games already have scores. New courts apply from the next round.';
  }
  s.log = s.log || [];
  s.log.push({ at: Date.now(), msg });
  regenUpcoming(s);
}
function matchIds(m) { return [...(m.t1 || []), ...(m.t2 || [])]; }
function replaceInRound(r, fromId, toId) {
  const sub = arr => { if (!arr) return; for (let i = 0; i < arr.length; i++) if (arr[i] === fromId) arr[i] = toId; };
  (r.matches || []).forEach(m => { sub(m.t1); sub(m.t2); });
  sub(r.sitting);
  r.sitting = (r.sitting || []).filter((id, i, a) => a.indexOf(id) === i && !(r.matches || []).some(m => matchIds(m).includes(id)));
}
function withdrawPlayerFromPlaying(s, r, pid) {
  r.sitting = (r.sitting || []).filter(id => id !== pid);
  const m = r.matches.find(x => matchIds(x).includes(pid) && x.status !== 'final');
  if (!m) return 'gone';
  const subId = r.sitting.find(id => {
    const pl = s.players.find(x => x.id === id);
    return pl && pl.active && !pl.removed;
  });
  if (subId) {
    for (const k of ['t1', 't2']) { const i = m[k].indexOf(pid); if (i >= 0) m[k][i] = subId; }
    r.sitting = r.sitting.filter(id => id !== subId);
    return 'subbed';
  }
  if (!r.matches.some(hasScore)) return 'rebuild';
  m.status = 'skipped';
  matchIds(m).filter(id => id !== pid).forEach(id => { if (!r.sitting.includes(id)) r.sitting.push(id); });
  for (const k of ['t1', 't2']) m[k] = m[k].filter(id => id !== pid);
  return 'skipped';
}
function leavePlayer(s, a, str) {
  const p = s.players.find(x => x.id === a.pid);
  if (!p || p.removed) throw new Error('Player not found');
  delete p.leaveAfter;
  const from = parseInt(a.fromRound, 10);
  if (!Number.isInteger(from) || from < 1) throw new Error('Pick the first round they leave from.');
  const repIn = a.replacement && typeof a.replacement === 'object' ? a.replacement : null;
  const repName = repIn ? str(repIn.name) : '';
  if (repIn && !repName) throw new Error('Type a name for the replacement, or leave without a replacement.');
  if (repName) {
    if (s.players.some(x => !x.removed && x.name.toLowerCase() === repName.toLowerCase())) throw new Error('That name is already on the roster.');
    const replacement = { id: rid(), name: repName, g: ['M', 'F'].includes(repIn.g) ? repIn.g : '', active: true, removed: false, joinedAt: Date.now(), joinedFromRound: from, replacing: p.id };
    s.players.push(replacement);
    (s.teams || []).forEach(tm => { if (tm.p1 === p.id) tm.p1 = replacement.id; if (tm.p2 === p.id) tm.p2 = replacement.id; });
    for (const r of s.rounds) {
      if (r.n < from) continue;
      replaceInRound(r, p.id, replacement.id);
    }
    p.active = false;
    p.leftFromRound = from;
    p.replacedBy = replacement.id;
    s.log = s.log || [];
    s.log.push({ at: Date.now(), msg: p.name + ' left starting in round ' + from + '. ' + replacement.name + ' took their remaining assignments.' });
    regenUpcoming(s);
    return;
  }
  p.active = false;
  p.leftFromRound = from;
  p.replacedBy = null;
  const playing = cur(s);
  if (playing && playing.n >= from) {
    const did = withdrawPlayerFromPlaying(s, playing, p.id);
    if (did === 'rebuild') {
      try { rebuildPlayingRound(s); }
      catch (e) {
        const m = playing.matches.find(x => matchIds(x).includes(p.id) && x.status !== 'final');
        if (m) {
          m.status = 'skipped';
          matchIds(m).filter(id => id !== p.id).forEach(id => { if (!playing.sitting.includes(id)) playing.sitting.push(id); });
          for (const k of ['t1', 't2']) m[k] = m[k].filter(id => id !== p.id);
        }
        playing.sitting = (playing.sitting || []).filter(id => id !== p.id);
      }
    }
  }
  s.log = s.log || [];
  s.log.push({ at: Date.now(), msg: p.name + ' left starting in round ' + from + ' with no replacement.' });
  regenUpcoming(s);
}
// ---------- Draw teams (blind draw of the players who have no partner yet)
// Pool = checked-in, not removed, not on a fixed team. mixed (keep it mixed): as many M+F teams as possible (min(#M, #F));
// the rest are "leftovers" = the extra players of the bigger gender plus players with no gender set. Players with no gender
// complete the extra players first (so those teams can still turn out mixed), then extras of the same gender pair up, then
// the remaining no-gender players pair together. With an odd pool the unpaired player is drawn at random from the leftovers,
// so leaving someone out never costs an M+F team. Not mixed: fully random order, odd -> a random player sits out.
// Returns { pairs, sitting (id or null), mixedCount, pool }; saves nothing.
function drawTeams(s, o) {
  o = o || {};
  const rng = o.rng || Math.random;
  const teamed = new Set(); (s.teams || []).forEach(tm => { teamed.add(tm.p1); teamed.add(tm.p2); });
  const pool = s.players.filter(p => p.active && !p.removed && !teamed.has(p.id));
  const sh = arr => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; } return a; };
  const pairs = []; let sitting = null;
  const mk = (a, b) => pairs.push(rng() < 0.5 ? [a, b] : [b, a]);
  if (!o.mixed) {
    const l = sh(pool.map(p => p.id));
    if (l.length % 2) sitting = l.pop();
    for (let i = 0; i + 1 < l.length; i += 2) mk(l[i], l[i + 1]);
  } else {
    const M = sh(pool.filter(p => p.g === 'M').map(p => p.id)), F = sh(pool.filter(p => p.g === 'F').map(p => p.id)), U = sh(pool.filter(p => p.g !== 'M' && p.g !== 'F').map(p => p.id));
    const k = Math.min(M.length, F.length);
    for (let i = 0; i < k; i++) mk(M[i], F[i]);
    let extra = (M.length > F.length ? M : F).slice(k);
    let blanks = U.slice();
    if ((extra.length + blanks.length) % 2) {
      // odd: someone sits. Random among the leftovers, but only those whose absence leaves the fewest same-gender teams
      // (an extra player sits before a no-gender player when that lets the blanks complete more teams).
      const sameOf = (e, b) => e > b ? Math.floor((e - b) / 2) : 0;
      const cand = sh(extra.map(id => ({ id, v: sameOf(extra.length - 1, blanks.length) })).concat(blanks.map(id => ({ id, v: sameOf(extra.length, blanks.length - 1) }))));
      const best = Math.min(...cand.map(c => c.v)); sitting = cand.find(c => c.v === best).id;
      extra = extra.filter(x => x !== sitting); blanks = blanks.filter(x => x !== sitting);
    }
    while (extra.length && blanks.length) mk(extra.pop(), blanks.pop());
    while (extra.length >= 2) mk(extra.pop(), extra.pop());
    while (blanks.length >= 2) mk(blanks.pop(), blanks.pop());
  }
  const g = id => (s.players.find(p => p.id === id) || {}).g;
  const mixedCount = pairs.filter(pr => (g(pr[0]) === 'M' && g(pr[1]) === 'F') || (g(pr[0]) === 'F' && g(pr[1]) === 'M')).length;
  return { pairs: sh(pairs), sitting, mixedCount, pool: pool.map(p => p.id) };
}


// ---------- session details and attendance (PP-55)
// state.event = { loc, min, max, cancelled, cancelledAt }: where the session is, the fewest players it needs to be on, the most it
// takes, and the organizer's manual cancel. Attendance before the first round: a player's answer follows their check-in state.
//   going = checked in (active);  wait = waitlist (rsvp 'wait', checked out, in order of rsvpAt);
//   cant  = rsvp 'cant' (or left from their phone);  none = checked out with no answer.
// When a spot opens (someone says Can't, is removed or checked out, or the maximum goes up), the first waitlisted player moves up.
// The server (pl_session_rsvp, migration 024) applies the same rules to a player's own answer from their phone.
const EV_LOC_MAX = 120;
const cleanLoc = v => cleanName(v, EV_LOC_MAX);
function normCount(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 2 && n <= 120 ? n : undefined;
}
function eventOf(s) {
  const e = (s && s.event) || {};
  return { loc: typeof e.loc === 'string' ? e.loc : '', min: normCount(e.min) || null, max: normCount(e.max) || null, cancelled: !!e.cancelled, cancelledAt: e.cancelledAt || null };
}
const actSig = s => s.players.filter(p => p.active && !p.removed).map(p => p.id).sort().join(',');
const sessStarted = s => s.rounds.some(r => r.status !== 'upcoming');
function rsvpOf(p) {
  if (!p || p.removed) return null;
  if (p.active) return 'going';
  if (p.rsvp === 'wait') return 'wait';
  if (p.rsvp === 'cant' || p.selfOut) return 'cant';
  return 'none';
}
function attendance(s) {
  const o = { going: [], wait: [], cant: [], none: [] };
  for (const p of s.players || []) { const r = rsvpOf(p); if (r) o[r].push(p); }
  o.wait.sort((a, b) => (a.rsvpAt || 0) - (b.rsvpAt || 0));
  const e = eventOf(s), n = o.going.length;
  o.count = n; o.min = e.min; o.max = e.max; o.need = e.min ? Math.max(0, e.min - n) : 0;
  o.status = e.cancelled ? 'cancelled' : (e.max && n >= e.max) ? 'full' : o.need > 0 ? 'short' : e.min ? 'on' : 'open';
  return o;
}
function rsvpLog(s, msg) { s.log = s.log || []; s.log.push({ at: Date.now(), msg }); }
function goIn(p) { delete p.rsvp; delete p.selfOut; delete p.leftAt; delete p.leaveAfter; p.active = true; }
// Move waitlisted players up while there is room (no maximum = everyone on the waitlist moves up).
function promoteWaitlist(s) {
  const e = eventOf(s);
  for (let guard = 0; guard < 200; guard++) {
    const at = attendance(s);
    if (!at.wait.length || (e.max && at.count >= e.max)) break;
    const p = at.wait[0]; goIn(p); p.rsvpAt = Date.now(); p.upAt = Date.now();
    rsvpLog(s, p.name + ' moved up from the waitlist.');
  }
}
// Organizer device, before the first round: settle answers that came in from phones without server checks
// (older server: check-in / leave from the phone, or a fresh sign-up), then fill open spots from the waitlist.
function settleAttendance(s) {
  if (s.ended || sessStarted(s)) return;
  const e = eventOf(s), now = Date.now(), reqs = [];
  for (const p of s.players) {
    if (p.removed) continue;
    if (p.active && (p.rsvp === 'cant' || p.rsvp === 'wait')) { delete p.rsvp; p.rsvpAt = now; reqs.push([now, p]); }
    else if (!p.active && p.selfOut && !p.rsvp) { p.rsvp = 'cant'; delete p.selfOut; delete p.leftAt; p.rsvpAt = now; }
    else if (p.active && p.self && p.rsvpAt == null) { p.rsvpAt = p.joinedAt || now; reqs.push([p.rsvpAt, p]); }
  }
  if (e.max) {
    reqs.sort((a, b) => b[0] - a[0]);
    for (const [t, p] of reqs) {
      if (attendance(s).count <= e.max) break;
      p.active = false; p.rsvp = 'wait'; p.rsvpAt = t;
      rsvpLog(s, p.name + ' is on the waitlist (the session is full).');
    }
  }
  promoteWaitlist(s);
}
function setRsvp(s, a) {
  if (sessStarted(s)) throw new Error('The session has started. Use In / Out on the Players tab instead.');
  const p = s.players.find(x => x.id === a.pid && !x.removed); if (!p) throw new Error('Player not found');
  const st = a.status, was = rsvpOf(p), e = eventOf(s), now = Date.now();
  if (!['going', 'cant', 'wait', 'none'].includes(st)) throw new Error('Unknown answer.');
  if (st === was) return;
  if (st === 'going') {
    if (e.max && attendance(s).count >= e.max && !a.force) { p.active = false; p.rsvp = 'wait'; p.rsvpAt = now; rsvpLog(s, p.name + ' is on the waitlist (the session is full).'); return; }
    goIn(p); p.rsvpAt = now; rsvpLog(s, p.name + ': going (set by the organizer).');
  } else {
    p.active = false; delete p.leaveAfter; delete p.selfOut; delete p.leftAt; p.rsvpAt = now;
    if (st === 'none') delete p.rsvp; else p.rsvp = st;
    rsvpLog(s, p.name + ': ' + ({ cant: 'can’t make it', wait: 'moved to the waitlist', none: 'answer cleared' })[st] + ' (set by the organizer).');
  }
  promoteWaitlist(s);
}
function setEvent(s, a) {
  const e = Object.assign({}, s.event || {});
  if (a.loc !== undefined) { const l = cleanLoc(a.loc); if (l) e.loc = l; else delete e.loc; }
  for (const k of ['min', 'max']) if (a[k] !== undefined) {
    const v = normCount(a[k]); if (v === undefined) throw new Error('Player counts must be whole numbers from 2 to 120 (or blank).');
    if (v == null) delete e[k]; else e[k] = v;
  }
  if (e.min && e.max && e.min > e.max) throw new Error('The minimum can’t be more than the maximum.');
  s.event = e;
  if (!Object.keys(e).length) delete s.event;
  rsvpLog(s, 'Session details updated.');
  if (!s.ended && !sessStarted(s)) promoteWaitlist(s);
}
function setCancelled(s, on) {
  const e = Object.assign({}, s.event || {});
  if (on) {
    if (sessStarted(s)) throw new Error('The session has already started.');
    if (e.cancelled) return;
    e.cancelled = true; e.cancelledAt = Date.now(); rsvpLog(s, 'Session cancelled by the organizer.');
  } else {
    if (!e.cancelled) return;
    delete e.cancelled; delete e.cancelledAt; rsvpLog(s, 'Session is back on (cancel undone).');
  }
  s.event = e;
}
// Plain-text summary used by invites: "Doubles · Rotate partners" and "On with 4+ players · max 12".
const FMT_LABEL = { doubles: { rotate: 'Rotate partners', ladder: 'Up & down ladder', swiss: 'Match by record', discovery: 'Discovery ladder' }, singles: { rotate: 'Rotate opponents', ladder: 'Up & down ladder', swiss: 'Match by record', discovery: 'Up & down ladder' } };
function playText(s) { const gt = isSingles(s) ? 'singles' : 'doubles'; return (gt === 'singles' ? 'Singles' : 'Doubles') + ' · ' + FMT_LABEL[gt][fmtOf(s)]; }
function ruleText(min, max) {
  if (min && max) return 'On with ' + min + '+ players · max ' + max;
  if (min) return 'On with ' + min + '+ players';
  if (max) return 'Max ' + max + ' players';
  return '';
}

// ---------- actions
const SCORE_EDIT = new Set(['score', 'setScoreAdmin', 'clearScore', 'revertScore']);
const ADMIN = new Set(['setDate', 'absorbRegistrations', 'revertScore', 'addPlayers', 'updatePlayer', 'removePlayer', 'setTeam', 'setTeams', 'setTopSeed', 'unsetTeam', 'setCourts', 'settings', 'start', 'advance', 'regenUpcoming', 'setNextMode', 'medal', 'cancelMedal', 'clearScore', 'swap', 'startTimer', 'reset', 'deleteSession', 'undo', 'rename', 'setScoreAdmin', 'endSession', 'reopen', 'leavePlayer', 'setMatchBestOf', 'setRating', 'setMaxGames', 'setEvent', 'cancelSession', 'setRsvp', 'setRatedInterest']);
function act(s, a, isAdmin) {
  const t = a.type;
  if (ADMIN.has(t) && !isAdmin) throw Object.assign(new Error('Organizer link required for that.'), { code: 403 });
  // Organizer can still change ranking (and other settings) after the session ends; standings recompute. Roster, courts and new rounds stay locked.
  if (s.ended && t !== 'reopen' && t !== 'deleteSession' && t !== 'undo' && t !== 'endSession' && t !== 'settings' && !(isAdmin && SCORE_EDIT.has(t))) {
    throw new Error('This session has ended. Reopen it to make changes.');
  }
  const str = v => cleanName(v, NAME_MAX.player);
  // Players who self-registered from the player link (server sets regPending) join the pool like organizer-added players:
  // the organizer's next action first rebuilds the upcoming round so they can be scheduled.
  // Same for check-ins, check-outs and early leaves a player set from their phone (selfPending, migration 020).
  if (isAdmin && (s.regPending || s.selfPending)) { delete s.regPending; delete s.selfPending; regenUpcoming(s); }
  if (!s.ended) syncChampion(s);
  const sig0 = actSig(s);
  switch (t) {
    case 'absorbRegistrations': case 'absorbSelf': break;
    case 'endSession': endSession(s); break;
    case 'reopen': reopenSession(s); break;
    case 'addPlayers': {
      const list = Array.isArray(a.players) ? a.players : [];
      for (const p of list.slice(0, 200)) {
        const name = str(p.name); if (!name) continue;
        if (s.players.some(x => !x.removed && x.name.toLowerCase() === name.toLowerCase())) continue;
        s.players.push({ id: rid(), name, g: ['M', 'F'].includes(p.g) ? p.g : '', active: p.active !== false, removed: false, joinedAt: Date.now() });
      }
      regenUpcoming(s); break;
    }
    case 'updatePlayer': {
      const p = s.players.find(x => x.id === a.pid); if (!p) throw new Error('Player not found');
      if (a.name != null) { const n = str(a.name); if (n) p.name = n; }
      if (a.g != null) p.g = ['M', 'F'].includes(a.g) ? a.g : '';
      if (a.active != null) { p.active = !!a.active; delete p.leaveAfter; if (p.active) { delete p.leftAt; delete p.selfOut; delete p.rsvp; } }
      if (a.name == null || a.g != null || a.active != null) regenUpcoming(s);
      break;
    }
    case 'setRating': {
      // organizer sets or clears (null) a player's doubles (dr) and/or singles (sr) rating; keys that are absent stay as they are
      const p = s.players.find(x => x.id === a.pid); if (!p) throw new Error('Player not found');
      const ch = [];
      for (const [k, f, label] of [['dr', 'rd', 'doubles'], ['sr', 'rs', 'singles']]) {
        if (!(k in a)) continue;
        const v = normRating(a[k]); if (v === undefined) throw new Error('Skill ratings must be from 2.000 to 8.000 (or NR).');
        if (v == null) delete p[f]; else p[f] = v;
        ch.push(label + ' ' + (v == null ? 'NR' : v));
      }
      if (ch.length) s.log.push({ at: Date.now(), msg: p.name + ' rating: ' + ch.join(', ') + '.' });
      if (ch.length && round1Preview(s)) regenUpcoming(s);
      break;
    }
    case 'setRatedInterest': {
      // PP-61: the player wants rated matches (organizer sets it, or the organizer's own profile after "I'm playing as"). No log line, no new round.
      const p = s.players.find(x => x.id === a.pid); if (!p) throw new Error('Player not found');
      if (a.on) p.ratedInterest = true; else delete p.ratedInterest;
      break;
    }
    case 'setMaxGames': {
      // organizer sets (1-50) or clears (null) a player's game limit; the next unplayed round is rebuilt to respect it
      const p = s.players.find(x => x.id === a.pid); if (!p) throw new Error('Player not found');
      const v = normMaxGames(a.max); if (v === undefined) throw new Error('A game limit must be a whole number from 1 to 50 (or no limit).');
      if ((p.maxGames == null ? null : p.maxGames) === v) break;
      if (v == null) delete p.maxGames; else p.maxGames = v;
      s.log.push({ at: Date.now(), msg: p.name + (v == null ? ': game limit cleared.' : ': game limit ' + v + '.') });
      regenUpcoming(s); break;
    }
    case 'removePlayer': {
      const p = s.players.find(x => x.id === a.pid); if (!p) throw new Error('Player not found');
      // A name can only be removed before it has played. After that, use Leave (keeps their results in the standings).
      if (hasPlayed(s, p.id)) throw new Error(p.name + ' has already played (or is on court now). Use Leave instead, so their games stay in the standings.');
      s.players.splice(s.players.indexOf(p), 1);
      s.teams = s.teams.filter(tm => tm.p1 !== p.id && tm.p2 !== p.id);
      regenUpcoming(s); break;
    }
    case 'setTeam': {
      if (isSingles(s)) throw new Error('Fixed teams are for doubles. This session plays singles.');
      if (!a.p1 || !a.p2 || a.p1 === a.p2) throw new Error('Pick two different players.');
      s.teams = s.teams.filter(tm => ![tm.p1, tm.p2].some(x => x === a.p1 || x === a.p2));
      s.teams.push({ id: rid(), p1: a.p1, p2: a.p2 }); regenUpcoming(s); break;
    }
    case 'setTeams': {
      // Bulk fixed teams (Draw teams): every pair is checked first, then all are saved at once, so it is one change and one undo step.
      if (isSingles(s)) throw new Error('Fixed teams are for doubles. This session plays singles.');
      const pairs = Array.isArray(a.pairs) ? a.pairs : [];
      if (!pairs.length) throw new Error('No teams to save.');
      if (pairs.length > 150) throw new Error('Too many teams.');
      const teamed = new Set(); (s.teams || []).forEach(tm => { teamed.add(tm.p1); teamed.add(tm.p2); });
      const seen = new Set();
      for (const pr of pairs) {
        if (!Array.isArray(pr) || pr.length !== 2 || !pr[0] || !pr[1] || pr[0] === pr[1]) throw new Error('Pick two different players for every team.');
        for (const id of pr) {
          const p = s.players.find(x => x.id === id);
          if (!p || p.removed) throw new Error('A player in the draw is no longer in the session. Draw again.');
          if (!p.active) throw new Error(p.name + ' is checked out. Draw again.');
          if (teamed.has(id)) throw new Error(p.name + ' already has a partner. Draw again.');
          if (seen.has(id)) throw new Error(p.name + ' is in two teams. Draw again.');
          seen.add(id);
        }
      }
      pairs.forEach(pr => s.teams.push({ id: rid(), p1: pr[0], p2: pr[1] }));
      s.log = s.log || []; s.log.push({ at: Date.now(), msg: 'Drew ' + pairs.length + ' fixed team' + (pairs.length === 1 ? '' : 's') + '.' });
      regenUpcoming(s); break;
    }
    case 'setTopSeed': {
      // Start on the top court: two players who start together as partners on the top court in round 1 (ladder formats).
      if (isSingles(s)) throw new Error('Starting a pair on the top court is for doubles.');
      if (s.rounds.some(r => r.status !== 'upcoming')) throw new Error('Round 1 has already been played, so the top-court start no longer applies.');
      if (a.clear) { delete s.settings.topSeed; regenUpcoming(s); break; }
      if (!a.p1 || !a.p2 || a.p1 === a.p2) throw new Error('Pick two different players.');
      for (const id of [a.p1, a.p2]) {
        const p = s.players.find(x => x.id === id);
        if (!p || p.removed) throw new Error('Player not found.');
        if (!p.active) throw new Error(p.name + ' is checked out.');
        const tm = s.teams.find(x => x.p1 === id || x.p2 === id);
        if (tm && ![tm.p1, tm.p2].every(x => x === a.p1 || x === a.p2)) throw new Error(p.name + ' is on a fixed team with someone else. Split that team first.');
      }
      s.settings.topSeed = [a.p1, a.p2]; regenUpcoming(s); break;
    }
    case 'unsetTeam': s.teams = s.teams.filter(tm => tm.id !== a.teamId); regenUpcoming(s); break;
    case 'setCourts': {
      applyCourtChange(s, a.courts || [], !!a.reassignCurrent);
      break;
    }
    case 'leavePlayer': {
      leavePlayer(s, a, str);
      break;
    }
    case 'settings': {
      const st = a.settings || {}; const o = s.settings;
      if ([11, 15, 21].includes(+st.gameTo) || (+st.gameTo >= 5 && +st.gameTo <= 50)) o.gameTo = +st.gameTo;
      if (+st.winBy >= 1 && +st.winBy <= 5) o.winBy = +st.winBy;
      if (st.timeCapMin != null) o.timeCapMin = Math.max(0, Math.min(120, +st.timeCapMin || 0));
      for (const k of ['autoAdvance', 'preferMixed', 'medalCounts', 'allowPlayerScores']) if (st[k] != null) o[k] = !!st[k];
      if (st.seedBySkill != null) {
        // PP-67: seed Round 1 by skill. Can change only before the first round starts; the Round 1 preview follows it.
        const v = !!st.seedBySkill;
        if ((o.seedBySkill === true) !== v) {
          if (s.rounds.some(r => r.status !== 'upcoming')) throw new Error('Seeding Round 1 by skill can only be changed before the first round starts.');
          if (v) o.seedBySkill = true; else delete o.seedBySkill;
          s.log = s.log || []; s.log.push({ at: Date.now(), msg: 'Seed Round 1 by skill ' + (v ? 'on' : 'off') + '.' });
          regenUpcoming(s);
        }
      }
      if (st.regOpen != null) o.regOpen = !!st.regOpen; // player-link self-registration; unset means open
      if (st.selfCheck != null) o.selfCheck = !!st.selfCheck; // players check in/out and leave early from their phone; unset means allowed
      if (['auto', 'singles', 'off'].includes(st.smallCourt)) o.smallCourt = st.smallCourt;
      if (st.gameType != null) {
        // Singles / Doubles: set it before the first round starts (games already played can't change shape).
        if (!['singles', 'doubles'].includes(st.gameType)) throw new Error('Unknown game type.');
        if ((o.gameType || 'doubles') !== st.gameType) {
          if (s.rounds.some(r => r.status !== 'upcoming')) throw new Error('Singles or doubles can only be changed before the first round starts.');
          o.gameType = st.gameType; s.log = s.log || []; s.log.push({ at: Date.now(), msg: 'Game type set to ' + st.gameType + '.' });
          // the Discovery ladder splits partners, so singles uses the Up & down ladder instead
          if (st.gameType === 'singles' && DOUBLES_ONLY_FMTS.includes(o.format)) o.format = 'ladder';
          regenUpcoming(s);
        }
      }
      let regen = st.preferMixed != null || st.smallCourt != null;
      // Championship Court tracking and bottom-court sit-outs (ladder formats, doubles)
      if (st.champOn != null) o.champOn = !!st.champOn;
      if (st.champWins != null) { if (![2, 3, 4, 5].includes(+st.champWins)) throw new Error('Wins needed must be 2 to 5.'); o.champWins = +st.champWins; }
      if (st.bottomSit !== undefined) { const v = st.bottomSit === null || st.bottomSit === 'auto' ? null : !!st.bottomSit; const was = o.bottomSit === true || o.bottomSit === false ? o.bottomSit : null; if (v !== was) { if (v === null) delete o.bottomSit; else o.bottomSit = v; regen = true; } }
      if (st.format != null) { if (!FORMATS.includes(st.format)) throw new Error('Unknown format.'); if (o.format !== st.format) { o.format = st.format; regen = true; } if (a.pickNext && s.nextMode !== 'regular') { s.nextMode = 'regular'; regen = true; } }
      if (st.rankBy != null) { if (!S.RANK_BY.includes(st.rankBy)) throw new Error('Unknown ranking.'); if ((o.rankBy || 'wins') !== st.rankBy) { o.rankBy = st.rankBy; regen = true; s.log = s.log || []; s.log.push({ at: Date.now(), msg: 'Ranking changed to ' + ({ wins: 'wins', points: 'total points', diff: 'point differential' })[st.rankBy] + '.' }); } }
      if (st.perGame !== undefined) {
        // Totals / Per game. true or false is the organizer's pick and sticks; 'auto' (or null) goes back to the automatic default.
        const v = (st.perGame === 'auto' || st.perGame === null) ? null : st.perGame;
        if (v !== null && v !== true && v !== false) throw new Error('Unknown standings view.');
        const was = o.perGame === true || o.perGame === false ? o.perGame : null;
        if (v !== was) {
          if (v === null) delete o.perGame; else o.perGame = v;
          regen = true; s.log = s.log || [];
          s.log.push({ at: Date.now(), msg: v === null ? 'Standings view set to automatic.' : 'Standings view changed to ' + (v ? 'per game' : 'totals') + '.' });
        }
      }
      for (const k of ['bestOf', 'bestOfMedal']) if (st[k] != null) { if (![1, 3, 5].includes(+st[k])) throw new Error('Match length must be a single game, best of 3 or best of 5.'); if (o[k] !== +st[k]) { o[k] = +st[k]; applyBestOfToUpcoming(s); } }
      if (Array.isArray(st.courtOrder)) { const ord = st.courtOrder.map(x => parseInt(x, 10)).filter((x, i, a) => x > 0 && x < 1000 && a.indexOf(x) === i); if (JSON.stringify(ord) !== JSON.stringify(o.courtOrder || [])) { o.courtOrder = ord; if (resultsDriven(fmtOf(s))) regen = true; } }
      if (regen) regenUpcoming(s);
      break;
    }
    case 'rename': { const n = cleanName(a.name, NAME_MAX.session); if (n) s.name = n; break; }
    case 'setDate': { const d = cleanDate(a.date), t = d ? cleanTime(a.time) : null; if (a.date && !d) throw new Error('Pick a valid date.'); if (d) s.date = d; else delete s.date; if (t) s.time = t; else delete s.time; break; }
    case 'start': {
      if (cur(s)) throw new Error('Session already running.');
      if (eventOf(s).cancelled) throw new Error('This session is cancelled. Undo the cancel first.');
      if (!s.courts.length) throw new Error('Add at least one court number first.');
      if (active(s).length < 2) throw new Error('Check in at least 2 players first.');
      s.nextMode = 'regular'; advance(s, false); break;
    }
    case 'advance': advance(s, !!a.force); break;
    case 'regenUpcoming': { const u = upc(s); if (u) s.rounds.splice(s.rounds.indexOf(u), 1); if (s.nextMode === 'none') s.nextMode = 'regular'; regenUpcoming(s); if (!upc(s)) throw new Error(s.lastNote || 'Could not build a round.'); break; }
    case 'setNextMode': { if (!['regular', 'bonus'].includes(a.mode)) throw new Error('bad mode'); s.nextMode = a.mode; const u = upc(s); if (u) s.rounds.splice(s.rounds.indexOf(u), 1); regenUpcoming(s); break; }
    case 'medal': {
      s.medalFormat = !isSingles(s) && ['individuals', 'mixed', 'teams'].includes(a.format) ? a.format : 'individuals';
      const r = genRound(s, 'medal');
      const u = upc(s); if (u) s.rounds.splice(s.rounds.indexOf(u), 1);
      s.rounds.push(r); break;
    }
    case 'cancelMedal': { const u = upc(s); if (u && u.type === 'medal') s.rounds.splice(s.rounds.indexOf(u), 1); s.nextMode = 'regular'; regenUpcoming(s); break; }
    case 'score': case 'setScoreAdmin': {
      const { r, m } = findMatch(s, a.matchId); if (!m) throw new Error('Game not found.');
      // PP-61: Rated match / Tournament match on the game (organizer saves only; a player's own picks stay in their Play History)
      if (isAdmin) for (const k of ['rated', 'tournament']) if (a[k] !== undefined) { if (a[k]) m[k] = true; else delete m[k]; }
      if (!isAdmin && !s.settings.allowPlayerScores) throw Object.assign(new Error('The organizer is entering scores for this session.'), { code: 403 });
      if (!isAdmin && r.status !== 'playing') throw new Error('Only games in the current round can be scored here. Ask the organizer to fix older games.');
      if (!isAdmin) {
        if (!a.me) throw Object.assign(new Error(NEED_ME), { code: 403 });
        if (!inMatch(m, a.me)) throw Object.assign(new Error(NOT_YOURS), { code: 403 });
      }
      const old = snapOf(m);
      const who = str(a.by) || (isAdmin ? 'Organizer' : 'Player');
      const live = !s.ended && r.status === 'playing';
      if (m.kind === 'cutthroat') {
        const sc = (a.scores || []).map(x => parseInt(x, 10));
        if (sc.length !== 3 || sc.some(x => !(x >= 0 && x < 100))) throw new Error('Enter all three scores.');
        if (!isAdmin && m.status === 'final' && a.baseAt !== m.at) throw Object.assign(new Error('Someone already entered this score.'), { code: 409, current: m });
        m.scores = sc; m.s1 = Math.max(...sc); m.s2 = 0;
      } else if (bestOfOf(m) > 1) {
        const done = scoreSeries(s, r, m, a, isAdmin);
        if (!done) { recordChange(m, old, who); if (live) refreshProvisional(s); break; }
      } else {
        const s1 = parseInt(a.s1, 10), s2 = parseInt(a.s2, 10);
        const err = validScore(s, s1, s2, !!a.capped || isAdmin && a.force);
        if (err) throw new Error(err);
        if (!isAdmin && m.status === 'final' && a.baseAt !== m.at && !(m.s1 === s1 && m.s2 === s2)) throw Object.assign(new Error(`A score was already entered: ${m.s1}-${m.s2}. Replace it?`), { code: 409, current: m });
        m.s1 = s1; m.s2 = s2; m.capped = !!a.capped;
      }
      if (bestOfOf(m) > 1 && m.kind !== 'cutthroat') { recordChange(m, old, who); if (live) { refreshProvisional(s); maybeAutoAdvance(s); } break; }
      m.status = 'final'; m.by = who; m.at = Date.now();
      recordChange(m, old, who);
      s.log.push({ at: Date.now(), msg: `Court ${m.court}: ${m.kind === 'cutthroat' ? m.scores.join('-') : m.s1 + '-' + m.s2} entered by ${m.by}` });
      if (live) { refreshProvisional(s); maybeAutoAdvance(s); }
      break;
    }
    case 'revertScore': {
      const { r, m } = findMatch(s, a.matchId); if (!m) throw new Error('Game not found.');
      const idx = parseInt(a.idx, 10), h = Array.isArray(m.hist) ? m.hist[idx] : null;
      if (!h || h.at !== a.histAt) throw new Error('That history entry changed. Reload and try again.');
      if (!h.from || !h.from.final) throw new Error('There is no earlier score to restore for that entry.');
      const old = snapOf(m);
      restoreSnap(m, h.from);
      const nw = snapOf(m);
      pushHist(m, { at: Date.now(), by: 'Organizer', op: 'revert', from: old.final ? old : null, to: nw });
      s.log = s.log || [];
      s.log.push({ at: Date.now(), msg: `Court ${m.court}: score reverted to ${m.kind === 'cutthroat' ? (m.scores || []).join('-') : m.s1 + '-' + m.s2} by Organizer` });
      if (!s.ended && r.status === 'playing') refreshProvisional(s);
      break;
    }
    case 'setMatchBestOf': {
      const { r, m } = findMatch(s, a.matchId); if (!m) throw new Error('Game not found.');
      if (![1, 3, 5].includes(+a.bestOf)) throw new Error('Pick a single game, best of 3 or best of 5.');
      if (m.kind === 'cutthroat') throw new Error('Cut-throat games are always a single game.');
      if (r.status === 'done' || m.status === 'final' || (m.games && m.games.length)) throw new Error('This match already has scores. Clear them first to change its length.');
      m.bestOf = +a.bestOf; break;
    }
    case 'clearScore': { const { r, m } = findMatch(s, a.matchId); if (!m) throw new Error('Game not found.'); const old = snapOf(m); m.s1 = m.s2 = null; m.scores = null; m.games = null; m.status = 'pending'; m.by = null; m.at = null; m.capped = false; recordChange(m, old, 'Organizer'); if (!s.ended && r.status === 'playing') refreshProvisional(s); break; }
    case 'swap': {
      // swap two players within a round (sub a sitter in, or move players between courts)
      const r = s.rounds.find(x => x.id === a.roundId); if (!r) throw new Error('Round not found.');
      const A = a.a, B = a.b; if (!A || !B || A === B) throw new Error('Pick two players.');
      const place = id => { for (const m of r.matches) for (const k of ['t1', 't2']) { const i = m[k].indexOf(id); if (i >= 0) return { m, k, i }; } const i = r.sitting.indexOf(id); return i >= 0 ? { sit: true, i } : null; };
      const pa = place(A), pb = place(B);
      if (!pa && !pb) throw new Error('Neither player is in this round.');
      const put = (p, id) => { if (p.sit) r.sitting[p.i] = id; else p.m[p.k][p.i] = id; };
      if (pa && pb) { put(pa, B); put(pb, A); }
      else if (pa) { put(pa, B); if (pa.sit) {} else r.sitting.push(A); r.sitting = r.sitting.filter((x, i, arr) => arr.indexOf(x) === i); }
      else { put(pb, A); r.sitting.push(B); r.sitting = r.sitting.filter((x, i, arr) => arr.indexOf(x) === i); }
      // a player brought in from outside (not checked in / not in round) should not remain sitting twice
      r.sitting = r.sitting.filter(id => !r.matches.some(m => [...m.t1, ...m.t2].includes(id)));
      r.matches.forEach(m => { if (m.status === 'final' && r.status === 'playing') {} });
      r.edited = true; break;
    }
    case 'startTimer': { const r = cur(s); if (r) r.startedAt = Date.now(); break; }
    case 'reset': { if (a.confirm !== 'RESET') throw new Error('Type RESET to confirm.'); s.rounds = []; s.log = []; s.nextMode = 'regular'; break; }
    case 'setEvent': setEvent(s, a); if (actSig(s) !== sig0) regenUpcoming(s); break;
    case 'cancelSession': setCancelled(s, a.on !== false); break;
    case 'setRsvp': setRsvp(s, a); if (actSig(s) !== sig0) regenUpcoming(s); break;
    default: throw new Error('Unknown action');
  }
  if (isAdmin && t !== 'undo' && t !== 'deleteSession') { const before = actSig(s); settleAttendance(s); if (actSig(s) !== before) regenUpcoming(s); }
  syncChampion(s);
}
const yn0 = v => v ? 'yes' : 'no';
// Local wall-clock time of the exporting device, e.g. "2026-12-07 12:37 PM" (entered_at stays UTC so imports round-trip).
// Scoring progress for one round: games with a final score out of all games on court.
function roundProgress(r) {
  const ms = (r && r.matches) || [];
  return { scored: ms.filter(m => m.status === 'final').length, total: ms.length };
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dayText(ms) { const d = new Date(ms); return DAYS[d.getDay()] + ' ' + MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear(); }
// Plain-text results for sharing: name, date, top 3 (podium when the gold match is final, else the standings), each player's W-L, and an optional spectator link.
function resultsText(s, opts = {}) {
  const all = (s.standings || S.computeStandings(s)).filter(x => !x.removed && (x.gp > 0 || x.active)), st = all.some(x => x.gp > 0) ? all : [];
  const played = st.filter(x => x.gp > 0);
  const name = id => (s.players.find(p => p.id === id) || {}).name || '?';
  const side = ids => ids.map(name).join(' & ');
  const lines = [s.name || 'Pickleball session'];
  const when = s.ended && s.endedAt ? s.endedAt : (s.rounds.find(r => r.startedAt) || {}).startedAt || s.created;
  if (when) lines.push(dayText(when));
  const done = s.rounds.filter(r => r.status === 'done' || (r.status === 'playing' && roundComplete(r))).length;
  const live = s.rounds.find(r => r.status === 'playing' && !roundComplete(r) && r.matches.some(m => m.status === 'final'));
  lines.push(s.ended ? 'Final results' : live ? 'Standings after round ' + live.n + ' (in progress)' : 'Standings after ' + done + ' completed round' + (done === 1 ? '' : 's'));
  const med = s.rounds.filter(r => r.type === 'medal' && r.status !== 'upcoming').pop();
  const g = med && med.matches.find(m => m.medal === 'gold' && m.status === 'final');
  const top = [];
  if (g) {
    const W = m => m.s1 > m.s2 ? m.t1 : m.t2, L = m => m.s1 > m.s2 ? m.t2 : m.t1;
    const b = med.matches.find(m => m.medal === 'bronze' && m.status === 'final');
    top.push(side(W(g)), side(L(g))); if (b) top.push(side(W(b)));
  } else played.slice(0, 3).forEach(x => top.push(x.name));
  if (top.length) { lines.push('', 'Top 3'); top.forEach((t, i) => lines.push((i + 1) + '. ' + t)); }
  if (st.length) { lines.push('', 'Wins-losses'); st.forEach(x => lines.push(x.name + ' ' + x.w + '-' + x.l)); }
  else lines.push('', 'No games yet.');
  if (opts.link) lines.push('', 'Scores and standings: ' + opts.link);
  return lines.join('\n');
}
function localStamp(ms) {
  if (!ms) return '';
  const d = new Date(ms), p = n => String(n).padStart(2, '0'), h = d.getHours();
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + ((h % 12) || 12) + ':' + p(d.getMinutes()) + ' ' + (h < 12 ? 'AM' : 'PM');
}
function csv(s) {
  const nm = id => (s.players.find(p => p.id === id) || {}).name || '?';
  const q = v => '"' + String(v).replace(/"/g, '""') + '"';
  const rows = [['round', 'type', 'court', 'kind', 'medal', 'team1', 'team2', 'score1', 'score2', 'status', 'capped', 'entered_by', 'entered_at', 'format', 'bestof', 'games', 'edited', 'entered_local']];
  for (const r of s.rounds) for (const m of r.matches) rows.push([r.n, r.type, m.court, m.kind, m.medal || '', m.t1.map(nm).join(' & '), m.t2.map(nm).join(' & '), m.kind === 'cutthroat' ? (m.scores || []).join('/') : (m.s1 ?? ''), m.kind === 'cutthroat' ? '' : (m.s2 ?? ''), r.status === 'upcoming' ? 'upcoming' : m.status, m.capped ? 'yes' : '', m.by || '', m.at ? new Date(m.at).toISOString() : '', r.format || '', bestOfOf(m) > 1 ? bestOfOf(m) : '', (m.games || []).map(g => g[0] + '-' + g[1] + (g[2] ? 'c' : '')).join('/'), isEdited(m) ? 'yes' : '', localStamp(m.at)]);
  // The trailing columns are new: win %, PD and PF per game, whether per-game ranking is in use, and the category medals.
  const stRows = S.computeStandings(s), pgUse = S.perGameOn(s, stRows);
  const f1 = v => (Math.round(v * 10) / 10).toFixed(1);
  rows.push([]); rows.push(['standings_rank', 'player', 'gender', 'W', 'L', 'PF', 'PA', 'PD', 'games', 'sits', 'win_pct', 'pd_per_game', 'pf_per_game', 'ranked_per_game', 'medal_wins', 'medal_pd', 'medal_pf']);
  stRows.forEach((x, i) => rows.push([i + 1, x.name, x.g, x.w, x.l, x.pf, x.pa, x.pd, x.gp, x.sits, x.w + x.l ? Math.round(x.pct * 100) : '', x.gm ? f1(x.pdg) : '', x.gm ? f1(x.pfg) : '', yn0(pgUse), x.medals.w || '', x.medals.pd || '', x.medals.pf || '']));
  // Extra sections so an import can rebuild sitters, fixed teams, roster and settings.
  // Older exports stop after standings; importCsv accepts both shapes.
  const yn = v => v ? 'yes' : 'no';
  const stt = s.settings || {};
  rows.push([]);
  rows.push(['session', 'name', 'gameTo', 'winBy', 'timeCapMin', 'preferMixed', 'smallCourt', 'medalCounts', 'allowPlayerScores', 'nextMode', 'medalFormat', 'format', 'courtOrder', 'rankBy', 'bestOf', 'bestOfMedal', 'perGame', 'champOn', 'champWins', 'bottomSit']);
  rows.push(['session', s.name || '', stt.gameTo, stt.winBy, stt.timeCapMin, yn(stt.preferMixed), stt.smallCourt || 'auto', yn(stt.medalCounts), yn(stt.allowPlayerScores !== false), s.nextMode || '', s.medalFormat || '', fmtOf(s), (stt.courtOrder || []).join(' '), S.RANK_BY.includes(stt.rankBy) ? stt.rankBy : 'wins', clampBest(stt.bestOf), clampBest(stt.bestOfMedal), stt.perGame === true ? 'on' : stt.perGame === false ? 'off' : 'auto', yn(stt.champOn), champWinsOf(stt), stt.bottomSit === true ? 'on' : stt.bottomSit === false ? 'off' : 'auto']);
  rows.push([]);
  rows.push(['team', 'player1', 'player2']);
  for (const t of s.teams || []) rows.push(['team', nm(t.p1), nm(t.p2)]);
  rows.push([]);
  rows.push(['sitting', 'round', 'type', 'status', 'players']);
  for (const r of s.rounds) rows.push(['sitting', r.n, r.type, r.status, (r.sitting || []).map(nm).join(' & ')]);
  rows.push([]);
  rows.push(['roster', 'player', 'gender', 'active']);
  for (const p of (s.players || []).filter(x => !x.removed)) rows.push(['roster', p.name, p.g || '', yn(p.active !== false)]);
  return rows.map(r => r.map(q).join(',')).join('\r\n');
}

function parseCsvText(text) {
  text = String(text == null ? '' : text);
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows = [];
  let field = '', row = [], q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); field = ''; row = []; }
    else field += c;
  }
  if (q || field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
const hdr = h => String(h == null ? '' : h).trim().toLowerCase().replace(/[\s-]+/g, '_');
const cell = (row, map, name, fallback) => {
  if (map[name] != null) return row[map[name]] == null ? '' : String(row[map[name]]).trim();
  if (fallback != null && map[fallback] != null) return row[map[fallback]] == null ? '' : String(row[map[fallback]]).trim();
  return '';
};
const isYes = v => /^(yes|y|true|1)$/i.test(String(v == null ? '' : v).trim());
const splitNames = s => String(s == null ? '' : s).split(/\s*(?:&|·)\s*/).map(x => x.replace(/[<>]/g, '').trim()).filter(Boolean);
function headerMap(row) {
  const m = {};
  row.forEach((h, i) => { const k = hdr(h); if (k && m[k] == null) m[k] = i; });
  return m;
}
const SECTION = {
  round: 'matches', type: 'matches',
  standings_rank: 'standings', standings: 'standings',
  session: 'session',
  team: 'teams',
  sitting: 'sitting',
  roster: 'roster'
};

function importCsv(text, opts) {
  const notes = [];
  let rows;
  try { rows = parseCsvText(text); }
  catch (e) { throw new Error('That file could not be read as a CSV.'); }
  const sections = { matches: [], standings: [], session: [], teams: [], sitting: [], roster: [] };
  let kind = null, map = null;
  const sectionOf = row => {
    const a = hdr(row[0]), b = hdr(row[1] || '');
    if (a === 'round' && (b === 'type' || b === 'court' || b === 'kind' || !String(row[1] || '').trim())) return 'matches';
    if (a === 'standings_rank' || a === 'standings' || (a === 'rank' && b === 'player')) return 'standings';
    if (a === 'session' && (b === 'name' || b === 'gameto' || b === 'game_to')) return 'session';
    if (a === 'team' && (b === 'player1' || b === 'player_1' || b === 'player')) return 'teams';
    if (a === 'sitting' && (b === 'round' || b === 'type' || b === 'players' || b === 'status')) return 'sitting';
    if (a === 'roster' && (b === 'player' || b === 'name' || b === 'gender')) return 'roster';
    return null;
  };
  for (const raw of rows) {
    const row = raw.map(x => (x == null ? '' : String(x)));
    if (row.every(x => !String(x).trim())) continue;
    const sec = sectionOf(row);
    if (sec) { kind = sec; map = headerMap(row); continue; }
    if (!kind) {
      if (!sections.matches.length && row.length >= 8 && /^\d+$/.test(String(row[0]).trim())) {
        kind = 'matches';
        map = headerMap(['round', 'type', 'court', 'kind', 'medal', 'team1', 'team2', 'score1', 'score2', 'status', 'capped', 'entered_by', 'entered_at']);
      } else continue;
    }
    if (kind && map) sections[kind].push({ row, map });
  }
  if (!sections.matches.length && !sections.standings.length && !sections.roster.length) {
    throw new Error('That file does not look like a results CSV from this app. Export one from the Data tab, then try again.');
  }

  const fallbackName = (opts && opts.name) ? cleanName(String(opts.name).replace(/\.csv$/i, ''), NAME_MAX.session) : '';
  const sessRow = sections.session[0];
  const sessName = sessRow ? (cleanName(cell(sessRow.row, sessRow.map, 'name'), NAME_MAX.session) || fallbackName) : fallbackName;
  const s = newSessionObj(rid(), null, sessName || 'Imported session', false);
  s.log = [];
  const idOf = {};
  const ensurePlayer = (name, g) => {
    const n = cleanName(name, NAME_MAX.player);
    if (!n || n === '?' || /^(sitting|session|team|roster|round|standings_rank)$/i.test(n)) return null;
    const k = n.toLowerCase();
    if (idOf[k]) {
      const p = s.players.find(x => x.id === idOf[k]);
      if (p && !p.g && g) p.g = g;
      return idOf[k];
    }
    const p = { id: rid(), name: n, g: ['M', 'F'].includes(g) ? g : '', active: true, removed: false, joinedAt: Date.now() };
    s.players.push(p);
    idOf[k] = p.id;
    return p.id;
  };

  for (const { row, map: hm } of sections.roster) {
    const name = cell(row, hm, 'player') || cell(row, hm, 'name');
    const g = (cell(row, hm, 'gender') || cell(row, hm, 'g') || '').toUpperCase().slice(0, 1);
    const id = ensurePlayer(name, ['M', 'F'].includes(g) ? g : '');
    if (!id) continue;
    const act = cell(row, hm, 'active');
    if (act) s.players.find(p => p.id === id).active = isYes(act);
  }
  for (const { row, map: hm } of sections.standings) {
    const name = cell(row, hm, 'player') || cell(row, hm, 'name');
    const g = (cell(row, hm, 'gender') || cell(row, hm, 'g') || '').toUpperCase().slice(0, 1);
    ensurePlayer(name, ['M', 'F'].includes(g) ? g : '');
  }

  const roundsByKey = new Map();
  const courts = new Set();
  let skippedRows = 0;
  const isMatchHeader = map => map.round != null || map.team1 != null;
  for (const { row, map: hm } of sections.matches) {
    if (!isMatchHeader(hm)) { skippedRows++; continue; }
    const n = parseInt(cell(row, hm, 'round'), 10);
    if (!Number.isFinite(n) || n <= 0) { skippedRows++; continue; }
    const typeRaw = (cell(row, hm, 'type') || 'regular').toLowerCase();
    const type = typeRaw === 'bonus' || typeRaw === 'medal' ? typeRaw : 'regular';
    const key = n + ':' + type;
    if (!roundsByKey.has(key)) {
      roundsByKey.set(key, { id: rid(), n, type, status: 'done', createdAt: Date.now(), startedAt: null, notes: [], sitting: [], matches: [] });
      const fr = (cell(row, hm, 'format') || '').toLowerCase();
      if (type === 'regular' && FORMATS.includes(fr)) roundsByKey.get(key).format = fr;
    }
    const r = roundsByKey.get(key);
    let kind = (cell(row, hm, 'kind') || 'doubles').toLowerCase().replace(/[-_\s]/g, '');
    if (kind === 'cut-throat' || kind === 'cutthroat') kind = 'cutthroat';
    if (kind !== 'singles' && kind !== 'cutthroat') kind = 'doubles';
    const t1 = splitNames(cell(row, hm, 'team1')).map(nm0 => ensurePlayer(nm0)).filter(Boolean);
    const t2 = splitNames(cell(row, hm, 'team2')).map(nm0 => ensurePlayer(nm0)).filter(Boolean);
    if (kind === 'cutthroat') {
      if (t1.length + t2.length < 2) { skippedRows++; notes.push('Skipped a cut-throat game in round ' + n + ' (needed player names).'); continue; }
    } else if (kind === 'singles') {
      if (t1.length < 1 || t2.length < 1) { skippedRows++; notes.push('Skipped a singles game in round ' + n + ' (needed two players).'); continue; }
    } else if (t1.length < 1 || t2.length < 1) { skippedRows++; notes.push('Skipped a game in round ' + n + ' (needed team names).'); continue; }
    const court = parseInt(cell(row, hm, 'court'), 10);
    const courtN = (court > 0 && court < 1000) ? court : 0;
    if (courtN) courts.add(courtN);
    const medalRaw = cell(row, hm, 'medal').toLowerCase();
    const medal = medalRaw === 'gold' || medalRaw === 'bronze' ? medalRaw : null;
    const statusRaw = cell(row, hm, 'status').toLowerCase();
    let status = 'pending';
    if (statusRaw === 'upcoming') { r.status = 'upcoming'; status = 'pending'; }
    else if (statusRaw === 'skipped') status = 'skipped';
    else if (statusRaw === 'final' || statusRaw === 'done') status = 'final';
    else if (statusRaw === 'pending' || statusRaw === 'playing') status = 'pending';
    else if (cell(row, hm, 'score1') !== '' || cell(row, hm, 'score2') !== '') status = 'final';
    const capped = isYes(cell(row, hm, 'capped'));
    const by = cell(row, hm, 'entered_by').slice(0, 40);
    const atRaw = cell(row, hm, 'entered_at');
    let at = null;
    if (atRaw) { const d = Date.parse(atRaw); if (!Number.isNaN(d)) at = d; }
    const m = { id: rid(), court: courtN || '', kind, t1, t2: kind === 'cutthroat' ? [] : t2, medal, s1: null, s2: null, scores: null, status, capped: !!capped, by: by || null, at };
    if (kind === 'cutthroat') {
      m.t1 = t1.concat(t2);
      m.t2 = [];
      const sc = (cell(row, hm, 'score1') || '').split(/[\/|,]/).map(x => parseInt(x, 10));
      if (status === 'final') {
        if (sc.length >= 3 && sc.slice(0, 3).every(x => x >= 0 && x < 100)) {
          m.scores = sc.slice(0, 3); m.s1 = Math.max(...m.scores); m.s2 = 0;
        } else {
          m.status = 'pending';
          notes.push('Round ' + n + ' court ' + (courtN || '?') + ': cut-throat scores were not readable, left blank.');
        }
      }
    } else if (status === 'final') {
      const s1 = parseInt(cell(row, hm, 'score1'), 10), s2 = parseInt(cell(row, hm, 'score2'), 10);
      if (Number.isInteger(s1) && Number.isInteger(s2) && s1 >= 0 && s2 >= 0) { m.s1 = s1; m.s2 = s2; }
      else { m.status = 'pending'; notes.push('Round ' + n + ' court ' + (courtN || '?') + ': score was not readable, left blank.'); }
    }
    const bo = clampBest(cell(row, hm, 'bestof'));
    if (bo > 1 && kind !== 'cutthroat') {
      m.bestOf = bo;
      const gs = cell(row, hm, 'games').split('/').map(x => x.trim().match(/^(\d+)-(\d+)(c?)$/)).filter(Boolean).map(x => [+x[1], +x[2], x[3] ? 1 : 0]);
      if (gs.length) {
        m.games = gs; m.capped = gs.some(g => g[2]);
        const w1 = gs.filter(g => g[0] > g[1]).length, w2 = gs.length - w1, need = winsNeeded(bo);
        if (w1 >= need || w2 >= need) { m.s1 = w1; m.s2 = w2; m.status = m.status === 'skipped' ? 'skipped' : 'final'; } else { m.s1 = m.s2 = null; if (m.status === 'final') m.status = 'pending'; }
      }
    } else if (kind !== 'cutthroat') m.bestOf = 1;
    r.matches.push(m);
    if (m.status === 'final' && m.at) s.log.push({ at: m.at, msg: 'Court ' + m.court + ': ' + (m.kind === 'cutthroat' && m.scores ? m.scores.join('-') : (m.s1 + '-' + m.s2)) + ' entered by ' + (m.by || 'import') });
  }
  if (skippedRows) notes.push('Skipped ' + skippedRows + ' unreadable game row' + (skippedRows === 1 ? '' : 's') + '.');

  s.rounds = [...roundsByKey.values()].sort((a, b) => a.n - b.n || String(a.type).localeCompare(b.type));
  // Infer round status: a later round means earlier ones are done; pending leftovers become skipped.
  const lastIdx = s.rounds.length - 1;
  s.rounds.forEach((r, i) => {
    if (r.status === 'upcoming') return;
    const pending = r.matches.some(m => m.status === 'pending');
    if (i < lastIdx && s.rounds[i + 1].status !== 'upcoming' || (i < lastIdx && s.rounds.some((x, j) => j > i && x.status !== 'upcoming'))) {
      r.matches.forEach(m => { if (m.status === 'pending') m.status = 'skipped'; });
      r.status = 'done';
    } else if (pending) r.status = 'playing';
    else r.status = 'done';
  });
  // If the last non-upcoming has all scores and there is an upcoming, that's fine (done + upcoming).
  // If the last non-upcoming is all scored and no upcoming, leave it done (or playing — original may have been between rounds).
  const playing = s.rounds.filter(r => r.status === 'playing');
  if (playing.length > 1) {
    playing.slice(0, -1).forEach(r => { r.matches.forEach(m => { if (m.status === 'pending') m.status = 'skipped'; }); r.status = 'done'; });
  }

  if (sections.sitting.length) {
    const byN = new Map(s.rounds.map(r => [r.n + ':' + r.type, r]));
    const byNOnly = new Map();
    s.rounds.forEach(r => { if (!byNOnly.has(r.n)) byNOnly.set(r.n, r); });
    for (const { row, map: hm } of sections.sitting) {
      const n = parseInt(cell(row, hm, 'round'), 10);
      const typeRaw = (cell(row, hm, 'type') || '').toLowerCase();
      const r = (typeRaw && byN.get(n + ':' + typeRaw)) || byNOnly.get(n);
      if (!r) continue;
      r.sitting = splitNames(cell(row, hm, 'players') || cell(row, hm, 'names') || '').map(nm0 => ensurePlayer(nm0)).filter(Boolean);
      const st = cell(row, hm, 'status').toLowerCase();
      if (st === 'upcoming' || st === 'playing' || st === 'done') r.status = st;
    }
  } else if (s.rounds.length) {
    inferSitters(s, sections.standings, notes);
  }

  if (sections.teams.length) {
    for (const { row, map: hm } of sections.teams) {
      const a = ensurePlayer(cell(row, hm, 'player1') || splitNames(cell(row, hm, 'players'))[0]);
      const b = ensurePlayer(cell(row, hm, 'player2') || splitNames(cell(row, hm, 'players'))[1]);
      if (a && b && a !== b && !s.teams.some(t => (t.p1 === a && t.p2 === b) || (t.p1 === b && t.p2 === a))) s.teams.push({ id: rid(), p1: a, p2: b });
    }
  } else if (s.rounds.length) notes.push('Fixed teams were not in this CSV, so none were imported. You can add them again on the Players tab.');

  s.courts = [...courts].sort((a, b) => a - b);
  if (sessRow) {
    const hm = sessRow.map, row = sessRow.row;
    const num = (k, lo, hi, d) => { const v = parseInt(cell(row, hm, k), 10); return Number.isFinite(v) && v >= lo && v <= hi ? v : d; };
    const o = s.settings;
    o.gameTo = num('gameto', 5, 50, o.gameTo);
    o.winBy = num('winby', 1, 5, o.winBy);
    if (cell(row, hm, 'timecapmin') !== '') o.timeCapMin = num('timecapmin', 0, 120, o.timeCapMin);
    if (cell(row, hm, 'prefermixed')) o.preferMixed = isYes(cell(row, hm, 'prefermixed'));
    const sc = cell(row, hm, 'smallcourt');
    if (['auto', 'singles', 'off'].includes(sc)) o.smallCourt = sc;
    if (cell(row, hm, 'medalcounts')) o.medalCounts = isYes(cell(row, hm, 'medalcounts'));
    if (cell(row, hm, 'allowplayerscores')) o.allowPlayerScores = isYes(cell(row, hm, 'allowplayerscores'));
    const nm0 = cell(row, hm, 'nextmode');
    if (['regular', 'bonus', 'none'].includes(nm0)) s.nextMode = nm0;
    const fm = cell(row, hm, 'format').toLowerCase();
    if (FORMATS.includes(fm)) o.format = fm;
    if (cell(row, hm, 'bestof') !== '') o.bestOf = clampBest(cell(row, hm, 'bestof'));
    if (cell(row, hm, 'bestofmedal') !== '') o.bestOfMedal = clampBest(cell(row, hm, 'bestofmedal'));
    const rb = cell(row, hm, 'rankby').toLowerCase();
    if (S.RANK_BY.includes(rb)) o.rankBy = rb;
    const pgv = cell(row, hm, 'pergame').toLowerCase();
    if (pgv === 'on' || pgv === 'yes' || pgv === 'true') o.perGame = true; else if (pgv === 'off' || pgv === 'no' || pgv === 'false') o.perGame = false;
    const co = cell(row, hm, 'courtorder');
    if (co) o.courtOrder = co.split(/[^0-9]+/).map(x => parseInt(x, 10)).filter(x => x > 0 && x < 1000);
    const mf = cell(row, hm, 'medalformat');
    if (['individuals', 'mixed', 'teams'].includes(mf)) s.medalFormat = mf;
    if (cell(row, hm, 'champon')) o.champOn = isYes(cell(row, hm, 'champon'));
    const cw = parseInt(cell(row, hm, 'champwins'), 10); if ([2, 3, 4, 5].includes(cw)) o.champWins = cw;
    const bs = cell(row, hm, 'bottomsit').toLowerCase(); if (bs === 'on' || bs === 'yes') o.bottomSit = true; else if (bs === 'off' || bs === 'no') o.bottomSit = false;
  } else {
    inferSettings(s, notes);
  }

  if (s.rounds.some(r => r.type === 'medal') && !s.medalFormat) s.medalFormat = 'individuals';
  const last = [...s.rounds].reverse().find(r => r.status !== 'upcoming');
  if (last && last.type === 'medal') s.nextMode = s.nextMode && s.nextMode !== 'regular' ? s.nextMode : 'none';
  s.log.sort((a, b) => a.at - b.at);
  if (s.log.length > 300) s.log = s.log.slice(-300);

  const unplayed = s.rounds.filter(isUnplayedRound);
  if (unplayed.length) {
    s.rounds = s.rounds.filter(r => !isUnplayedRound(r));
    notes.push('Left out ' + unplayed.length + ' unplayed round' + (unplayed.length === 1 ? '' : 's') + ' with no scores.');
  }
  s.rounds.forEach(r => {
    if (r.status === 'playing' && r.matches.every(m => m.status === 'final' || m.status === 'skipped')) r.status = 'done';
  });
  compareStandings(s, sections.standings, notes);
  if (!s.courts.length) notes.push('No court numbers were in the CSV. Add them on the Courts tab before starting a new round.');
  const games = s.rounds.reduce((n, r) => n + r.matches.length, 0);
  notes.unshift('Imported ' + s.players.length + ' player' + (s.players.length === 1 ? '' : 's') + ', ' + s.rounds.length + ' round' + (s.rounds.length === 1 ? '' : 's') + ' and ' + games + ' game' + (games === 1 ? '' : 's') + '.');
  s.importNotes = notes;
  return { session: s, notes };
}

function inferSitters(s, standings, notes) {
  const sitsWanted = new Map();
  for (const { row, map: hm } of standings) {
    const name = (cell(row, hm, 'player') || cell(row, hm, 'name') || '').trim().toLowerCase();
    const n = parseInt(cell(row, hm, 'sits'), 10);
    if (name && Number.isInteger(n) && n >= 0) sitsWanted.set(name, n);
  }
  const scored = s.rounds.filter(r => r.type !== 'medal' && r.status !== 'upcoming');
  const play = new Map();
  s.players.forEach(p => play.set(p.id, 0));
  for (const r of scored) for (const m of r.matches) for (const id of [...m.t1, ...m.t2]) play.set(id, (play.get(id) || 0) + 1);
  let ambiguous = 0;
  for (const r of scored) {
    const playing = new Set(r.matches.flatMap(m => [...m.t1, ...m.t2]));
    r.sitting = [];
    for (const p of s.players) {
      if (p.removed || playing.has(p.id)) continue;
      const name = p.name.toLowerCase();
      const wanted = sitsWanted.has(name) ? sitsWanted.get(name) : null;
      const nonPlay = scored.length - (play.get(p.id) || 0);
      if (wanted == null) { r.sitting.push(p.id); continue; } // assume present
      if (wanted >= nonPlay && nonPlay > 0) r.sitting.push(p.id);
      else if (wanted > 0 && nonPlay > wanted) {
        // Late-arrival bias: put absences first, sits on the later non-play rounds.
        const already = s.rounds.filter(x => x !== r && x.type !== 'medal' && x.status !== 'upcoming' && (x.sitting || []).includes(p.id)).length;
        const laterNonPlay = scored.filter(x => x.n > r.n && !(x.matches.some(m => [...m.t1, ...m.t2].includes(p.id)))).length;
        // Sit if we still need this many sits in this + later non-play rounds
        if (wanted - already > laterNonPlay) r.sitting.push(p.id);
        else ambiguous++;
      }
    }
  }
  notes.push('Sitters were not listed in this older CSV, so they were inferred from who was not on court and the sit counts in the standings.');
  if (ambiguous) notes.push('If someone left early rather than arrived late, a sit might be on the wrong round. You can fix that with Sub / swap players.');
}

function inferSettings(s, notes) {
  const finals = [];
  for (const r of s.rounds) for (const m of r.matches) if (m.status === 'final' && m.kind !== 'cutthroat' && !m.capped && Number.isInteger(m.s1) && Number.isInteger(m.s2)) finals.push(m);
  if (finals.length) {
    const his = finals.map(m => Math.max(m.s1, m.s2));
    const exact = {};
    for (const t of [11, 15, 21, 7, 9]) exact[t] = his.filter(h => h === t).length;
    let gameTo = [11, 15, 21, 7, 9].sort((a, b) => exact[b] - exact[a] || a - b)[0];
    if (!exact[gameTo]) {
      const near = {};
      for (const t of [11, 15, 21, 7, 9]) near[t] = his.filter(h => h >= t && h - t <= 8).length;
      gameTo = [11, 15, 21, 7, 9].sort((a, b) => near[b] - near[a] || a - b)[0];
      if (near[gameTo]) s.settings.gameTo = gameTo;
    } else s.settings.gameTo = gameTo;
    const tight = finals.some(m => Math.abs(m.s1 - m.s2) === 1 && Math.max(m.s1, m.s2) >= (s.settings.gameTo || 11));
    if (tight) s.settings.winBy = 1;
  }
  notes.push('Game settings (time cap, mixed preference, and similar) were not in this older CSV, so defaults were used' + (finals.length ? ' (game to ' + s.settings.gameTo + ', win by ' + s.settings.winBy + ' inferred from the scores)' : '') + '. You can change them on the Settings tab.');
}

function compareStandings(s, standings, notes) {
  if (!standings.length) return;
  const got = new Map(S.computeStandings(s).map(x => [x.name.toLowerCase(), x]));
  let mismatch = 0, missing = 0;
  for (const { row, map: hm } of standings) {
    const name = (cell(row, hm, 'player') || cell(row, hm, 'name') || '').trim();
    if (!name) continue;
    const g = got.get(name.toLowerCase());
    if (!g) { missing++; continue; }
    const num = k => { const v = parseInt(cell(row, hm, k), 10); return Number.isInteger(v) ? v : null; };
    const w = num('w'), l = num('l'), pf = num('pf'), pa = num('pa'), sits = num('sits'), gp = num('games') != null ? num('games') : num('gp');
    if ((w != null && w !== g.w) || (l != null && l !== g.l) || (pf != null && pf !== g.pf) || (pa != null && pa !== g.pa) || (sits != null && sits !== g.sits) || (gp != null && gp !== g.gp)) mismatch++;
  }
  if (mismatch) notes.push('Standings recomputed from the games differ from the standings printed in the CSV for ' + mismatch + ' player' + (mismatch === 1 ? '' : 's') + ' (often a missing sit or a medal-counts setting). The games themselves were imported; you can edit scores if something looks off.');
}

const api = { eventOf, attendance, rsvpOf, playText, ruleText, cleanLoc, normCount, EV_LOC_MAX, roundProgress, resultsText, loserChoices, validScore, localStamp, champState, syncChampion, champWinsOf, drawTeams, normMaxGames, maxGamesOf, gameLimitSplit, orderedCourts, roundSig, roundComplete, FORMATS, act, publicView, newSessionObj, csv, importCsv, parseCsvText, rid, endSession, reopenSession, parseCourts, courtChangePlan, leavePlayer, cleanName, NAME_MAX, hasPlayed, isSingles, normRating, cleanDate, cleanTime, isEdited, NOT_YOURS, NEED_ME };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PLEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
