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
const api = { DEFAULT_LEN, fitFor, H0, NH, DAYS, hourLabel, clockLabel, normMax, maxLabel, ratingLabel, ratingOf, blockHours, dayOfDate, minOfTime, freeAt, hoursText, whenText, copyText };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PLPollCalc = api;
})(typeof window !== 'undefined' ? window : globalThis);
