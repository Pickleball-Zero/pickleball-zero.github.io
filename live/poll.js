// "Find a time" polls (multi-phone only). #/p/<id> is the responder page, #/p/<id>/admin?key=… is the poll organizer.
// Responders mark the hours they are usually free (Sunday–Saturday, 8 AM–10 PM unless the organizer picked other hours when
// creating the poll, PP-66). The organizer sees a heatmap, picks a
// date and start time, and creates a normal session; every device that answered then sees that session on its home list
// and can join it with one tap (the server registers the name this device answered with). Invite-only: there is no list of
// polls anywhere; a poll opens only from its link or from this device's own list. The site never sends texts: the
// organizer copies ready-made invite text and sends it from their own phone.
// Responders can also set a game limit ("How many games will you play?": Any, 1-4); it follows them into a session they
// join from the poll, where the scheduler sits them out once they have played that many. The organizer can tap any hour on
// the heatmap (or the session time) to see who is free the whole time and who only part of it, and copy that list.
(function () {
'use strict';
const ID = '[a-f0-9]{32}';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// The open poll's hours (PP-66): H0 = first hour, NH = number of hours; slot = day * NH + (hour - H0). 8 and 14 (8 AM-10 PM)
// for every poll without its own hours. Set by useP whenever a poll is loaded, reset by stop.
let H0 = 8, NH = 14;
const RG = () => ({ h0: H0, h1: H0 + NH });
const rpc = (fn, args) => window.PLRemote.rpc(fn, args);
let psGT = 'doubles', h = null, P = null, R = null, pollT = null, lastSig = '', dirty = false, sel = new Set(), busy = false, lastInvite = null;
// maxSel: this responder's game limit (null = Any). fsel: the organizer's open "Who's free" panel {day, start (minutes), len (hours), src, date}.
let maxSel = null, fsel = null;
// askUsual: the "Save these hours as your usual availability?" offer after sending an answer ({id, slots, rg}) or null.
let askUsual = null;
const C = () => window.PLPollCalc;

function match() {
  const hs = (location.hash || '').replace(/^#/, ''); const i = hs.indexOf('?');
  const p = i >= 0 ? hs.slice(0, i) : hs, q = new URLSearchParams(i >= 0 ? hs.slice(i) : '');
  const m = p.match(new RegExp('^/p/(' + ID + ')(?:/(admin))?/?$'));
  if (!m) return null;
  const id = m[1]; const admin = m[2] === 'admin';
  if (admin && q.get('key')) h.LS.set('pz-pkey-' + id, q.get('key'));
  return { id, admin, key: admin ? (q.get('key') || h.LS.get('pz-pkey-' + id, null)) : null };
}
const pl = (id, key) => '#/p/' + id + (key ? '/admin?key=' + encodeURIComponent(key) : '');
const abs = u => location.origin + location.pathname + u;
const hourLabel = x => { const hh = x % 24; return (hh % 12 || 12) + (hh < 12 ? ' AM' : ' PM'); };
const slotLabel = s => DAYS[Math.floor(s / NH)] + ' ' + hourLabel(H0 + s % NH);
const pad = n => String(n).padStart(2, '0');

// A poll needs a real title. Missing or placeholder names (older polls were created as "Find a time") show as "Untitled poll".
const UNTITLED_RE = /^\s*(find a time|untitled poll|untitled|poll|new poll)?\s*$/i;
const isUntitled = n => UNTITLED_RE.test(n == null ? '' : String(n));
const titleOf = n => isUntitled(n) ? 'Untitled poll' : String(n).trim();
// ---------- this device's poll list ("pz-polls"), separate from sessions and leagues. Organizer beats responder.
function remember(id, key, name, role) {
  const l = h.LS.get('pz-polls', []); const prev = l.find(x => x.id === id);
  const rank = { responder: 1, organizer: 3 };
  const prevRole = prev ? prev.role : null;
  const nextRole = (rank[role] || 0) > (rank[prevRole] || 0) ? role : (prevRole || role);
  const nextKey = nextRole === 'organizer' ? (key || (prev && prev.key) || null) : null;
  const entry = { id, name: name || (prev && prev.name) || 'Poll', role: nextRole, key: nextKey, at: Date.now() };
  if (prev && Array.isArray(prev.hours)) entry.hours = prev.hours;
  h.LS.set('pz-polls', [entry].concat(l.filter(x => x.id !== id)).slice(0, 30));
  if (nextKey) h.LS.set('pz-pkey-' + id, nextKey);
}
function forget(id) {
  h.LS.set('pz-polls', h.LS.get('pz-polls', []).filter(x => x.id !== id));
  h.LS.set('pz-pollsess', h.LS.get('pz-pollsess', []).filter(x => x.poll !== id));
  try { localStorage.removeItem('pz-pkey-' + id); localStorage.removeItem('pz-presp-' + id); } catch (e) { }
}
const resp = id => h.LS.get('pz-presp-' + id, null);
// PP-66: a poll's hours are kept on its pz-polls entry (from the poll itself or pl_poll_status) and with this device's answer,
// so session cards can tell where a slot falls without loading the poll. Missing = 8 AM-10 PM.
function setHours(id, hours) {
  if (!Array.isArray(hours)) return; const l = h.LS.get('pz-polls', []), it = l.find(x => x.id === id);
  if (it && JSON.stringify(it.hours) !== JSON.stringify(hours)) { it.hours = hours.slice(); h.LS.set('pz-polls', l); }
}
const rangeFor = id => { const it = h.LS.get('pz-polls', []).find(x => x.id === id); return (it && it.hours) || (resp(id) || {}).hours || null; };
function useP(j) { P = j; const g = C().rangeOf(j); H0 = g.h0; NH = g.nh; if (j && j.id && Array.isArray(j.hours)) setHours(j.id, j.hours); }
// This device's own answer hours are kept with its token (pz-presp-<id>.slots) so session cards can show "You're free then".
function saveMySlots(id, slots) { const r = resp(id); if (r && r.token) h.LS.set('pz-presp-' + id, Object.assign({}, r, { slots: (slots || []).slice() }, P && P.id === id && Array.isArray(P.hours) ? { hours: P.hours.slice() } : {})); }
// The responder's fit for a session (see PLPollCalc.fitFor); sessions have no stored length, so the 2-hour default applies.
function fitOf(pollId, s, slots) {
  const sl = slots || (resp(pollId) || {}).slots, rg = rangeFor(pollId); if (!window.PLPollCalc) return null;
  const f = window.PLPollCalc.fitFor(sl, s.date, s.time, s.len, rg); if (f) f.rg = rg; return f;
}
function fitBadge(f) {
  if (!f) return '';
  if (f.state === 'whole') return `<span class="pill fitwhole" data-fit="whole">You’re free then</span>`;
  if (f.state === 'part') return `<span class="pill fitpart" data-fit="part">Partly in your hours</span> <span class="small fithours">${h.esc(window.PLPollCalc.hoursText(f.hours, f.rg))}</span>`;
  return `<br><span class="small muted fitnone" data-fit="none">Outside your available hours. You can still join if you free up time.</span>`;
}
const fitCls = f => f && f.state !== 'none' ? ' fit-' + f.state : '';

// ---------- best block: at least 2 consecutive hours on one day with the most people free for the whole block
function bestBlock(list, minLen) {
  minLen = minLen || 2;
  let best = null;
  for (let d = 0; d < 7; d++) for (let s = 0; s < NH; s++) {
    let set = list.filter(r => (r.slots || []).includes(d * NH + s));
    for (let e = s + 1; e < NH && set.length; e++) {
      set = set.filter(r => r.slots.includes(d * NH + e));
      const len = e - s + 1;
      if (len < minLen || !set.length) continue;
      if (!best || set.length > best.people.length || (set.length === best.people.length && len > best.len)) {
        best = { day: d, start: s, len, people: set.map(r => r.name), recs: set.slice() };
      }
    }
  }
  return best;
}
function counts(list) { const c = new Array(7 * NH).fill(0); list.forEach(r => (r.slots || []).forEach(s => { if (s >= 0 && s < c.length) c[s]++; })); return c; }
function nextDateFor(day, startHour) {
  const n = new Date(); const d = new Date(n.getFullYear(), n.getMonth(), n.getDate());
  let add = (day - d.getDay() + 7) % 7;
  if (add === 0 && n.getHours() >= startHour) add = 7;
  d.setDate(d.getDate() + add);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// ---------- home list
function homeRow(x, state) {
  const org = x.role === 'organizer' && x.key;
  // PP-57: answered = this device holds an answer token for the poll; a responder without one is asked to answer (Play tab, Needs your reply).
  const ans = !!((resp(x.id) || {}).token), needs = !org && !ans && state !== 'gone';
  const cnt = typeof x.responses === 'number' ? ` · <span class="presp">${x.responses} ${x.responses === 1 ? 'response' : 'responses'}</span>` : '';
  const sub = state === 'gone' ? `<span class="small minerow-gone">No longer available</span>` : `<span class="small muted">${org ? 'You organize this poll' : ans ? 'You answered this poll' : 'Mark the hours you are usually free'}${cnt}</span>`;
  const rm = `<button type="button" class="btn sec sm minerm" data-pforget="${h.esc(x.id)}" aria-label="Remove ${h.esc(titleOf(x.name))} from this device">×</button>`;
  const links = state === 'gone' ? `<button type="button" class="btn sm sec" data-pforget="${h.esc(x.id)}">Remove</button>`
    : (org ? `<a class="btn sm" href="${pl(x.id, x.key)}">Open poll</a><a class="btn sec sm" href="${pl(x.id)}">My hours</a>${rm}` : needs ? `<a class="btn sm" href="${pl(x.id)}">Answer</a>${rm}` : `<a class="btn sm" href="${pl(x.id)}">My hours</a>${rm}`);
  const ab = state === 'gone' ? '' : ans ? ' <span class="pill pans" data-pans="yes"><span aria-hidden="true">✓</span> Answered</span>' : org ? '' : ' <span class="pill pans pans-no" data-pans="no">Not answered</span>';
  return `<div class="row minerow pollrow" data-pid="${h.esc(x.id)}" data-prole="${org ? 'organizer' : 'responder'}" data-pneeds="${needs}"><span class="grow">${h.unreadDot ? h.unreadDot(x.id) : ''}<a class="mineopen" href="${org ? pl(x.id, x.key) : pl(x.id)}"><b class="ptitle${isUntitled(x.name) ? ' untitled' : ''}">${h.esc(titleOf(x.name))}</b></a> <span class="pill ptype">Poll</span> <span class="pill role-${org ? 'organizer' : 'player'}">${org ? 'Organizer' : 'Responder'}</span>${ab}<br>${sub}</span><span class="mineacts">${links}</span></div>`;
}
// Session details on the cards poll responders and the organizer see (PP-55): location, how many are going and a status.
// Migration 024 adds them to the poll's session rows (s.ev); before that they are read from the session itself.
const EVC = new Map();
function evOfState(st) {
  const E = window.PLEngine; if (!E || !st) return null;
  const e = E.eventOf(st), a = E.attendance(st);
  return { loc: e.loc, min: e.min, max: e.max, cancelled: e.cancelled, going: a.count, wait: a.wait.length, gt: (st.settings || {}).gameType || 'doubles', fmt: (st.settings || {}).format || 'rotate' };
}
const evFor = s => (s && s.ev) || (s && EVC.has(s.sid) ? EVC.get(s.sid).ev : null);
async function loadEv(list) {
  const need = (list || []).filter(s => s && s.status === 'ok' && !s.ev && !s.ended && !(EVC.has(s.sid) && Date.now() - EVC.get(s.sid).at < 30000)).slice(0, 12);
  if (!need.length) return false;
  await Promise.all(need.map(async s => { try { const row = await rpc('pl_get_session', { p_id: s.sid }); if (row && row.state) EVC.set(s.sid, { at: Date.now(), ev: evOfState(row.state) }); } catch (e) { } }));
  return true;
}
function evLine(s) {
  const e = evFor(s); if (!e || s.ended) return '';
  const need = e.min ? Math.max(0, e.min - e.going) : 0;
  const pill = e.cancelled ? '<span class="pill cancelled" data-evstate="cancelled">Cancelled</span>'
    : s.started ? '' : need > 0 ? `<span class="pill warn" data-evstate="short">Needs ${need} more</span>`
    : (e.max && e.going >= e.max) ? '<span class="pill" data-evstate="full">Full</span>' : e.min ? '<span class="pill ok" data-evstate="on">On</span>' : '';
  const bits = [e.loc ? '📍 ' + h.esc(e.loc) : '', e.cancelled || s.started ? '' : e.going + ' going' + (e.max ? ' of ' + e.max : '')].filter(Boolean);
  return bits.length || pill ? `<br><span class="small muted evsub">${bits.join(' · ')}</span>${pill ? ' ' + pill : ''}` : '';
}
// PP-57: the poll list moved to the Play tab (app.js groups it); creating a poll is on the Create tab.
function createHTML() {
  return `<div class="createform" id="pollcard"><p class="small muted">Ask your group which hours they are usually free, see the best time on a heatmap, then create a session for that time. Reuse the same poll every month.</p>
  <label for="newpoll"><b>Title</b> <span class="small muted">(required: what is this poll for?)</span></label>
  <div class="row"><input id="newpoll" required aria-required="true" placeholder="e.g. Monthly Singles" class="grow" aria-label="Poll title (required)" maxlength="60"><button class="btn" id="createpoll">Create poll</button></div>
  <div class="small warnbox" id="newpollerr" role="alert" hidden></div>
  ${hoursPickHTML()}</div>`;
}
// PP-66: the hours the poll asks about. 8 AM-10 PM unless changed here; whole hours, at least 2, set once at creation.
const hourOpt = (x, sel) => `<option value="${x}"${x === sel ? ' selected' : ''}>${x === 0 || x === 24 ? '12 AM (midnight)' : hourLabel(x)}</option>`;
function hoursPickHTML() {
  const st = Array.from({ length: 23 }, (_, i) => i), en = Array.from({ length: 23 }, (_, i) => i + 2);
  return `<details class="phours" id="phours"><summary><span class="grow">Poll hours: <b id="phourstxt">8 AM–10 PM</b></span> <span class="phourschg">Change hours</span></summary>
  <div class="row phoursrow"><label class="grow">Start <select id="phstart" aria-label="Poll hours start">${st.map(x => hourOpt(x, 8)).join('')}</select></label><label class="grow">End <select id="phend" aria-label="Poll hours end">${en.map(x => hourOpt(x, 22)).join('')}</select></label></div>
  <p class="small muted" id="phourshint">People mark hours in this range for every day of the week. At least 2 hours. The hours can’t be changed after the poll is created.</p>
  <div class="small warnbox" id="phourserr" role="alert" hidden></div></details>`;
}
function pickedHours() {
  const a = h.$('#phstart'), b = h.$('#phend'); if (!a || !b) return { s: 8, e: 22, ok: true };
  const s = +a.value, e = +b.value; return { s, e, ok: Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e <= 24 && e - s >= 2 };
}
function bindHoursPick() {
  const upd = () => {
    const p = pickedHours(), t = h.$('#phourstxt'), err = h.$('#phourserr');
    if (t) t.textContent = p.ok ? C().rangeLabel([p.s, p.e]) : '–';
    if (err) { err.hidden = p.ok; err.textContent = p.ok ? '' : 'Pick an end time at least 2 hours after the start.'; }
  };
  ['#phstart', '#phend'].forEach(q => { const el = h.$(q); if (el) el.onchange = upd; });
}
// Play tab items: needs = a poll this device answers but has not answered yet; past = the poll is gone.
function playItems() {
  return h.LS.get('pz-polls', []).map(x => {
    const org = x.role === 'organizer' && !!x.key, ans = !!((resp(x.id) || {}).token);
    return { id: x.id, at: x.at || 0, past: !!x.gone, needs: !x.gone && !org && !ans, html: homeRow(x, x.gone ? 'gone' : null) };
  });
}
function homeSessions() {
  const polls = new Set(h.LS.get('pz-polls', []).map(x => x.id));
  return h.LS.get('pz-pollsess', []).filter(x => polls.has(x.poll) && x.status === 'ok');
}
function sessionRow(helpers, x) {
  h = helpers || h;
  const when = x.date ? h.fmtWhen(x.date, x.time, true) : '';
  const ev = evFor(x), canJoin = !x.ended && x.regOpen !== false && !(ev || {}).cancelled;
  const f = x.ended ? null : fitOf(x.poll, x);
  // PP-53: same card as the sessions on this phone: details, and the answer badge ("Not signed up" until Join).
  const det = h.cardDetailHTML ? (ev || !x.ended ? h.cardDetailHTML(ev, { ended: !!x.ended, started: !!x.started }) : '') : evLine(x);
  const badge = h.ansBadgeHTML ? ' ' + h.ansBadgeHTML('none', !!x.ended) : '';
  return `<div class="row minerow pollsessrow sesscard${(ev || {}).cancelled ? ' cancelledcard' : ''}${fitCls(f)}" data-sid="${h.esc(x.sid)}" data-role="invite" data-ans="none" data-fitstate="${f ? f.state : ''}"><span class="grow"><span class="sdl sdtitle">${h.unreadDot ? h.unreadDot(x.sid) : ''}<a class="mineopen" href="${h.sl(x.sid)}"><b>${h.esc(x.name || 'Session')}</b></a></span><span class="sdl sdpills"><span class="pill ptype">Session</span> <span class="pill">From ${h.esc(x.pollName || 'Untitled poll')}</span>${badge}${f && f.state !== 'none' ? ' ' + fitBadge(f) : ''}</span><span class="sdl small muted${when ? ' minedate' : ''}">${when ? '📅 ' + h.esc(when) + (x.time ? '' : ' <span class="sdnone">· start time not set</span>') : ''}</span>${det}${f && f.state === 'none' ? fitBadge(f) : ''}</span><span class="mineacts">${canJoin ? `<button type="button" class="btn sm" data-pjoin="${h.esc(x.sid)}" data-poll="${h.esc(x.poll)}">Join</button><button type="button" class="btn sec sm" data-pcant="${h.esc(x.sid)}" data-poll="${h.esc(x.poll)}">Can’t make it</button>` : ''}<a class="btn sec sm" href="${h.sl(x.sid)}">Spectator view</a></span></div>`;
}
// Gender saved on this device (profile), sent with the poll Join so the new roster entry gets it. null = not set.
const profileGender = () => { const pr = window.PLRating && window.PLRating.profile(); return (pr && (pr.g === 'M' || pr.g === 'F')) ? pr.g : null; };
const pollGenderHTML = () => { const cur = profileGender() || ''; return `<div class="row pgend" id="pollgender"><span class="small muted grow">Gender (for mixed pairing, optional, saved on this device)</span><div class="seg gseg" role="group" aria-label="Gender (optional)">${[['M', 'M'], ['F', 'F'], ['', '–']].map(([g, l]) => `<button type="button" data-pgend="${g}" aria-pressed="${cur === g}">${l}</button>`).join('')}</div></div>`; };
function bindPollGender() {
  if (!window.PLRating || !window.PLRating.saveGender) return;
  h.app.querySelectorAll('#pollgender [data-pgend]').forEach(b => b.onclick = () => {
    window.PLRating.saveGender(b.dataset.pgend);
    h.app.querySelectorAll('#pollgender [data-pgend]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.pgend === (profileGender() || ''))));
  });
}
// PP-65: status 'cant' answers Can't make it in the same step (the name is added, then marked Can't make it, so the organizer
// sees the answer instead of no reply). If the name is already on the session (picked on another phone, or added by the
// organizer), the session page opens and asks "Who are you?" with the same answer.
async function join(pid, sid, btn, status) {
  status = status === 'cant' ? 'cant' : 'going';
  const r0 = resp(pid); if (!r0 || !r0.token) { h.toast('Answer the poll on this device first.'); return; }
  if (busy) return; busy = true; if (btn) btn.disabled = true;
  try {
    const j = await rpc('pl_poll_register', { p_id: pid, p_token: r0.token, p_sid: sid, p_g: profileGender() });
    h.LS.set('pz-ptok-' + sid, j.token); h.LS.set('pz-me-' + sid, j.player); if (j.pcode) h.LS.set('pz-pcode-' + sid, j.pcode);
    h.LS.set('pz-last-name', j.name);
    try { // the skill level saved on this device follows the player into the new session (NR sends nothing)
      const pr = window.PLRating && window.PLRating.profile();
      if (pr && (pr.dr != null || pr.sr != null) && j.pcode) await rpc('pl_set_rating', { p_id: sid, p_code: j.pcode, p_token: j.token, p_dr: pr.dr, p_sr: pr.sr });
    } catch (e) { }
    const x = h.LS.get('pz-pollsess', []).find(y => y.sid === sid) || {};
    h.rememberSession(sid, null, x.name || 'Session', 'player', j.pcode || null, { date: x.date, time: x.time, ended: x.ended, started: x.started });
    let rs = null; if (j.pcode) { try { rs = await rpc('pl_session_rsvp', { p_id: sid, p_code: j.pcode, p_token: j.token, p_status: status }); } catch (e) { } }
    if (status === 'cant') h.toast(rs && rs.rsvp === 'cant' ? 'Got it, ' + j.name + ': you can’t make it.' : 'You’re on the list as ' + j.name + '. Tap Can’t make it on the session page to finish.', 4500);
    else h.toast(rs && rs.rsvp === 'wait' ? 'You’re in as ' + j.name + '. The session is full, so you’re on the waitlist.' : 'You’re in as ' + j.name, rs && rs.rsvp === 'wait' ? 5000 : 3000);
    h.go(j.pcode ? h.sl(sid, 'p/' + j.pcode) : h.sl(sid));
  } catch (e) {
    const x = h.LS.get('pz-pollsess', []).find(y => y.sid === sid) || ((P && P.sessions) || []).find(y => y.sid === sid) || {};
    const pc = x.pcode || h.LS.get('pz-pcode-' + sid, null);
    if (e && e.status === 409 && /already on the list/i.test(e.message || '') && pc) {
      try { sessionStorage.setItem('pz-pend-' + sid, status); } catch (er) { }
      h.toast('Your name is already on this session. Pick it to finish.', 4500);
      h.go(h.sl(sid, 'p/' + pc));
    } else h.toast((e && e.message) || 'Could not join.', 5000);
  }
  finally { busy = false; if (btn) btn.disabled = false; }
}
function bindRows(helpers) {
  h = helpers || h;
  h.app.querySelectorAll('[data-pjoin]').forEach(b => { b.onclick = ev => { ev.preventDefault(); join(b.dataset.poll, b.dataset.pjoin, b); }; });
  h.app.querySelectorAll('[data-pcant]').forEach(b => { b.onclick = ev => { ev.preventDefault(); join(b.dataset.poll, b.dataset.pcant, b, 'cant'); }; });
}
function bindHome(helpers) {
  h = helpers;
  bindCreate();
  bindList();
  refreshHome();
}
async function refreshHome() {
  const mine = h.LS.get('pz-polls', []).filter(x => !x.gone).slice(0, 30);
  if (!mine.length) return;
  let rows = [];
  try { const j = await rpc('pl_poll_status', { p_items: mine.map(x => ({ id: x.id, token: (resp(x.id) || {}).token || null })) }); rows = (j && j.rows) || []; } catch (e) { return; }
  const l = h.LS.get('pz-polls', []); let sess = [];
  for (const r of rows) {
    const it = l.find(x => x.id === r.id); if (!it) continue;
    if (r.status === 'deleted' || r.status === 'missing') { it.gone = true; continue; }
    if (r.status !== 'ok') continue;
    if (r.name) it.name = r.name;
    if (Array.isArray(r.hours)) it.hours = r.hours;
    (r.sessions || []).forEach(s => sess.push(Object.assign({ poll: r.id, pollName: titleOf(r.name) }, s)));
  }
  // response counts (numbers only, migration 022); a failure just leaves the last known count
  try {
    const ok = rows.filter(r => r.status === 'ok').map(r => r.id);
    if (ok.length) { const c = await rpc('pl_poll_counts', { p_ids: ok }); for (const r of (c && c.rows) || []) { const it = l.find(x => x.id === r.id); if (it && typeof r.responses === 'number') it.responses = r.responses; } }
  } catch (e) { }
  h.LS.set('pz-polls', l);
  try { await loadEv(sess); } catch (e) { }
  sess = sess.map(s => { const e = evFor(s); return e && !s.ev ? Object.assign({}, s, { ev: e }) : s; });
  h.LS.set('pz-pollsess', sess);
  h.rerenderHomeList();
}
function bindCreate() {
  bindHoursPick();
  const b = h.$('#createpoll'); if (b) b.onclick = async () => {
    const name = h.cleanName(h.$('#newpoll').value, 60), err = h.$('#newpollerr');
    if (!name || name.length < 2 || isUntitled(name)) {
      err.hidden = false; err.textContent = 'Give the poll a title first, for example “Monthly Singles”, so people can tell your polls apart.';
      h.$('#newpoll').setAttribute('aria-invalid', 'true'); h.$('#newpoll').focus(); return;
    }
    const hp = pickedHours();
    if (!hp.ok) { const d = h.$('#phours'); if (d) d.open = true; const he = h.$('#phourserr'); if (he) { he.hidden = false; he.textContent = 'Pick an end time at least 2 hours after the start.'; } const e2 = h.$('#phend'); if (e2) e2.focus(); return; }
    err.hidden = true; h.$('#newpoll').removeAttribute('aria-invalid'); b.disabled = true;
    const def = hp.s === 8 && hp.e === 22;
    try {
      const j = def ? await rpc('pl_create_poll', { p_name: name }) : await rpc('pl_create_poll_hours', { p_name: name, p_start: hp.s, p_end: hp.e });
      remember(j.id, j.key, name, 'organizer'); if (!def) setHours(j.id, j.hours || [hp.s, hp.e]); location.hash = pl(j.id, j.key).slice(1);
    }
    catch (e) { h.toast((e && e.message) || 'Could not create the poll.', 5000); b.disabled = false; }
  };
}
function bindList() {
  bindRows(h);
  h.app.querySelectorAll('[data-pforget]').forEach(x => x.onclick = ev => {
    ev.preventDefault(); const id = x.dataset.pforget; const p = h.LS.get('pz-polls', []).find(y => y.id === id) || { name: 'this poll' };
    if (!confirm('Remove “' + titleOf(p.name) + '” from this device’s list? The poll is not deleted.')) return;
    forget(id); h.app.querySelectorAll('.pollrow[data-pid="' + id + '"]').forEach(r => r.remove()); h.rerenderHomeList();
  });
}

// ---------- the hour grid (responder: toggle / drag; organizer: heatmap)
function gridHTML(mode, c, best, max) {
  let t = `<div class="pgrid ${mode}" id="${mode === 'heat' ? 'pheat' : 'pgrid'}" role="grid" aria-label="${mode === 'heat' ? 'Who is free, by hour' : 'Hours you are usually free'}"><div class="pg-corner"></div>${DAYS.map((d, i) => `<div class="pg-day" title="${DAYS_LONG[i]}">${d}</div>`).join('')}`;
  for (let k = 0; k < NH; k++) {
    t += `<div class="pg-hour">${hourLabel(H0 + k)}</div>`;
    for (let d = 0; d < 7; d++) {
      const s = d * NH + k;
      if (mode === 'heat') {
        const n = c[s]; const inBest = best && best.day === d && k >= best.start && k < best.start + best.len;
        const lvl = n && max ? Math.max(1, Math.round((n / max) * 4)) : 0;
        const inSel = fsel && fsel.day === d && fhours().includes(k);
        t += `<button type="button" class="pc heat l${lvl}${inBest ? ' best' : ''}${inSel ? ' fsel' : ''}" data-slot="${s}" title="${slotLabel(s)}: ${n} free. Tap to see who." aria-label="${DAYS_LONG[d]} ${hourLabel(H0 + k)}: ${n} free. Show who is free." aria-pressed="${!!inSel}">${n || ''}</button>`;
      } else {
        t += `<div class="pc${sel.has(s) ? ' on' : ''}" data-slot="${s}" role="gridcell" aria-selected="${sel.has(s)}" aria-label="${DAYS_LONG[d]} ${hourLabel(H0 + k)}"></div>`;
      }
    }
  }
  return t + '</div>';
}
function bindGrid() {
  const g = h.$('#pgrid'); if (!g) return;
  let painting = null, last = null;
  const cellAt = (x, y) => { const el = document.elementFromPoint(x, y); return el && el.closest && el.closest('#pgrid .pc'); };
  const apply = el => {
    if (!el || el === last) return; last = el; const s = +el.dataset.slot;
    if (painting) sel.add(s); else sel.delete(s);
    el.classList.toggle('on', painting); el.setAttribute('aria-selected', String(painting)); dirty = true; countLine();
  };
  g.addEventListener('pointerdown', ev => { const el = ev.target.closest('.pc'); if (!el) return; ev.preventDefault(); painting = !sel.has(+el.dataset.slot); last = null; apply(el); try { g.setPointerCapture(ev.pointerId); } catch (e) { } });
  g.addEventListener('pointermove', ev => { if (painting === null) return; apply(cellAt(ev.clientX, ev.clientY)); });
  const end = () => { painting = null; last = null; };
  g.addEventListener('pointerup', end); g.addEventListener('pointercancel', end); g.addEventListener('lostpointercapture', end);
}
function countLine() { const el = h.$('#pcount'); if (el) el.textContent = sel.size ? sel.size + (sel.size === 1 ? ' hour' : ' hours') + ' marked' : 'No hours marked yet'; }

// ---------- pages
function stop() { clearInterval(pollT); pollT = null; P = null; R = null; lastSig = ''; dirty = false; sel = new Set(); lastInvite = null; maxSel = null; fsel = null; askUsual = null; H0 = 8; NH = 14; }
async function boot(helpers) {
  h = helpers; stop(); R = match(); if (!R) return;
  document.body.classList.remove('tv', 'watch');
  h.app.innerHTML = '<div class="card"><p class="muted">Loading…</p></div>';
  if (R.admin) return bootAdmin();
  return bootResponder();
}
function goneHTML(j) {
  if (j && j.deleted) return `<div class="card"><h1>Poll removed</h1><p>${h.esc(j.message || 'This poll was removed.')}</p><p><a href="${h.HOME}">Go home</a></p></div>`;
  if (j && j.error) return `<div class="card"><h1>Can’t open this poll</h1><p>${h.esc(j.error)}</p><p><a href="${h.HOME}">Go home</a></p></div>`;
  return `<div class="card"><h1>Poll not found</h1><p>Check the link and try again.</p><p><a href="${h.HOME}">Go home</a></p></div>`;
}

// Responder
async function bootResponder() {
  const r0 = R; const tok = (resp(R.id) || {}).token || null;
  let j; try { j = await rpc('pl_get_poll', { p_id: R.id, p_token: tok }); } catch (e) { j = { error: e.message }; }
  if (R !== r0) return;
  if (!j || j.deleted || j.error) { if (j && j.deleted) forget(r0.id); h.setHeader(''); h.app.innerHTML = goneHTML(j); return; }
  useP(j); h.setHeader(titleOf(j.name));
  if (j.me) loadEv(j.sessions).then(ch => { if (ch && P === j && R === r0 && !dirty && !editing() && h.$('#pollsess')) h.$('#pollsess').outerHTML = sessCardHTML(); bindSessRows(); }).catch(() => { });
  if (tok && !j.me) h.LS.set('pz-presp-' + R.id, null);
  if (j.me) { remember(R.id, null, j.name, 'responder'); sel = new Set(j.me.slots || []); maxSel = C().normMax(j.me.max); saveMySlots(R.id, j.me.slots); }
  else remember(R.id, null, j.name, 'responder'); // PP-57: listed on the Play tab under Needs your reply until answered
  if (h.markPoll) h.markPoll(R.id, j.name, j.responses); // PP-62: opening a poll marks it seen
  renderResponder();
}
function sessCardHTML() {
  const j = P, me = j && j.me; if (!me) return '';
  const sess = (j.sessions || []).filter(s => s.status === 'ok');
  const fr = s => { const f = !s.ended ? fitOf(R.id, s, me.slots) : null; return f && f.state === 'whole' ? 0 : 1; };
  const upcoming = sess.filter(s => h.sessionBucket(s) !== 'previous').map((s, i) => [s, i]).sort((a, b) => (fr(a[0]) - fr(b[0])) || (a[1] - b[1])).map(x => x[0]);
  return `<div class="card" id="pollsess"><h2 style="margin-top:0">Sessions from this poll</h2>${upcoming.length ? upcoming.map(s => respSessRow(s)).join('') : '<p class="small muted">No sessions yet. When the organizer picks a time, it shows up here and on your home screen.</p>'}</div>`;
}
function bindSessRows() { h.app.querySelectorAll('[data-pjoin]').forEach(b => { b.onclick = ev => { ev.preventDefault(); join(R.id, b.dataset.pjoin, b); }; });
  h.app.querySelectorAll('[data-pcant]').forEach(b => { b.onclick = ev => { ev.preventDefault(); join(R.id, b.dataset.pcant, b, 'cant'); }; }); }
function renderResponder() {
  const j = P; const me = j.me;
  if (window.PLRating) window.PLRating.rpState('poll', window.PLRating.profile());
  const nameV = me ? me.name : (h.LS.get('pz-last-name', '') || '');
  h.app.innerHTML = `<div class="card" id="pollresp"><h1 style="margin-top:0" id="ptitleh">${h.esc(titleOf(j.name))}</h1>
  <p>Tap the hours you’re <b>usually free</b> to play. Drag to mark several at once. ${me ? 'You can change your answer anytime on this device.' : ''}</p>
  ${C().rangeOf(j).def ? '' : `<p class="small muted" id="phoursnote">This poll asks about ${h.esc(C().rangeLabel(j))}.</p>`}
  <label>Your name <input id="pname" data-keep="pname" maxlength="30" value="${h.esc(nameV)}" autocomplete="name" placeholder="First name and last initial"></label>
  ${usualHTML()}
  <div class="pgrid-wrap">${gridHTML('pick')}</div>
  ${maxHTML()}
  <div class="row"><span class="small muted grow" id="pcount"></span><button type="button" class="btn sec sm" id="pclear">Clear</button></div>
  <div class="row"><button class="btn grow" id="psave">${me ? 'Update my answer' : 'Send my hours'}</button></div>
  ${askHTML()}
  <p class="small muted">${j.responses} ${j.responses === 1 ? 'person has' : 'people have'} answered. Only the organizer sees everyone’s hours. Your answer is kept on this device so you can edit it.</p></div>
  <div class="card" id="pollrating"><h2 style="margin-top:0">Your skill level <span class="small muted">(optional)</span></h2>
  <p class="small muted">Self-reported DUPR-style level for doubles and singles. NR = not rated. It is saved on this device, sent with your answer (so the organizer sees it) and with your name when you join a session.${me ? ' Changed it? Tap “Update my answer”.' : ''}</p>${window.PLRating ? window.PLRating.rpHTML('poll') : ''}${pollGenderHTML()}</div>
  ${me ? sessCardHTML() : ''}`;
  countLine(); bindGrid(); bindMax(); bindUsual(); bindAsk();
  if (window.PLRating) window.PLRating.rpBind(h.app, st => { if (!window.PLRating.rpErr('poll')) window.PLRating.saveProfile(st.dr, st.sr); });
  bindPollGender();
  h.$('#pclear').onclick = () => { sel = new Set(); dirty = true; renderResponderKeepName(); };
  h.$('#psave').onclick = saveResponse;
  h.app.querySelectorAll('[data-pjoin]').forEach(b => { b.onclick = ev => { ev.preventDefault(); join(R.id, b.dataset.pjoin, b); }; });
  h.app.querySelectorAll('[data-pcant]').forEach(b => { b.onclick = ev => { ev.preventDefault(); join(R.id, b.dataset.pcant, b, 'cant'); }; });
}
// PP-57: "Apply my usual times" marks the hours that fall in the player's Usual availability (Settings, Your profile).
// PP-66: usual availability is kept by the hour (profile avh), so it marks exactly the saved hours that fall in this poll's
// range (PLPollCalc.usualSlots). usualMatch below is the PP-57 block rule, kept for older profiles' tests and tools.
// Stored codes are day * 3 + block (day 0 = Sunday, as in the grid); blocks go by each hour's start: morning = before 12 PM,
// afternoon = 12 PM to 5 PM, evening = 5 PM and later. It only adds marks (never removes) and never sends the answer.
const blockOf = hr => hr < 12 ? 0 : hr < 17 ? 1 : 2;
function usualMatch(av, slots) { const want = new Set(av || []); return (slots || []).filter(s => want.has(Math.floor(s / NH) * 3 + blockOf(H0 + s % NH))); }
const myUsual = () => (window.PLRating && window.PLRating.usual ? window.PLRating.usual() : []);
const usualWords = hrs => (window.PLRating && window.PLRating.usualSummaryH ? window.PLRating.usualSummaryH(hrs) : '');
function usualHTML() {
  const av = myUsual(); if (!av.length) return '';
  return `<div class="pusual" id="pusual"><button type="button" class="btn sec" id="papplyusual">Apply my usual times</button><span class="small muted pusualsum">Your usual times: ${h.esc(usualWords(av))}</span><p class="small pusualmsg" id="papplymsg" role="status" aria-live="polite" hidden></p></div>`;
}
function applyUsual() {
  const av = myUsual(), m = C().usualSlots(av, RG()), w = usualWords(av); let added = 0;
  m.forEach(s => { if (!sel.has(s)) { sel.add(s); added++; } });
  if (added) { dirty = true; h.app.querySelectorAll('#pgrid .pc').forEach(el => { const on = sel.has(+el.dataset.slot); el.classList.toggle('on', on); el.setAttribute('aria-selected', String(on)); }); countLine(); }
  const send = P && P.me ? 'Update my answer' : 'Send my hours';
  const msg = !m.length ? `None of this poll’s hours match your usual times${w ? ' (' + w + ')' : ''}. Mark your hours on the grid.`
    : !added ? `All ${m.length} hours that match your usual times are already marked.`
    : `Marked ${added} ${added === 1 ? 'hour' : 'hours'} that match your usual times. Nothing is sent yet: check the grid, then tap “${send}”.`;
  const el = h.$('#papplymsg'); if (el) { el.hidden = false; el.textContent = msg; el.dataset.added = String(added); el.dataset.matched = String(m.length); }
}
function bindUsual() { const b = h.$('#papplyusual'); if (b) b.onclick = applyUsual; }
// PP-66: after an answer is sent, offer to keep its hours as the usual availability when they differ from it inside this
// poll's range. Saving replaces the usual hours inside the range and keeps the rest. Asked once per answer: the answer is
// remembered (pz-usualask, per poll) when the offer shows, so the same answer is never offered again. No offer for an
// answer with no hours.
const askSig = slots => slots.slice().sort((a, b) => a - b).join(',');
function maybeAsk(id, slots) {
  askUsual = null;
  if (!window.PLRating || !window.PLRating.saveUsualHours || !slots.length) return;
  const rg = RG(); if (!C().usualDiffers(myUsual(), slots, rg)) return;
  const seen = h.LS.get('pz-usualask', {}) || {}, sg = askSig(slots); if (seen[id] === sg) return;
  seen[id] = sg; const keys = Object.keys(seen); if (keys.length > 30) delete seen[keys[0]];
  h.LS.set('pz-usualask', seen);
  askUsual = { id, slots: slots.slice(), rg };
}
function askHTML() {
  if (!askUsual || !R || askUsual.id !== R.id) return '';
  const has = myUsual().length, lab = C().rangeLabel(askUsual.rg);
  return `<div class="pask" id="paskusual" role="region" aria-labelledby="paskh"><p id="paskh" tabindex="-1"><b>Save these hours as your usual availability?</b></p>
  <p class="small muted">${has ? `They’re different from your usual times. Saving replaces your usual times between ${h.esc(lab)} and keeps your other hours.` : 'Then “Apply my usual times” can fill in your next poll for you.'} You can change them anytime in Settings.</p>
  <div class="row"><button type="button" class="btn" id="pasksave">Save</button><button type="button" class="btn sec" id="pasknot">Not now</button></div></div>`;
}
function bindAsk() {
  const box = h.$('#paskusual'); if (!box) return;
  h.$('#pasksave').onclick = () => {
    const a = askUsual; askUsual = null; if (!a) return;
    window.PLRating.saveUsualHours(C().mergeUsual(myUsual(), a.slots, a.rg));
    h.toast('Saved as your usual times', 2600); renderResponderKeepName();
  };
  h.$('#pasknot').onclick = () => { askUsual = null; box.remove(); };
}
// "How many games will you play?" Any (default) or 1-4. Saved with the answer; the organizer sees "max N" next to the name.
const MAX_OPTS = [[null, 'Any'], [1, '1'], [2, '2'], [3, '3'], [4, '4']];
function maxHTML() {
  return `<fieldset class="pmax" id="pmax"><legend><b>How many games will you play?</b></legend>
  <div class="seg" role="group" aria-label="How many games will you play?">${MAX_OPTS.map(([v, l]) => `<button type="button" data-pmax="${v == null ? '' : v}" aria-pressed="${maxSel === v}">${l}</button>`).join('')}</div>
  <p class="small muted" id="pmaxhint">${maxHint()}</p></fieldset>`;
}
const maxHint = () => maxSel == null ? 'Any = play as many games as the organizer schedules.' : `You’ll sit out once you’ve played ${maxSel} ${maxSel === 1 ? 'game' : 'games'}, so others get your spot.`;
function bindMax() {
  h.app.querySelectorAll('[data-pmax]').forEach(b => b.onclick = () => {
    maxSel = b.dataset.pmax === '' ? null : +b.dataset.pmax; dirty = true;
    h.app.querySelectorAll('[data-pmax]').forEach(x => x.setAttribute('aria-pressed', String((x.dataset.pmax === '' ? null : +x.dataset.pmax) === maxSel)));
    const hint = h.$('#pmaxhint'); if (hint) hint.textContent = maxHint();
  });
}
function renderResponderKeepName() { const v = h.$('#pname') ? h.$('#pname').value : null; renderResponder(); if (v != null) h.$('#pname').value = v; }
function respSessRow(s) {
  const joined = !!h.LS.get('pz-ptok-' + s.sid, null);
  const pc = s.pcode || h.LS.get('pz-pcode-' + s.sid, null);
  const open = joined && pc ? `<a class="btn sm" href="${h.sl(s.sid, 'p/' + pc)}">Open</a>` : (!s.ended && s.regOpen !== false && !((evFor(s) || {}).cancelled) ? `<button class="btn sm" data-pjoin="${h.esc(s.sid)}">Join</button><button type="button" class="btn sec sm" data-pcant="${h.esc(s.sid)}">Can’t make it</button>` : '');
  const f = s.ended ? null : fitOf(R.id, s, P && P.me ? P.me.slots : null);
  return `<div class="row minerow${fitCls(f)}" data-psid="${h.esc(s.sid)}" data-fitstate="${f ? f.state : ''}"><span class="grow"><b>${h.esc(s.name)}</b>${f && f.state !== 'none' ? ' ' + fitBadge(f) : ''}<br><span class="small muted">${s.date ? '📅 ' + h.esc(h.fmtWhen(s.date, s.time)) : ''}</span>${evLine(s)}${f && f.state === 'none' ? fitBadge(f) : ''}</span><span class="mineacts">${open}<a class="btn sec sm" href="${h.sl(s.sid)}">Spectator view</a></span></div>`;
}
async function saveResponse() {
  const b = h.$('#psave'); const name = h.cleanName(h.$('#pname').value, 30);
  if (!name || name.length < 2) { h.toast('Type your name (at least 2 characters).'); return; }
  if (!sel.size && !confirm('You haven’t marked any hours. Send anyway?')) return;
  const r0 = resp(R.id);
  b.disabled = true;
  try {
    let j;
    // p_v: 1 = this client sends the game limit and ratings (null = Any / NR); older clients leave them as stored.
    const pr = (window.PLRating && window.PLRating.profile()) || {};
    // p_v 2 (PP-66): this client draws the poll's own hours, so it may answer polls that have them.
    const extra = { p_max: maxSel, p_dr: pr.dr == null ? null : pr.dr, p_sr: pr.sr == null ? null : pr.sr, p_v: 2 };
    const slots = [...sel].sort((x, y) => x - y);
    try { j = await rpc('pl_poll_respond', Object.assign({ p_id: R.id, p_token: r0 ? r0.token : null, p_name: name, p_slots: slots }, extra)); }
    catch (e) { if (e && e.data && e.data.code === 'token') { h.LS.set('pz-presp-' + R.id, null); j = await rpc('pl_poll_respond', Object.assign({ p_id: R.id, p_token: null, p_name: name, p_slots: slots }, extra)); } else throw e; }
    if (j.token) h.LS.set('pz-presp-' + R.id, { rid: j.rid, token: j.token });
    saveMySlots(R.id, slots);
    maybeAsk(R.id, slots);
    h.LS.set('pz-last-name', j.name);
    remember(R.id, null, P.name, 'responder'); dirty = false;
    h.toast(j.updated ? 'Answer updated' : 'Thanks! Your hours were sent.', 2600);
    await bootResponder();
    const ab = h.$('#paskusual'); if (ab) { try { ab.scrollIntoView({ block: 'nearest' }); } catch (e) { } const hh = h.$('#paskh'); if (hh) { try { hh.focus({ preventScroll: true }); } catch (e) { } } }
  } catch (e) { h.toast((e && e.message) || 'Could not send.', 5000); b.disabled = false; }
}

// Organizer
async function bootAdmin() {
  const r0 = R;
  if (!R.key) { h.app.innerHTML = `<div class="card"><h1>Organizer key missing</h1><p>Open the full poll organizer link (it ends in <code>?key=…</code>).</p></div>`; return; }
  let j; try { j = await rpc('pl_get_poll_admin', { p_id: R.id, p_key: R.key }); } catch (e) { j = { error: e.message, status: e.status }; }
  if (R !== r0) return;
  if (!j || j.deleted || j.error) {
    if (j && j.deleted) forget(r0.id);
    h.setHeader('');
    h.app.innerHTML = j && j.error && (j.status === 403 || /organizer link/i.test(j.error)) ? `<div class="card"><h1>Organizer link not valid</h1><p>This poll organizer link is wrong or incomplete. <a href="${pl(r0.id)}">Open the responder page</a></p></div>` : goneHTML(j);
    return;
  }
  remember(R.id, R.key, j.name, 'organizer'); useP(j); h.setHeader(titleOf(j.name));
  if (h.markPoll) h.markPoll(R.id, j.name, (j.list || []).length); // PP-62
  lastSig = sig(j); renderAdmin();
  pollT = setInterval(async () => {
    if (!R || !R.admin || R !== r0 || document.hidden) return;
    try { const k = await rpc('pl_get_poll_admin', { p_id: R.id, p_key: R.key }); if (k && !k.error && !k.deleted && sig(k) !== lastSig && !editing()) { useP(k); lastSig = sig(k); if (h.markPoll) h.markPoll(R.id, k.name, (k.list || []).length); renderAdmin(); } } catch (e) { }
  }, 15000);
}
const sig = j => JSON.stringify([j.version, j.name, j.minPlayers, (j.list || []).map(r => [r.rid, r.updated]), (j.sessions || []).map(s => [s.sid, s.name, s.date, s.time, s.ended, s.ev || null])]);
const editing = () => { const a = document.activeElement; return !!(a && h.app.contains(a) && a.matches('input,select,textarea')); };
function bestText(best, min) {
  if (!best) return `<p class="muted" id="pbest">No 2-hour block works for anyone yet. Share the link and check back.</p>`;
  const met = best.people.length >= min;
  return `<div id="pbest" class="pbest"><b>Best time:</b> ${DAYS_LONG[best.day]} ${hourLabel(H0 + best.start)}–${hourLabel(H0 + best.start + best.len)} · <b>${best.people.length}</b> ${best.people.length === 1 ? 'person' : 'people'} free the whole time
  <span class="pill ${met ? 'tmet' : 'tmiss'}" id="ptarget">${met ? 'Target met' : 'Below target'} (${best.people.length}/${min})</span><br><span class="small" id="pbestnames">${best.recs.map(r => h.esc(r.name) + maxBadge(r)).join(', ')}</span></div>`;
}
// ---------- organizer: badges and the "Who's free" panel
const maxBadge = r => { const m = C().normMax(r && r.max); return m == null ? '' : ` <span class="pill maxg" title="Game limit: plays at most ${m} ${m === 1 ? 'game' : 'games'}">max ${m}</span>`; };
function rateBadge(r) {
  const v = C().ratingOf(r || {}, psGT), lab = psGT === 'singles' ? 'Singles' : 'Doubles';
  return ` <span class="rt${v === 'NR' ? ' nr' : ''}" title="${lab} rating" aria-label="${lab} rating ${v === 'NR' ? 'not rated' : v}">${v}</span>`;
}
const fhours = () => fsel ? C().blockHours(fsel.start, fsel.len, RG()) : [];
function defLen() { const b = P ? bestBlock(P.list || [], 2) : null; return b ? Math.min(b.len, 4) : 2; }
function dateLabel(d) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); if (!m) return null; return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }); }
function freeData() {
  const c = C(), res = c.freeAt(P.list || [], fsel.day, fsel.start, fsel.len, RG());
  const when = c.whenText(fsel.day, fsel.start, fsel.len, fsel.date ? dateLabel(fsel.date) : null);
  return { res, when, text: c.copyText(titleOf(P.name), when, res, psGT, RG()) };
}
function freeHTML() {
  if (!fsel) return '';
  const c = C(), { res, when, text } = freeData();
  const src = fsel.src === 'create' ? 'Date and time picked in “Create a session”' : fsel.src === 'session' ? 'Time of ' + h.esc(fsel.name || 'the session') : 'Hour tapped on the heatmap';
  const lens = [1, 2, 3, 4]; if (!lens.includes(fsel.len)) lens.push(fsel.len);
  const out = fsel.start < H0 * 60 || fsel.start + fsel.len * 60 > (H0 + NH) * 60;
  const row = (r, hs) => `<li class="pfr"><span class="pfn"><b>${h.esc(r.name)}</b>${maxBadge(r)}${rateBadge(r)}</span>${hs ? `<span class="small muted pfh">${h.esc(c.hoursText(hs, RG()))}</span>` : ''}</li>`;
  return `<section id="pfree" class="pfree" role="region" aria-labelledby="pfreeh">
  <div class="row pfhead"><h3 id="pfreeh" class="grow" tabindex="-1">Who’s free: ${h.esc(when)}</h3><button type="button" class="btn sec sm" id="pfreeclose" aria-label="Close who’s free">Close</button></div>
  <p class="small muted" id="pfreesrc">${src}. ${res.whole.length} free the whole time · ${res.part.length} part of the time.</p>
  ${!res.hours.length ? `<div class="warnbox small" id="pfreeout">This time is outside the poll’s hours (${h.esc(c.rangeLabel(RG()))}), so nobody was asked about it.</div>` : out ? `<p class="small muted" id="pfreeout">Only the hours between ${h.esc(c.rangeLabel(RG()).replace('–', ' and '))} were asked in the poll.</p>` : ''}
  <div class="row"><label>Length <select id="pfreelen" aria-label="Length of the time block">${lens.map(n => `<option value="${n}"${n === fsel.len ? ' selected' : ''}>${n} ${n === 1 ? 'hour' : 'hours'}</option>`).join('')}</select></label><button type="button" class="btn sm" id="pfreecopy">Copy list</button></div>
  <h4>Free the whole time <span class="pill" id="pfwholen">${res.whole.length}</span></h4>
  <ul class="pflist" id="pfwhole">${res.whole.map(r => row(r)).join('') || '<li class="small muted">Nobody is free for all of it.</li>'}</ul>
  <h4>Free part of the time <span class="pill" id="pfpartn">${res.part.length}</span></h4>
  <ul class="pflist" id="pfpart">${res.part.map(x => row(x.r, x.hours)).join('') || '<li class="small muted">Nobody.</li>'}</ul>
  <details id="pfreetextbox"><summary class="small">Show the list as text</summary><textarea id="pfreetext" rows="6" readonly aria-label="Who’s free, as text">${h.esc(text)}</textarea></details>
  <p class="small muted">Names only: the site never collects phone numbers. Reach people the same way you sent the poll.</p></section>`;
}
function refreshFree(focus) {
  const w = h.$('#pfreewrap'); if (!w || !P) return;
  w.innerHTML = freeHTML(); bindFree();
  const hs = fhours();
  h.app.querySelectorAll('#pheat .pc.heat').forEach(el => { const s = +el.dataset.slot, on = !!fsel && Math.floor(s / NH) === fsel.day && hs.includes(s % NH); el.classList.toggle('fsel', on); el.setAttribute('aria-pressed', String(on)); });
  if (focus && fsel) { const hh = h.$('#pfreeh'); if (hh) { try { hh.focus({ preventScroll: true }); } catch (e) { hh.focus(); } try { w.scrollIntoView({ block: 'nearest' }); } catch (e) { } } }
}
function openFree(o) { fsel = Object.assign({ len: fsel ? fsel.len : defLen(), date: null, name: null }, o); refreshFree(true); }
function fromCreate(quiet) {
  const d = (h.$('#psdate') || {}).value, tm = (h.$('#pstime') || {}).value;
  const day = C().dayOfDate(d), start = C().minOfTime(tm);
  if (day == null || start == null) { if (!quiet) h.toast('Pick a date and start time first.'); return; }
  if (quiet) { Object.assign(fsel, { day, start, date: d, src: 'create' }); refreshFree(false); } else openFree({ day, start, date: d, src: 'create' });
}
function bindFree() {
  const cl = h.$('#pfreeclose'); if (cl) cl.onclick = () => { fsel = null; refreshFree(false); const g = h.$('#pheat .pc.heat'); if (g) g.focus(); };
  const ln = h.$('#pfreelen'); if (ln) ln.onchange = () => { fsel.len = +ln.value || 2; refreshFree(false); const l2 = h.$('#pfreelen'); if (l2) l2.focus(); };
  const cp = h.$('#pfreecopy'); if (cp) cp.onclick = () => {
    const text = freeData().text;
    const fallback = () => { const d = h.$('#pfreetextbox'); if (d) d.open = true; const ta = h.$('#pfreetext'); if (ta) { ta.focus(); ta.select(); } h.toast('Select the text below and copy it.', 4000); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => h.toast('List copied', 2400), fallback); else fallback();
  };
}
function renderAdmin() {
  const keep = h.$('#psname') && R && P && h.$('#pollcreate') ? { n: h.$('#psname').value, d: h.$('#psdate').value, t: h.$('#pstime').value, f: h.$('#psfmt').value, l: h.$('#psloc').value, mn: h.$('#psmin').value, mx: h.$('#psmax').value } : null;
  const j = P; const list = j.list || []; const c = counts(list); const max = Math.max(0, ...c);
  const best = bestBlock(list, 2); const min = j.minPlayers || 4;
  const link = abs(pl(j.id));
  const invite = `${titleOf(j.name)}: when are you usually free to play? Tap the hours that work for you (takes a minute, no sign-up): ${link}`;
  const dDef = best ? nextDateFor(best.day, H0 + best.start) : h.todayStr();
  const tDef = best ? pad(H0 + best.start) + ':00' : (18 >= H0 && 18 < H0 + NH ? '18:00' : pad(H0) + ':00');
  const sess = (j.sessions || []);
  const fmtOpt = psGT === 'singles' ? [['rotate', 'Rotate opponents'], ['ladder', 'Up & down ladder'], ['swiss', 'Match by record']] : [['rotate', 'Rotate partners'], ['ladder', 'Up & down ladder'], ['swiss', 'Match by record'], ['discovery', 'Discovery ladder (winners stay together, losers split)']];
  h.app.innerHTML = `<div class="card" id="pollshare"><h1 style="margin-top:0" id="ptitleh">${h.esc(titleOf(j.name))}</h1>
  ${isUntitled(j.name) ? '<div class="warnbox small" id="untitledwarn">This poll has no title yet, so it is hard to tell apart. Add one below.</div>' : ''}
  <div class="row" id="ptitlerow"><label class="grow">Title <input id="ptitle" maxlength="60" value="${isUntitled(j.name) ? '' : h.esc(j.name)}" placeholder="e.g. Monthly Singles" aria-required="true"></label><button type="button" class="btn sec sm" id="ptitlesave">${isUntitled(j.name) ? 'Save title' : 'Rename'}</button></div>
  <p class="small muted">Send the poll link to your group from your own phone. The site never collects phone numbers and never sends texts.</p>
  <label>Invite text <textarea id="pinvite" rows="3" readonly>${h.esc(invite)}</textarea></label>
  <div class="row"><button class="btn sm" id="pcopyinvite">Copy invite text</button><button class="btn sec sm" id="pcopylink">Copy poll link</button><button class="btn sec sm" id="pcopyorg">Copy organizer link</button><a class="btn sec sm" href="${pl(j.id)}">Add my own hours</a></div>
  <div class="copyrow"><input readonly value="${h.esc(link)}" aria-label="Poll link"></div></div>
  <div class="card" id="pollheat"><h2 style="margin-top:0">Who’s free <span class="pill" id="presponses">${list.length} ${list.length === 1 ? 'answer' : 'answers'}</span></h2>
  <div class="row"><label>Target players <input type="number" id="pmin" min="2" max="64" value="${min}" style="width:5em"></label><button class="btn sec sm" id="pminsave">Save target</button></div>
  ${bestText(best, min)}
  ${C().rangeOf(j).def ? '' : `<p class="small muted" id="phoursnote">Poll hours: ${h.esc(C().rangeLabel(j))} (set when the poll was created).</p>`}
  <div class="pgrid-wrap">${gridHTML('heat', c, best, max)}</div>
  <p class="small muted"><span class="pc-key best"></span> best block · darker = more people free. Numbers are how many people are free that hour. <b>Tap an hour</b> to see who’s free then.</p>
  <div id="pfreewrap">${freeHTML()}</div>
  ${list.length ? `<details id="plist"><summary>Answers (${list.length})</summary>${list.map(r => `<div class="row pans" data-rid="${h.esc(r.rid)}"><span class="grow"><b>${h.esc(r.name)}</b>${maxBadge(r)}${rateBadge(r)} <span class="small muted">${(r.slots || []).length} h</span></span><button class="btn sec sm" data-prm="${h.esc(r.rid)}" aria-label="Remove ${h.esc(r.name)}">Remove</button></div>`).join('')}</details>` : ''}</div>
  <div class="card" id="pollcreate"><h2 style="margin-top:0">Create a session</h2><p class="small muted">Pick a date and start time (the best time is filled in). Everyone who answered sees it on their home screen and can join with one tap.</p>
  <label>Session name <input id="psname" maxlength="40" value="${isUntitled(j.name) ? '' : h.esc(j.name.slice(0, 40))}"></label>
  <div class="row"><label class="grow">Date <input type="date" id="psdate" value="${dDef}"></label><label class="grow">Start time <input type="time" id="pstime" step="900" value="${tDef}"></label></div>
  <div class="row"><button type="button" class="btn sec sm" id="psfree">Who’s free then?</button></div>
  <div class="row gametype" id="psgt"><b>Game type:</b><div class="seg" role="group" aria-label="Game type"><button type="button" data-psgt="doubles" aria-pressed="${psGT !== 'singles'}">Doubles</button><button type="button" data-psgt="singles" aria-pressed="${psGT === 'singles'}">Singles</button></div></div>
  <label>Format <select id="psfmt">${fmtOpt.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
  <label>Location <span class="small muted">(optional: an address or place)</span> <input id="psloc" maxlength="120" placeholder="e.g. 100 Park Rd, courts 3–4" autocomplete="off"></label>
  <div class="row pscounts"><label class="grow">Minimum players <input type="number" id="psmin" inputmode="numeric" min="2" max="120" value="${min || ''}" placeholder="None"></label><label class="grow">Maximum players <input type="number" id="psmax" inputmode="numeric" min="2" max="120" placeholder="None"></label></div>
  <p class="small muted">Optional. The minimum starts at your target. Below it, players see how many more are needed and you decide whether to cancel. At the maximum, later sign-ups join a waitlist.</p>
  <div class="row"><button class="btn grow" id="pscreate">Create session</button></div>
  ${lastInvite ? `<div id="psinvitebox"><label>Session invite text <textarea id="psinvite" rows="3" readonly>${h.esc(lastInvite)}</textarea></label><div class="row"><button class="btn sm" id="pcopysinvite">Copy session invite</button></div></div>` : ''}</div>
  <div class="card" id="pollsessions"><h2 style="margin-top:0">Sessions from this poll</h2>${sess.length ? sess.map(s => adminSessRow(s)).join('') : '<p class="small muted">None yet.</p>'}</div>
  <div class="card"><h2 style="margin-top:0">Delete poll</h2><p class="small muted">Removes the poll and everyone’s answers. Sessions created from it are not deleted.</p><button class="btn bad sm" id="pdel">Delete poll</button></div>`;
  if (keep) { h.$('#psname').value = keep.n; h.$('#psdate').value = keep.d; h.$('#pstime').value = keep.t; if ([...h.$('#psfmt').options].some(o => o.value === keep.f)) h.$('#psfmt').value = keep.f; h.$('#psloc').value = keep.l || ''; h.$('#psmin').value = keep.mn || ''; h.$('#psmax').value = keep.mx || ''; }
  h.app.querySelectorAll('#pheat .pc.heat').forEach(el => el.onclick = () => { const s = +el.dataset.slot; openFree({ day: Math.floor(s / NH), start: (H0 + s % NH) * 60, src: 'cell' }); });
  h.$('#psfree').onclick = () => fromCreate(false);
  ['#psdate', '#pstime'].forEach(q => h.$(q).addEventListener('change', () => { if (fsel && fsel.src === 'create') fromCreate(true); }));
  h.app.querySelectorAll('[data-psfree]').forEach(b => b.onclick = () => { const s = sess.find(x => x.sid === b.dataset.psfree); if (!s) return; openFree({ day: C().dayOfDate(s.date), start: C().minOfTime(s.time), date: s.date, name: s.name, src: 'session' }); });
  bindFree();
  h.$('#pcopyinvite').onclick = () => h.copy(invite);
  h.$('#pcopylink').onclick = () => h.copy(link);
  h.$('#pcopyorg').onclick = () => h.copy(abs(pl(j.id, R.key)), true);
  const cs = h.$('#pcopysinvite'); if (cs) cs.onclick = () => h.copy(lastInvite);
  h.$('#ptitlesave').onclick = async () => {
    const t = h.cleanName(h.$('#ptitle').value, 60);
    if (!t || t.length < 2 || isUntitled(t)) { h.toast('Type a title for the poll, for example Monthly Singles.', 5000); h.$('#ptitle').focus(); return; }
    if (t === j.name) { h.toast('That is already the title.'); return; }
    const btn = h.$('#ptitlesave'); btn.disabled = true;
    try { const r = await rpc('pl_poll_save', { p_id: R.id, p_key: R.key, p_name: t, p_min: null }); P.name = r.name || t; remember(R.id, R.key, P.name, 'organizer'); h.setHeader(titleOf(P.name)); h.toast('Title saved', 2600); renderAdmin(); }
    catch (e) { h.toast((e && e.message) || 'Could not save the title.', 5000); btn.disabled = false; }
  };
  h.$('#pminsave').onclick = async () => {
    const v = parseInt(h.$('#pmin').value, 10);
    if (!(v >= 2 && v <= 64)) { h.toast('Target must be between 2 and 64.'); return; }
    try { await rpc('pl_poll_save', { p_id: R.id, p_key: R.key, p_name: null, p_min: v }); P.minPlayers = v; h.toast('Target saved'); renderAdmin(); } catch (e) { h.toast(e.message, 5000); }
  };
  h.app.querySelectorAll('[data-prm]').forEach(b => b.onclick = async () => {
    const r = list.find(x => x.rid === b.dataset.prm); if (!confirm('Remove ' + (r ? r.name : 'this answer') + '’s hours from the poll?')) return;
    try { await rpc('pl_poll_remove_response', { p_id: R.id, p_key: R.key, p_rid: b.dataset.prm }); await refreshAdmin(); } catch (e) { h.toast(e.message, 5000); }
  });
  h.app.querySelectorAll('[data-psrm]').forEach(b => b.onclick = async () => {
    if (!confirm('Take this session off the poll? Responders stop seeing it on their home screen. The session itself is not deleted.')) return;
    try { await rpc('pl_poll_remove_session', { p_id: R.id, p_key: R.key, p_sid: b.dataset.psrm }); await refreshAdmin(); } catch (e) { h.toast(e.message, 5000); }
  });
  h.app.querySelectorAll('[data-psinv]').forEach(b => b.onclick = () => { const s = sess.find(x => x.sid === b.dataset.psinv); if (s) h.copy(sessionInvite(s.name, s.date, s.time, s.sid, s.pcode, evFor(s))); });
  if (sess.some(s => s.status === 'ok' && !evFor(s) && !s.ended)) { const p0 = P; loadEv(sess).then(ch => { if (ch && P === p0 && !editing()) renderAdmin(); }).catch(() => { }); }
  h.$('#pscreate').onclick = createSession;
  h.app.querySelectorAll('[data-psgt]').forEach(b => b.onclick = () => { psGT = b.dataset.psgt; renderAdmin(); const nb = h.$(`[data-psgt="${psGT}"]`); if (nb) nb.focus(); });
  h.$('#pdel').onclick = async () => {
    if (!confirm('Delete “' + titleOf(j.name) + '” and all answers? Sessions created from it stay.')) return;
    try { await rpc('pl_delete_poll', { p_id: R.id, p_key: R.key }); forget(R.id); h.toast('Poll deleted'); location.hash = ''; } catch (e) { h.toast(e.message, 5000); }
  };
}
function adminSessRow(s) {
  const mine = h.LS.get('pz-mine', []).find(x => x.id === s.sid && x.key);
  if (s.status !== 'ok') return `<div class="row minerow" data-psid="${h.esc(s.sid)}"><span class="grow minerow-gone">Session removed</span><button class="btn sec sm" data-psrm="${h.esc(s.sid)}">Take off poll</button></div>`;
  return `<div class="row minerow" data-psid="${h.esc(s.sid)}"><span class="grow"><b>${h.esc(s.name)}</b> ${s.ended ? '<span class="pill">Ended</span>' : ''}<br><span class="small muted">${s.date ? '📅 ' + h.esc(h.fmtWhen(s.date, s.time)) : ''}</span>${evLine(s)}</span><span class="mineacts">${mine ? `<a class="btn sm" href="${h.sl(s.sid, 'admin', mine.key)}">Organize</a>` : ''}${s.date && C().minOfTime(s.time) != null && C().dayOfDate(s.date) != null ? `<button class="btn sec sm" data-psfree="${h.esc(s.sid)}">Who’s free</button>` : ''}<button class="btn sec sm" data-psinv="${h.esc(s.sid)}">Copy invite</button><button class="btn sec sm" data-psrm="${h.esc(s.sid)}">Take off poll</button></span></div>`;
}
function sessionInvite(name, date, time, sid, pcode, ev) {
  const link = abs(pcode ? h.sl(sid, 'p/' + pcode) : h.sl(sid)), E = window.PLEngine;
  const bits = [name, date ? h.fmtWhen(date, time) : '', ev && ev.loc ? ev.loc : '', ev && E ? E.playText({ settings: { gameType: ev.gt, format: ev.fmt } }) : ''].filter(Boolean);
  const rule = ev && E ? E.ruleText(ev.min, ev.max) : '';
  return `${bits.join(' · ')}.${rule ? ' ' + rule + '.' : ''} Join here (pick your name or add it): ${link}`;
}
async function refreshAdmin() { try { const k = await rpc('pl_get_poll_admin', { p_id: R.id, p_key: R.key }); if (k && !k.error && !k.deleted) { useP(k); lastSig = sig(k); if (h.markPoll) h.markPoll(R.id, k.name, (k.list || []).length); renderAdmin(); } } catch (e) { } }
async function createSession() {
  const b = h.$('#pscreate');
  const name = h.cleanName(h.$('#psname').value, 40) || (isUntitled(P.name) ? 'Session' : P.name.slice(0, 40));
  const date = h.$('#psdate').value, time = h.$('#pstime').value || null, format = h.$('#psfmt').value;
  if (!date) { h.toast('Pick a date.'); return; }
  const E = window.PLEngine, loc = E.cleanLoc(h.$('#psloc').value), mnT = h.$('#psmin').value.trim(), mxT = h.$('#psmax').value.trim();
  const mn = E.normCount(mnT), mx = E.normCount(mxT);
  if ((mnT && mn === undefined) || (mxT && mx === undefined)) { h.toast('Player counts must be whole numbers from 2 to 120, or blank.', 4500); return; }
  if (mn && mx && mn > mx) { h.toast('The minimum can’t be more than the maximum.', 4500); return; }
  if (busy) return; busy = true; b.disabled = true;
  try {
    const j = await window.PLRemote.api('/api/sessions', { method: 'POST', body: JSON.stringify({ name, date, time, format, gameType: psGT, loc, min: mn, max: mx }) });
    const code = await h.derivePlayerCode(j.key, j.id, 1);
    await rpc('pl_set_player_code', { p_id: j.id, p_key: j.key, p_code: code, p_gen: 1 });
    await rpc('pl_poll_add_session', { p_id: R.id, p_key: R.key, p_sid: j.id, p_skey: j.key, p_pcode: code });
    h.rememberSession(j.id, j.key, name, 'organizer', null, { date, time });
    h.LS.set('pz-pcode-' + j.id, code);
    lastInvite = sessionInvite(name, date, time, j.id, code, { loc, min: mn || null, max: mx || null, gt: psGT, fmt: psGT === 'singles' && format === 'discovery' ? 'ladder' : format });
    h.toast('Session created. Copy the invite text to send it.', 4000);
    await refreshAdmin();
  } catch (e) { h.toast((e && e.message) || 'Could not create the session.', 5000); }
  finally { busy = false; const bb = h.$('#pscreate'); if (bb) bb.disabled = false; }
}

window.PLPollUI = { matchWith: helpers => { h = helpers; return match(); }, boot, stop, createHTML: helpers => { h = helpers; return createHTML(); }, bindHome,
  playItems: helpers => { h = helpers; return playItems(); }, refresh: helpers => { h = helpers; return refreshHome(); }, bindList: helpers => { h = helpers; bindList(); }, usualMatch,
  homeSessions: helpers => { h = helpers; return homeSessions(); }, fitOf: (helpers, x) => { h = helpers; return x.ended ? null : fitOf(x.poll, x); }, sessionRow, bindRows, bestBlock, counts, NH, H0 };
})();
