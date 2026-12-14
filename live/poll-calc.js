// Find a time polls: pure helpers shared by the poll page (live/poll.js) and the Node tests.
// Grid: Sunday-Saturday, one-hour slots from 8 AM (start) to 10 PM (end); slot = day * 14 + (hour - 8).
// "Who's free at a time": for a block on one day (start in minutes after midnight, length in hours), a responder is
// free the whole time when every grid hour the block touches is in their answer, and free part of the time when only some
// are. Hours outside the grid (before 8 AM or after 10 PM) are not asked in the poll, so they are left out of the check.
(function (root) {
'use strict';
const H0 = 8, NH = 14, DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const hourLabel = x => { const hh = ((x % 24) + 24) % 24; return (hh % 12 || 12) + (hh < 12 ? ' AM' : ' PM'); };
const clockLabel = min => { const hh = Math.floor(min / 60) % 24, mm = min % 60; return (hh % 12 || 12) + (mm ? ':' + String(mm).padStart(2, '0') : '') + (hh < 12 ? ' AM' : ' PM'); };
// Game limit from a poll answer: 1-4, anything else = Any (null).
const normMax = v => { const n = Number(v); return v != null && v !== '' && Number.isInteger(n) && n >= 1 ? Math.min(n, 4) : null; };
const maxLabel = v => { const m = normMax(v); return m == null ? '' : 'max ' + m; };
// Self-reported rating shown next to a name (same look as the session roster): NR, "3.0", "3.75", "5.5+".
function ratingLabel(v) {
  const n = v == null || v === '' ? NaN : Number(v);
  if (!isFinite(n) || n < 2 || n > 8) return 'NR';
  if (n === 5.5) return '5.5+';
  return String(Math.round(n * 1000) / 1000).replace(/^(\d)$/, '$1.0');
}
const ratingOf = (r, gameType) => ratingLabel(gameType === 'singles' ? r.sr : r.dr);
// Grid hours (0..13) a block touches: [startMin, startMin + len*60) overlapping each hour [h, h+1).
function blockHours(startMin, lenH) {
  const a = Math.max(0, Math.round(startMin)), b = a + Math.max(1, Math.min(8, Math.round(lenH || 2))) * 60, out = [];
  for (let k = 0; k < NH; k++) { const h0 = (H0 + k) * 60, h1 = h0 + 60; if (h0 < b && h1 > a) out.push(k); }
  return out;
}
// Day of week (0 = Sunday) of a "YYYY-MM-DD" date, or null.
function dayOfDate(d) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || '')); if (!m) return null; const x = new Date(+m[1], +m[2] - 1, +m[3]); return isNaN(x) ? null : x.getDay(); }
// "HH:MM" -> minutes after midnight, or null.
function minOfTime(t) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; }
// The two lists. list = [{rid, name, slots, max, dr, sr}]. Returns {hours:[k..], whole:[r..], part:[{r, hours:[k..]}], none:[r..]}.
function freeAt(list, day, startMin, lenH) {
  const hours = blockHours(startMin, lenH), whole = [], part = [], none = [];
  for (const r of list || []) {
    const set = new Set(r.slots || []);
    const have = hours.filter(k => set.has(day * NH + k));
    if (hours.length && have.length === hours.length) whole.push(r);
    else if (have.length) part.push({ r, hours: have });
    else none.push(r);
  }
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  whole.sort(byName); part.sort((a, b) => (b.hours.length - a.hours.length) || byName(a.r, b.r)); none.sort(byName);
  return { hours, whole, part, none };
}
// Consecutive grid hours as ranges: [2,3,5] -> "10 AM–12 PM, 1 PM–2 PM".
function hoursText(hs) {
  const out = []; let i = 0; const s = hs.slice().sort((a, b) => a - b);
  while (i < s.length) { let j = i; while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++; out.push(hourLabel(H0 + s[i]) + '–' + hourLabel(H0 + s[j] + 1)); i = j + 1; }
  return out.join(', ');
}
function whenText(day, startMin, lenH, dateLabel) {
  return (dateLabel || ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][day]) + ' ' + clockLabel(startMin) + '–' + clockLabel(startMin + lenH * 60) + ' (' + lenH + (lenH === 1 ? ' hour' : ' hours') + ')';
}
// Plain text for "Copy list": title, day/time, then the names grouped.
function copyText(title, when, res, gameType) {
  const tag = r => [maxLabel(r.max), (gameType === 'singles' ? 'Singles ' : 'Doubles ') + ratingOf(r, gameType)].filter(Boolean).join(', ');
  const lines = [title, when, '', 'Free the whole time (' + res.whole.length + '):'];
  res.whole.forEach(r => lines.push('- ' + r.name + ' (' + tag(r) + ')'));
  if (!res.whole.length) lines.push('- nobody yet');
  lines.push('', 'Free part of the time (' + res.part.length + '):');
  res.part.forEach(x => lines.push('- ' + x.r.name + ': ' + hoursText(x.hours) + ' (' + tag(x.r) + ')'));
  if (!res.part.length) lines.push('- nobody');
  return lines.join('\n');
}
// A responder's own fit for a session created from the poll, from their saved hours only (never anyone else's):
// 'whole' = free every grid hour of the block, 'part' = some of it (hours = the overlapping grid hours), 'none' = none of it,
// null = no badge (no hours given, no date/time, or the block is outside 8 AM-10 PM). Length defaults to 2 hours.
function fitFor(slots, date, time, lenH) {
  if (!Array.isArray(slots) || !slots.length) return null;
  const day = dayOfDate(date), start = minOfTime(time); if (day == null || start == null) return null;
  const hours = blockHours(start, lenH || DEFAULT_LEN); if (!hours.length) return null;
  const set = new Set(slots), have = hours.filter(k => set.has(day * NH + k));
  return { state: have.length === hours.length ? 'whole' : have.length ? 'part' : 'none', hours: have, block: hours };
}
const DEFAULT_LEN = 2;

// PP-65: attendance on a session created from a poll (organizer only; the answers come from pl_session_poll_admin).
// Matching: a poll answer and a session player are the same person when their names match after Unicode normalizing (NFKC),
// trimming, collapsing inner spaces and lowercasing. Joining from the poll copies the poll name exactly, so those always
// match; a name typed differently ("Sam" vs "Sam K.") does not. Two answers with the same name count as one (the first).
// "Free then" = the answer marks the grid hour the session starts in (day of the session date, hour of its start time).
// With no start time, or a start before 8 AM or from 10 PM on (hours the poll does not ask), nobody can be called free or
// not free, so everyone who answered and has not replied is listed under No response yet (known = false).
const normName = s => String(s == null ? '' : s).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
function startSlot(date, time) {
  const day = dayOfDate(date), m = minOfTime(time); if (day == null || m == null) return null;
  const hr = Math.floor(m / 60); if (hr < H0 || hr >= H0 + NH) return null;
  return day * NH + (hr - H0);
}
// list = poll answers [{name, slots, max}]; players = session roster [{id, name, rsvp: going|wait|cant|none}] (removed left out).
// Returns {slot, known, going:[{p, inPoll, wait}], cant:[{p, inPoll}], none:[{name, r, p, inPoll}], notFree:[{name, r}]}.
function sessionAttendance(list, players, date, time) {
  const slot = startSlot(date, time), known = slot != null;
  const answers = new Map();
  for (const r of list || []) { const k = normName(r.name); if (k && !answers.has(k)) answers.set(k, r); }
  const going = [], cant = [], none = [], notFree = [], acted = new Set(), rosterNone = new Map();
  for (const p of players || []) {
    const k = normName(p.name), inPoll = answers.has(k);
    if (p.rsvp === 'going' || p.rsvp === 'wait') { going.push({ p, inPoll, wait: p.rsvp === 'wait' }); acted.add(k); }
    else if (p.rsvp === 'cant') { cant.push({ p, inPoll }); acted.add(k); }
    else if (!rosterNone.has(k)) rosterNone.set(k, p);
  }
  for (const [k, r] of answers) {
    if (acted.has(k)) continue;
    const free = known && (r.slots || []).indexOf(slot) >= 0;
    if (!known || free) none.push({ name: r.name, r, p: rosterNone.get(k) || null, inPoll: true }); else notFree.push({ name: r.name, r });
  }
  for (const [k, p] of rosterNone) if (!answers.has(k) && !acted.has(k)) none.push({ name: p.name, r: null, p, inPoll: false });
  const by = (a, b) => String(a).localeCompare(String(b));
  going.sort((a, b) => (a.wait - b.wait) || by(a.p.name, b.p.name)); cant.sort((a, b) => by(a.p.name, b.p.name));
  none.sort((a, b) => by(a.name, b.name)); notFree.sort((a, b) => by(a.name, b.name));
  return { slot, known, going, cant, none, notFree };
}
const api = { DEFAULT_LEN, fitFor, H0, NH, DAYS, hourLabel, clockLabel, normMax, maxLabel, ratingLabel, ratingOf, blockHours, dayOfDate, minOfTime, freeAt, hoursText, whenText, copyText, normName, startSlot, sessionAttendance };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PLPollCalc = api;
})(typeof window !== 'undefined' ? window : globalThis);
