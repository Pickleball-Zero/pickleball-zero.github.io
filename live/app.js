'use strict';
(() => {
const $ = (s, el = document) => el.querySelector(s);
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const LS = { get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set: (k, v) => { const w = window.PLSync && (k === 'pz-mine' || k === 'pz-leagues' || k === 'pz-polls'); let o = null; if (w) { try { o = JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { } } try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } if (w) { try { window.PLSync.noteSet(k, o, v); } catch (e) { } } else if (/^pz-(profile|last-name|history$|ptok-|me-|pcode-|presp-)/.test(k)) noteMine(k); } };
// PP-56: the player's own inputs follow linked devices and the recovery copy; deletes go through lsDel.
function noteMine(k) { try { if (window.PLSync) window.PLSync.noteSet(k, null, null); } catch (e) { } try { if (k !== 'pz-history' && window.PLHistory && window.PLHistory.noteChange) window.PLHistory.noteChange(); } catch (e) { } }
const app = $('#app');
const LOCAL = !!window.PL_LOCAL;
const REMOTE = !!window.PL_REMOTE;
const HOME = REMOTE ? '#/' : '/';
const sl = (id, view, key) => (REMOTE ? '#/s/' : '/s/') + id + (view ? '/' + view : '') + (key ? '?key=' + encodeURIComponent(key) : '');
const abs = u => REMOTE ? location.origin + location.pathname + u : location.origin + u;
const go = u => { if (REMOTE) { location.hash = u.slice(1); } else location.href = u; };
// Optional session date ("YYYY-MM-DD") and start time ("HH:MM"), shown in the viewer's own locale.
const dateOf = d => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; };
function fmtWhen(d, t, short) {
  const dt = dateOf(d); if (!dt) return '';
  const ds = dt.toLocaleDateString([], short ? { weekday: 'short', month: 'short', day: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const m = /^(\d{2}):(\d{2})$/.exec(t || '');
  if (!m) return ds;
  const tt = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate(), +m[1], +m[2]);
  return ds + ' · ' + tt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
const todayStr = () => { const n = new Date(); return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0'); };
// Home list buckets: ended -> previous; a future date and not started -> upcoming; everything else (in progress, today, undated) -> current.
function sessionBucket(x) {
  if (x.ended) return 'previous';
  // PP-53: a cancelled session stays under Current / Upcoming until its day is over; then (or with no date) it moves to Previous.
  if ((x.cancelled || (x.ev && x.ev.cancelled)) && (!x.date || x.date < todayStr())) return 'previous';
  if (x.date && !x.started) {
    const now = new Date(), d = dateOf(x.date);
    if (d) { const m = /^(\d{2}):(\d{2})$/.exec(x.time || ''); const start = m ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), +m[1], +m[2]) : d;
      if (x.date > todayStr() || (x.date === todayStr() && m && start > now)) return 'upcoming'; }
  }
  return 'current';
}
const vlink = (view) => LOCAL ? '#/' + (view || 'player') : sl(S.id, view);

let S = null, route = null, KEY = null, tab = LS.get('pz-tab', 'board'), es = null, pollT = null, sseOK = false;

// theme
function applyTheme() { const t = LS.get('pz-theme', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); document.documentElement.dataset.theme = t; document.querySelectorAll('[data-themepick]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themepick === t))); }
applyTheme(); $('#theme').onclick = () => { LS.set('pz-theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); applyTheme(); };

// A toast shown while a dialog is open sits at the top; once the dialog closes it drops back to its usual place (docked in the phone bar).
const toastSpot = () => { const t = $('#toast'), md = $('#modal'); if (!t) return; const hd = document.querySelector('header.top'); if (hd) document.documentElement.style.setProperty('--hdrh', hd.offsetHeight + 'px'); const dlg = !!(md && !md.hidden), bar = document.body.classList.contains('hasbar') && innerWidth <= 700; t.classList.toggle('top', dlg || (bar && (t.textContent || '').length > 48)); t.classList.toggle('hdr', !dlg && !bar); };
setTimeout(() => { const md = $('#modal'); if (md && window.MutationObserver) new MutationObserver(toastSpot).observe(md, { attributes: true, attributeFilter: ['hidden'] }); }, 0);
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; toastSpot(); t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), ms); }

function parseRoute() {
  if (LOCAL) { const v = (location.hash.replace(/^#\/?/, '') || 'admin'); return { view: ['admin', 'tv', 'player', 'print', 'terms', 'watch'].includes(v) ? v : 'admin', id: window.PLLocal.currentId(), key: 'local' }; }
  let pathPart = location.pathname, qs = location.search;
  if (REMOTE) { const h = location.hash.replace(/^#/, ''); const i = h.indexOf('?'); pathPart = i >= 0 ? h.slice(0, i) : h; qs = i >= 0 ? h.slice(i) : ''; }
  const m = pathPart.match(REMOTE ? /^\/s\/([a-f0-9]{32}|[a-f0-9]{16})(?:\/(admin|tv|print|watch)|\/p\/([A-Za-z0-9_-]{1,100}))?\/?$/ : /^\/s\/([a-f0-9]{32}|[a-f0-9]{16}|[a-f0-9]{10})(?:\/(admin|tv|print|watch))?\/?$/);
  if (!m) return { view: 'home' };
  const id = m[1]; const q = new URLSearchParams(qs);
  // A bare #/s/<id> is the spectator view. /watch is kept as an alias. Only /p/<code> is a player link
  // (a stored code on this device is not enough — that would turn the spectator link into a player link).
  let view = m[2] || (m[3] ? 'player' : (REMOTE ? 'watch' : 'player'));
  if (q.get('key')) { LS.set('pz-key-' + id, q.get('key')); }
  const pcode = REMOTE && view === 'player' ? (m[3] || null) : null;
  return { view, id, pcode, key: view === 'admin' || view === 'print' ? (q.get('key') || LS.get('pz-key-' + id, null)) : null };
}
const lsDel = k => { try { localStorage.removeItem(k); } catch (e) { } noteMine(k); };

// ---------- PLAYER ACCESS (live mode only). A player link carries the session's secret player code (#/s/<id>/p/<code>).
// Without a valid code the page opens as the spectator view. With it, each phone claims one name and gets a claim token
// from the server; scores are only accepted with the code + that token. One-device (offline) mode has no codes: it is a
// single device acting as organizer, so there is nobody to keep out.
// Spectator is the normal way to follow along, so this is a quiet hint, not a warning.
const SPECTATOR_NOTE = 'To enter scores, use the player link from the organizer.';
const BAD_CODE_NOTE = 'This player link isn’t valid. Ask the organizer for the current player link to enter scores.';
function normalizeSpectatorUrl() {
  if (!REMOTE || !route || route.view !== 'watch' || !route.id) return;
  const want = '#/s/' + route.id;
  if ((location.hash || '').split('?')[0] !== want) history.replaceState(null, '', location.pathname + location.search + want);
}
async function resolvePlayerAccess() {
  const id = route.id, code = route.pcode;
  if (!code) { route.view = 'watch'; route.note = SPECTATOR_NOTE; normalizeSpectatorUrl(); return; }
  let ok = false;
  try { const r = await window.PLRemote.rpc('pl_check_code', { p_id: id, p_code: code }); ok = !!(r && r.ok); }
  catch (e) { ok = e.status === 0 && code === LS.get('pz-pcode-' + id, null); }
  if (!ok) {
    if (code === LS.get('pz-pcode-' + id, null)) lsDel('pz-pcode-' + id);
    route.view = 'watch'; route.pcode = null; route.note = BAD_CODE_NOTE; normalizeSpectatorUrl(); return;
  }
  LS.set('pz-pcode-' + id, code);
  const tok = LS.get('pz-ptok-' + id, null);
  if (!tok) { lsDel('pz-me-' + id); return; }
  try {
    const w = await window.PLRemote.rpc('pl_whoami', { p_id: id, p_code: code, p_token: tok });
    if (w && w.player) LS.set('pz-me-' + id, w.player); else { lsDel('pz-ptok-' + id); lsDel('pz-me-' + id); }
  } catch (e) { }
}
function dropClaim(msg) {
  if (!route || !route.id) return;
  lsDel('pz-ptok-' + route.id); lsDel('pz-me-' + route.id);
  if (msg) toast(msg, 5000);
}
async function recheckClaim() {
  const tok = LS.get('pz-ptok-' + route.id, null);
  if (!tok || !route.pcode) return;
  try { const w = await window.PLRemote.rpc('pl_whoami', { p_id: route.id, p_code: route.pcode, p_token: tok }); if (!w || !w.player) { dropClaim('Your name was released. Pick your name again.'); render(); } } catch (e) { }
}
async function claimName(pid) {
  const name = P(pid).name;
  if (rpErr('claim')) { toast('Fix your skill rating first: a number from 2.000 to 8.000, or pick a level.', 4500); return; }
  if (!confirm(`You're playing as ${name}. This locks your name to this phone.`)) return;
  try {
    const r = await window.PLRemote.rpc('pl_claim', { p_id: S.id, p_code: route.pcode, p_player_id: pid });
    LS.set('pz-ptok-' + S.id, r.token); LS.set('pz-me-' + S.id, r.player); LS.set('pz-last-name', r.name);
    endClaim = false; historyBackfill(r.player);
    await pushMyRating('claim', r.token, r.name);
    rememberGender(r.player);
    toast(`You're playing as ${r.name}`);
    render(); load();
  } catch (e) {
    toast(e.status === 409 ? 'Just taken, pick another.' : ((e && e.message) || 'Could not pick that name.'), 4500);
    load();
  }
}
function regOpen() { return !S.ended && !(S.settings && S.settings.regOpen === false); }
function renderClaim() {
  document.body.classList.remove('watch');
  const ps = S.players.filter(p => !p.removed).sort((a, b) => a.name.localeCompare(b.name));
  const taken = new Set(S.claimed || []);
  const btn = p => taken.has(p.id)
    ? `<button type="button" class="claimbtn taken" data-claim="${p.id}" disabled aria-disabled="true"><span class="cn">${esc(p.name)}</span> ${rtg(p.id)}<span class="pill">Taken</span></button>`
    : `<button type="button" class="claimbtn" data-claim="${p.id}"><span class="cn">${esc(p.name)}${p.self ? ' ' + VCHK : ''}</span> ${rtg(p.id)}</button>`;
  const open = regOpen() && !EVENT().cancelled;
  const last = LS.get('pz-last-name', '') || '';
  const atF = ATT(), fullNote = PRESTART() && atF.max && atF.count >= atF.max ? '<p class="small warnbox" id="regfull">The session is full, so you join the waitlist. You move up automatically if someone drops out.</p>' : '';
  const rst = rpState('claim', profile());
  const rdet = `<details class="card ratingcard" id="claimrating" ${claimRatingOpen ? 'open' : ''}><summary><b>Your skill level</b> <span class="small muted" id="claimrsum">optional · ${rpSummary(rst)}</span></summary><p class="small muted" style="margin:6px 0">Self-reported DUPR-style level, shown next to your name. NR = not rated. It is saved on this phone and follows you to new sessions.</p>${rpHTML('claim')}</details>`;
  const reg = !open ? `<p class="small muted" id="regclosed">Not on the list? Ask the organizer to add you.</p>`
    : (claimMode === 'new'
      ? `<div class="card regcard" id="regcard"><h2 style="margin-top:0">I'm new</h2><p class="small muted">Add your name to this session. ${PRESTART() ? 'Joining counts as Going.' : 'The organizer can schedule you in the next round.'}</p>${fullNote}
        <label for="regname"><b>Your name</b></label><input id="regname" data-keep="regname" maxlength="30" autocomplete="nickname" autocapitalize="words" value="${esc(last)}" placeholder="First name and last initial">
        <div class="row" style="margin-top:8px"><span class="small muted">For mixed pairing (optional)</span><div class="seg gseg" role="group" aria-label="Gender (optional)">${[['M', 'M'], ['F', 'F'], ['', '–']].map(([g, l]) => `<button type="button" data-rg="${g}" aria-pressed="${regG === g}">${l}</button>`).join('')}</div></div>
        <div class="ratingbox" id="regrating" style="margin-top:10px"><b>Your skill level</b> <span class="small muted">optional · NR = not rated · saved on this phone</span>${rpHTML('claim')}</div>
        <div class="row" style="margin-top:10px"><button type="button" class="btn grow" id="regjoin">Join as this name</button><button type="button" class="btn sec" id="regback">Back to the list</button></div></div>`
      : `<div class="row" style="margin-top:12px"><button type="button" class="btn" id="imnew">I'm new</button><span class="small muted grow">Not on the list? Add your name.</span></div>`);
  app.innerHTML = `${PRESTART() ? evCardHTML(preRsvpHTML()) : cancelBannerHTML()}<div class="card claimcard" id="claimcard"><h1 style="margin-top:0">Who are you?</h1><p class="muted">${S.ended ? 'This session has ended. Pick your name to see your games' + (window.PLHistory ? ' and save them to your Play History' : '') + '.' : 'Pick your name to see your games and enter your scores.'} Each name can be picked on one phone only.</p>
  ${claimMode === 'new' && open ? '' : rdet}
  <div class="claimlist">${ps.map(btn).join('') || '<p class="muted">No players yet. This list updates by itself.</p>'}</div>
  ${reg}
  <div class="row" style="margin-top:12px"><a class="btn sec" id="justwatch" href="${sl(S.id)}">Just watching</a></div>
  <p class="small muted" style="margin-bottom:0">Picked the wrong name, or got a new phone? Ask the organizer to release your name.</p></div>`;
  app.querySelectorAll('.claimbtn:not(.taken)').forEach(b => b.onclick = () => claimName(b.dataset.claim));
  bindEvCard();
  const jw = $('#justwatch'); if (jw && S.ended) jw.onclick = e => { e.preventDefault(); endClaim = false; render(); };
  const nb = $('#imnew'); if (nb) nb.onclick = () => { claimMode = 'new'; regG = profile().g; render(); const i = $('#regname'); if (i) { i.focus(); try { i.setSelectionRange(i.value.length, i.value.length); } catch (e) { } } };
  const bk = $('#regback'); if (bk) bk.onclick = () => { claimMode = 'list'; render(); };
  app.querySelectorAll('[data-rg]').forEach(b => b.onclick = () => { regG = b.dataset.rg; app.querySelectorAll('[data-rg]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.rg === regG))); });
  rpBind(app, st => { const s = $('#claimrsum'); if (s) s.textContent = 'optional · ' + rpSummary(st); });
  const cd = $('#claimrating'); if (cd) cd.ontoggle = () => { claimRatingOpen = cd.open; };
  const jb = $('#regjoin'); if (jb) jb.onclick = () => registerName($('#regname').value);
  pendingWho();
  const ri = $('#regname'); if (ri) ri.onkeydown = e => { if (e.key === 'Enter') registerName(ri.value); };
}
let claimMode = 'list', regG = '', regBusy = false, endClaim = false;
async function registerName(raw) {
  if (regBusy) return;
  const name = window.PLEngine.cleanName(raw, window.PLEngine.NAME_MAX.player);
  if (name.length < 2) { toast('Type your name (at least 2 characters).', 4000); return; }
  if (S.players.some(p => !p.removed && p.name.toLowerCase() === name.toLowerCase())) { toast('That name is already on the list. Pick it from the list, or add your last initial.', 5000); return; }
  if (rpErr('claim')) { toast('Fix your skill rating first: a number from 2.000 to 8.000, or pick a level.', 4500); return; }
  if (!confirm(`Join as ${name}? This locks the name to this phone.`)) return;
  regBusy = true;
  try {
    const r = await window.PLRemote.rpc('pl_register', { p_id: S.id, p_code: route.pcode, p_name: name, p_g: regG || null });
    LS.set('pz-ptok-' + S.id, r.token); LS.set('pz-me-' + S.id, r.player); LS.set('pz-last-name', r.name);
    endClaim = false; historyBackfill(r.player);
    saveProfileGender(regG);
    await pushMyRating('claim', r.token, r.name);
    claimMode = 'list'; regG = '';
    let rs = null; if (PRESTART() && !EVENT().cancelled) { try { rs = await sendRsvp('going', true); } catch (e) { } }
    toast(rs && rs.rsvp === 'wait' ? `You're in as ${r.name}. The session is full, so you're on the waitlist.` : `You're in as ${r.name}`, rs && rs.rsvp === 'wait' ? 5000 : 2600);
    await load();
  } catch (e) { toast((e && e.message) || 'Could not add your name.', 5000); load(); }
  finally { regBusy = false; }
}
async function switchName() {
  if (!confirm(`Not ${P(me()).name}? This frees that name so you can pick yours.`)) return;
  const tok = LS.get('pz-ptok-' + route.id, null);
  try { await window.PLRemote.rpc('pl_release_own_claim', { p_id: route.id, p_code: route.pcode, p_token: tok }); } catch (e) { }
  dropClaim(); claimMode = 'list'; await load();
}

// The organizer's devices derive the player code from the organizer key (HMAC-SHA256, 128 bits, base64url), so any device
// holding the organizer link shows the same player link without the server ever storing the code itself (only its hash).
let PCODE = null, pcBusy = false;
async function derivePlayerCode(key, id, gen) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('pz-player-code:' + id + ':' + gen))).slice(0, 16);
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function ensurePlayerCode(force) {
  if (!REMOTE || !route || route.view !== 'admin' || !KEY || !S || pcBusy) return;
  if (!window.crypto || !crypto.subtle) return;
  const id = S.id; let gen = S.pcGen || 0;
  if (!force && S.pcSet && gen >= 1 && PCODE && PCODE.id === id && PCODE.gen === gen) return;
  pcBusy = true;
  try {
    const needSet = force || !S.pcSet || gen < 1;
    gen = force ? gen + 1 : Math.max(gen, 1);
    let code = await derivePlayerCode(KEY, id, gen);
    if (needSet) {
      const r = await window.PLRemote.rpc('pl_set_player_code', { p_id: id, p_key: KEY, p_code: code, p_gen: gen });
      if (r && r.ok === false && r.gen) { gen = r.gen; code = await derivePlayerCode(KEY, id, gen); }
    }
    if (!route || route.id !== id) return;
    PCODE = { id, gen, code }; LS.set('pz-pcode-' + id, code);
    if (force) toast('New player link ready. The old player link no longer works.', 5000);
    if (needSet) { pcBusy = false; await load(); } else render();
  } catch (e) { toast((e && e.message) || 'Could not prepare the player link.', 4500); }
  finally { pcBusy = false; }
}
function playerCodeHere() {
  if (!REMOTE || !S) return null;
  if (route.view === 'admin') return PCODE && PCODE.id === S.id ? PCODE.code : null;
  if (route.view === 'player') return route.pcode || null;
  return LS.get('pz-pcode-' + S.id, null);
}
async function releaseClaim(pid) {
  if (!confirm(`Release ${P(pid).name}? Their phone stops being able to enter scores, and the name can be picked again.`)) return;
  try { await window.PLRemote.rpc('pl_release_claim', { p_id: S.id, p_key: KEY, p_player_id: pid }); toast(P(pid).name + ' released'); }
  catch (e) { toast((e && e.message) || 'Could not release that name.', 4500); }
  load();
}

async function api(path, opts = {}) {
  if (LOCAL) return window.PLLocal.api(path, opts);
  if (REMOTE) return window.PLRemote.api(path, opts, KEY);
  const h = { 'Content-Type': 'application/json' }; if (KEY) h['X-Admin-Key'] = KEY;
  const r = await fetch(path, { ...opts, headers: h, cache: 'no-store' });
  let j = null; try { j = await r.json(); } catch (e) { }
  if (!r.ok || (j && j.error)) { const e = new Error((j && j.error) || ('HTTP ' + r.status)); e.status = (j && j.status) || r.status; e.data = j; throw e; }
  return j;
}
function routeStill(id, view) { return route && route.id === id && route.view === view && view !== 'home'; }
async function load() {
  const id = route && route.id, view = route && route.view;
  try {
    const j = await api('/api/s/' + id);
    if (!routeStill(id, view)) return 'stale';
    netUp(); setState(j); saveLast(j); $('#live').className = 'live ' + (sseOK ? 'on' : ''); if (REMOTE) flushOutbox();
    if (S && (view === 'admin' || view === 'player' || view === 'watch')) {
      rememberSession(id, view === 'admin' ? KEY : null, S.name, view === 'admin' ? 'organizer' : view === 'watch' ? 'spectator' : 'player', view === 'player' ? route.pcode : null);
    }
    return 'ok';
  }
  catch (e) {
    if (!routeStill(id, view)) return 'stale';
    if (e.status === 410 || (e.data && e.data.code === 'deleted')) {
      forgetSession(route.id);
      const why = (e.data && e.data.reason) === 'expired' ? 'This session expired after 120 days without activity.' : 'This session was removed by the organizer.';
      app.innerHTML = `<div class="card" id="removedcard"><h1>${esc(why)}</h1><p>The session and its games are no longer available.</p><div class="row" style="margin-top:12px"><a class="btn" href="${HOME}" id="gohome">Go home</a></div></div>`;
      stopLive(); return 'deleted';
    }
    if (e.status === 429 && e.data && e.data.code === 'locked') {
      if (S && S.id === route.id) { $('#live').className = 'live off'; return 'error'; }
      app.innerHTML = `<div class="card" id="lockedcard"><h1>Too many invalid links</h1><p>Too many invalid links, try again in a few minutes.</p><div class="row" style="margin-top:12px"><a class="btn" href="${HOME}">Go home</a></div></div>`;
      stopLive(); return 'locked';
    }
    if (e.status === 404) {
      const listed = LS.get('pz-mine', []).some(x => x.id === route.id);
      app.innerHTML = `<div class="card"><h1>Session not found</h1><p>This session may have been deleted.</p><div class="row" style="margin-top:12px">${listed ? `<button type="button" class="btn sec" id="deadrm">Remove from this device</button>` : ''}<a class="btn" href="${HOME}">Go home</a></div></div>`;
      if (listed) $('#deadrm').onclick = () => { if (confirm('Remove this session from this device’s list? This only hides it here.')) { forgetSession(route.id); go(HOME); } };
      stopLive(); return 'gone';
    }
    if (e.status === 403) {
      app.innerHTML = `<div class="card"><h1>Organizer link not valid</h1><p>The key in this link is wrong. <a href="${sl(route.id)}">Open the player view</a></p></div>`;
      stopLive(); return 'forbidden';
    }
    const msg = (e && e.message) || 'No connection. Check your signal and try again.';
    if (e.status === 0 && REMOTE) { netDown(); if (!(S && S.id === route.id)) { const c = lastState(route.id); if (c) { setState(c); $('#live').className = 'live off'; return 'offline'; } } }
    if (S && S.id === route.id) { $('#live').className = 'live off'; return 'error'; }
    app.innerHTML = `<div class="card"><h1>Couldn’t load this session</h1><p>${esc(msg)}</p><div class="row" style="margin-top:12px"><button type="button" class="btn" id="loadretry">Try again</button><a class="btn sec" href="${HOME}">Go home</a></div></div>`;
    $('#loadretry').onclick = () => { load().then(st => { if (st === 'ok' && route.view !== 'print') startLive(); }); };
    $('#live').className = 'live off'; return 'error';
  }
}
let lastLoad = 0, autoBusy = false;
let pinScroll = false;
function setState(j) {
  lastLoad = Date.now();
  if (S && S.id === j.id && j.version < S.version) return;
  if (S && S.id === j.id && !j.claimed && S.claimed) { j.claimed = S.claimed; j.pcGen = S.pcGen; j.pcSet = S.pcSet; }
  S = j; document.title = S.name + ' · Pickleball Zero'; $('#sessname').textContent = S.name + (S.demo ? ' (demo)' : ''); $('#sessname').title = S.name;
  if (REMOTE && (route.view === 'player' || route.view === 'admin') && Array.isArray(S.claimed)) { const who = me(); if (who && !S.claimed.includes(who)) dropClaim('The organizer released your name. Pick your name again.'); }
  pinScroll = true; render(); pinScroll = false;
  if (REMOTE && window.PLHistory && (route.view === 'player' || route.view === 'admin')) { const who = me(); if (who) try { window.PLHistory.record(S, who); } catch (e) { } }
  if (REMOTE) { maybeAbsorbRegistrations(); maybeAutoAdvance(); ensurePlayerCode(); loadSessPoll(); }
  cacheDetail(S.id, S);
}
// Self-registered players: the organizer's open device folds them into the upcoming round (same as adding them by hand).
let absorbBusy = false, undoing = false, absorbHoldV = null;
function maybeAbsorbRegistrations() {
  if (!route || route.view !== 'admin' || !S || S.ended || !(S.regPending || S.selfPending) || absorbBusy) return;
  // An undo can bring back a not-yet-scheduled sign-up; don't re-apply it right away, or the organizer could never undo past it.
  if (undoing) { absorbHoldV = S.version; return; }
  if (S.version === absorbHoldV) return;
  absorbBusy = true; act({ type: 'absorbRegistrations' }, true).catch(() => { }).finally(() => { absorbBusy = false; });
}
// Players' scores are saved by the database; the organizer's open device starts the next round when auto-advance is on.
function maybeAutoAdvance() {
  if (!route || route.view !== 'admin' || !S || S.ended || !S.settings.autoAdvance || autoBusy) return;
  const c = cur(); if (!c || !c.matches.length || !c.matches.every(m => m.status === 'final')) return;
  autoBusy = true; act({ type: 'advance' }, true).then(() => toast('All courts reported — next round started')).catch(() => { }).finally(() => { autoBusy = false; });
}
let unsub = null;
function startLive() {
  stopLive();
  if (LOCAL) { window.addEventListener('storage', () => load()); return; }
  if (REMOTE) {
    const id = route.id;
    unsub = window.PLRemote.subscribe(id, v => { if (!route || route.id !== id) return; if (!S || v !== S.version) load(); }, ok => { sseOK = ok; $('#live').className = 'live ' + (ok ? 'on' : 'off'); }, () => { if (!route || route.id !== id) return; load(); });
    // 5-second polling fallback (slower when Realtime is connected)
    pollT = setInterval(() => { if (document.visibilityState !== 'visible') return; if (!sseOK || Date.now() - lastLoad > 20000) load(); }, 5000);
    return;
  }
  try {
    es = new EventSource('/api/s/' + route.id + '/events');
    es.addEventListener('v', ev => { sseOK = true; $('#live').className = 'live on'; if (!S || +ev.data !== S.version) load(); });
    es.onerror = () => { sseOK = false; $('#live').className = 'live off'; };
  } catch (e) { }
  pollT = setInterval(() => { if (!sseOK || document.visibilityState === 'visible') load(); }, sseOK ? 8000 : 4000);
}
function stopLive() { if (es) es.close(); es = null; clearInterval(pollT); if (unsub) { unsub(); unsub = null; } sseOK = false; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && route && route.id) load(); });
setInterval(tickTimers, 1000);

// After an undo, a self-registered name can disappear from the list while its phone claim stays; free those claims.
async function releaseOrphanClaims() {
  if (!REMOTE || !KEY || !S || !route || !route.id) return;
  let g; try { g = await window.PLRemote.rpc('pl_get_session', { p_id: route.id }); } catch (e) { return; }
  if (!g || !g.state || !Array.isArray(g.claimed)) return;
  const live = new Set((g.state.players || []).filter(p => !p.removed).map(p => p.id));
  const gone = g.claimed.filter(id => !live.has(id));
  if (!gone.length) return;
  for (const pid of gone) { try { await window.PLRemote.rpc('pl_release_claim', { p_id: route.id, p_key: KEY, p_player_id: pid }); } catch (e) { } }
  load();
}
// ---------- WEAK SIGNAL (live version). A single-game score entered with no connection is kept on this phone (local
// storage, without any keys or tokens) and sent when the signal returns, with the same authorization as a normal save
// (the organizer link or this phone's player code + claim token, read again at send time). If the score on the server
// changed meanwhile, nothing is overwritten: the phone shows both and asks. The last loaded session is kept so the page
// can open with no signal (with the app files cached by sw.js).
const OUTBOX = 'pz-outbox';
const BUILD_V = ((document.querySelector('meta[name=pz-build]') || {}).content || '0').replace(/[^0-9]/g, '') || '0';
let netIsDown = false;
function netDown() { if (!netIsDown) { netIsDown = true; if (S) render(); } }
function netUp() { if (netIsDown) { netIsDown = false; if (S) { S.offlineAt = null; render(); } } }
const outbox = () => { const v = LS.get(OUTBOX, []); return Array.isArray(v) ? v : []; };
const saveOutbox = v => LS.set(OUTBOX, v.slice(-50));
const queueable = a => a && (a.type === 'score' || a.type === 'setScoreAdmin') && !Array.isArray(a.games) && !!(route && route.id);
const myBox = () => S && route ? outbox().filter(x => x.sid === S.id && x.view === route.view) : [];
function enqueue(a) {
  const x = Object.assign({}, a); delete x.code; delete x.token;
  let court = '?'; for (const r of S.rounds) for (const m of r.matches) if (m.id === a.matchId) court = m.court;
  const label = Array.isArray(a.scores) ? a.scores.join('–') : a.s1 + '–' + a.s2;
  saveOutbox(outbox().filter(y => !(y.sid === route.id && y.view === route.view && y.a.matchId === a.matchId)).concat([{ qid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), sid: route.id, view: route.view, a: x, court, label, at: Date.now() }]));
}
const sameScore = (a, m) => m && m.status === 'final' && (Array.isArray(a.scores) ? JSON.stringify(a.scores) === JSON.stringify(m.scores) : m.s1 === a.s1 && m.s2 === a.s2);
const scoreText = m => Array.isArray(m.scores) ? m.scores.join('–') : m.s1 + '–' + m.s2;
let flushing = false;
async function flushOutbox() {
  if (flushing || !REMOTE || !S || !route || !route.id || !myBox().some(x => !x.state)) return;
  flushing = true; let sent = 0;
  const upd = (qid, f) => saveOutbox(outbox().map(y => y.qid === qid ? f(y) : y).filter(Boolean));
  try {
    let v; try { v = await api('/api/s/' + route.id); netUp(); } catch (e) { if (e.status === 0) netDown(); return; }
    setState(v);
    for (const it of myBox().filter(x => !x.state)) {
      let m = null; for (const r of S.rounds) for (const mm of r.matches) if (mm.id === it.a.matchId) m = mm;
      if (!m) { upd(it.qid, y => Object.assign(y, { state: 'failed', msg: 'That game is no longer on the schedule.' })); continue; }
      if (sameScore(it.a, m)) { upd(it.qid, () => null); continue; }
      if ((m.at || null) !== (it.a.baseAt || null)) { upd(it.qid, y => Object.assign(y, { state: 'conflict', theirs: scoreText(m), theirsBy: m.by || '', theirsAt: m.at || null, theirsFinal: m.status === 'final' })); continue; }
      const a = Object.assign({}, it.a);
      if (a.type === 'score') { a.code = route.pcode || LS.get('pz-pcode-' + route.id, null) || (route.view === 'admin' && PCODE && PCODE.id === route.id ? PCODE.code : null); a.token = LS.get('pz-ptok-' + route.id, null); }
      try { const j = await api('/api/s/' + route.id + '/action', { method: 'POST', body: JSON.stringify(a) }); setState(j); upd(it.qid, () => null); sent++; }
      catch (e) {
        if (e.status === 0) { netDown(); break; }
        if (e.status === 409) { const c = (e.data && e.data.current) || {}; upd(it.qid, y => Object.assign(y, { state: 'conflict', theirs: c.s1 != null || c.scores ? scoreText(c) : '?', theirsBy: c.by || '', theirsAt: c.at || null, theirsFinal: true })); }
        else upd(it.qid, y => Object.assign(y, { state: 'failed', msg: e.message }));
      }
    }
    if (sent) toast(sent === 1 ? 'Waiting score sent ✓' : sent + ' waiting scores sent ✓');
  } finally { flushing = false; render(); }
}
function outboxHTML() {
  const box = myBox(); if (!box.length && !netIsDown) return '';
  const wait = box.filter(x => !x.state), conf = box.filter(x => x.state === 'conflict'), bad = box.filter(x => x.state === 'failed');
  let h = '';
  if (netIsDown) h += `<div class="offnote" id="offlinenote" role="status">📴 <b>No signal.</b> ${S && S.offlineAt ? 'Showing what this phone last saw (' + esc(new Date(S.offlineAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) + '). ' : ''}Scores you enter are kept on this phone and sent when the signal is back.</div>`;
  if (wait.length) h += `<div class="outbox" id="outbox" role="status">⏳ <b>${wait.length} score${wait.length === 1 ? '' : 's'} waiting to send</b><ul>${wait.map(x => `<li>Court ${esc(x.court)}: ${esc(x.label)}</li>`).join('')}</ul><button type="button" class="btn sec sm" data-outretry>Try now</button></div>`;
  conf.forEach(x => { h += `<div class="warnbox outconf" data-outconf="${esc(x.qid)}">⚠️ <b>Court ${esc(x.court)}:</b> you entered <b>${esc(x.label)}</b> with no signal, but ${x.theirsFinal ? '<b>' + esc(x.theirs) + '</b> was entered meanwhile' + (x.theirsBy ? ' by ' + esc(x.theirsBy) : '') : 'the game changed meanwhile'}. Nothing was overwritten.<div class="row" style="margin-top:8px"><button type="button" class="btn warn sm" data-outmine="${esc(x.qid)}">Use mine (${esc(x.label)})</button><button type="button" class="btn sec sm" data-outtheirs="${esc(x.qid)}">Keep ${x.theirsFinal ? esc(x.theirs) : 'theirs'}</button></div></div>`; });
  bad.forEach(x => { h += `<div class="warnbox outfail" data-outfail="${esc(x.qid)}">Court ${esc(x.court)}: your ${esc(x.label)} was not saved. ${esc(x.msg || '')} <button type="button" class="btn sec sm" data-outtheirs="${esc(x.qid)}">Dismiss</button></div>`; });
  return h;
}
const qPill = m => { const x = myBox().find(y => y.a.matchId === m.id && !y.state); return x ? ` <span class="pill warn qpill">⏳ ${esc(x.label)} waiting to send</span>` : ''; };
// last loaded state, so the page can open with no signal (no keys: the state never holds them)
const LASTS = 'pz-lasts';
function saveLast(j) { try { if (!REMOTE || !j || !j.id) return; const o = JSON.parse(JSON.stringify(j)); delete o.adminKey; LS.set('pz-last-' + j.id, { at: Date.now(), s: o }); const l = [j.id].concat(LS.get(LASTS, []).filter(x => x !== j.id)); l.slice(4).forEach(id => lsDel('pz-last-' + id)); LS.set(LASTS, l.slice(0, 4)); } catch (e) { } }
function lastState(id) { const c = LS.get('pz-last-' + id, null); return c && c.s && c.s.id === id ? Object.assign(c.s, { offlineAt: c.at }) : null; }
if (REMOTE) {
  window.addEventListener('online', () => { netUp(); flushOutbox(); });
  window.addEventListener('offline', () => netDown());
  setInterval(() => { if (myBox().some(x => !x.state) && document.visibilityState === 'visible') flushOutbox(); }, 8000);
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js?v=' + BUILD_V).then(() => navigator.serviceWorker.ready).then(cacheShell).catch(() => { });
  }
}
// The page itself fills the app-shell cache (same-origin files of this version only; never the database).
async function cacheShell() {
  if (!window.caches) return;
  const urls = [location.pathname].concat([...document.querySelectorAll('script[src], link[rel=stylesheet][href], link[rel=icon][href], link[rel=manifest][href]')].map(e => e.src || e.href)).filter(u => new URL(u, location.href).origin === location.origin);
  const c = await caches.open('pz-live-shell-' + BUILD_V);
  await Promise.all(urls.map(u => c.add(new Request(u, { cache: 'no-store' })).catch(() => { })));
  const keep = new Set(urls.map(u => new URL(u, location.href).href));
  for (const k of await c.keys()) if (!keep.has(k.url) && !/version\.json/.test(k.url)) c.delete(k);
}
async function act(a, quiet) {
  if (a && a.type === 'score' && !a.me && route && route.id) { const who = me(); if (who) a.me = who; }
  if (REMOTE && a && a.type === 'score' && route && route.id) { a.code = route.pcode || LS.get('pz-pcode-' + route.id, null) || (route.view === 'admin' && PCODE && PCODE.id === route.id ? PCODE.code : null); a.token = LS.get('pz-ptok-' + route.id, null); }
  try { const j = await api('/api/s/' + route.id + '/action', { method: 'POST', body: JSON.stringify(a) }); netUp(); setState(j); if (!quiet) toast('Saved'); return j; }
  catch (e) {
    if (e.status === 0 && REMOTE) netDown();
    if (e.status === 0 && REMOTE && queueable(a)) { enqueue(a); render(); return { queued: true }; }
    if (e.status === 409) throw e; toast(e.message, 4500); if (REMOTE && e.status === 403 && route.view === 'player') recheckClaim(); throw e; }
}

// ---------- helpers
const P = id => (S.players.find(p => p.id === id) || { name: '?' });
const nm = id => esc(P(id).name);
// ✓ next to a name = claimed on a phone, or self-registered from the player link (live version only).
const verified = id => !!(REMOTE && S && ((S.claimed || []).includes(id) || P(id).self));
const VCHK = '<span class="vchk" role="img" aria-label="Claimed or self-registered" title="Claimed on a phone or self-registered">✓</span>';
const vchk = id => verified(id) ? ' ' + VCHK : '';
const nmv = id => nm(id) + vchk(id);
const anyVerified = () => !!(REMOTE && S && S.players.some(p => !p.removed && verified(p.id)));
const VLEGEND = '<p class="small muted vlegend" id="vlegend"><span class="vchk" aria-hidden="true">✓</span> Claimed on a phone or self-registered.</p>';
const cur = () => S.rounds.find(r => r.status === 'playing');
const upc = () => S.rounds.find(r => r.status === 'upcoming');
const lastMedal = () => [...S.rounds].reverse().find(r => r.type === 'medal');
// In live mode "me" is the name this phone claimed (needs a claim token); one-device mode keeps the simple "I am" pick.
const me = () => (REMOTE && !LS.get('pz-ptok-' + route.id, null)) ? '' : LS.get('pz-me-' + route.id, '');
const FMT_LABEL = { rotate: 'Rotate', ladder: 'Up & down ladder', swiss: 'Match by record', discovery: 'Discovery ladder' };
const LADDER_FAMILY = f => f === 'ladder' || f === 'discovery';
const SINGLES = () => !!(S && S.settings && S.settings.gameType === 'singles');
const STARTED = () => !!(S && S.rounds.some(r => r.status !== 'upcoming'));
// ---------- self-reported skill ratings (DUPR-style). Stored on players as rd (doubles) / rs (singles); missing = NR.
const RQ = [[null, 'NR'], [2, '2.0'], [2.5, '2.5'], [3, '3.0'], [3.5, '3.5'], [4, '4.0'], [4.5, '4.5'], [5, '5.0'], [5.5, '5.5+']];
const fmtRating = v => v == null ? 'NR' : v === 5.5 ? '5.5+' : String(Math.round(v * 1000) / 1000).replace(/^(\d)$/, '$1.0');
const nrOf = v => { const x = window.PLEngine.normRating(v); return x === undefined ? null : x; };
const ratingOf = (p, singles) => p ? nrOf(singles ? p.rs : p.rd) : null;
const rtSpan = (v, label) => `<span class="rt${v == null ? ' nr' : ''}" aria-label="${label} rating ${v == null ? 'not rated' : fmtRating(v)}" title="${label} rating">${fmtRating(v)}</span>`;
// Game limit (players[].maxGames, from a Find a time answer or set by the organizer): "max N" next to the name.
const maxOf = p => window.PLEngine.maxGamesOf(p);
const maxTag = id => { const m = maxOf(P(id)); return m == null ? '' : ` <span class="pill maxg" title="Game limit: at most ${m} ${m === 1 ? 'game' : 'games'}">max ${m}</span>`; };
const anyRated = () => !!(S && S.players && S.players.some(p => ratingOf(p, false) != null || ratingOf(p, true) != null));
const rtg = id => { const sg = SINGLES(), v = ratingOf(P(id), sg); if (v == null && !anyRated()) return ''; return rtSpan(v, sg ? 'Singles' : 'Doubles'); };
// The ratings a player picked live on this device so they follow them to new sessions (alongside the last name used).
// g = gender for mixed pairing ('M', 'F' or '' = not set), kept on this device like the ratings. Older profiles have no g.
const gOf = v => (v === 'M' || v === 'F') ? v : '';
// PP-57: av = Usual availability, a sorted list of day * 3 + block (day 0 = Sunday, as in the poll grid; block 0 = morning
// before 12 PM, 1 = afternoon 12-5 PM, 2 = evening 5 PM and later). It lives in pz-profile, so linked devices and the recovery
// copy carry it like the rest of the profile. An empty list is stored as no av at all.
const avOf = v => Array.isArray(v) ? [...new Set(v.filter(n => Number.isInteger(n) && n >= 0 && n < 21))].sort((a, b) => a - b) : [];
// PP-66: avh = usual availability by the hour, a sorted list of day * 24 + hour (day 0 = Sunday, hour 0-23), so it fits a poll
// with any hours. av is still written next to it, worked out from avh (a block counts as on when any of its hours is on, by the
// PP-57 rule: morning = before 12 PM, afternoon = 12-5 PM, evening = 5 PM and later), so a linked device still on an older
// version keeps showing and applying sensible blocks. If an older version then changes av, the blocks it changed are rewritten
// in avh (turned on = the block's Settings hours below, turned off = none of its hours) and every other hour is kept.
// A profile with only av (saved before PP-66) reads as the Settings hours of its blocks.
// Settings' quick blocks set whole hour ranges: Morning 6 AM-12 PM, Afternoon 12-5 PM, Evening 5-10 PM. Hours outside them
// (before 6 AM, from 10 PM) come from a poll answer saved as usual hours.
const AVB_HOURS = [[6, 12], [12, 17], [17, 22]];
const avbOf = hr => hr < 12 ? 0 : hr < 17 ? 1 : 2;
const avhClean = v => Array.isArray(v) ? [...new Set(v.filter(n => Number.isInteger(n) && n >= 0 && n < 168))].sort((a, b) => a - b) : [];
const blockHrs = (d, b) => { const out = []; for (let x = AVB_HOURS[b][0]; x < AVB_HOURS[b][1]; x++) out.push(d * 24 + x); return out; };
const avFromH = hrs => avOf([...new Set(avhClean(hrs).map(x => Math.floor(x / 24) * 3 + avbOf(x % 24)))]);
const hFromAv = av => avhClean([].concat(...avOf(av).map(c => blockHrs(Math.floor(c / 3), c % 3))));
function avhOfRaw(p) {
  if (!p || typeof p !== 'object') return [];
  const av = avOf(p.av);
  if (!Array.isArray(p.avh)) return hFromAv(av);
  const hrs = avhClean(p.avh), der = new Set(avFromH(hrs)), now = new Set(av);
  if (der.size === now.size && [...der].every(c => now.has(c))) return hrs;
  const set = new Set(hrs);
  for (let c = 0; c < 21; c++) {
    if (der.has(c) === now.has(c)) continue;
    const d = Math.floor(c / 3), b = c % 3;
    if (now.has(c)) blockHrs(d, b).forEach(x => set.add(x)); else for (let x = 0; x < 24; x++) if (avbOf(x) === b) set.delete(d * 24 + x);
  }
  return [...set].sort((a, b) => a - b);
}
const profile = () => { const p = LS.get('pz-profile', null) || {}, avh = avhOfRaw(p); return { name: p.name || LS.get('pz-last-name', '') || '', dr: nrOf(p.dr), sr: nrOf(p.sr), g: gOf(p.g), av: avFromH(avh), avh }; };
// g omitted (undefined) keeps the saved gender.
// av omitted (undefined) keeps the saved usual availability; other fields already in pz-profile are kept as they are.
// avh (PP-66, hours) wins over av when both are given; either one writes both fields (see avhOfRaw).
const saveProfile = (dr, sr, name, g, av, avh) => {
  const old = profile(), raw = LS.get('pz-profile', null);
  const o = Object.assign({}, raw && typeof raw === 'object' ? raw : {}, { name: name != null ? name : old.name, dr: dr == null ? null : dr, sr: sr == null ? null : sr, g: g === undefined ? old.g : gOf(g) });
  if (avh !== undefined || av !== undefined) { const hs = avh !== undefined ? avhClean(avh) : hFromAv(av); if (hs.length) { o.avh = hs; o.av = avFromH(hs); } else { delete o.avh; delete o.av; } }
  LS.set('pz-profile', o);
};
// PP-66: save usual hours only (from a poll answer); every other profile field stays.
const saveUsualHours = hrs => { const raw = LS.get('pz-profile', null), o = Object.assign({}, raw && typeof raw === 'object' ? raw : {}), hs = avhClean(hrs);
  if (hs.length) { o.avh = hs; o.av = avFromH(hs); } else { delete o.avh; delete o.av; } LS.set('pz-profile', o); };
// PP-61: game details in the profile. paddles (the paddle bag), defaultPaddle, ratedInterest and historyOptIn (off by default)
// live in pz-profile next to the fields above, so linked devices and the recovery copy carry them; older versions keep
// profile fields they do not know as they are. Turning historyOptIn off only hides the History view: games are still
// recorded and nothing is deleted.
const RATED_LABEL = 'DUPR match';
const ratedPlural = () => { const p = RATED_LABEL + (/match$/i.test(RATED_LABEL) ? 'es' : 's'); return /^[A-Z][a-z]/.test(p) ? p.charAt(0).toLowerCase() + p.slice(1) : p; };
const PADDLE_MAX = 40, BAG_MAX = 20;
const cleanPaddle = v => String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, PADDLE_MAX);
function gearOf(raw) {
  const p = raw && typeof raw === 'object' ? raw : {}, seen = new Set(), paddles = [];
  if (Array.isArray(p.paddles)) for (const x of p.paddles) { const n = cleanPaddle(x), k = n.toLowerCase(); if (n && !seen.has(k) && paddles.length < BAG_MAX) { seen.add(k); paddles.push(n); } }
  const d = cleanPaddle(p.defaultPaddle).toLowerCase(), def = (d && paddles.find(x => x.toLowerCase() === d)) || paddles[0] || null;
  return { paddles, defaultPaddle: def, ratedInterest: p.ratedInterest === true, historyOptIn: p.historyOptIn === true };
}
const gear = () => gearOf(LS.get('pz-profile', null));
function saveGear(patch) {
  const raw = LS.get('pz-profile', null), o = Object.assign({}, raw && typeof raw === 'object' ? raw : {}, patch), g = gearOf(o);
  if (g.paddles.length) { o.paddles = g.paddles; o.defaultPaddle = g.defaultPaddle; } else { delete o.paddles; delete o.defaultPaddle; }
  o.ratedInterest = g.ratedInterest; o.historyOptIn = g.historyOptIn;
  LS.set('pz-profile', o); gearChanged();
  return g;
}
function gearChanged() {
  if ($('#pf-gear')) { $('#pf-gear').outerHTML = gearHTML(); bindGear(); }
  try { if (window.PLHistory && window.PLHistory.refreshTab) window.PLHistory.refreshTab(); } catch (e) { }
}
// Game details on a score (session games and pickup games): the paddle used (from the bag, the default first), Rated match
// and Tournament match. o.chip = the soft suggestion line (organized sessions only); it never checks anything by itself.
function gameFieldsHTML(v, o) {
  v = v || {}; o = o || {};
  const g = gear(), pad = v.paddle !== undefined && v.paddle !== null ? v.paddle : (g.defaultPaddle || '');
  const list = g.paddles.slice(); if (pad && !list.includes(pad)) list.push(pad); // a paddle no longer in the bag stays on an old game
  return '<fieldset class="gfset" id="gfset"><legend class="small muted">Game details (optional)</legend>' +
    (o.chip ? '<button type="button" class="gfchip" id="gfchip" aria-pressed="' + !!v.rated + '">' + esc(o.chip) + '</button>' : '') +
    (!REMOTE ? '' : '<label class="gfpad" for="gfpaddle"><span>Paddle used</span><select id="gfpaddle" class="gfsel"><option value="">None / not set</option>' + list.map(x => '<option value="' + esc(x) + '"' + (x === pad ? ' selected' : '') + '>' + esc(x) + '</option>').join('') + '</select></label>' +
    (g.paddles.length ? '' : '<p class="small muted gfhint" id="gfhint">Add paddles to your bag in Settings, Your profile, to pick one here.</p>')) +
    '<label class="chk"><input type="checkbox" id="gfrated"' + (v.rated ? ' checked' : '') + '> ' + esc(RATED_LABEL) + '</label>' +
    '<label class="chk"><input type="checkbox" id="gftourn"' + (v.tournament ? ' checked' : '') + '> Tournament match</label>' +
    // PP-63: optional tournament level / bracket, shown only while Tournament match is checked
    '<label class="gfpad gflevel" id="gflevelwrap" for="gflevel"' + (v.tournament ? '' : ' hidden') + '><span>Level / bracket <span class="small muted">(optional)</span></span><input id="gflevel" type="text" maxlength="' + LEVEL_MAX + '" autocomplete="off" placeholder="e.g. 3.5\u20134.0, 3.75\u20134.5, Open" value="' + esc(cleanLevel(v.level)) + '"></label></fieldset>';
}
const LEVEL_MAX = 30;
function cleanLevel(v) { return String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, LEVEL_MAX); }
function bindGameFields(root) {
  const tw = root.querySelector('#gflevelwrap'), tt = root.querySelector('#gftourn');
  if (tw && tt) { const show = () => { tw.hidden = !tt.checked; }; tt.addEventListener('change', show); show(); }
  const chip = root.querySelector('#gfchip'), cb = root.querySelector('#gfrated'); if (!chip || !cb) return;
  const mark = () => chip.setAttribute('aria-pressed', String(cb.checked));
  chip.onclick = () => { cb.checked = true; mark(); }; cb.addEventListener('change', mark);
}
function readGameFields(root) { const p = root.querySelector('#gfpaddle'), r = root.querySelector('#gfrated'), t = root.querySelector('#gftourn'), l = root.querySelector('#gflevel'); return { paddle: p && p.value ? cleanPaddle(p.value) || null : null, rated: !!(r && r.checked), tournament: !!(t && t.checked), level: t && t.checked && l ? cleanLevel(l.value) : '' }; }

// What this phone picked for a session game (pz-gf, this device only): Play History picks it up when the game is recorded.
const GF_KEY = 'pz-gf';
const gfGet = (sid, mid) => { const m = LS.get(GF_KEY, null); return (m && m[sid + ':' + mid]) || null; };
function gfPut(sid, mid, v) {
  const m = LS.get(GF_KEY, null) || {}, k = sid + ':' + mid, prev = m[k] || null;
  if (v) m[k] = Object.assign({}, v, { at: Date.now() }); else delete m[k];
  const ks = Object.keys(m); if (ks.length > 300) ks.sort((a, b) => (m[a].at || 0) - (m[b].at || 0)).slice(0, ks.length - 300).forEach(x => delete m[x]);
  LS.set(GF_KEY, m); return prev;
}
// Checked-in players (active, not removed) who want rated matches. This phone's own player counts from the profile too.
function ratedInterestCount() {
  if (!S || !Array.isArray(S.players)) return 0;
  const mine = me(), on = gear().ratedInterest;
  return S.players.filter(p => p && p.active && !p.removed && (p.ratedInterest === true || (on && mine && p.id === mine))).length;
}
const ratedChip = () => ratedInterestCount() >= 2 ? '2+ players here are interested in ' + ratedPlural() + '. Mark as ' + RATED_LABEL + '?' : '';
// PP-61: court assignment suggestion. Counts the players on this court whose session record says they want rated matches;
// this phone's own seat on the court also counts from its profile. Only a suggestion on the card: nothing is marked by it.
function courtRatedCount(m) {
  const mine = me(), on = gear().ratedInterest, ids = [...(m.t1 || []), ...(m.t2 || [])];
  return ids.filter(id => { const p = P(id); return p && !p.removed && (p.ratedInterest === true || (on && mine && id === mine)); }).length;
}
function courtRatedHTML(m, fin, opts) {
  if (m.status === 'skipped') return '';
  if (fin) {
    if (m.rated !== true) return '';
    return '<div class="courtrated"><span class="pill gtag" data-courtrated="1">' + esc(RATED_LABEL) + '</span></div>';
  }
  if (courtRatedCount(m) < 2) return '';
  return '<div class="courtchip" data-courtchip="1" role="note">' + esc(RATED_LABEL) + '? <span class="muted">(2+ players interested)</span></div>';
}
// The organizer's own player record follows the profile (after "I'm playing as").
async function pushRatedInterest(pid) {
  if (!REMOTE || !route || route.view !== 'admin' || !pid || !S || S.ended) return;
  const want = gear().ratedInterest; if (!!P(pid).ratedInterest === want) return;
  try { await act({ type: 'setRatedInterest', pid, on: want }, true); } catch (e) { }
}
// "Tue, Thu evenings · Sat mornings": days with the same times are grouped, Monday first.
const AV_DAYS = [1, 2, 3, 4, 5, 6, 0], AV_DS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], AV_DL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const AV_BLOCKS = [['Morning', '6 AM–12 PM', 'mornings'], ['Afternoon', '12–5 PM', 'afternoons'], ['Evening', '5–10 PM', 'evenings']];
function usualSummary(v) {
  const av = new Set(avOf(v)); if (!av.size) return '';
  if (av.size === 21) return 'Any day, any time';
  const groups = [];
  for (const d of AV_DAYS) { const bl = [0, 1, 2].filter(b => av.has(d * 3 + b)); if (!bl.length) continue; const k = bl.join(''); let g = groups.find(x => x.k === k); if (!g) groups.push(g = { k, bl, days: [] }); g.days.push(d); }
  const blW = bl => bl.map(b => AV_BLOCKS[b][2]).join(' and ');
  const one = g => { const s = g.days.join(','), all = g.bl.length === 3;
    if (g.days.length === 7) { const w = blW(g.bl); return w.charAt(0).toUpperCase() + w.slice(1) + ' every day'; }
    const ds = s === '1,2,3,4,5' ? (all ? 'Weekdays' : 'Weekday') : s === '6,0' ? (all ? 'Weekends' : 'Weekend') : g.days.map(d => AV_DS[d]).join(', ');
    return ds + ' ' + (all ? 'all day' : blW(g.bl)); };
  return groups.map(one).join(' · ');
}
// PP-66: the summary for usual hours. Days whose hours are exactly whole Settings blocks keep the block wording above
// ("Tue, Thu evenings"); any other day lists its hours ("Tue 6–8 PM"). Days with the same hours are grouped, Monday first.
const hrTxt = x => { const hh = x % 24; return (hh % 12 || 12) + (hh < 12 ? ' AM' : ' PM'); };
const spanTxt = (a, b) => { const sa = hrTxt(a), sb = hrTxt(b); return sa.slice(-2) === sb.slice(-2) && a < 12 === b < 12 && b !== 24 && b !== 12 ? sa.slice(0, -3) + '–' + sb : sa + '–' + sb; };
function dayHoursText(hs) {
  const out = []; let i = 0;
  while (i < hs.length) { let j = i; while (j + 1 < hs.length && hs[j + 1] === hs[j] + 1) j++; out.push(spanTxt(hs[i], hs[j] + 1)); i = j + 1; }
  return out.join(', ');
}
const dayHours = (set, d) => { const out = []; for (let x = 0; x < 24; x++) if (set.has(d * 24 + x)) out.push(x); return out; };
// Block state of a day in Settings: 'on' (every hour of the block), 'part' (some), 'off'.
const blockState = (set, d, b) => { const hs = blockHrs(d, b), n = hs.filter(x => set.has(x)).length; return n === hs.length ? 'on' : n ? 'part' : 'off'; };
function usualSummaryH(v) {
  const hrs = avhClean(v); if (!hrs.length) return '';
  const set = new Set(hrs), whole = d => { const hs = dayHours(set, d); return [0, 1, 2].filter(b => blockState(set, d, b) === 'on').reduce((n, b) => n + AVB_HOURS[b][1] - AVB_HOURS[b][0], 0) === hs.length; };
  if (AV_DAYS.every(whole)) return usualSummary(avFromH(hrs));
  const groups = [];
  for (const d of AV_DAYS) {
    const hs = dayHours(set, d); if (!hs.length) continue;
    const k = whole(d) ? usualSummary(avFromH(hs.map(x => d * 24 + x))).replace(/^\S+ /, '') : dayHoursText(hs);
    let g = groups.find(x => x.k === k); if (!g) groups.push(g = { k, days: [] }); g.days.push(d);
  }
  return groups.map(g => { const s = g.days.join(','); return (s === '1,2,3,4,5' ? 'Weekdays' : s === '6,0' ? 'Weekends' : s === '1,2,3,4,5,6,0' ? 'Every day' : g.days.map(d => AV_DS[d]).join(', ')) + ' ' + g.k; }).join(' · ');
}
// After picking a name from the list: if that roster entry has a gender and this device has none saved, remember it.
const rememberGender = pid => { const g = gOf(P(pid).g); if (g && !profile().g) saveProfileGender(g); };
const saveProfileGender = g => { const o = profile(); saveProfile(o.dr, o.sr, null, g); };
// M / F / – gender picker (attr = the data attribute that identifies the buttons)
const genderPickHTML = (attr, cur, label) => `<div class="seg gseg" role="group" aria-label="${label}">${[['M', 'M'], ['F', 'F'], ['', '–']].map(([g, l]) => `<button type="button" ${attr}="${g}" aria-pressed="${cur === g}">${l}</button>`).join('')}</div>`;
// Picker state lives in memory (not the DOM) so screen refreshes never lose what someone is typing.
const RPS = {};
const rpState = (key, init) => (RPS[key] = RPS[key] || { dr: init.dr == null ? null : init.dr, sr: init.sr == null ? null : init.sr, drx: '', srx: '', dre: false, sre: false });
const rpErr = key => !!(RPS[key] && (RPS[key].dre || RPS[key].sre));
const rpSummary = st => `Doubles ${fmtRating(st.dr)} · Singles ${fmtRating(st.sr)}`;
function rpHTML(key) {
  const st = RPS[key];
  return ['dr', 'sr'].map(k => {
    const lab = k === 'dr' ? 'Doubles' : 'Singles', v = st[k], x = st[k + 'x'], bad = st[k + 'e'];
    return `<div class="rpick" data-rp="${key}" data-rk="${k}"><div class="row rhead"><b>${lab} rating</b><span class="rval small muted">${bad ? 'Check the number' : fmtRating(v)}</span></div>
    <div class="rchips" role="group" aria-label="${lab} level">${RQ.map(([q, l]) => `<button type="button" class="rchip" data-rq="${q == null ? '' : q}" aria-pressed="${!x && v === q}">${l}</button>`).join('')}</div>
    <label class="small rexactl">or exact DUPR <input class="rexact" inputmode="decimal" autocomplete="off" maxlength="5" placeholder="2.000–8.000" value="${esc(x)}" aria-label="Exact ${lab.toLowerCase()} DUPR"></label>
    <div class="small rerr" role="alert" ${bad ? '' : 'hidden'}>Use a number from 2.000 to 8.000, or pick a level.</div></div>`;
  }).join('');
}
function rpBind(root, onchange) {
  root.querySelectorAll('.rpick').forEach(box => {
    const st = RPS[box.dataset.rp], k = box.dataset.rk; if (!st) return;
    const upd = () => {
      box.querySelectorAll('.rchip').forEach(b => { const q = b.dataset.rq === '' ? null : +b.dataset.rq; b.setAttribute('aria-pressed', String(!st[k + 'x'] && st[k] === q)); });
      box.querySelector('.rval').textContent = st[k + 'e'] ? 'Check the number' : fmtRating(st[k]); box.querySelector('.rerr').hidden = !st[k + 'e'];
      if (onchange) onchange(st);
    };
    box.querySelectorAll('.rchip').forEach(b => b.onclick = () => { st[k] = b.dataset.rq === '' ? null : +b.dataset.rq; st[k + 'x'] = ''; st[k + 'e'] = false; box.querySelector('.rexact').value = ''; upd(); });
    box.querySelector('.rexact').oninput = e => {
      st[k + 'x'] = e.target.value; const t = e.target.value.trim();
      if (!t) { st[k] = null; st[k + 'e'] = false; } else { const v = window.PLEngine.normRating(t); if (v === undefined) st[k + 'e'] = true; else { st[k] = v; st[k + 'e'] = false; } }
      upd();
    };
  });
}
// After a phone claims or registers: remember the ratings on this device and send them with the claim token. NR stays NR (nothing sent).
async function pushMyRating(key, token, name) {
  const st = RPS[key] || profile(); saveProfile(st.dr, st.sr, name); delete RPS[key];
  if (st.dr == null && st.sr == null) return;
  try { await window.PLRemote.rpc('pl_set_rating', { p_id: S.id, p_code: route.pcode, p_token: token, p_dr: st.dr, p_sr: st.sr }); }
  catch (e) { toast('You’re in, but your rating could not be saved. Set it from the “Playing as” card.', 5000); }
}
let myEdit = false, claimRatingOpen = false;
function myRatingCard(id) {
  const p = P(id), d = ratingOf(p, false), s = ratingOf(p, true);
  if (!myEdit) return `<div class="row small myrating" id="myrating"><span class="grow">Skill level: Doubles ${rtSpan(d, 'Doubles')} · Singles ${rtSpan(s, 'Singles')}</span><button type="button" class="btn sec sm" id="editrating">Edit</button></div>`;
  rpState('me', { dr: d, sr: s });
  return `<div id="myratingedit" class="ratingbox"><p class="small muted" style="margin:6px 0">Self-reported DUPR-style level, shown next to your name. NR = not rated. It is saved on this phone so it follows you to new sessions.</p>${rpHTML('me')}
  <div class="row" style="margin-top:8px"><button type="button" class="btn grow" id="ratesave">Save rating</button><button type="button" class="btn sec" id="ratecancel">Cancel</button></div></div>`;
}
// Gender on the "Playing as" card: saved on this phone only (it follows the player to new sessions and poll joins).
function myGenderHTML() {
  return `<div class="row small mygender" id="mygender"><span class="grow">Gender <span class="small muted">(for mixed pairing, optional, saved on this phone)</span></span>${genderPickHTML('data-myg', profile().g, 'Gender (optional)')}</div>`;
}
function bindMyGender() {
  app.querySelectorAll('#mygender [data-myg]').forEach(b => b.onclick = () => {
    saveProfileGender(b.dataset.myg);
    app.querySelectorAll('#mygender [data-myg]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.myg === profile().g)));
  });
}
function bindMyRating() {
  bindMyGender();
  const eb = $('#editrating'); if (eb) eb.onclick = () => { myEdit = true; delete RPS.me; render(); };
  const box = $('#myratingedit'); if (!box) return;
  rpBind(box);
  $('#ratecancel').onclick = () => { myEdit = false; delete RPS.me; render(); };
  $('#ratesave').onclick = async () => {
    if (rpErr('me')) { toast('Fix the rating first: a number from 2.000 to 8.000, or pick a level.', 4500); return; }
    const st = RPS.me, btn = $('#ratesave'); btn.disabled = true;
    try {
      await window.PLRemote.rpc('pl_set_rating', { p_id: route.id, p_code: route.pcode, p_token: LS.get('pz-ptok-' + route.id, null), p_dr: st.dr, p_sr: st.sr });
      saveProfile(st.dr, st.sr); myEdit = false; delete RPS.me; toast('Rating saved'); await load();
    } catch (e) { toast((e && e.message) || 'Could not save your rating.', 5000); btn.disabled = false; }
  };
}
// Organizer: set or clear (NR) anyone's rating from the roster.
function openRating(pid) {
  const p = P(pid); if (!p || p.name === '?') return;
  delete RPS.org; rpState('org', { dr: ratingOf(p, false), sr: ratingOf(p, true) });
  const modal = $('#modal'); modal.hidden = false;
  modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Skill rating"><h2 style="margin-top:0">${esc(p.name)} · skill level</h2>
    <p class="small muted">Self-reported DUPR-style level. NR = not rated.${(S.claimed || []).includes(pid) ? ' This player can also change it from their phone.' : ''}</p>${rpHTML('org')}
    <div id="rateerr" class="warnbox" hidden></div>
    <div class="row small" id="ratemaxrow" style="margin-top:10px"><span class="grow">Game limit: <b>${maxOf(p) == null ? 'No limit' : 'max ' + maxOf(p)}</b></span><button type="button" class="btn sec sm" id="ratemax">${maxOf(p) == null ? 'Set a game limit' : 'Change'}</button></div>
    <label class="chk" id="rateirow"><input type="checkbox" id="rateri"${p.ratedInterest ? ' checked' : ''}> Interested in ${esc(ratedPlural())}</label>
    <div class="row" style="margin-top:12px"><button type="button" class="btn grow" id="rateok">Save</button><button type="button" class="btn bad" id="rateclear">Clear (NR)</button><button type="button" class="btn sec" id="ratecancel2">Cancel</button></div></div>`;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; delete RPS.org; };
  rpBind(modal);
  $('#ratecancel2').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
  const go = async a => { try { await act(a); close(); toast('Rating updated'); } catch (e) { const b = $('#rateerr'); b.hidden = false; b.textContent = e.message; } };
  $('#rateok').onclick = () => { if (rpErr('org')) { const b = $('#rateerr'); b.hidden = false; b.textContent = 'Use a number from 2.000 to 8.000, or pick a level.'; return; } go({ type: 'setRating', pid, dr: RPS.org.dr, sr: RPS.org.sr }); };
  $('#rateclear').onclick = () => go({ type: 'setRating', pid, dr: null, sr: null });
  $('#ratemax').onclick = () => { close(); openMaxGames(pid); };
  $('#rateri').onchange = async e => { const on = e.target.checked; try { await act({ type: 'setRatedInterest', pid, on }, true); toast(on ? 'Marked as interested in ' + ratedPlural() : 'Interest in ' + ratedPlural() + ' cleared'); } catch (er) { e.target.checked = !on; } };
}
// Organizer: set, change or clear a player's game limit. The scheduler sits them out once they have played that many games.
function openMaxGames(pid) {
  const p = P(pid); if (!p || p.name === '?') return;
  const cur0 = maxOf(p), g = window.PLScheduler.buildHistory(S).played.get(pid) || 0;
  let pick = cur0;
  const opts = [null, 1, 2, 3, 4, 5, 6, 7, 8]; if (cur0 != null && !opts.includes(cur0)) opts.push(cur0);
  const modal = $('#modal'); modal.hidden = false;
  modal.innerHTML = `<div class="sheet maxbox" role="dialog" aria-modal="true" aria-labelledby="maxh"><h2 style="margin-top:0" id="maxh">${esc(p.name)} · game limit</h2>
    <p class="small muted">Played so far: <b>${g}</b> ${g === 1 ? 'game' : 'games'}. Once a player reaches the limit they sit out and everyone else gets the courts. ${p.via === 'poll' ? 'This player set it when answering the poll.' : ''}</p>
    <div class="rchips" role="group" aria-label="Most games for ${esc(p.name)}">${opts.map(v => `<button type="button" class="rchip" data-mg="${v == null ? '' : v}" aria-pressed="${pick === v}">${v == null ? 'No limit' : v}</button>`).join('')}</div>
    <div id="maxerr" class="warnbox" hidden></div>
    <div class="row" style="margin-top:12px"><button type="button" class="btn grow" id="maxok">Save</button><button type="button" class="btn sec" id="maxcancel">Cancel</button></div></div>`;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; };
  modal.querySelectorAll('[data-mg]').forEach(b => b.onclick = () => { pick = b.dataset.mg === '' ? null : +b.dataset.mg; modal.querySelectorAll('[data-mg]').forEach(x => x.setAttribute('aria-pressed', String((x.dataset.mg === '' ? null : +x.dataset.mg) === pick))); });
  $('#maxcancel').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
  $('#maxok').onclick = async () => {
    if (pick === cur0) { close(); return; }
    try { await act({ type: 'setMaxGames', pid, max: pick }); close(); toast(pick == null ? 'Game limit cleared' : 'Game limit: max ' + pick); }
    catch (e) { const b = $('#maxerr'); b.hidden = false; b.textContent = e.message; }
  };
  const first = modal.querySelector('[data-mg][aria-pressed="true"]') || modal.querySelector('[data-mg]'); if (first) first.focus();
}
window.PLGear = { RATED_LABEL, ratedPlural, gear, saveGear, cleanPaddle, cleanLevel, fieldsHTML: gameFieldsHTML, bindFields: bindGameFields, readFields: readGameFields, gfGet };
window.PLRating = { RQ, fmtRating, profile, saveProfile, saveGender: saveProfileGender, rpState, rpHTML, rpBind, rpErr, RPS, usual: () => profile().avh, usualSummary, usualSummaryH, saveUsualHours, avhOfRaw };
const FMT_HELP_SINGLES = { rotate: 'Rotate = one player per side, fair byes, fresh opponents each round (fewest repeats).', ladder: 'Up & down ladder = one player per side; winners move up a court, losers move down. Top-court winners and bottom-court losers stay. Set the top court on the Courts tab.', swiss: 'Match by record = after each round, players with similar records (by your Rank by setting) play each other. Nobody is eliminated; rematches are avoided. The best records play on the top court.' };
const fmtHelp = f => (SINGLES() ? FMT_HELP_SINGLES : FMT_HELP)[f];
// Formats offered for a game type (Discovery ladder is doubles only; the other three work for both; rotate means rotating partners in doubles, opponents in singles).
const fmtOptions = gt => gt === 'singles'
  ? [['rotate', 'Rotate opponents (fair byes, fewest repeats)'], ['ladder', 'Up & down ladder (winners up, losers down)'], ['swiss', 'Match by record (similar records play each other)']]
  : [['rotate', 'Rotate partners (fair sit-outs, fewest repeats)'], ['ladder', 'Up & down ladder (winners up, losers down)'], ['swiss', 'Match by record (similar records play each other)'], ['discovery', 'Discovery ladder (winners stay together and move up, losers split and move down)']];
// Game type (Singles / Doubles) is its own setting, separate from the format; it can change only before the first round starts.
function gameTypeSeg(id) {
  const gt = SINGLES() ? 'singles' : 'doubles', lock = STARTED();
  return `<div class="row gametype" id="${id}"><b>Game type:</b><div class="seg" role="group" aria-label="Game type">${[['doubles', 'Doubles'], ['singles', 'Singles']].map(([k, l]) => `<button type="button" data-gametype="${k}" aria-pressed="${gt === k}" ${lock ? 'disabled' : ''}>${l}</button>`).join('')}</div>${lock ? '<span class="small muted">Set before the first round; it can’t change once games have started.</span>' : ''}</div>`;
}
// PP-67: optional "Seed Round 1 by skill" (settings.seedBySkill, off by default). Editable only before the first round starts.
function seedSkillHTML(id) {
  const on = S.settings.seedBySkill === true, lock = STARTED();
  return `<div class="seedskill" id="${id}box"><label class="chk"><input type="checkbox" data-seedskill ${on ? 'checked' : ''} ${lock ? 'disabled' : ''}> Seed Round 1 by skill</label>
  <p class="small muted" style="margin-top:0">${lock ? (on ? 'Round 1 was seeded by skill. This can only be changed before the first round starts.' : 'Off. This can only be changed before the first round starts.') : 'Off by default: Round 1 is drawn at random. On: Round 1 puts similar skill levels on the same court, using each player’s ' + (SINGLES() ? 'singles' : 'doubles') + ' rating (or their other rating if that one is NR; players with no rating go in the middle). Later rounds follow the format as usual. A preview of Round 1 appears on the Board, where you can adjust it with Sub / swap before starting.'}</p></div>`;
}
const FMT_HELP = { rotate: 'Rotate = fair sit-outs, mixed partners, fewest repeats.', ladder: 'Up & down ladder = winners move up a court, losers move down, partners split each round. Top-court winners and bottom-court losers stay. Set the top court on the Courts tab.', swiss: 'Match by record = after each round, players with similar records (by your Rank by setting) share a court. Nobody is eliminated; repeat partners and opponents are avoided. The best records play on the top court.', discovery: 'Discovery ladder = winning teams stay together and move up a court; losing teams split and move down. On a middle court, the winners coming up split too and each partners a player coming down. Top-court winners stay together on top. Set the top court on the Courts tab.' };
const fmtNow = () => (S.settings && S.settings.format) || 'rotate';
const roundLabel = r => r.type === 'medal' ? 'Medal round' : r.type === 'bonus' ? `Round ${r.n} · Bonus (by standings)` : `Round ${r.n}${r.format && r.format !== 'rotate' ? ' · ' + FMT_LABEL[r.format] : ''}`;
// a ladder / by-record "up next" round is only shown once it was built from this round's final scores
const nextPending = u => { if (!u || !u.provisional || !window.PLEngine) return false; const c = cur(); return !!c && (!window.PLEngine.roundComplete(c) || u.basis !== window.PLEngine.roundSig(c)); };
const NEXT_PENDING = 'Courts for the next round are set from this round’s results. They appear here once every score is in.';
function fmtSeg(u) {
  const med = u && u.type === 'medal', f = fmtNow();
  return `<div class="seg fmtseg" role="group" aria-label="Next round type">${(SINGLES() ? ['rotate', 'ladder', 'swiss'] : ['rotate', 'ladder', 'discovery', 'swiss']).map(k => `<button data-fmt="${k}" aria-pressed="${S.nextMode === 'regular' && f === k && !med}">${k === 'rotate' ? 'Rotate' : k === 'ladder' ? 'Ladder' : k === 'discovery' ? 'Discovery' : 'By record'}</button>`).join('')}<button data-mode="bonus" aria-pressed="${S.nextMode === 'bonus' && !med}">Bonus</button></div>`;
}
function matchOf(r, id) { return r && r.matches.find(m => [...m.t1, ...m.t2].includes(id)); }
function sideText(ids, withRating) { return ids.map(id => nmv(id) + (withRating ? ' ' + rtg(id) : '')).join(' &amp; '); }

// Why a match's score can or cannot be changed in this view. The organizer view and one-device mode can always edit; players
// can only touch a match they are in (their "I am" pick), in the current round, while the session is open.
const NOT_YOURS = 'Only players in this match or the organizer can change this score.';
function editState(r, m, opts) {
  if (opts.admin || LOCAL) return { ok: true };
  if (S.ended) return { ok: false, reason: 'This session has ended. Only the organizer can change scores.' };
  if (r && r.status !== 'playing') return { ok: false, reason: 'Only the organizer can change scores from earlier rounds.' };
  if (!opts.me) return { ok: false, reason: (REMOTE ? 'Pick your name on the player link to score your match. ' : 'Pick your name under “I am” at the top to score your match. ') + NOT_YOURS };
  if (![...m.t1, ...m.t2].includes(opts.me)) return { ok: false, reason: NOT_YOURS };
  return { ok: true };
}
const openHist = new Set();
// Remember each round's open/closed state for this tab and session. Live polling rebuilds the <details>
// from scratch; without this, a round the organizer opened would collapse again (and an ended "current"
// round would re-open). sessionStorage keeps the choices for the life of the page.
function roundsOpenKey() { return 'pz-rounds-open-' + ((route && route.id) || (S && S.id) || 'local'); }
function roundsOpenMap() {
  try { const o = JSON.parse(sessionStorage.getItem(roundsOpenKey()) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; }
}
function saveRoundsOpen(o) { try { sessionStorage.setItem(roundsOpenKey(), JSON.stringify(o)); } catch (e) { } }
function rememberRoundOpen(id, open) { const o = roundsOpenMap(); o[id] = !!open; saveRoundsOpen(o); }
// firstDefault applies only the first time this tab sees the round. After the map is initialized, a newly
// generated (or just-finished) round opens by default; later refresh never re-applies a default.
function roundIsOpen(id, firstDefault) {
  const o = roundsOpenMap();
  if (Object.prototype.hasOwnProperty.call(o, id)) return !!o[id];
  const open = o._init ? true : !!firstDefault;
  o[id] = open; saveRoundsOpen(o); return open;
}
function markRoundsSeen() { const o = roundsOpenMap(); if (!o._init) { o._init = 1; saveRoundsOpen(o); } }
function roundDetailsHTML(r, cardOpts, firstDefault, sitLabel) {
  const n = r.matches.filter(m => m.status === 'final').length;
  const open = roundIsOpen(r.id, firstDefault);
  const sit = sitLabel === undefined ? sittingBox(r) : sittingBox(r, sitLabel);
  return `<details class="card" data-rid="${esc(r.id)}"${open ? ' open' : ''}><summary><b>${esc(roundLabel(r))}</b> · ${n}/${r.matches.length} scored</summary><div class="courts" style="margin-top:8px">${r.matches.map(m => courtCard(r, m, cardOpts)).join('')}</div>${sit}</details>`;
}
const fmtAt = at => at ? new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
function snapText(m, sn) {
  if (!sn) return 'no score';
  if (m.kind === 'cutthroat') return Array.isArray(sn.scores) ? sn.scores.join('–') : 'no score';
  if (Array.isArray(sn.games) && sn.games.length) { const g = sn.games.map(x => x[0] + '–' + x[1]).join(', '); return sn.final ? `${sn.s1}–${sn.s2} (${g})` : `games ${g}`; }
  return sn.s1 == null ? 'no score' : sn.s1 + '–' + sn.s2;
}
function histEntryText(m, h) {
  const to = snapText(m, h.to), from = snapText(m, h.from);
  return h.op === 'enter' ? `entered ${to}` : h.op === 'clear' ? `cleared (was ${from})` : h.op === 'revert' ? `reverted ${from} → ${to}` : `${from} → ${to}`;
}
function histHTML(m, opts) { try { return histHTML0(m, opts); } catch (e) { return ''; } }
function histHTML0(m, opts) {
  const hist = Array.isArray(m.hist) ? m.hist : []; if (!hist.length) return '';
  const items = hist.map((h, i) => ({ h, i })).reverse().map(({ h, i }) => {
    const canRev = opts.admin && h.from && h.from.final && h.op !== 'enter';
    return `<li><div class="hl"><span class="small muted">${esc(fmtAt(h.at))}</span> · <b>${esc(h.by || '?')}</b> ${esc(histEntryText(m, h))}</div>${canRev ? `<button type="button" class="btn sec sm revbtn" data-revert="${esc(m.id)}" data-hat="${+h.at}" data-hidx="${i}" data-txt="${esc(snapText(m, h.from))}">↶ Revert to ${esc(snapText(m, h.from))}</button>` : ''}</li>`;
  }).join('');
  return `<details class="hist" data-hid="${esc(m.id)}" ${openHist.has(m.id) ? 'open' : ''}><summary>History (${hist.length})</summary><ol>${items}</ol>${opts.admin || opts.watch ? '' : '<p class="small muted">Only the organizer can revert a score.</p>'}</details>`;
}
// The per-court Match length picker only shows once best-of is in use (session setting or any court in the round); single-game sessions set it in Settings.
const boInUse = r => (S.settings.bestOf || 1) > 1 || (S.settings.bestOfMedal || 1) > 1 || !!(r && r.matches.some(x => (x.bestOf || 1) > 1));
function courtCard(r, m, opts = {}) {
  const fin = m.status === 'final', ct = m.kind === 'cutthroat';
  const ed = opts.scorable ? editState(r, m, opts) : null;
  const edited = Array.isArray(m.hist) && m.hist.some(h => h && h.op !== 'enter');
  const mine = opts.me && [...m.t1, ...m.t2].includes(opts.me);
  const w1 = fin && m.s1 > m.s2, w2 = fin && m.s2 > m.s1;
  const medal = m.medal ? `<span class="pill ${m.medal}">${m.medal === 'gold' ? '🥇 Gold match' : '🥉 Bronze match'}</span>` : '';
  const kind = (m.kind === 'singles' && !SINGLES() ? '<span class="pill">Singles</span>' : ct ? '<span class="pill">Cut-throat (3 players)</span>' : '') + (r && (LADDER_FAMILY(r.format) || r.format === 'swiss') && (m.kind === 'doubles' || (SINGLES() && m.kind === 'singles')) && r.matches.find(x => x.kind === m.kind) === m ? (S.champ && S.champ.on ? '<span class="pill gold">🏆 Championship Court</span>' : '<span class="pill gold">▲ Top court</span>') : '');
  let body;
  if (ct) body = `<div class="team t1"><span class="nm">${m.t1.map((id, i) => nm(id) + (fin && m.scores ? ` <b>${m.scores[i]}</b>` : '')).join(' · ')}</span></div><div class="small muted">Each player keeps their own score. Counts as games played only.</div>`;
  else body = `<div class="team t1 ${w1 ? 'win' : ''}"><span class="nm">${sideText(m.t1, true)}</span><span class="sc">${fin ? m.s1 : ''}</span></div><div class="vs">vs</div><div class="team t2 ${w2 ? 'win' : ''}"><span class="nm">${sideText(m.t2, true)}</span><span class="sc">${fin ? m.s2 : ''}</span></div>`;
  if (fin && ed && ed.ok) body = `<div class="scoretap" role="button" tabindex="0" data-score="${esc(m.id)}" aria-label="Edit score for court ${esc(m.court)}">${body}</div>`;
  const bo = ct ? 1 : (m.bestOf || 1), gs = Array.isArray(m.games) ? m.games : [];
  const sw1 = gs.filter(g => g[0] > g[1]).length, sw2 = gs.length - sw1;
  const boPill = bo > 1 ? `<span class="pill">Best of ${bo}</span>` : '';
  const gamesLine = bo > 1 && gs.length ? `<div class="small muted games">Games: ${gs.map(g => g[0] + '–' + g[1]).join(', ')}${fin ? '' : ` · series ${sw1}–${sw2} so far`}</div>` : '';
  const lenPick = opts.pickLen && boInUse(r) && !ct && !fin && !gs.length && r.status !== 'done' ? `<label class="small lenpick">Match length <select data-mbo="${m.id}" aria-label="Match length for court ${esc(m.court)}">${[[1, 'Single game'], [3, 'Best of 3'], [5, 'Best of 5']].map(([k, l]) => `<option value="${k}" ${bo === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : '';
  let foot = gamesLine + lenPick;
  if (opts.scorable) {
    if (m.status === 'skipped') foot += `<span class="pill warn">Skipped</span>`;
    const lbl = fin ? '✏️ Edit score' : (bo > 1 && gs.length ? 'Enter next game' : 'Enter score');
    if (ed.ok) foot += `<div class="row editrow" style="margin-top:8px"><button class="btn editbtn ${fin ? 'sec' : ''}" data-score="${esc(m.id)}">${lbl}</button>${opts.admin && fin ? `<button class="btn bad editbtn" data-clear="${esc(m.id)}">Clear</button>` : ''}</div>`;
    else foot += `<div class="row editrow" style="margin-top:8px"><button class="btn sec editbtn locked" data-locked="${esc(ed.reason)}" aria-disabled="true">🔒 ${fin ? 'Edit score' : 'Enter score'}</button></div><div class="small muted lockwhy">${esc(ed.reason)}</div>`;
    if (fin) foot += `<div class="small muted">Entered by ${esc(m.by || '?')}${m.capped ? ' · time cap' : ''}</div>`;
  } else if (m.status === 'skipped') foot = `<span class="pill warn">Skipped</span>`;
  if (fin || (m.hist && m.hist.length)) foot += histHTML(m, opts);
  const tag = edited ? ` <button type="button" class="pill edited" data-hist="${esc(m.id)}" aria-label="This score was edited. Show history">Edited</button>` : '';
  return `<div class="court ${fin ? 'done' : ''} ${mine ? 'mine' : ''}" data-mid="${esc(m.id)}"><div class="cn"><span>Court <b>${esc(m.court)}</b></span><span>${medal}${kind}${boPill}${fin ? ' <span class="pill ok">Final</span>' : ''}${tag}${REMOTE ? qPill(m) : ''}</span></div>${body}${courtRatedHTML(m, fin, opts)}${foot}</div>`;
}
function sittingBox(r, label = 'Sitting out / sub') {
  if (!r.sitting || !r.sitting.length) return '';
  return `<div class="sitting">🪑 ${label}: ${r.sitting.map(id => nm(id) + ' ' + rtg(id) + maxTag(id)).join(', ')}</div>`;
}
function timerHTML(r) {
  if (!r || !r.startedAt) return '';
  return `<span class="timer" data-start="${r.startedAt}" data-cap="${S.settings.timeCapMin || 0}"></span>`;
}
function tickTimers() {
  const skew = S && S.serverTime ? 0 : 0;
  document.querySelectorAll('.timer[data-start]').forEach(el => {
    const el_ms = Date.now() - +el.dataset.start + skew, cap = +el.dataset.cap * 60000;
    const f = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
    if (cap) { const left = cap - el_ms; el.textContent = left >= 0 ? '⏱ ' + f(left) + ' left' : '⏱ Time! +' + f(-left); el.classList.toggle('over', left < 0); }
    else el.textContent = '⏱ ' + f(el_ms);
  });
}
const RANK_LABEL = { wins: 'Ranked by win %, then wins, point differential (PD), points for.', points: 'Ranked by total points scored (PF), then point differential (PD), win %, wins.', diff: 'Ranked by point differential (PD), then points for (PF), win %, wins.' };
const RANK_LABEL_PG = { wins: 'Ranked by win %, then wins, average point differential per game (PD/G), average points per game (PF/G).', points: 'Ranked by average points per game (PF/G), then PD/G, win %, wins.', diff: 'Ranked by average point differential per game (PD/G), then PF/G, win %, wins.' };
const rankBy = () => (S.settings && S.settings.rankBy) || 'wins';
const perGame = () => !!S.perGame;
function rankByPicker(id) {
  const sel = id || 'rankbysel';
  const opts = [['wins', 'Wins (win %)'], ['points', 'Total points scored'], ['diff', 'Point differential']];
  return `<div class="row rankpick"><label><b>Rank by</b> <select id="${sel}" aria-label="Rank by">${opts.map(([k, l]) => `<option value="${k}" ${rankBy() === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>${perGamePicker()}</div>${perGameHint()}`;
}
// Totals / Per game toggle (organizer only). Per game ranks by win %, PD per game and points per game, so players who played
// more games don't win on volume. Auto until the organizer picks; after that it stays as picked.
function perGamePicker() {
  const on = perGame();
  return `<div class="seg pgseg" role="group" aria-label="Totals or per game"><button type="button" data-pg="false" aria-pressed="${!on}">Totals</button><button type="button" data-pg="true" aria-pressed="${on}">Per game</button></div>`;
}
function perGameHint() {
  const on = perGame();
  const why = S.perGameAuto ? (on ? 'Automatic: players have played different numbers of games, so standings are per game. Pick a mode to lock it.' : 'Automatic: everyone has played the same number of games. Pick a mode to lock it.') : 'Saved for this session.';
  return `<p class="small muted pghint" id="pghint">${on ? 'Per game: win %, average PD and average points per game, so players with more games aren’t ahead just for playing more.' : 'Totals: raw wins, point differential and points.'} ${why}</p>`;
}
const MEDAL = { gold: ['🥇', 'Gold'], silver: ['🥈', 'Silver'], bronze: ['🥉', 'Bronze'] };
// Column medals show once MEDAL_MIN_ROUNDS regular rounds are complete (every game scored or the round closed), or when the session has ended (early standings are too noisy).
const MEDAL_MIN_ROUNDS = 3;
const medalsShown = () => !!S && (S.ended || S.rounds.filter(r => r.type === 'regular' && (r.status === 'done' || (r.status === 'playing' && r.matches.length && r.matches.every(m => m.status !== 'pending')))).length >= MEDAL_MIN_ROUNDS);
let MED_ON = true;
const medalIcon = m => MED_ON && m && MEDAL[m] ? `<span class="medal ${m}" role="img" aria-label="${MEDAL[m][1]} medal">${MEDAL[m][0]}</span>` : '';
const sgn = n => (n > 0 ? '+' : '') + n;
const f1 = n => { const v = Math.round(n * 10) / 10; return (Object.is(v, -0) ? 0 : v).toFixed(1); };
const sf1 = n => { const v = Math.round(n * 10) / 10; return (v > 0 ? '+' : '') + (Object.is(v, -0) ? 0 : v).toFixed(1); };
// Medal visibility applies only while the standings table is built; other views (leagues, podium) keep their medals.
function standingsTable(limit) { try { return standingsTableBody(limit); } finally { MED_ON = true; } }
function standingsTableBody(limit) {
  MED_ON = medalsShown();
  const rows = S.standings.filter(s => s.gp > 0 || s.active);
  if (!rows.length) return '<p class="muted">No games yet.</p>';
  const list = limit ? rows.slice(0, limit) : rows;
  const by = rankBy(), pg = perGame();
  const rk = k => by === k ? ' class="rk"' : '';
  // Column set: per game swaps the totals for win %, PD/G and PF/G; GP is always shown. Medals sit beside the value they rank.
  const cols = pg
    ? [['W', s => s.w], ['L', s => s.l], ['Win %', s => medalIcon(s.medals && s.medals.w) + (s.w + s.l ? Math.round(s.pct * 100) + '%' : '–'), 'wins'], ['PD/G', s => medalIcon(s.medals && s.medals.pd) + (s.gm ? sf1(s.pdg) : '–'), 'diff'], ['PF/G', s => medalIcon(s.medals && s.medals.pf) + (s.gm ? f1(s.pfg) : '–'), 'points'], ['GP', s => s.gp]]
    : [['W', s => medalIcon(s.medals && s.medals.w) + s.w], ['L', s => s.l], ['PD', s => medalIcon(s.medals && s.medals.pd) + sgn(s.pd), 'diff'], ['PF', s => medalIcon(s.medals && s.medals.pf) + s.pf, 'points'], ['PA', s => s.pa], ['GP', s => s.gp]];
  let use = cols;
  if (limit) use = pg ? cols.filter(c => ['W', 'L', 'Win %', 'PD/G', 'GP'].includes(c[0]) || (by === 'points' && c[0] === 'PF/G')) : cols.filter(c => ['W', 'L', 'PD', 'GP'].includes(c[0]) || (by === 'points' && c[0] === 'PF'));
  const th = c => `<th${c[2] && rk(c[2]) ? rk(c[2]) : ''}${c[0] === 'GP' ? ' title="Games played"' : ''}>${c[0]}</th>`;
  const td = (c, s) => { const v = c[1](s); const med = typeof v === 'string' && v.indexOf('class="medal') >= 0; return `<td${c[2] && rk(c[2]) ? rk(c[2]) : ''}${med ? ' class="hasmedal"' : ''}>${v}</td>`.replace(/<td class="rk" class="hasmedal">/, '<td class="rk hasmedal">'); };
  const body = list.map((s, i) => `<tr><td>${i + 1}</td><td>${esc(s.name)}${vchk(s.id)} ${rtg(s.id)}${champBadge(s.id)}${s.active ? '' : ' <span class="small muted">(out)</span>'}</td>${use.map(c => td(c, s)).join('')}${limit ? '' : `<td>${s.sits}</td>`}</tr>`).join('');
  const hasMedals = MED_ON && rows.some(s => s.medals && (s.medals.w || s.medals.pd || s.medals.pf));
  const teams = S.teamStandings.length && !limit ? `<h3>Fixed teams</h3><div class="tablewrap"><table><thead><tr><th>#</th><th>Team</th><th>W</th><th>L</th><th>${pg ? 'PD/G' : 'PD'}</th></tr></thead><tbody>${S.teamStandings.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.name)}</td><td>${t.w}</td><td>${t.l}</td><td>${pg ? sf1(t.pdg || 0) : t.pd}</td></tr>`).join('')}</tbody></table></div>` : '';
  const legend = hasMedals ? `<p class="small muted medalkey" id="medalkey">🥇🥈🥉 Top 3 in each column, ranked on its own${pg ? ' (per game)' : ''}; ties share a medal, and a tie for gold means the next player gets bronze.</p>` : '';
  return `<div class="tablewrap"><table class="standtbl${pg ? ' pgmode' : ''}"><thead><tr><th>#</th><th>Player</th>${use.map(th).join('')}${limit ? '' : '<th>Sat</th>'}</tr></thead><tbody>${body}</tbody></table></div>${teams}${legend}${anyVerified() ? VLEGEND : ''}<p class="small muted" id="rankedby">${(pg ? RANK_LABEL_PG : RANK_LABEL)[by]} ${pg ? 'GP is games played; per-game values use scored games (a best-of series counts each game it played).' : ''} Fixed-team partners share their team's results.${S.settings.medalCounts ? '' : ' Medal games are not counted.'}</p>`;
}
// Championship Court (ladder formats): champions banner, or the current top-court streak while nobody is crowned yet.
function champHTML() {
  const c = S.champ; if (!c || !c.on) return '';
  if (c.champion) return `<div class="card champban" id="champban" role="status"><h2 style="margin:0">🏆 Champions</h2><p class="champnames">${sideText(c.champion.ids)}</p><p class="small" style="margin:0">${c.champion.wins} straight wins on the Championship Court (round ${c.champion.roundN}).${S.champSwitch ? ' All pairs now split: the format switched to the Up &amp; down ladder.' : ''}</p></div>`;
  if (S.ended) return '';
  return `<div class="card champwatch" id="champwatch"><b>🏆 Championship Court</b> <span class="small muted">${c.streak ? `${sideText(c.streak.ids)}: ${c.streak.wins} straight win${c.streak.wins === 1 ? '' : 's'} on the top court (${c.need} to be crowned)` : `${c.need} straight wins on the top court crown the champions.`}</span></div>`;
}
const champBadge = id => S.champ && S.champ.champion && S.champ.champion.ids.includes(id) ? ' <span class="pill gold champbadge">🏆 Champion</span>' : '';
const LADDER_NOW = () => !SINGLES() && (fmtNow() === 'ladder' || fmtNow() === 'discovery');
// Start on the top court: two players who start as partners on the top court in round 1 (ladder formats, doubles).
function seedCard() {
  if (!LADDER_NOW()) return '';
  const seed = Array.isArray(S.settings.topSeed) ? S.settings.topSeed : null, played = S.rounds.some(r => r.status !== 'upcoming');
  if (played) return seed ? `<div class="card" id="seedcard"><h2 style="margin-top:0">Start on the top court</h2><p class="small muted">${nm(seed[0])} &amp; ${nm(seed[1])} started round 1 on the top court. Round 1 has been played, so this no longer applies.</p></div>` : '';
  const ps = S.players.filter(p => p.active && !p.removed);
  const opts = sel => '<option value="">Player</option>' + ps.map(p => `<option value="${p.id}" ${sel === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  return `<div class="card" id="seedcard"><h2 style="margin-top:0">Start on the top court</h2><p class="small muted">Two players who start together as partners on the top court in round 1, for example returning champions defending their title. They don’t need to be a fixed team; everyone else is drawn at random.</p>
  ${seed ? `<p id="seednow">🏆 <b>${nm(seed[0])} &amp; ${nm(seed[1])}</b> start on the top court.</p>` : ''}
  <div class="row"><select id="seed1" aria-label="Top court player 1">${opts(seed && seed[0])}</select><span>&amp;</span><select id="seed2" aria-label="Top court player 2">${opts(seed && seed[1])}</select><button class="btn sm" data-act="seedSave">Save</button>${seed ? '<button class="btn sec sm" data-act="seedClear">Clear</button>' : ''}</div></div>`;
}
// Ladder options (Settings): Championship Court tracking and bottom-court sit-outs.
function ladderOptsCards() {
  if (!LADDER_NOW()) return '';
  const st = S.settings, bs = st.bottomSit === true || (st.bottomSit == null && fmtNow() === 'discovery'), cw = [2, 3, 4, 5].includes(+st.champWins) ? +st.champWins : 3;
  return `<div class="card" id="champcard"><h2 style="margin-top:0">🏆 Championship Court</h2>
  <label class="chk"><input type="checkbox" id="champon" ${st.champOn ? 'checked' : ''}> Crown champions on the top court</label>
  <label>Wins in a row to be crowned <select id="champwins">${[2, 3, 4, 5].map(n => `<option value="${n}" ${n === cw ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
  <p class="small muted">The same two partners winning this many games in a row on the top court become champions (once per session; bonus and medal games don’t count). In a Discovery ladder session all pairs then split: the format switches to the Up &amp; down ladder from the next round. Champions on a fixed team stay fixed.</p></div>
  <div class="card" id="bottomsitcard"><h2 style="margin-top:0">Who sits out</h2>
  <label class="chk"><input type="checkbox" id="bottomsit" ${bs ? 'checked' : ''}> Bottom-court sit-outs</label>
  <p class="small muted">When the players don’t fill the courts, the losers of the lowest court sit out first (fewest sits first), and waiting players come back in on the lowest court. Off: sit-outs rotate fairly across everyone. Default: on for the Discovery ladder, off for the Up &amp; down ladder.</p></div>`;
}
function podiumHTML() { return champHTML() + podium0(); }
function podium0() {
  const r = lastMedal(); if (!r || r.status === 'upcoming') return '';
  const g = r.matches.find(m => m.medal === 'gold'), b = r.matches.find(m => m.medal === 'bronze');
  if (!g || g.status !== 'final') return '';
  const W = m => m.s1 > m.s2 ? m.t1 : m.t2, L = m => m.s1 > m.s2 ? m.t2 : m.t1;
  return `<div class="card"><h2>🏆 Podium</h2><div class="podium"><div class="s">🥈<br>${sideText(L(g))}</div><div class="g">🥇<br>${sideText(W(g))}</div>${b && b.status === 'final' ? `<div class="b">🥉<br>${sideText(W(b))}</div>` : '<div class="b">🥉<br><span class="small">bronze pending</span></div>'}</div></div>`;
}
function playerLink() { if (LOCAL) return location.href.split('#')[0] + '#/player'; if (!REMOTE) return abs(sl(S.id)); const c = playerCodeHere(); return c ? abs(sl(S.id, 'p/' + c)) : null; }
function spectatorLink() { return LOCAL ? location.href.split('#')[0] + '#/watch' : abs(sl(S.id)); }
function qrImg(u, size = 200) { if (LOCAL) return ''; const dim = size ? ` style="width:${size}px;height:${size}px"` : ''; if (REMOTE) return `<div class="qr"${dim} role="img" aria-label="QR code for ${esc(u)}">${window.PLRemote.qrSvg(u)}</div>`; return `<div class="qr"${dim}><img src="/qr.svg?t=${encodeURIComponent(u)}" alt="QR code for ${esc(u)}"${dim}></div>`; }

// keep typed values across re-renders
function snapshotInputs() { const o = {}; app.querySelectorAll('[data-keep]').forEach(el => o[el.dataset.keep] = { v: el.value, f: document.activeElement === el, s: el.selectionStart }); return o; }
function restoreInputs(o) { for (const k in o) { const el = app.querySelector(`[data-keep="${k}"]`); if (!el) continue; el.value = o[k].v; if (o[k].f) { el.focus(); try { el.setSelectionRange(o[k].s, o[k].s); } catch (e) { } } } }

function render() {
  if (!S) return;
  if (app.contains(document.activeElement) && document.activeElement.matches('input:not([data-keep]),select') && route.view === 'admin' && tab === 'players') { pendingRender = true; return; }
  const snap = snapshotInputs();
  const x = window.scrollX, y = window.scrollY, pin = pinScroll;
  if (route.view === 'tv') renderTV(); else if (route.view === 'print') renderPrint(); else if (route.view === 'admin') renderAdmin(); else if (route.view === 'watch') renderWatch(); else if (REMOTE && !me() && (!S.ended || endClaim)) renderClaim(); else renderPlayer();
  if (S.date && (route.view === 'admin' || route.view === 'watch' || route.view === 'player') && !$('#sessdate') && !$('#evcard')) {
    app.insertAdjacentHTML('afterbegin', `<p class="sessdate" id="sessdate"><span aria-hidden="true">📅</span> ${esc(fmtWhen(S.date, S.time))}${EVENT().loc ? ` <span class="sessloc">· 📍 ${esc(EVENT().loc)}</span>` : ''}</p>`);
  }
  { const pb = $('#playbar'); document.body.classList.toggle('hasbar', !!pb); toastSpot(); if (pb && pb.offsetHeight) document.documentElement.style.setProperty('--pbh', pb.offsetHeight + 'px'); }
  if (REMOTE && (route.view === 'admin' || route.view === 'player') && !$('#outboxwrap')) { const ob = outboxHTML(); if (ob) app.insertAdjacentHTML('afterbegin', `<div id="outboxwrap">${ob}</div>`); }
  restoreInputs(snap); tickTimers(); markRoundsSeen();
  if (pin) { window.scrollTo(x, y); requestAnimationFrame(() => window.scrollTo(x, y)); }
}
let pendingRender = false;
document.addEventListener('focusout', () => setTimeout(() => { if (pendingRender) { pendingRender = false; render(); } }, 50));

// ---------- SESSION DETAILS AND ATTENDANCE (PP-55)
// Location, minimum and maximum players, the organizer's manual cancel, and Going / Can't before the first round.
// The rules live in the shared engine (eventOf, attendance); a player's own answer goes through pl_session_rsvp (migration 024).
// Before that migration is on the server, the same answer is sent as a check in / leave (pl_player_self, 020) and the
// organizer's device applies the maximum and the waitlist.
const EN = () => window.PLEngine;
const EVENT = () => EN().eventOf(S);
const ATT = () => EN().attendance(S);
const PRESTART = () => !!(S && !S.ended && !STARTED());
function cancelBannerHTML(org) {
  if (!S || S.ended || !EVENT().cancelled) return '';
  return `<div class="cancelban" id="cancelban" role="alert"><div class="grow"><b>Cancelled</b><span>${org ? 'Players see this session as cancelled. The site never sends messages, so let your group know yourself.' : 'The organizer cancelled this session.'}</span></div>${org ? '<button type="button" class="btn sec" data-act="uncancel">Undo cancel</button>' : ''}</div>`;
}
function attLine(at) {
  if (at.status === 'cancelled') return '';
  const bits = [`<b>${at.count}</b> going`];
  const full = !!(at.max && at.count >= at.max);
  if (at.need > 0) bits.push(`<span class="evneed">Needs ${at.need} more to be on</span>`);
  else if (at.min && !full) bits.push('<span class="evon">On</span>');
  if (full) bits.push(`<span class="evfull">Full</span>${at.wait.length ? ' · ' + at.wait.length + ' on the waitlist' : ''}`);
  return bits.join(' · ');
}
function evCardHTML(extra) {
  const e = EVENT(), at = ATT(), rule = EN().ruleText(e.min, e.max), when = S.date ? fmtWhen(S.date, S.time) : '';
  return `${cancelBannerHTML()}<div class="card evcard noprint" id="evcard"><h2 class="evtitle">${esc(S.name)}</h2>
  ${when ? `<p class="evline sessdate" id="sessdate"><span aria-hidden="true">📅</span> ${esc(when)}</p>` : ''}
  ${e.loc ? `<p class="evline" id="evloc"><span aria-hidden="true">📍</span> <span class="evaddr">${esc(e.loc)}</span></p>` : ''}
  <p class="evline" id="evplay"><span aria-hidden="true">🏓</span> ${esc(EN().playText(S))}</p>
  ${rule ? `<p class="evline" id="evrule"><span aria-hidden="true">👥</span> ${esc(rule)}</p>` : ''}
  ${e.cancelled ? '' : `<p class="evline evcount" id="evcount" aria-live="polite">${attLine(at)}</p>`}
  ${e.loc ? `<div class="row"><button type="button" class="btn sec" id="evcopyloc">Copy address</button></div>` : ''}
  ${extra || ''}</div>`;
}
function bindEvCard() { const b = $('#evcopyloc'); if (b) b.onclick = () => { const l = EVENT().loc; (navigator.clipboard ? navigator.clipboard.writeText(l) : Promise.reject()).then(() => toast('Address copied')).catch(() => prompt('Address:', l)); }; app.querySelectorAll('[data-rsvp]').forEach(x => x.onclick = () => rsvpAct(x.dataset.rsvp)); }
// The player's own answer, inside the details card (player link, before the first round).
function rsvpCardHTML(myId) {
  if (!REMOTE || !myId || !PRESTART() || P(myId).name === '?' || EVENT().cancelled) return '';
  const p = P(myId), r = EN().rsvpOf(p), at = ATT();
  const msg = r === 'going' ? (p.upAt ? '<b>You’re in!</b> A spot opened up, so you moved up from the waitlist.' : '<b>You’re going.</b>')
    : r === 'wait' ? `<b>You’re on the waitlist (#${at.wait.indexOf(p) + 1}).</b> If someone drops out, you move up automatically.`
    : r === 'cant' ? '<b>You can’t make it.</b> Changed your mind? Tap Going.' : '<b>Are you going?</b>';
  const full = r !== 'going' && r !== 'wait' && at.max && at.count >= at.max ? '<p class="small muted" style="margin:6px 0 0">The session is full, so Going puts you on the waitlist.</p>' : '';
  return `<div class="rsvpbox" id="rsvpbox"><p id="rsvpstate" data-rsvp-state="${r}" style="margin:0 0 8px">${msg}</p><div class="rsvpbtns" role="group" aria-label="Are you going?"><button type="button" class="btn${r === 'going' || r === 'wait' ? '' : ' sec'}" data-rsvp="going" aria-pressed="${r === 'going' || r === 'wait'}">Going</button><button type="button" class="btn${r === 'cant' ? '' : ' sec'}" data-rsvp="cant" aria-pressed="${r === 'cant'}">${fromPoll() ? 'Can’t make it' : 'Can’t'}</button></div>${full}</div>`;
}
let rsvpRpc = true, rsvpBusy = false; // rsvpRpc turns false once the server says it has no pl_session_rsvp (before migration 024)
const noFn = e => !!(e && ((e.data && e.data.pgrst === 'PGRST202') || /could not find the function/i.test(e.message || '')));
async function sendRsvp(status, quiet) {
  const id = route.id, code = route.pcode || LS.get('pz-pcode-' + id, null), tok = LS.get('pz-ptok-' + id, null);
  if (rsvpRpc) {
    try { return await window.PLRemote.rpc('pl_session_rsvp', { p_id: id, p_code: code, p_token: tok, p_status: status }); }
    catch (e) { if (!noFn(e)) throw e; rsvpRpc = false; }
  }
  if (quiet) return null;
  const self = a => window.PLRemote.rpc('pl_player_self', { p_id: id, p_code: code, p_token: tok, p_action: a });
  if (status === 'going') await self('in');
  else { if (!P(me()).active) await self('in'); await self('leave'); }
  return { ok: true, rsvp: status, fallback: true };
}
async function rsvpAct(st) {
  if (rsvpBusy) return; rsvpBusy = true;
  const at0 = ATT(), wasFull = !!(at0.max && at0.count >= at0.max);
  try {
    const r = await sendRsvp(st);
    await load();
    const now = EN().rsvpOf(P(me()));
    toast(st === 'cant' ? 'Got it: you can’t make it.' : (r && r.fallback && wasFull) ? 'Saved. The session is full, so you go on the waitlist.' : now === 'wait' || (r && r.rsvp === 'wait') ? 'The session is full. You’re on the waitlist.' : 'You’re going', 4000);
  } catch (e) { toast((e && e.message) || 'Could not save your answer.', 5000); if (e && e.status === 403) recheckClaim(); }
  finally { rsvpBusy = false; }
}
// ---------- POLL ATTENDANCE (PP-65): sessions created from a Find a time poll.
// The session does not store its poll; the server finds it in the poll's own session list (migration 025). The player
// link gets only the poll's id and title (pl_session_poll): it turns on "See the poll" and lets a phone that has not picked
// a name answer Going or Can't make it first ("Who are you?" picker, then the answer is saved with pl_session_rsvp).
// The organizer link also gets the poll answers (pl_session_poll_admin) for the "From the poll" card on the Players tab:
// Going, Can't make it, No response yet and a greyed Answered the poll but not free then. Matching and the "free then"
// rule are in PLPollCalc.sessionAttendance (poll-calc.js). Sessions not created from a poll are unchanged.
let SPOLL = null, spBusy = false, spRpc = true, whoBusy = false, whoPollName = null;
const sessPoll = () => (SPOLL && S && SPOLL.sid === S.id && SPOLL.poll) ? SPOLL : null;
const fromPoll = () => !!(REMOTE && sessPoll());
const normN = s => window.PLPollCalc && window.PLPollCalc.normName ? window.PLPollCalc.normName(s) : String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
async function loadSessPoll(force) {
  if (!REMOTE || !S || !route || spBusy || !spRpc) return;
  const admin = route.view === 'admin' && !!KEY, code = route.view === 'player' ? (route.pcode || null) : null;
  if (!admin && !code) return;
  if (!force && SPOLL && SPOLL.sid === S.id && SPOLL.admin === admin && Date.now() - SPOLL.at < (admin ? 20000 : 300000)) return;
  spBusy = true; const id = S.id;
  try {
    const r = admin ? await window.PLRemote.rpc('pl_session_poll_admin', { p_id: id, p_key: KEY }) : await window.PLRemote.rpc('pl_session_poll', { p_id: id, p_code: code });
    if (!S || S.id !== id) return;
    const prev = SPOLL && SPOLL.sid === id ? SPOLL : null;
    SPOLL = { sid: id, admin, at: Date.now(), poll: (r && r.poll) || null, name: (r && r.name) || '', list: admin && r && Array.isArray(r.list) ? r.list : null, hours: r && Array.isArray(r.hours) ? r.hours : null };
    const sig = x => JSON.stringify(x ? [x.poll, x.name, x.list, x.hours] : [null, '', null, null]);
    if (sig(prev) !== sig(SPOLL)) render();
  } catch (e) {
    if (noFn(e)) spRpc = false; // the server does not have migration 025 yet: behave as before
    else if (SPOLL && SPOLL.sid === id) SPOLL.at = Date.now();
  } finally { spBusy = false; }
}
function seePollHTML() {
  const sp = sessPoll(); if (!REMOTE || !sp || route.view === 'admin') return '';
  return '<div class="row seepoll" id="seepollrow"><a class="btn sec" id="seepoll" href="#/p/' + esc(sp.poll) + '">See the poll</a><span class="small muted grow">Add or update the hours you’re usually free.</span></div>';
}
// Claim page (this phone has no name in the session yet): answer first, then pick a name.
function preRsvpHTML() {
  if (!fromPoll() || !PRESTART() || EVENT().cancelled) return '';
  const at = ATT(), full = !!(at.max && at.count >= at.max);
  return '<div class="rsvpbox" id="prersvp"><p style="margin:0 0 8px"><b>Are you going?</b> <span class="small muted">Tap your answer, then pick your name.</span></p><div class="rsvpbtns" role="group" aria-label="Are you going?"><button type="button" class="btn sec" data-prersvp="going">Going</button><button type="button" class="btn sec" data-prersvp="cant">Can’t make it</button></div>' + (full ? '<p class="small muted" style="margin:6px 0 0">The session is full, so Going puts you on the waitlist.</p>' : '') + '</div>' + seePollHTML();
}
// "Who are you?" picker for a phone not linked to a name (new phone, cleared browser data). It uses the same one-phone-
// per-name claim as the claim page (pl_claim for a name on the list, pl_register for a new name; a name taken on another
// phone shows as Taken and is refused). If this phone answered the poll, it offers that name (pl_poll_register, which
// carries the game limit and ratings). The poll's other names are not listed, so players can't tell who hasn't replied.
function whoHTML(status) {
  const ps = S.players.filter(p => !p.removed).sort((a, b) => a.name.localeCompare(b.name));
  const taken = new Set(S.claimed || []), sp = sessPoll();
  const pn = whoPollName && sp && whoPollName.poll === sp.poll ? whoPollName.name : '', pk = pn ? normN(pn) : '';
  const onList = !!pn && ps.some(p => normN(p.name) === pk), open = regOpen();
  const btn = p => taken.has(p.id)
    ? '<button type="button" class="claimbtn taken" data-whopick="' + p.id + '" disabled aria-disabled="true"><span class="cn">' + esc(p.name) + '</span><span class="pill">Taken</span></button>'
    : '<button type="button" class="claimbtn' + (pk && normN(p.name) === pk ? ' whomine' : '') + '" data-whopick="' + p.id + '"><span class="cn">' + esc(p.name) + '</span>' + (pk && normN(p.name) === pk ? '<span class="pill">Your poll name</span>' : '') + '</button>';
  const label = status === 'cant' ? 'Can’t make it' : 'Going';
  return '<div class="sheet whosheet" role="dialog" aria-modal="true" aria-labelledby="whoh" id="whosheet" data-status="' + status + '"><h2 id="whoh" style="margin-top:0">Who are you?</h2>'
    + '<p class="small muted">Pick your name and we save <b>' + label + '</b> for you. This phone isn’t linked to a name in this session yet (a new phone, or browser data was cleared). Each name can be picked on one phone only.</p>'
    + (pn && !onList && open ? '<div class="rsvpbox" id="whopoll"><p style="margin:0 0 8px">You answered the poll as <b>' + esc(pn) + '</b>.</p><button type="button" class="btn" id="whopollgo">I’m ' + esc(pn) + '</button></div>' : '')
    + '<div class="claimlist" id="wholist">' + (ps.map(btn).join('') || '<p class="small muted">Nobody has signed up yet.</p>') + '</div>'
    + (open ? '<label for="whoname" style="display:block;margin-top:12px"><b>Not on the list? Type your name</b></label><input id="whoname" maxlength="30" autocomplete="nickname" autocapitalize="words" value="' + esc(LS.get('pz-last-name', '') || '') + '" placeholder="First name and last initial"><div class="row" style="margin-top:8px"><button type="button" class="btn grow" id="whonew">Continue as this name</button></div>'
      : '<p class="small muted" id="whoclosed">Not on the list? Registration is closed. Ask the organizer to add you.</p>')
    + '<div class="row" style="margin-top:12px"><button type="button" class="btn sec" id="whoclose">Cancel</button></div></div>';
}
function closeWho() { const m = $('#modal'); if (m && m.dataset.who) { m.hidden = true; m.innerHTML = ''; delete m.dataset.who; } }
function paintWho(status) {
  const m = $('#modal'); if (!m || m.dataset.who !== status || !S) return;
  const v = $('#whoname') ? $('#whoname').value : null;
  m.innerHTML = whoHTML(status); bindWho(status);
  if (v != null && $('#whoname')) $('#whoname').value = v;
}
function openWhoPicker(status) {
  if (!S || !route || !route.pcode || (status !== 'going' && status !== 'cant')) return;
  const m = $('#modal'); m.hidden = false; m.dataset.who = status; paintWho(status);
  const sp = sessPoll(), pr = sp && LS.get('pz-presp-' + sp.poll, null);
  if (pr && pr.token && !(whoPollName && whoPollName.poll === sp.poll)) {
    window.PLRemote.rpc('pl_get_poll', { p_id: sp.poll, p_token: pr.token }).then(j => { if (j && j.me && j.me.name) { whoPollName = { poll: sp.poll, name: j.me.name }; paintWho(status); } }).catch(() => { });
  }
}
function bindWho(status) {
  $('#whoclose').onclick = closeWho;
  $('#modal').querySelectorAll('[data-whopick]:not([disabled])').forEach(b => b.onclick = () => whoClaim(b.dataset.whopick, status));
  const nb = $('#whonew'); if (nb) nb.onclick = () => whoRegister($('#whoname').value, status);
  const ni = $('#whoname'); if (ni) ni.onkeydown = e => { if (e.key === 'Enter') whoRegister(ni.value, status); };
  const pg = $('#whopollgo'); if (pg) pg.onclick = () => whoPollJoin(status);
}
async function whoFinish(r, status, claimed) {
  LS.set('pz-ptok-' + S.id, r.token); LS.set('pz-me-' + S.id, r.player); LS.set('pz-last-name', r.name);
  endClaim = false; claimMode = 'list'; historyBackfill(r.player);
  try { await pushMyRating('claim', r.token, r.name); } catch (e) { }
  if (claimed) rememberGender(r.player);
  closeWho();
  let rs = null, err = null;
  try { rs = await sendRsvp(status); } catch (e) { err = e; }
  await load();
  if (err) toast('You’re playing as ' + r.name + '. ' + ((err && err.message) || 'Could not save your answer.') + ' Try again below.', 6000);
  else toast(status === 'cant' ? 'Got it, ' + r.name + ': you can’t make it.' : rs && rs.rsvp === 'wait' ? 'You’re in as ' + r.name + '. The session is full, so you’re on the waitlist.' : 'You’re going, ' + r.name, 4500);
}
async function whoClaim(pid, status) {
  if (whoBusy) return;
  if (!confirm('You’re ' + P(pid).name + '? This locks the name to this phone.')) return;
  whoBusy = true;
  try { const r = await window.PLRemote.rpc('pl_claim', { p_id: S.id, p_code: route.pcode, p_player_id: pid }); await whoFinish(r, status, true); }
  catch (e) { toast(e.status === 409 ? 'Just taken, pick another.' : ((e && e.message) || 'Could not pick that name.'), 4500); await load(); paintWho(status); }
  finally { whoBusy = false; }
}
async function whoRegister(raw, status) {
  if (whoBusy) return;
  const name = EN().cleanName(raw, EN().NAME_MAX.player);
  if (name.length < 2) { toast('Type your name (at least 2 characters).', 4000); return; }
  const same = S.players.find(p => !p.removed && normN(p.name) === normN(name));
  if (same) { toast(same.name + ' is already on the list. ' + ((S.claimed || []).includes(same.id) ? 'It was picked on another phone: ask the organizer to release it, or add your last initial.' : 'Tap the name in the list.'), 6000); return; }
  if (!confirm('Join as ' + name + '? This locks the name to this phone.')) return;
  whoBusy = true;
  try { const r = await window.PLRemote.rpc('pl_register', { p_id: S.id, p_code: route.pcode, p_name: name, p_g: profile().g || null }); await whoFinish(r, status, false); }
  catch (e) { toast((e && e.message) || 'Could not add your name.', 5000); load(); }
  finally { whoBusy = false; }
}
async function whoPollJoin(status) {
  if (whoBusy) return;
  const sp = sessPoll(), pr = sp && LS.get('pz-presp-' + sp.poll, null); if (!pr || !pr.token) return;
  whoBusy = true;
  try { const r = await window.PLRemote.rpc('pl_poll_register', { p_id: sp.poll, p_token: pr.token, p_sid: S.id, p_g: profile().g || null }); await whoFinish(r, status, false); }
  catch (e) { toast((e && e.message) || 'Could not add your name.', 5000); load(); }
  finally { whoBusy = false; }
}
// A poll card's Can't make it / Join found the name already on the list: the session page opens the picker for it.
function pendingWho() {
  if (!fromPoll() || !PRESTART() || EVENT().cancelled || $('#modal').dataset.who) return;
  let st = null; try { st = sessionStorage.getItem('pz-pend-' + S.id); sessionStorage.removeItem('pz-pend-' + S.id); } catch (e) { }
  if (st === 'going' || st === 'cant') openWhoPicker(st);
}
// Organizer: the "From the poll" card on the Players tab (organizer link only; the answers never reach a player link).
function pollAttCard() {
  const sp = sessPoll(), C = window.PLPollCalc;
  if (!REMOTE || route.view !== 'admin' || !sp || !sp.list || S.ended || !C || !C.sessionAttendance) return '';
  const E = EN(), roster = S.players.filter(p => !p.removed).map(p => ({ id: p.id, name: p.name, rsvp: E.rsvpOf(p) }));
  const rg = C.rangeOf ? C.rangeOf(sp.hours) : { h0: C.H0, nh: C.NH }; // PP-66: the poll's own hours
  const a = C.sessionAttendance(sp.list, roster, S.date, S.time, sp.hours);
  const tag = inPoll => inPoll ? '' : ' <span class="pill notinpoll">Not in poll</span>';
  const row = (k, name, extra) => '<div class="row pattrow" data-patt="' + k + '"><span class="grow">' + esc(name) + (extra || '') + '</span></div>';
  const sec = (k, title, items, open, cls) => '<details class="attsec pattsec' + (cls ? ' ' + cls : '') + '" id="patt-' + k + '"' + (open ? ' open' : '') + '><summary><b>' + title + '</b> <span class="pill">' + items.length + '</span></summary>' + (items.join('') || '<p class="small muted">Nobody.</p>') + '</details>';
  const going = a.going.map(x => row('going', x.p.name, (x.wait ? ' <span class="pill">Waitlist</span>' : '') + tag(x.inPoll)));
  const cant = a.cant.map(x => row('cant', x.p.name, tag(x.inPoll)));
  const none = a.none.map(x => row('none', x.name, (x.r && C.maxLabel(x.r.max) ? ' <span class="small muted">' + C.maxLabel(x.r.max) + '</span>' : '') + tag(x.inPoll)));
  const nf = a.notFree.map(x => row('notfree', x.name));
  const when = a.known ? C.DAYS[Math.floor(a.slot / rg.nh)] + ' ' + C.hourLabel(rg.h0 + a.slot % rg.nh) : '';
  const rule = a.known ? 'No response yet: answered the poll, marked ' + esc(when) + ' (the hour the session starts) and hasn’t said Going or Can’t make it.' : 'This session has no start time inside the poll’s hours (' + esc(C.rangeLabel ? C.rangeLabel(sp.hours) : '8 AM–10 PM') + '), so everyone who answered and hasn’t replied is under No response yet.';
  const nNot = a.going.filter(x => !x.inPoll).length, n = sp.list.length;
  return '<div class="card" id="pollatt"><h2 style="margin-top:0">From the poll</h2><p class="small muted" style="margin-top:0"><b>' + esc(sp.name) + '</b> · ' + n + (n === 1 ? ' answer' : ' answers') + '. Only you see this card. Players see only who is going and who can’t make it.</p>'
    + '<div class="row" style="margin-bottom:6px"><button type="button" class="btn sec" id="pollattcopy">Copy poll link</button><span class="small muted grow">Invite people who aren’t in the poll yet.</span></div>'
    + sec('going', 'Going', going, true) + sec('cant', 'Can’t make it', cant, cant.length > 0) + sec('none', 'No response yet', none, true) + (a.known ? sec('notfree', 'Answered the poll but not free then', nf, nf.length > 0, 'pattmuted') : '')
    + '<p class="small muted">' + rule + ' Names are matched ignoring capitals and extra spaces.' + (nNot ? ' Not in poll: going, but never answered the poll. Send them the poll link so they’re counted next time.' : '') + '</p></div>';
}
document.addEventListener('click', e => {
  const t = e.target && e.target.closest ? e.target : null; if (!t) return;
  const pr = t.closest('[data-prersvp]'); if (pr && app.contains(pr)) { openWhoPicker(pr.dataset.prersvp); return; }
  if (t.closest('#pollattcopy')) {
    const sp = sessPoll(); if (!sp) return; const u = abs('#/p/' + sp.poll);
    (navigator.clipboard ? navigator.clipboard.writeText(u) : Promise.reject()).then(() => toast('Poll link copied. Send it to anyone who should answer the poll.', 4000)).catch(() => { prompt('Poll link:', u); });
  }
});
// Organizer: the attendance summary on the Board, the lists on the Players tab, and the details on the Settings tab.
function evWarnHTML(at) { return at.need > 0 ? `<div class="warnbox" id="evwarn">⚠ ${at.count} of ${at.min} going: this session needs ${at.need} more to be on. You decide whether to cancel.</div>` : ''; }
function adminEventHTML() {
  if (!PRESTART()) return '';
  const e = EVENT(), at = ATT();
  if (e.cancelled) return cancelBannerHTML(true);
  if (!e.min && !e.max && !e.loc && !at.wait.length && !at.cant.length) return '';
  const rule = EN().ruleText(e.min, e.max), sub = [rule ? esc(rule) : '', e.loc ? '📍 ' + esc(e.loc) : ''].filter(Boolean).join(' · ');
  return `<div class="card evadmin" id="evadmin"><h2 style="margin-top:0">Attendance</h2><p class="evline" id="evadmincount">${attLine(at)}${at.cant.length ? ' · ' + at.cant.length + ' can’t' : ''}</p>${sub ? `<p class="small muted" style="margin:0 0 6px">${sub}</p>` : ''}${evWarnHTML(at)}<div class="row"><button type="button" class="btn sec" data-gotab="players">See who’s going</button><button type="button" class="btn bad" data-act="cancelsess">Cancel session</button></div></div>`;
}
function attendanceCard() {
  if (!PRESTART()) return '';
  const at = ATT(), e = EVENT();
  const row = (p, k, i) => `<div class="row attrow" data-att="${p.id}" data-attk="${k}"><span class="grow">${k === 'wait' ? (i + 1) + '. ' : ''}${nmv(p.id)}</span><button type="button" class="btn sec" data-attchg="${p.id}" aria-label="Change the answer for ${esc(p.name)}">Change</button></div>`;
  const sec = (k, title, list, open) => `<details class="attsec" id="att-${k}" ${open ? 'open' : ''}><summary><b>${title}</b> <span class="pill">${list.length}</span></summary>${list.map((p, i) => row(p, k, i)).join('') || '<p class="small muted">Nobody.</p>'}</details>`;
  const rule = EN().ruleText(e.min, e.max);
  return `${cancelBannerHTML(true)}<div class="card" id="attcard"><h2 style="margin-top:0">Attendance</h2><p class="evline">${attLine(at) || (at.count + ' going')}${rule ? ' · ' + esc(rule) : ''}</p>${evWarnHTML(at)}<p class="small muted">Before the first round, Going means checked in. Can’t and the waitlist are checked out. When a spot opens, the first person on the waitlist moves up automatically. Set the minimum and maximum on the Settings tab.</p>
  ${sec('going', 'Going', at.going, true)}${sec('wait', 'Waitlist', at.wait, at.wait.length > 0)}${sec('cant', 'Can’t', at.cant, false)}${at.none.length ? sec('none', 'No answer', at.none, false) : ''}</div>`;
}
function openAttChange(pid) {
  const p = P(pid), cur0 = EN().rsvpOf(p), at = ATT();
  const modal = $('#modal'); modal.hidden = false;
  const opt = (k, l) => `<button type="button" class="btn${cur0 === k ? '' : ' sec'} attopt" data-attset="${k}" aria-pressed="${cur0 === k}">${l}</button>`;
  modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Answer for ${esc(p.name)}"><h2 style="margin-top:0">${esc(p.name)}</h2><p class="small muted">Change their answer.${at.max ? ' Max ' + at.max + ' players; ' + at.count + ' going now.' : ''}</p><div class="attopts">${opt('going', 'Going')}${opt('wait', 'Waitlist')}${opt('cant', 'Can’t')}${opt('none', 'No answer')}</div><div class="row" style="margin-top:12px"><button type="button" class="btn sec" id="attclose">Close</button></div></div>`;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; };
  $('#attclose').onclick = close;
  modal.querySelectorAll('[data-attset]').forEach(b => b.onclick = async () => {
    const st = b.dataset.attset; if (st === cur0) { close(); return; }
    let force = false;
    if (st === 'going' && at.max && at.count >= at.max) { if (!confirm(`The session is full (${at.count} of ${at.max}). Put ${p.name} in anyway, over the maximum?`)) return; force = true; }
    close();
    try { await act({ type: 'setRsvp', pid, status: st, force }); } catch (e) { }
  });
}
function evSettingsCard() {
  const e = EVENT();
  return `<div class="card" id="evsettings"><h2 style="margin-top:0">Location and players</h2>
  <label for="evloc"><b>Location</b> <span class="small muted">(optional: an address or place)</span></label><input id="evloc" data-keep="evloc" maxlength="${EN().EV_LOC_MAX}" value="${esc(e.loc)}" placeholder="e.g. 100 Park Rd, courts 3–4" autocomplete="off" class="evinput">
  <div class="row evcounts" style="margin-top:10px"><label class="grow">Minimum players <input type="number" id="evmin" data-keep="evmin" inputmode="numeric" min="2" max="120" value="${e.min || ''}" placeholder="None"></label><label class="grow">Maximum players <input type="number" id="evmax" data-keep="evmax" inputmode="numeric" min="2" max="120" value="${e.max || ''}" placeholder="None"></label></div>
  <p class="small muted">Optional. Below the minimum, players see how many more are needed and you decide whether to cancel. At the maximum, later sign-ups join a waitlist and move up automatically when someone drops out.</p>
  <div class="row"><button type="button" class="btn" data-act="saveEvent">Save details</button>${S.ended || STARTED() ? '' : (e.cancelled ? '<button type="button" class="btn sec" data-act="uncancel">Undo cancel</button>' : '<button type="button" class="btn bad" data-act="cancelsess">Cancel session</button>')}</div></div>`;
}

// ---------- PLAYER VIEW
function meCard(ps, myId) {
  if (REMOTE) return myId ? `<div class="card playingas" id="playingas"><div class="row"><span class="grow">Playing as <b>${nm(myId)}</b></span><button type="button" class="btn sec sm" id="switchme">Not you? Switch</button></div>${myRatingCard(myId)}${myGenderHTML()}</div>` : '';
  return `<div class="card row"><label for="mesel" class="grow"><b>I am</b></label><select id="mesel" class="grow"><option value="">— pick your name —</option>${ps.map(p => `<option value="${p.id}" ${p.id === myId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>`;
}
// Players check themselves in and out, and leave early, from their own phone (live version; organizer setting
// "Check in from phones", on unless turned off). The server (pl_player_self, migration 020) only changes the name this
// phone claimed, proven by its claim token.
const selfOn = () => !!(REMOTE && S && !S.ended && S.settings.selfCheck !== false);
function selfCardHTML(myId) {
  if (!selfOn() || !myId || P(myId).name === '?') return '';
  const p = P(myId), c = cur();
  const inGame = !!(c && c.matches.some(m => m.status !== 'final' && m.status !== 'skipped' && [...m.t1, ...m.t2].includes(myId)));
  let body;
  if (p.leaveAfter) body = `<p id="selfstate"><b>You’re leaving after this round.</b> Finish your game; you won’t be put in later rounds. Your results stay in the standings.</p><div class="row"><button type="button" class="btn sec" data-self="stay">Undo: I’m staying</button></div>`;
  else if (!p.active) body = `<p id="selfstate"><b>You’re checked out.</b>${p.selfOut ? ' Your results stay in the standings.' : ''}</p><div class="row"><button type="button" class="btn" data-self="in">I’m here: check me in</button></div>`;
  else body = `<p id="selfstate"><b>You’re checked in.</b></p><div class="row"><button type="button" class="btn sec" data-self="leave">${inGame ? 'Leaving after this round' : 'Leave now'}</button></div><p class="small muted" style="margin-bottom:0">${inGame ? 'You finish the game you’re in, then you’re off the schedule.' : 'You’re taken off the next rounds right away.'} Your results stay and the organizer sees a note. You can undo until the next round starts.</p>`;
  return `<div class="card selfcard noprint" id="selfcard"><h3 style="margin-top:0">Your status</h3>${body}</div>`;
}
async function selfAct(action) {
  const c = cur(), myId = me();
  const inGame = !!(c && myId && c.matches.some(m => m.status !== 'final' && m.status !== 'skipped' && [...m.t1, ...m.t2].includes(myId)));
  if (action === 'leave' && !confirm(inGame ? 'Leave after this round? You finish the game you’re in, then you won’t be scheduled again.' : 'Leave now? You won’t be put in the next rounds.')) return;
  try {
    const r = await window.PLRemote.rpc('pl_player_self', { p_id: route.id, p_code: route.pcode || LS.get('pz-pcode-' + route.id, null), p_token: LS.get('pz-ptok-' + route.id, null), p_action: action });
    await load();
    toast({ after: 'You’re leaving after this round', now: 'You’re checked out', in: 'You’re checked in', stay: 'You’re staying' }[r && r.effect] || 'Saved');
  } catch (e) { toast(e.message, 5000); if (e.status === 403) recheckClaim(); }
}
// You're-up notice: when a round puts this phone's player on a court, the open player page vibrates (where the phone
// supports it) and shows a banner with the court and opponents. Once per round per device (remembered in local storage);
// only while the page is open (no push notifications).
let upDismissed = null;
function youreUpHTML(myId, c) {
  if (!myId || !c || S.ended || P(myId).name === '?') return '';
  const m = matchOf(c, myId); if (!m || m.status === 'final' || m.status === 'skipped') return '';
  const k = 'pz-up-' + S.id + '-' + myId;
  if (LS.get(k, null) !== c.id) {
    LS.set(k, c.id); upDismissed = null;
    try { if (navigator.vibrate) navigator.vibrate([250, 120, 250]); } catch (e) { }
  } else if (upDismissed === c.id || !upFresh.has(c.id)) return '';
  upFresh.add(c.id);
  const mine = m.t1.includes(myId) ? m.t1 : m.t2, opp = m.t1.includes(myId) ? m.t2 : m.t1;
  const who = m.kind === 'cutthroat' ? 'Cut-throat with ' + m.t1.filter(x => x !== myId).map(nm).join(' &amp; ')
    : (mine.length > 1 ? 'With <b>' + mine.filter(x => x !== myId).map(nm).join('') + '</b> vs ' : 'vs ') + '<b>' + opp.map(nm).join(' &amp; ') + '</b>';
  return `<div class="upbanner noprint" id="youreup" role="alert"><div class="grow"><div class="upt">🔔 You’re up · ${esc(roundLabel(c))}</div><div class="upc">Court ${esc(m.court)}</div><div>${who}</div></div><button type="button" class="btn" data-updismiss="${esc(c.id)}">Got it</button></div>`;
}
const upFresh = new Set(); // rounds whose banner this page load has shown (a reload doesn't bring a seen banner back)
// The Now / Up next card for one player (player page, and the organizer board once the organizer picked their name).
function myGamesHTML(myId, c, u) {
  let mine = '';
  if (myId && P(myId).name !== '?') {
    const mc = matchOf(c, myId), mu = matchOf(u, myId);
    const desc = (r, m) => { if (!r) return '<span>Not scheduled yet</span>'; if (r === u && nextPending(u)) return '<span>Set from this round’s results</span>'; if (!m) return r.sitting.includes(myId) ? '<span class="big">🪑 Sitting out (sub)</span>' : (P(myId).leaveAfter ? '<span>You’re leaving after this round</span>' : '<span>Not in this round (checked out?)</span>');
      const mySide = m.t1.includes(myId) ? m.t1 : m.t2, opp = m.t1.includes(myId) ? m.t2 : m.t1;
      if (m.kind === 'cutthroat') return `<span class="big">Court ${esc(m.court)}</span><br>Cut-throat with ${m.t1.filter(x => x !== myId).map(nm).join(' &amp; ')}`;
      return `<span class="big">Court ${esc(m.court)}</span><br>${mySide.length > 1 ? 'Partner: <b>' + mySide.filter(x => x !== myId).map(nm).join('') + '</b><br>' : ''}vs <b>${sideText(opp)}</b>${m.status === 'final' ? `<br>Final: ${m.t1.includes(myId) ? m.s1 + '–' + m.s2 : m.s2 + '–' + m.s1}` : ''}`; };
    mine = `<div class="mycard"><div class="row"><div class="grow"><div class="small">NOW ${c ? '· ' + esc(roundLabel(c)) : ''}</div>${desc(c, mc)}</div>${mc && S.settings.allowPlayerScores ? `<button class="btn editbtn" data-score="${mc.id}">${mc.status === 'final' ? '✏️ Edit score' : 'Enter score'}</button>` : ''}</div><hr style="border-color:rgba(255,255,255,.4)"><div class="small">UP NEXT</div>${desc(u, mu)}</div>`;
  }
  return mine;
}
// Organizer view: the organizer can also be a player and pick their name here, with the same one-phone-per-name
// claim as the player page (pl_claim / pl_whoami / pl_release_own_claim). The organizer's device works out the player code
// from its organizer key (ensurePlayerCode), so no new server call is needed. Organizer powers are unchanged.
function historyBackfill(pid) { if (REMOTE && window.PLHistory && S && pid) try { window.PLHistory.record(S, pid); } catch (e) { } }
function orgMe() { return REMOTE && route && route.view === 'admin' && S ? me() : ''; }
function orgMeHTML() {
  if (!REMOTE || !route || route.view !== 'admin' || !S) return '';
  return `<div class="row noprint orgme" id="orgme"><button type="button" class="btn sec sm" id="orgpick">🙋 I’m playing as… <span class="small muted">(pick my name)</span></button></div>`;
}
function orgMeStatusHTML(myId) {
  return `<div class="card playingas noprint" id="orgplaying"><div class="row"><span class="grow">Playing as <b>${nm(myId)}</b></span><button type="button" class="btn sec sm" id="orgswitch">Not you? Switch</button></div></div>`;
}
async function openOrgPick() {
  try { await load(); } catch (e) { } // a fresh list of taken names
  const modal = $('#modal'); modal.hidden = false;
  const ps = S.players.filter(p => !p.removed).sort((a, b) => a.name.localeCompare(b.name)), taken = new Set(S.claimed || []);
  modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="I’m playing as"><h2 style="margin-top:0">I’m playing as…</h2><p class="small muted">Pick your name. Each name can be picked on one phone only. You stay the organizer.</p><div class="claimlist">${ps.map(p => taken.has(p.id) ? `<button type="button" class="claimbtn taken" data-orgclaim="${p.id}" disabled aria-disabled="true"><span class="cn">${esc(p.name)}</span> <span class="pill">Taken</span></button>` : `<button type="button" class="claimbtn" data-orgclaim="${p.id}"><span class="cn">${esc(p.name)}</span></button>`).join('') || '<p class="muted">No players yet.</p>'}</div><div class="row" style="margin-top:12px"><button type="button" class="btn sec" id="orgpickclose">Cancel</button></div></div>`;
  $('#orgpickclose').onclick = () => { modal.hidden = true; modal.innerHTML = ''; };
  modal.querySelectorAll('.claimbtn:not(.taken)').forEach(b => b.onclick = () => orgClaim(b.dataset.orgclaim));
}
async function orgCode() { if (!playerCodeHere()) { await ensurePlayerCode(); } return playerCodeHere(); }
async function orgClaim(pid) {
  const name = P(pid).name;
  if (!confirm(`You're playing as ${name}. This locks your name to this phone.`)) return;
  const code = await orgCode(); if (!code) { toast('The player link is not ready yet. Try again in a moment.', 4000); return; }
  try {
    const r = await window.PLRemote.rpc('pl_claim', { p_id: S.id, p_code: code, p_player_id: pid });
    LS.set('pz-ptok-' + S.id, r.token); LS.set('pz-me-' + S.id, r.player); historyBackfill(r.player);
    const modal = $('#modal'); modal.hidden = true; modal.innerHTML = '';
    await pushRatedInterest(r.player);
    toast(`You're playing as ${r.name}`); render(); load();
  } catch (e) { toast(e.status === 409 ? 'Just taken on another phone, pick another.' : ((e && e.message) || 'Could not pick that name.'), 4500); openOrgPick(); load(); }
}
async function orgRelease(ask) {
  if (ask && !confirm(`Not ${P(orgMe()).name}? This frees that name so it can be picked again.`)) return;
  const tok = LS.get('pz-ptok-' + route.id, null), code = await orgCode();
  try { await window.PLRemote.rpc('pl_release_own_claim', { p_id: route.id, p_code: code, p_token: tok }); } catch (e) { }
  dropClaim(); render(); await load();
}
function renderPlayer() {
  document.body.classList.remove('watch');
  if (S.ended) {
    const myId = me();
    const ps = S.players.filter(p => !p.removed).sort((a, b) => a.name.localeCompare(b.name));
    const pickEnd = REMOTE && !myId ? `<div class="card noprint endclaim" id="endclaim"><div class="row"><span class="grow"><b>Played in this session?</b><br><span class="small muted">Pick your name to see your games${window.PLHistory ? ' and save them to your Play History on this phone' : ''}.</span></span><button type="button" class="btn sec sm" id="endpick">🙋 Pick my name</button></div></div>` : '';
    app.innerHTML = `
    ${meCard(ps, myId)}
    ${pickEnd}
    ${endedBanner()}
    ${podiumHTML()}
    <h2>Final standings</h2><div class="card">${standingsTable()}${copyResBtn()}</div>
    <div class="card noprint"><h3>Share this page</h3><div class="row"><button class="btn sec" id="sharebtn">Share link</button><a class="btn sec" href="${vlink('tv')}">TV mode</a></div></div>`;
    const msel = $('#mesel'); if (msel) msel.onchange = e => { LS.set('pz-me-' + route.id, e.target.value); render(); };
    const swb = $('#switchme'); if (swb) swb.onclick = switchName; bindMyRating();
    const sb = $('#sharebtn'); if (sb) sb.onclick = sharePlayer;
    const ep = $('#endpick'); if (ep) ep.onclick = () => { endClaim = true; render(); window.scrollTo(0, 0); };
  const ss = $('#sharespectator'); if (ss) ss.onclick = shareSpectator;
    return;
  }
  const c = cur(), u = upc(), myId = me();
  const ps = S.players.filter(p => !p.removed).sort((a, b) => a.name.localeCompare(b.name));
  let mine = myGamesHTML(myId, c, u);
  if (myId && P(myId).name !== '?' && !P(myId).active && !selfOn()) mine += `<div class="warnbox">You're checked out. Ask the organizer to check you in.</div>`;
  const pre = PRESTART();
  app.innerHTML = `
  ${youreUpHTML(myId, c)}
  ${pre ? evCardHTML(rsvpCardHTML(myId) + seePollHTML()) : cancelBannerHTML()}
  ${meCard(ps, myId)}
  ${mine}
  ${pre && REMOTE ? '' : selfCardHTML(myId)}
  ${podiumHTML()}
  ${c ? `<h2>Now playing · ${esc(roundLabel(c))} ${timerHTML(c)}</h2><div class="courts">${c.matches.map(m => courtCard(c, m, { me: myId, scorable: S.settings.allowPlayerScores, player: true })).join('')}</div>${sittingBox(c)}` : `<div class="card"><h2>Waiting to start</h2><p class="muted">The organizer hasn't started round 1 yet. This page updates by itself.</p></div>`}
  ${u ? (nextPending(u) ? `<h2>Up next · ${esc(roundLabel(u))}</h2><p class="muted">${NEXT_PENDING}</p>` : `<h2>Up next · ${esc(roundLabel(u))}</h2><div class="courts next-mini">${u.matches.map(m => courtCard(u, m, { me: myId })).join('')}</div>${sittingBox(u, 'Sitting next')}<p class="small muted">Up next can still change if people check in or out.</p>`) : ''}
  <h2>Standings</h2><div class="card">${standingsTable()}</div>
  <div class="card noprint"><h3>Share this page</h3><div class="row"><button class="btn sec" id="sharebtn">Share link</button><a class="btn sec" href="${vlink('tv')}">TV mode</a></div>${pre ? '' : seePollHTML()}<div style="margin-top:10px">${playerLink() ? qrImg(playerLink(), 170) : ''}</div></div>`;
  const msel = $('#mesel'); if (msel) msel.onchange = e => { LS.set('pz-me-' + route.id, e.target.value); render(); };
    const swb = $('#switchme'); if (swb) swb.onclick = switchName; bindMyRating(); bindEvCard();
  $('#sharebtn').onclick = sharePlayer;
}
async function sharePlayer() { const u = playerLink(); if (!u) { toast('The player link is not ready yet. Try again in a moment.'); return; } if (navigator.share) { try { await navigator.share({ title: S.name, text: 'Pickleball Zero: courts, scores and standings', url: u }); return; } catch (e) { } } copy(u); }
async function shareSpectator() { const u = spectatorLink(); if (navigator.share) { try { await navigator.share({ title: S.name, text: 'Follow along on Pickleball Zero — scores and standings (spectator view)', url: u }); return; } catch (e) { } } copy(u); }
function copy(t, org) { const msg = org ? 'Organizer link copied. Anyone with it can change or delete this session. Share only with people you trust.' : 'Link copied'; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast(msg, org ? 6000 : 2600)).catch(() => { prompt(org ? 'Organizer link (keep private):' : 'Copy this link:', t); }); }

// ---------- SPECTATOR VIEW (read-only in the UI: courts, scores, standings, history; no scoring or "I am")
function watchBanner() {
  return `<div class="card watchban" role="status"><b>Spectator view — follow along</b><p class="small muted" style="margin:4px 0 0">Courts, scores and standings update live. You can’t enter or change scores from this page.</p>${route && route.note ? `<p class="small muted" id="watchnote" style="margin:6px 0 0">${esc(route.note)}</p>` : ''}</div>`;
}
function watchRounds(done) {
  if (!done.length) return '';
  return `<h2>Rounds</h2>` + done.map(r => roundDetailsHTML(r, { watch: true }, r === done[0], 'Sat out')).join('');
}
function renderWatch() {
  document.body.classList.add('watch');
  const c = cur(), u = upc();
  const done = S.rounds.filter(r => r.status === 'done').reverse();
  if (S.ended) {
    app.innerHTML = `${watchBanner()}${endedBanner()}${podiumHTML()}<h2>Final standings</h2><div class="card standings-watch">${standingsTable()}${copyResBtn()}</div>${watchRounds(done)}`;
    return;
  }
  const now = c
    ? `<h2>Now playing · ${esc(roundLabel(c))} ${timerHTML(c)}</h2><div class="courts">${c.matches.map(m => courtCard(c, m, { watch: true })).join('')}</div>${sittingBox(c)}`
    : `<div class="card"><h2>Waiting to start</h2><p class="muted">The organizer hasn’t started round 1 yet. This page updates by itself.</p></div>`;
  const next = !u ? '' : nextPending(u)
    ? `<h2>Up next · ${esc(roundLabel(u))}</h2><p class="muted">${NEXT_PENDING}</p>`
    : `<h2>Up next · ${esc(roundLabel(u))}</h2><div class="courts next-mini">${u.matches.map(m => courtCard(u, m, { watch: true })).join('')}</div>${sittingBox(u, 'Sitting next')}`;
  app.innerHTML = `${watchBanner()}${PRESTART() ? evCardHTML() : cancelBannerHTML()}${podiumHTML()}${now}${next}<h2>Standings</h2><div class="card standings-watch">${standingsTable()}</div>${done.length ? `<h2>Earlier rounds</h2>${done.map(r => roundDetailsHTML(r, { watch: true }, false)).join('')}` : ''}`;
  bindEvCard();
}
// ---------- SCORE MODAL
function openScore(mid) {
  let r, m; for (const rr of S.rounds) for (const mm of rr.matches) if (mm.id === mid) { r = rr; m = mm; }
  if (!m) return;
  const gate = editState(r, m, { admin: route.view === 'admin', me: me() });
  if (!gate.ok) { toast(gate.reason, 5000); return; }
  if (S.ended && !confirm('This session has ended. Change this score anyway? Standings will update.')) return;
  if (m.kind !== 'cutthroat' && (m.bestOf || 1) > 1) return openSeries(mid);
  const admin = route.view === 'admin';
  const ct = m.kind === 'cutthroat';
  { const t = $('#toast'); t.classList.remove('show'); t.classList.add('top'); } // a fading toast must not sit over Save
  const modal = $('#modal'); modal.hidden = false;
  const side = (lbl, val, id) => `<div class="side"><div class="nm">${lbl}</div><div class="score-chips" role="group" aria-label="Set score for ${esc(lbl.replace(/<[^>]+>/g, ''))}"><button type="button" class="chip-set" data-set="${id}" data-v="11" aria-label="Set score to 11">+11</button><button type="button" class="chip-set" data-set="${id}" data-v="6" aria-label="Set score to 6">+6</button></div><div class="stepper"><button type="button" data-step="${id}" data-d="-1" aria-label="minus 1">−1</button><input id="${id}" type="number" inputmode="numeric" min="0" max="99" value="${val}" aria-label="score for ${esc(lbl.replace(/<[^>]+>/g, ''))}"><button type="button" data-step="${id}" data-d="1" aria-label="plus 1">+1</button></div></div>`;
  const sides = ct ? '<div class="scorer">' + m.t1.map((id, i) => side(nm(id), m.scores ? m.scores[i] : 0, 'sc' + i)).join('') + '</div>' : quickPickHTML(m, m.s1 ?? 0, m.s2 ?? 0);
  modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${m.status === 'final' ? 'Edit score' : 'Enter score'}"><h2 style="margin-top:0">${m.status === 'final' ? '✏️ Edit ' : ''}Court ${esc(m.court)} score</h2><p class="small muted">Game to ${S.settings.gameTo}, win by ${S.settings.winBy}.</p>${sides}
  ${ct ? '' : `<label class="chk"><input type="checkbox" id="capped" ${m.capped ? 'checked' : ''}> Time cap (game ended early on time)</label>`}
  ${admin ? `<label class="chk"><input type="checkbox" id="force"> Organizer override (skip score rules)</label>` : ''}
  ${gameFieldsHTML(gfGet(S.id, m.id) || { rated: !!m.rated, tournament: !!m.tournament }, { chip: ratedChip() })}
  <div id="scerr" class="warnbox" hidden></div>
  <div class="row" style="margin-top:12px"><button class="btn grow" id="scsave">Save score</button><button class="btn sec" id="sccancel">Cancel</button></div></div>`;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; };
  $('#sccancel').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
  const markChips = () => {
    modal.querySelectorAll('[data-set]').forEach(b => {
      const i = $('#' + b.dataset.set);
      b.setAttribute('aria-pressed', i && String(+i.value) === b.dataset.v ? 'true' : 'false');
    });
  };
  modal.querySelectorAll('[data-step]').forEach(b => b.onclick = () => { const i = $('#' + b.dataset.step); i.value = Math.max(0, Math.min(99, (+i.value || 0) + +b.dataset.d)); markChips(); });
  modal.querySelectorAll('[data-set]').forEach(b => b.onclick = () => { const i = $('#' + b.dataset.set); if (i) { i.value = b.dataset.v; markChips(); } });
  modal.querySelectorAll('input[type=number]').forEach(i => { i.onfocus = () => i.select(); i.oninput = markChips; });
  markChips();
  if (!ct) bindQuickPick(m, () => !!($('#capped') && $('#capped').checked), () => !!($('#force') && $('#force').checked), false);
  bindGameFields(modal);
  let baseAt = m.at;
  const save = async (over) => {
    const a = { type: admin ? 'setScoreAdmin' : 'score', matchId: m.id, by: admin ? 'Organizer' : (me() ? P(me()).name : 'Player'), baseAt: over ? over : baseAt };
    if (ct) a.scores = [0, 1, 2].map(i => +$('#sc' + i).value); else { a.s1 = +$('#sc0').value; a.s2 = +$('#sc1').value; a.capped = $('#capped').checked; if (admin) a.force = $('#force').checked; }
    const gfv = readGameFields(modal); if (admin) { a.rated = gfv.rated; a.tournament = gfv.tournament; }
    const gfPrev = gfPut(S.id, m.id, gfv);
    const btn = $('#scsave'); btn.disabled = true;
    try { const j = await act(a, true); historyBackfill(me()); toast(j && j.queued ? 'No signal: score kept on this phone, it sends by itself' : 'Score saved ✓', j && j.queued ? 4000 : 2600); close(); }
    catch (e) {
      gfPut(S.id, m.id, gfPrev); btn.disabled = false;
      const box = $('#scerr'); box.hidden = false;
      if (e.status === 409 && e.data && e.data.current) { const c = e.data.current; box.innerHTML = `${esc(e.message)} <div class="row" style="margin-top:8px"><button class="btn warn sm" id="screp">Replace with mine</button><button class="btn sec sm" id="sckeep">Keep theirs</button></div>`; $('#screp').onclick = () => save(c.at); $('#sckeep').onclick = close; }
      else { box.textContent = e.message; if (/time cap/i.test(e.message) && $('#capped')) box.innerHTML += ' <button class="btn sm sec" id="capnow">It was a time cap</button>', $('#capnow').onclick = () => { $('#capped').checked = true; save(); }; }
    }
  };
  $('#scsave').onclick = () => save();
}
// ---------- QUICK SCORE ENTRY (doubles and singles): tap who won; the winning score starts at "game to" (change it for
// overtime); the losing score comes from one native list of valid scores. Typing both scores stays available.
const plainSide = ids => ids.map(id => P(id).name).join(' & ');
const typedSide = (lbl, val, id) => `<div class="side"><div class="nm">${lbl}</div><input id="${id}" type="number" inputmode="numeric" min="0" max="99" value="${val}" aria-label="Score for ${esc(String(lbl).replace(/<[^>]+>/g, ''))}"></div>`;
function quickPickHTML(m, v1, v2) {
  const t1 = sideText(m.t1), t2 = sideText(m.t2);
  return `<div class="whowon" role="group" aria-label="Who won?"><p class="qlabel">Who won?</p><button type="button" class="wbtn" id="scw0" aria-pressed="false">${t1}</button><button type="button" class="wbtn" id="scw1" aria-pressed="false">${t2}</button></div>
  <div id="scpick" class="scpick" hidden><label class="losel">Losing score<select id="sclose" class="bigsel"></select></label><label class="winsel">Winning score<select id="scwin"></select></label></div>
  <p id="scconfirm" class="confirmline" aria-live="polite"></p>
  <button type="button" class="btn sec sm typebtn" id="sctype" aria-expanded="false">⌨ Type both scores</button>
  <div id="sctyped" class="scorer" hidden>${typedSide(t1, v1, 'sc0')}${typedSide(t2, v2, 'sc1')}</div>`;
}
function bindQuickPick(m, getCapped, getForce, fresh) {
  const st = S.settings, E = window.PLEngine;
  const i0 = $('#sc0'), i1 = $('#sc1'), wsel = $('#scwin'), lsel = $('#sclose'), pick = $('#scpick'), conf = $('#scconfirm'), typed = $('#sctyped'), tbtn = $('#sctype'), who = $('.whowon');
  const names = k => plainSide(k ? m.t2 : m.t1), one = k => (k ? m.t2 : m.t1).length === 1;
  let w = null;
  const loose = () => getCapped() || getForce();
  const fillWin = keep => {
    const lo = loose() ? 1 : st.gameTo, hi = Math.min(99, st.gameTo + 15), cur = keep != null ? keep : (+wsel.value || st.gameTo);
    wsel.innerHTML = ''; for (let v = lo; v <= hi; v++) wsel.add(new Option(String(v), String(v)));
    wsel.value = String(Math.max(lo, Math.min(hi, cur)));
  };
  const fillLose = keep => {
    const opts = E.loserChoices(st, +wsel.value, loose()), cur = keep != null ? String(keep) : lsel.value;
    lsel.innerHTML = ''; lsel.add(new Option(opts.length ? 'Pick…' : 'None', ''));
    opts.slice().reverse().forEach(v => lsel.add(new Option(String(v), String(v))));
    lsel.value = cur !== '' && opts.includes(+cur) ? String(+cur) : (opts.length === 1 ? String(opts[0]) : '');
  };
  const update = () => {
    const sv = $('#scsave'); let a = null, b = null, msg = '';
    if (!typed.hidden) { a = i0.value === '' ? NaN : +i0.value; b = i1.value === '' ? NaN : +i1.value; if (!Number.isInteger(a) || !Number.isInteger(b)) msg = 'Type both scores.'; else if (a === b) msg = 'A game can’t end tied.'; }
    else if (w == null) msg = 'Tap the team that won.';
    else if (lsel.value === '') msg = 'Pick the losing score.';
    else { const hi = +wsel.value, lo = +lsel.value; a = w === 0 ? hi : lo; b = w === 0 ? lo : hi; i0.value = a; i1.value = b; }
    const good = !msg;
    if (good) { const k = a > b ? 0 : 1; msg = `<b>${esc(names(k))}</b> ${one(k) ? 'wins' : 'win'} ${Math.max(a, b)}–${Math.min(a, b)}`; }
    conf.innerHTML = msg; conf.classList.toggle('ok', good); if (sv) sv.disabled = !good;
  };
  const setW = k => { w = k; ['#scw0', '#scw1'].forEach((s, i) => $(s).setAttribute('aria-pressed', i === k ? 'true' : 'false')); pick.hidden = false; update(); };
  $('#scw0').onclick = () => setW(0); $('#scw1').onclick = () => setW(1);
  wsel.onchange = () => { fillLose(); update(); }; lsel.onchange = update;
  [i0, i1].forEach(i => { i.oninput = update; i.onfocus = () => i.select(); });
  tbtn.onclick = () => {
    const open = typed.hidden; typed.hidden = !open; tbtn.setAttribute('aria-expanded', String(open));
    tbtn.textContent = open ? 'Use the quick picker' : '⌨ Type both scores'; who.hidden = open; pick.hidden = open || w == null; update();
  };
  const rebuild = () => { fillWin(); fillLose(); update(); };
  const cb = $('#capped'); if (cb) cb.addEventListener('change', rebuild);
  const fb = $('#force'); if (fb) fb.addEventListener('change', rebuild);
  fillWin(); fillLose();
  // Editing a saved score: start from it (or from typed boxes when the picker can't show it).
  const a0 = +i0.value, b0 = +i1.value;
  if (!fresh && m.status === 'final' && a0 !== b0) {
    const k = a0 > b0 ? 0 : 1, hi = Math.max(a0, b0), lo = Math.min(a0, b0);
    fillWin(hi); fillLose(lo);
    if (+wsel.value === hi && lsel.value === String(lo)) setW(k); else tbtn.click();
  }
  update();
}
// ---------- SERIES SCORE MODAL (best of 3 / 5): one game at a time, same +11 / +6 chips
function scoreSideHTML(lbl, val, id) {
  const plain = esc(String(lbl).replace(/<[^>]+>/g, ''));
  return `<div class="side"><div class="nm">${lbl}</div><div class="score-chips" role="group" aria-label="Set score for ${plain}"><button type="button" class="chip-set" data-set="${id}" data-v="11" aria-label="Set score to 11">+11</button><button type="button" class="chip-set" data-set="${id}" data-v="6" aria-label="Set score to 6">+6</button></div><div class="stepper"><button type="button" data-step="${id}" data-d="-1" aria-label="minus 1">−1</button><input id="${id}" type="number" inputmode="numeric" min="0" max="99" value="${val}" aria-label="score for ${plain}"><button type="button" data-step="${id}" data-d="1" aria-label="plus 1">+1</button></div></div>`;
}
function openSeries(mid) {
  const find = () => { for (const rr of S.rounds) for (const mm of rr.matches) if (mm.id === mid) return { r: rr, m: mm }; return {}; };
  const admin = route.view === 'admin';
  { const t = $('#toast'); t.classList.remove('show'); t.classList.add('top'); } // a fading toast must not sit over Save
  const modal = $('#modal'); modal.hidden = false;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; };
  const draw = () => {
    const { m } = find(); if (!m) { close(); return; }
    const bo = m.bestOf || 3, need = Math.ceil(bo / 2), gs = Array.isArray(m.games) ? m.games : [];
    const w1 = gs.filter(g => g[0] > g[1]).length, w2 = gs.length - w1, decided = w1 >= need || w2 >= need;
    const t1 = sideText(m.t1), t2 = sideText(m.t2);
    const lastCap = gs.length && gs[gs.length - 1][2];
    const plain1 = esc(String(t1).replace(/<[^>]+>/g, '')), plain2 = esc(String(t2).replace(/<[^>]+>/g, ''));
    const rowHTML = (g, i) => `<div class="gedit" data-gi="${i}"><b class="gl">Game ${i + 1}</b><input id="g${i}a" type="number" inputmode="numeric" min="0" max="99" value="${+g[0]}" aria-label="Game ${i + 1} score for ${plain1}"><span aria-hidden="true">–</span><input id="g${i}b" type="number" inputmode="numeric" min="0" max="99" value="${+g[1]}" aria-label="Game ${i + 1} score for ${plain2}"><label class="chk capk"><input type="checkbox" id="g${i}c" ${g[2] ? 'checked' : ''}> Cap</label><button type="button" class="btn bad sm rmgame" data-rmgame="${i}" aria-label="Remove game ${i + 1}">✕</button></div>`;
    modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${m.status === 'final' ? 'Edit series score' : 'Enter series score'}"><h2 style="margin-top:0">${m.status === 'final' ? '✏️ Edit ' : ''}Court ${esc(m.court)} · Best of ${bo}</h2><p class="small muted">First to ${need} games wins. Each game to ${S.settings.gameTo}, win by ${S.settings.winBy}.</p>
    <div class="seriesbox" aria-live="polite"><div class="small"><b>${t1}</b> ${w1}–${w2} <b>${t2}</b></div>${gs.length ? `<p class="small muted" style="margin:6px 0 2px">Change any game below, or ✕ to remove it, then tap Save changes.</p><div class="gamelist">${gs.map(rowHTML).join('')}</div>` : '<p class="small muted">No games yet.</p>'}${decided ? `<p><span class="pill ok">Series decided</span> ${w1 > w2 ? t1 : t2} won ${Math.max(w1, w2)}–${Math.min(w1, w2)}.</p>` : ''}</div>
    ${decided ? '' : `<h3 style="margin:10px 0 0">Game ${gs.length + 1}</h3>${quickPickHTML(m, 0, 0)}<label class="chk"><input type="checkbox" id="capped"> Time cap (this game ended early on time)</label>${admin ? '<label class="chk"><input type="checkbox" id="force"> Organizer override (skip score rules)</label>' : ''}`}
    ${decided && admin ? '<label class="chk"><input type="checkbox" id="force"> Organizer override (skip score rules)</label>' : ''}
    ${gameFieldsHTML(gfGet(S.id, m.id) || { rated: !!m.rated, tournament: !!m.tournament }, { chip: ratedChip() })}
    <div id="scerr" class="warnbox" hidden></div>
    <div class="row" style="margin-top:12px">${decided ? '' : `<button class="btn grow" id="scsave">Save game ${gs.length + 1}</button>`}${gs.length ? `<button class="btn ${decided ? 'grow' : 'sec'}" id="scedit">Save changes</button>` : ''}${gs.length ? '<button class="btn sec" id="scundo">Remove last game</button>' : ''}<button class="btn sec" id="sccancel">${decided ? 'Done' : 'Close'}</button></div></div>`;
    $('#sccancel').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
    const markChips = () => modal.querySelectorAll('[data-set]').forEach(b => { const i = $('#' + b.dataset.set); b.setAttribute('aria-pressed', i && String(+i.value) === b.dataset.v ? 'true' : 'false'); });
    modal.querySelectorAll('[data-step]').forEach(b => b.onclick = () => { const i = $('#' + b.dataset.step); i.value = Math.max(0, Math.min(99, (+i.value || 0) + +b.dataset.d)); markChips(); });
    modal.querySelectorAll('[data-set]').forEach(b => b.onclick = () => { const i = $('#' + b.dataset.set); if (i) { i.value = b.dataset.v; markChips(); } });
    modal.querySelectorAll('input[type=number]').forEach(i => { i.onfocus = () => i.select(); i.oninput = markChips; });
    markChips();
    if ($('#scw0')) bindQuickPick(m, () => !!($('#capped') && $('#capped').checked), () => !!($('#force') && $('#force').checked), true);
    bindGameFields(modal);
    const send = async (games, baseAt) => {
      const { m: cur0 } = find();
      const a = { type: admin ? 'setScoreAdmin' : 'score', matchId: mid, by: admin ? 'Organizer' : (me() ? P(me()).name : 'Player'), baseAt: baseAt != null ? baseAt : (cur0 ? cur0.at : null), games };
      if (admin && $('#force')) a.force = $('#force').checked;
      const gfv = readGameFields(modal); if (admin) { a.rated = gfv.rated; a.tournament = gfv.tournament; }
      const gfPrev = gfPut(S.id, mid, gfv);
      try { const j = await act(a, true); historyBackfill(me()); return j; } catch (e) { gfPut(S.id, mid, gfPrev); throw e; }
    };
    const fail = (e, games) => {
      const box = $('#scerr'); box.hidden = false;
      if (e.status === 409 && e.data && e.data.current) { const c = e.data.current; box.innerHTML = `${esc(e.message)} <div class="row" style="margin-top:8px"><button class="btn warn sm" id="screp">Replace with mine</button><button class="btn sec sm" id="sckeep">Keep theirs</button></div>`; $('#screp').onclick = () => go2(games, c.at); $('#sckeep').onclick = close; }
      else { box.textContent = e.message; if (/time cap/i.test(e.message) && $('#capped')) { box.innerHTML += ' <button class="btn sm sec" id="capnow">It was a time cap</button>'; $('#capnow').onclick = () => { $('#capped').checked = true; $('#scsave').click(); }; } }
    };
    const go2 = async (games, baseAt) => {
      try { await send(games, baseAt); const { m: n } = find(); if (n && n.status === 'final') { toast('Series decided ✓'); draw(); } else { toast('Game saved ✓'); draw(); } }
      catch (e) { fail(e, games); const sv = $('#scsave'); if (sv) sv.disabled = false; }
    };
    const rows = () => [...modal.querySelectorAll('[data-gi]')].map(el => { const i = el.dataset.gi; return [+$('#g' + i + 'a').value, +$('#g' + i + 'b').value, $('#g' + i + 'c').checked ? 1 : 0]; });
    modal.querySelectorAll('[data-rmgame]').forEach(b => b.onclick = () => { const el = b.closest('[data-gi]'); el.remove(); modal.querySelectorAll('[data-gi]').forEach((x, k) => { x.querySelector('.gl').textContent = 'Game ' + (k + 1); }); const ee = $('#scedit'); if (ee) ee.textContent = 'Save changes'; });
    const sv = $('#scsave');
    if (sv) sv.onclick = () => { sv.disabled = true; go2(rows().concat([[+$('#sc0').value, +$('#sc1').value, $('#capped').checked ? 1 : 0]])); };
    const se = $('#scedit'); if (se) se.onclick = () => { se.disabled = true; go2(rows()); };
    const un = $('#scundo'); if (un) un.onclick = () => { un.disabled = true; go2(gs.slice(0, -1)); };
  };
  draw();
}
document.addEventListener('click', e => {
  if (e.target.closest('#orgpick')) { openOrgPick(); return; }
  if (e.target.closest('#orgswitch')) { orgRelease(true); return; }
  { const b = e.target.closest('[data-outretry]'); if (b) { flushOutbox(); return; } }
  { const b = e.target.closest('[data-outtheirs]'); if (b) { saveOutbox(outbox().filter(y => y.qid !== b.dataset.outtheirs)); render(); return; } }
  { const b = e.target.closest('[data-outmine]'); if (b) { saveOutbox(outbox().map(y => y.qid === b.dataset.outmine ? Object.assign(y, { state: null, a: Object.assign(y.a, { baseAt: y.theirsAt }) }) : y)); flushOutbox(); return; } }
  { const ud = e.target.closest('[data-updismiss]'); if (ud) { upDismissed = ud.dataset.updismiss; render(); return; } }
  { const sf = e.target.closest('[data-self]'); if (sf) { selfAct(sf.dataset.self); return; } }
  if (e.target.closest('[data-copyres]')) { copyResults(); return; }
  const lk = e.target.closest('[data-locked]'); if (lk) { toast(lk.dataset.locked, 5000); return; }
  const hs = e.target.closest('details.hist > summary'); if (hs) { const d = hs.parentElement; if (d.dataset.hid) { if (d.open) openHist.delete(d.dataset.hid); else openHist.add(d.dataset.hid); } return; }
  const hb = e.target.closest('[data-hist]');
  if (hb) { openHist.add(hb.dataset.hist); render(); const d = document.querySelector('details.hist[data-hid="' + hb.dataset.hist + '"]'); if (d) { d.scrollIntoView({ block: 'center' }); const sm = d.querySelector('summary'); if (sm) sm.focus({ preventScroll: true }); } return; }
  const rv = e.target.closest('[data-revert]');
  if (rv) { if (confirm('Restore the earlier score (' + rv.dataset.txt + ')?' + (S.ended ? '\n\nThis session has ended. Standings will update.' : ''))) act({ type: 'revertScore', matchId: rv.dataset.revert, histAt: +rv.dataset.hat, idx: +rv.dataset.hidx }).catch(() => { }); return; }
  const s = e.target.closest('[data-score]'); if (s) { openScore(s.dataset.score); return; }
  const c = e.target.closest('[data-clear]'); if (c && confirm(S.ended ? 'Clear this score? The session has ended. Standings will update.' : 'Clear this score?')) act({ type: 'clearScore', matchId: c.dataset.clear });
});
document.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('scoretap')) { e.preventDefault(); openScore(e.target.dataset.score); } });
document.addEventListener('toggle', e => {
  const d = e.target;
  if (!(d && d.classList)) return;
  if (d.classList.contains('hist') && d.dataset.hid) { if (d.open) openHist.add(d.dataset.hid); else openHist.delete(d.dataset.hid); }
  if (d.dataset.rid) rememberRoundOpen(d.dataset.rid, d.open);
}, true);

// ---------- ADMIN
function renderAdmin() {
  if (tab !== 'share') orgLinkLeft(null); else if (S) orgLinkLeft('s:' + S.id);
  const tabs = [['board', 'Board'], ['players', `Players (${S.players.filter(p => p.active && !p.removed).length})`], ['courts', `Courts (${S.courts.length})`], ['settings', 'Settings'], ['share', 'Share'], ['data', 'Data']];
  let h = `<div class="tabs noprint" role="tablist">${tabs.map(([k, l]) => `<button role="tab" aria-selected="${tab === k}" data-tab="${k}">${l}</button>`).join('')}</div>`;
  h += ({ board: adminBoard, players: adminPlayers, courts: adminCourts, settings: adminSettings, share: adminShare, data: adminData }[tab] || adminBoard)();
  app.innerHTML = h;
  app.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { if (b.dataset.tab !== 'share') orgLinkHide(false); tab = b.dataset.tab; LS.set('pz-tab', tab); render(); window.scrollTo(0, 0); });
  bindAdmin();
}
function checklist() {
  const items = [];
  const act = S.players.filter(p => p.active && !p.removed).length;
  if (!S.players.length) items.push('Add players on the <b>Players</b> tab.');
  else if (act < 2) items.push('Check players in on the <b>Players</b> tab.');
  if (!S.courts.length) items.push('Pick court numbers on the <b>Courts</b> tab.');
  return items;
}
function endSessionCard() {
  return `<div class="card row" style="border-width:2px;border-color:var(--brand)"><span class="grow"><b>Done playing?</b> End the session to drop any unplayed rounds (including a generated next round with no scores). Standings use the completed rounds; you can still change how players are ranked. You can reopen it later.</span><button class="btn" data-act="endSession">End session</button></div>`;
}
function endedBanner(opts) {
  const when = S.endedAt ? ' · ' + new Date(S.endedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const reopen = opts && opts.reopen ? `<div class="row"><button class="btn sec" data-act="reopen">Reopen session</button></div>` : '';
  return `<div class="card"><h1 style="margin-top:0">Final results</h1><p>This session has ended${when}. Standings are from the completed rounds only. Unplayed rounds were removed. You can still change how players are ranked.</p>${reopen}</div>`;
}
function adminBoard() {
  if (S.ended) {
    const done = S.rounds.filter(r => r.status === 'done' || r.matches.some(m => m.status === 'final')).slice().reverse();
    return (orgMe() && P(orgMe()).name !== '?' ? orgMeStatusHTML(orgMe()) : orgMeHTML()) + endedBanner({ reopen: true }) + podiumHTML() + `<h2>Final standings</h2><div class="card">${rankByPicker()}${standingsTable()}${copyResBtn()}</div>`
      + (done.length ? `<h2>Rounds</h2>${done.map(r => roundDetailsHTML(r, { scorable: true, admin: true }, true, 'Sat out')).join('')}` : '');
  }
  const c = cur(), u = upc();
  let h = '';
  const oMe = orgMe(), oMeOk = oMe && P(oMe).name !== '?';
  if (oMeOk) h += youreUpHTML(oMe, c) + orgMeStatusHTML(oMe) + myGamesHTML(oMe, c, u);
  else h += orgMeHTML();
  const hasResults = S.rounds.some(r => r.matches.some(m => m.status === 'final'));
  if (hasResults && !c) h += endSessionCard();
  h += adminEventHTML();
  if (S.demo) h += `<div class="warnbox">This is a <b>demo session</b> with made-up names. Delete it on the Data tab when you're done exploring.</div>`;
  const todo = checklist();
  if (!c && !S.rounds.some(r => r.status === 'done')) {
    h += `<div class="card"><h1>Ready to play?</h1>${todo.length ? '<ol>' + todo.map(t => `<li>${t}</li>`).join('') + '</ol>' : `<p>${S.players.filter(p => p.active && !p.removed).length} players checked in on courts ${S.courts.join(', ')}.</p>`}${gameTypeSeg('gtready')}<div class="row" style="margin:8px 0"><b>Format:</b>${fmtSeg(u)}</div><p class="small muted">${fmtHelp(fmtNow())}</p><div class="row" style="margin:8px 0"><label><b>Match length:</b> <select id="bestofsel" aria-label="Match length"><option value="1" ${S.settings.bestOf === 1 || !S.settings.bestOf ? 'selected' : ''}>Single game</option><option value="3" ${S.settings.bestOf === 3 ? 'selected' : ''}>Best of 3</option><option value="5" ${S.settings.bestOf === 5 ? 'selected' : ''}>Best of 5</option></select></label></div><div class="row" style="margin:8px 0"><label><b>Rank by:</b> <select id="rankbysel" aria-label="Rank by"><option value="wins" ${rankBy() === 'wins' ? 'selected' : ''}>Wins</option><option value="points" ${rankBy() === 'points' ? 'selected' : ''}>Total points</option><option value="diff" ${rankBy() === 'diff' ? 'selected' : ''}>Point differential</option></select></label></div>${seedSkillHTML('seedready')}<button class="btn" data-act="start" ${todo.length ? 'disabled' : ''}>▶ Start round 1</button></div>`;
  }
  if (c) {
    const outIn = [...c.matches.flatMap(m => [...m.t1, ...m.t2])].filter(id => !P(id).active);
    const left = c.matches.filter(m => m.status !== 'final').length;
    h += `<h2>Now playing · ${esc(roundLabel(c))} ${timerHTML(c)}</h2>`;
    { const nmL = l => l.map(p => esc(p.name)).join(', ');
      const leaving = S.players.filter(p => p.leaveAfter && !p.removed), gone = S.players.filter(p => p.selfOut && !p.active && !p.removed && p.leftAt && p.leftAt >= (c.startedAt || 0) - 5000);
      const bits = [leaving.length ? nmL(leaving) + (leaving.length > 1 ? ' are' : ' is') + ' leaving after this round' : '', gone.length ? nmL(gone) + ' left early' : ''].filter(Boolean);
      if (bits.length) h += `<div class="warnbox" id="leavenote">📱 ${bits.join('. ')} (from their phone). Results stay. To bring someone back, check them in on the Players tab.</div>`; }
    if (outIn.length) h += `<div class="warnbox">${outIn.map(nm).join(', ')} ${outIn.length > 1 ? 'are' : 'is'} checked out but still on a court. Use <b>Sub / swap</b> below to bring in a sitter.</div>`;
    h += `<div class="courts">${c.matches.map(m => courtCard(c, m, { scorable: true, admin: true, pickLen: true, me: oMeOk ? oMe : null })).join('')}</div>${sittingBox(c)}`;
    h += swapUI(c);
    h += `<div class="card row">${left ? `<span class="grow">${left} game${left > 1 ? 's' : ''} still playing</span><button class="btn sec" data-act="advanceForce">Advance anyway</button>` : `<span class="grow"><b>All scores in.</b></span><button class="btn" data-act="advance">Next round ▶</button>`}<button class="btn sec sm" data-act="startTimer">Restart timer</button></div>`;
  } else if (S.rounds.some(r => r.status === 'done') && !c) {
    h += `<div class="card row"><span class="grow">No round on court.</span><button class="btn" data-act="advance">Start next round ▶</button></div>`;
  }
  if (S.rounds.length) {
    h += !STARTED() ? `<h2 id="r1preview">Round 1 preview${u && u.type !== 'regular' ? ' · ' + esc(roundLabel(u)) : ''}</h2><p class="small muted">Round 1 has not started. Check the courts below and adjust them with Sub / swap players; Start round 1 plays exactly what is shown here.</p>` : `<h2>Up next ${u ? '· ' + esc(roundLabel(u)) : ''}</h2>`;
    h += `<div class="card"><div class="row"><span><b>Next round type:</b></span>${fmtSeg(u)}<button class="btn sec sm" data-act="regen">↻ Reshuffle</button></div>
    <p class="small muted">${S.nextMode === 'bonus' ? 'Bonus = high with high by current standings.' : fmtHelp(fmtNow())} Changing the type only affects rounds that haven’t started.</p>
    <div class="row"><b>Medal matches:</b><select id="medfmt">${SINGLES() ? '<option value="individuals">Singles: #1 vs #2 (bronze #3 vs #4)</option>' : '<option value="individuals">Top 4: #1+#4 vs #2+#3 (bronze #5–8)</option><option value="mixed">Mixed: top 2 men + top 2 women</option><option value="teams">Fixed teams: #1 vs #2 (bronze #3 vs #4)</option>'}</select><button class="btn sec sm" data-act="medal">🥇 Set up medal round</button>${u && u.type === 'medal' ? '<button class="btn bad sm" data-act="cancelMedal">Cancel medal round</button>' : ''}</div></div>`;
    if (u && nextPending(u)) h += `<p class="muted">${NEXT_PENDING}</p>`;
    else if (u) h += `${(u.notes || []).map(n => `<div class="warnbox">${esc(n)}</div>`).join('')}<div class="courts next-mini">${u.matches.map(m => courtCard(u, m, { pickLen: true })).join('')}</div>${sittingBox(u, 'Sitting next')}${swapUI(u)}`;
    else if (S.nextMode === 'none') h += `<p class="muted">Medal round is the last round. Pick a type above to add more rounds.</p>`;
    else if (S.lastNote) h += `<div class="warnbox">${esc(S.lastNote)}</div>`;
  }
  h += podiumHTML();
  const started = !!(c || S.rounds.some(r => r.status === 'done'));
  h += `<h2>Standings</h2><div class="card">${started ? rankByPicker() : ''}${standingsTable()}${hasResults ? copyResBtn() : ''}</div>`;
  const done = S.rounds.filter(r => r.status === 'done').reverse();
  if (done.length) h += `<h2>Earlier rounds</h2>${done.map(r => roundDetailsHTML(r, { scorable: true, admin: true }, false, 'Sat out')).join('')}`;
  if (hasResults && c) h += `<div id="endbottom">${endSessionCard()}</div>`;
  if (c) h += playBar(c);
  return h;
}
// Phone-only bar fixed to the bottom of the screen while a round is on court (hidden on wider screens by CSS).
function playBar(c) {
  const pg = window.PLEngine.roundProgress(c), all = pg.total > 0 && pg.scored === pg.total;
  return `<div class="playbar noprint" id="playbar" role="region" aria-label="Round progress"><span class="pb-count" id="pbcount"><b>${pg.scored}</b> of ${pg.total} scored</span><button class="btn ${all ? '' : 'sec'}" id="pbnext" data-act="${all ? 'advance' : 'advanceForce'}">Next round ▶</button></div>`;
}
const copyResBtn = () => `<div class="row noprint copyrow"><button type="button" class="btn sec" data-copyres>📋 Copy results</button></div>`;
function copyResults() {
  const t = window.PLEngine.resultsText(S, { link: LOCAL ? null : spectatorLink() });
  (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast('Results copied')).catch(() => {
    const modal = $('#modal'); modal.hidden = false;
    modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Results"><h2 style="margin-top:0">Results</h2><p class="small muted">Copy this text:</p><textarea id="restext" readonly rows="12" style="width:100%">${esc(t)}</textarea><div class="row"><button class="btn sec" id="resclose">Close</button></div></div>`;
    $('#restext').select(); $('#resclose').onclick = () => { modal.hidden = true; modal.innerHTML = ''; };
  });
}
function swapUI(r) {
  const inRound = [...r.matches.flatMap(m => [...m.t1, ...m.t2]), ...r.sitting];
  const others = S.players.filter(p => !p.removed && !inRound.includes(p.id));
  const opt = ids => ids.map(id => `<option value="${id}">${nm(id)}${P(id).active ? '' : ' (out)'}</option>`).join('');
  return `<details class="card"><summary><b>Sub / swap players</b> <span class="small muted">(${r.status === 'playing' ? 'this round' : !STARTED() ? 'round 1' : 'next round'})</span></summary><p class="small muted">Swap any two people. Pick a sitter to sub them in; the other person sits.</p><div class="row"><select data-swapa="${r.id}" aria-label="Player out">${opt(inRound)}</select><span>⇄</span><select data-swapb="${r.id}" aria-label="Player in">${opt([...r.sitting, ...inRound.filter(x => !r.sitting.includes(x))])}${others.length ? `<optgroup label="Not in round">${opt(others.map(p => p.id))}</optgroup>` : ''}</select><button class="btn sm" data-swap="${r.id}">Swap</button></div></details>`;
}
function adminPlayers() {
  const ps = S.players.filter(p => !p.removed);
  const st = new Map(S.standings.map(s => [s.id, s]));
  const playedRounds = S.rounds.filter(r => r.type !== 'medal' && r.status !== 'upcoming').length;
  const gps = ps.map(p => (st.get(p.id) || {}).gp || 0), sits = ps.map(p => (st.get(p.id) || {}).sits || 0);
  const teamOf = id => S.teams.find(t => t.p1 === id || t.p2 === id);
  const cnt = g => ps.filter(p => p.active && p.g === g).length;
  const regCard = !REMOTE ? '' : `<div class="card" id="regsetting"><div class="row"><h2 class="grow" style="margin:0">Registration</h2><div class="seg" role="group" aria-label="Self-registration">${[[true, 'Open'], [false, 'Closed']].map(([v, l]) => `<button type="button" data-regopen="${v}" aria-pressed="${(S.settings.regOpen !== false) === v}">${l}</button>`).join('')}</div></div><p class="small muted" style="margin-bottom:0">${S.settings.regOpen !== false ? 'Open: people with the player link can tap “I’m new” to add their own name. They join the player pool for the next round.' : 'Closed: nobody can add a new name from the player link. People can still pick unclaimed names on the list.'} <span class="vchk" aria-hidden="true">✓</span> = claimed on a phone or self-registered.</p></div>`;
  const selfSet = !REMOTE ? '' : `<div class="card" id="selfsetting"><div class="row"><h2 class="grow" style="margin:0">Check in from phones</h2><div class="seg" role="group" aria-label="Players check in and out from their phone">${[[true, 'On'], [false, 'Off']].map(([v, l]) => `<button type="button" data-selfcheck="${v}" aria-pressed="${(S.settings.selfCheck !== false) === v}">${l}</button>`).join('')}</div></div><p class="small muted" style="margin-bottom:0">${S.settings.selfCheck !== false ? 'On: players can check themselves in and out on their own player page, and tap “Leaving after this round” if they have to go early. You see a note on the board.' : 'Off: only you can check players in and out.'}</p></div>`;
  let h = attendanceCard() + pollAttCard() + regCard + selfSet + `<div class="card"><h2 style="margin-top:0">Add players</h2><p class="small muted">One per line. Add <b>, M</b> or <b>, F</b> after a name for mixed pairing (e.g. <i>Sam, F</i>).</p><textarea data-keep="bulk" id="bulk" placeholder="Alex, M&#10;Jordan, F&#10;Casey"></textarea><div class="row" style="margin-top:8px"><button class="btn" data-act="bulkAdd">Add players</button></div></div>`;
  const claimed = new Set(REMOTE ? (S.claimed || []) : []);
  const nClaimed = ps.filter(p => claimed.has(p.id)).length;
  h += `<div class="card"><div class="row"><h2 class="grow" style="margin:0">Roster</h2><span class="pill">${ps.filter(p => p.active).length} in · ${cnt('M')} M · ${cnt('F')} F</span>${REMOTE ? `<span class="pill" id="claimcount">📱 ${nClaimed}/${ps.length} claimed</span>` : ''}</div><div class="row" style="margin:8px 0"><button class="btn sec sm" data-act="allIn">Check all in</button><button class="btn sec sm" data-act="allOut">Check all out</button></div>
  <p class="small muted">Tap <b>In/Out</b> for late arrivals and no-shows (the next round updates automatically). If someone leaves for the rest of the session, use <b>Leave</b> — optionally with a replacement who takes their remaining games. That is different from <b>Sub / swap</b> on the Board, which is a one-game fill-in. Games/Sat columns help you spot fairness gaps${playedRounds ? ` (${playedRounds} rounds so far)` : ''}.${REMOTE ? ' <b>Claimed</b> means a phone picked that name on the player link; <b>Release</b> frees the name if someone picked the wrong one or changed phones.' : ''}</p><div class="plist">`;
  const maxG = Math.max(0, ...gps), minG = Math.min(...gps.length ? gps : [0]);
  const played = new Set(ps.filter(p => window.PLEngine.hasPlayed(S, p.id)).map(p => p.id));
  const hist = window.PLScheduler.buildHistory(S); // same game count the scheduler uses for game limits
  const maxBtn = p => { const m = maxOf(p); if (m == null) return ''; const g = hist.played.get(p.id) || 0, done = g >= m;
    return `<button type="button" class="pill maxg${done ? ' reached' : ''}" data-maxg="${p.id}" aria-label="Game limit for ${esc(p.name)}: max ${m}, played ${g}${done ? ', limit reached' : ''}. Tap to change." title="Game limit: played ${g} of ${m}. Tap to change.">max ${m}${done ? ' ✓' : ''}</button>`; };
  for (const p of ps.sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name))) {
    const s = st.get(p.id) || { gp: 0, sits: 0 }, t = teamOf(p.id);
    const low = p.active && maxG - s.gp >= 2;
    const leftTag = p.leftFromRound ? `<span class="pill">Left from r${p.leftFromRound}${p.replacedBy ? ' · ' + nm(p.replacedBy) : ''}</span>` : (p.joinedFromRound ? `<span class="pill">In from r${p.joinedFromRound}</span>` : '');
    const partner = t ? (t.p1 === p.id ? t.p2 : t.p1) : null;
    const partnerName = partner ? P(partner).name : '';
    const teamLabel = partner ? ('Fixed team with ' + partnerName) : '';
    const teamIcon = partner ? `<button type="button" class="pl-team" data-teaminfo="${p.id}" title="${esc(teamLabel)}" aria-label="${esc(teamLabel)}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M10 13a5 5 0 0 0 7.55.54l1.91-1.91a5 5 0 0 0-7.07-7.07L11 5.66M14 11a5 5 0 0 0-7.55-.54L4.54 12.4a5 5 0 0 0 7.07 7.07L13 18.34"/></svg></button>` : '';
    const leaveBtn = S.ended ? '' : `<button class="btn sec sm" data-leave="${p.id}">Leave</button>`;
    const claimTag = !REMOTE ? '' : claimed.has(p.id)
      ? `<span class="pill claimed" data-claimstate="${p.id}">📱 Claimed</span><button class="btn sec sm" data-release="${p.id}" aria-label="Release ${esc(p.name)}">Release</button>`
      : `<span class="pill unclaimed" data-claimstate="${p.id}">Unclaimed</span>`;
    h += `<div class="pl ${p.active ? '' : 'out'}"><button class="btn sm ${p.active ? '' : 'sec'}" data-in="${p.id}" aria-pressed="${p.active}" style="min-width:64px">${p.active ? 'In' : 'Out'}</button><div class="pl-name${partner ? ' has-team' : ''}"><div class="pl-namefield${verified(p.id) ? ' verified' : ''}"><input class="nm" data-pname="${p.id}" value="${esc(p.name)}" aria-label="Name">${verified(p.id) ? VCHK : ''}${teamIcon}</div>${leftTag}${p.self ? '<span class="pill selfreg" data-selfreg="' + p.id + '">Self-registered</span>' : ''}${p.leaveAfter ? '<span class="pill warn" data-leaving="' + p.id + '">Leaving after this round</span>' : p.selfOut && !p.active ? '<span class="pill" data-leftphone="' + p.id + '">Left (phone)</span>' : ''}${claimTag}<button type="button" class="rt ratebtn${ratingOf(p, SINGLES()) == null ? ' nr' : ''}" data-rate="${p.id}" aria-label="${SINGLES() ? 'Singles' : 'Doubles'} rating ${fmtRating(ratingOf(p, SINGLES()))} for ${esc(p.name)}. Tap to change." title="${SINGLES() ? 'Singles' : 'Doubles'} rating. Tap to change.">${fmtRating(ratingOf(p, SINGLES()))}</button>${maxBtn(p)}${leaveBtn}</div><div class="pl-right"><div class="seg" role="group" aria-label="Gender">${['M', 'F', ''].map(g => `<button data-g="${g}" data-pid="${p.id}" aria-pressed="${p.g === g}">${g || '–'}</button>`).join('')}</div><span class="pl-stat small" title="games played / rounds sat"><span class="fair" style="${low ? 'background:var(--warn);color:#fff' : ''}">${s.gp}</span> games · ${s.sits} sat</span>${played.has(p.id) ? `<button class="btn bad sm" data-rm="${p.id}" disabled aria-disabled="true" title="Already played. Use Leave instead." aria-label="Remove ${esc(p.name)} (not available: already played)">✕</button>` : `<button class="btn bad sm" data-rm="${p.id}" aria-label="Remove ${esc(p.name)}">✕</button>`}</div></div>`;
  }
  h += `</div></div>`;
  const free = ps.filter(p => !teamOf(p.id));
  if (SINGLES()) h += `<div class="card" id="fixedteams"><h2 style="margin-top:0">Fixed teams</h2><p class="small muted">Fixed teams are for doubles. This session plays singles (one player per side), so there are no partners to fix. Change the game type on the Settings tab before the first round to use them.</p></div>`;
  else h += `<div class="card" id="teamscard"><h2 style="margin-top:0">Fixed teams</h2><p class="small muted">Partners who stay together all session. They sit out together when needed, or you can sub with Sub / swap.</p>${drawBar(free)}${S.teams.map(t => `<div class="row" style="padding:6px 0"><span class="grow"><b>${nm(t.p1)} &amp; ${nm(t.p2)}</b></span><button class="btn bad sm" data-unteam="${t.id}">Split</button></div>`).join('') || '<p class="muted">None yet.</p>'}
  <div class="row"><select id="tm1" aria-label="Team player 1"><option value="">Player 1</option>${free.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select><select id="tm2" aria-label="Team player 2"><option value="">Player 2</option>${free.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select><button class="btn sm" data-act="team">Make team</button></div></div>` + seedCard();
  const removed = S.players.filter(p => p.removed);
  if (removed.length) h += `<p class="small muted">Removed (kept for history): ${removed.map(p => esc(p.name)).join(', ')}</p>`;
  return h;
}
function adminCourts() {
  const set = new Set(S.courts);
  const nums = [...Array.from({ length: 15 }, (_, i) => i + 1), ...S.courts.filter(n => n > 15)];
  const uniq = [...new Set(nums)];
  return `<div class="card"><h2 style="margin-top:0">Courts in use</h2><p class="small muted">You can change courts mid-session: drop one, add one, or swap (for example 15 → 12). Finished rounds keep their original court numbers. If the current round is on a court you're retiring and has no scores yet, you'll be asked whether to reassign it. If some games already have scores, those courts stay as they are and the new list starts with the next unplayed round.</p><div class="cgrid">${uniq.map(n => `<button data-court="${n}" aria-pressed="${set.has(n)}" ${S.ended ? 'disabled' : ''}>${n}</button>`).join('')}</div>
  <div class="row" style="margin-top:12px"><input id="courtlist" data-keep="courtlist" placeholder="e.g. 6, 7, 12" value="${esc(S.courts.join(', '))}" aria-label="Court numbers" ${S.ended ? 'disabled' : ''}><button class="btn sm" data-act="setCourts" ${S.ended ? 'disabled' : ''}>Set courts</button></div>
  <p><b>Using:</b> ${S.courts.length ? S.courts.map(c => `<span class="pill">Court ${c}</span>`).join(' ') : '<span class="muted">none</span>'}</p></div>
  ${courtOrderCard()}`;
}
function courtOrderCard() {
  if (!S.courts.length) return '';
  const ord = window.PLEngine.orderedCourts(S);
  const f = fmtNow();
  return `<div class="card" id="courtorder"><h2 style="margin-top:0">Court order (top court first)</h2><p class="small muted">Used by the <b>Up &amp; down ladder</b>, <b>Discovery ladder</b> and <b>Match by record</b> formats: the top court is where winners climb to (ladder) or the best records play (by record). ${f === 'rotate' ? 'Your current format is Rotate, so this only matters if you switch.' : 'Changes apply from the next round that hasn’t started.'}</p>
  <ol class="corder">${ord.map((c, i) => `<li><span class="pill ${i === 0 ? 'gold' : ''}">${i === 0 ? '▲ ' : ''}Court ${c}</span><span class="corder-btns"><button class="btn sec sm" data-cup="${c}" ${i === 0 || S.ended ? 'disabled' : ''} aria-label="Move court ${c} up">↑</button><button class="btn sec sm" data-cdown="${c}" ${i === ord.length - 1 || S.ended ? 'disabled' : ''} aria-label="Move court ${c} down">↓</button></span></li>`).join('')}</ol>
  <div class="row"><button class="btn sec sm" data-corder="asc" ${S.ended ? 'disabled' : ''}>Lowest number on top</button><button class="btn sec sm" data-corder="desc" ${S.ended ? 'disabled' : ''}>Highest number on top</button></div></div>`;
}
function adminSettings() {
  const s = S.settings;
  const sel = (id, opts, v) => `<select id="${id}">${opts.map(([k, l]) => `<option value="${k}" ${String(v) === String(k) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const ck = (id, v, l) => `<label class="chk"><input type="checkbox" id="${id}" ${v ? 'checked' : ''}> ${l}</label>`;
  return `<div class="card"><h2 style="margin-top:0">Session</h2><div class="row"><input id="sname" data-keep="sname" value="${esc(S.name)}" aria-label="Session name" class="grow"><button class="btn sm" data-act="rename">Rename</button></div>
  <div class="row datebox" id="datebox" style="margin-top:10px"><label class="grow">Date <input type="date" id="sdate" data-keep="sdate" value="${esc(S.date || '')}"></label><label class="grow">Start time <input type="time" id="stime" data-keep="stime" step="900" value="${esc(S.time || '')}"></label></div>
  <div class="row"><button class="btn sm" data-act="setdate">Save date</button>${S.date ? '<button class="btn sec sm" data-act="cleardate">Clear date</button>' : ''}<span class="small muted grow">Optional. Shown on the session and on everyone's home list (Upcoming before it starts).</span></div></div>
  ${evSettingsCard()}
  <div class="card"><h2 style="margin-top:0">Ranking</h2><label>Rank by ${sel('rankBy', [['wins', 'Wins (win %, default)'], ['points', 'Total points scored'], ['diff', 'Point differential']], rankBy())}</label><div class="row" style="margin-top:8px"><b>Standings</b>${perGamePicker()}</div>${perGameHint()}<p class="small muted">Points follow the person across partners. Ranking drives the standings, bonus rounds, medal seeding and the ladder's first round. A change applies immediately, including after the session ends.</p>${rankBy() !== 'wins' ? `<p class="small" id="equalhint">${S.settings.winBy === 1 && !S.settings.timeCapMin ? 'Games are equal length (win by 1, no time cap): good for points.' : 'Points are fairest when every game is the same length.'} ${S.settings.winBy === 1 && !S.settings.timeCapMin ? '' : '<button class="btn sec sm" data-act="equalGames">Use equal-length games</button>'}</p>` : ''}</div>
  <div class="card" id="gametypecard"><h2 style="margin-top:0">Game type</h2>${gameTypeSeg('gtsettings')}<p class="small muted">${SINGLES() ? 'Singles: one player per side, one match per court. Odd players or more players than courts get byes, rotated fairly.' : 'Doubles: two players per side.'}</p></div>
  <div class="card"><h2 style="margin-top:0">Format</h2><label>Regular rounds ${sel('format', fmtOptions(SINGLES() ? 'singles' : 'doubles'), fmtNow())}</label><p class="small muted">You can change this mid-session; it only affects rounds that haven’t started. Court order for the ladder is on the Courts tab.</p>${seedSkillHTML('seedsettings')}</div>${ladderOptsCards()}
  <div class="card"><h2 style="margin-top:0">Games</h2><div class="row"><label>Game to ${sel('gameTo', [[11, '11'], [15, '15'], [21, '21'], [7, '7'], [9, '9']], s.gameTo)}</label><label>Win by ${sel('winBy', [[2, '2'], [1, '1']], s.winBy)}</label><label>Time cap ${sel('timeCapMin', [[0, 'none'], [10, '10 min'], [12, '12 min'], [15, '15 min'], [18, '18 min'], [20, '20 min'], [25, '25 min']], s.timeCapMin)}</label></div>
  <div class="row" style="margin-top:8px"><label>Match length ${sel('bestOf', [[1, 'Single game'], [3, 'Best of 3'], [5, 'Best of 5']], s.bestOf || 1)}</label><label>Medal / finale games ${sel('bestOfMedal', [[1, 'Single game'], [3, 'Best of 3'], [5, 'Best of 5']], s.bestOfMedal || 1)}</label></div><p class="small muted">A series ends when one side wins 2 games (best of 3) or 3 games (best of 5). Standings count match wins; every game's points count toward points and point differential. Changing this only affects rounds that haven’t started; you can also set the length per court on the Board.</p>
  ${ck('autoAdvance', s.autoAdvance, 'Auto-start the next round when every court has reported')}
  ${ck('allowPlayerScores', s.allowPlayerScores, 'Players can enter their own scores (final right away; you can edit or clear any score)')}
  <div ${SINGLES() ? 'hidden' : ''}>${ck('preferMixed', s.preferMixed, 'Prefer mixed pairs (one M + one F) when possible')}</div>
  ${ck('medalCounts', s.medalCounts, 'Count medal games in standings')}
  <label ${SINGLES() ? 'hidden' : ''}>Leftover players when a court can't fill: ${sel('smallCourt', [['auto', '2 → singles, 3 → cut-throat'], ['singles', '2 → singles only'], ['off', 'They sit out']], s.smallCourt)}</label>
  ${SINGLES() ? '<p class="small muted" id="doublesonly">Mixed pairs, the leftover-court option and fixed teams are doubles-only, so they’re hidden while this session plays singles.</p>' : ''}
  <div class="row" style="margin-top:10px"><button class="btn" data-act="saveSettings">Save settings</button></div></div>`;
}
// ---------- PP-64: organizer links are hidden by default ----------
// The organizer link (session or league Share tab) is not in the page until the organizer taps "Show organizer link".
// While hidden, the link lives only in this closure (never in an attribute or in the page text); Copy still works from there.
// A revealed link hides again by itself after 60 seconds, with "Hide now", when the organizer leaves the Share tab or the
// page, when the page is hidden (switching apps or browser tabs), and when the page is restored from the back/forward cache.
// The red warning box is separate and always shown.
const ORGLINK_MS = 60000;
const ORGLINK_HIDDEN = '<div class="orgmask" id="orgmask" aria-hidden="true"><span aria-hidden="true">••••••••••••</span><span class="orgmasktxt">Organizer link hidden</span></div>'
      + '<div class="row orgacts"><button type="button" class="btn" id="orgshow">Show organizer link</button><button type="button" class="btn sec" id="orgcopy">Copy</button></div>';
const ORGLINK = { key: null, url: '', label: '', until: 0, timer: null, tick: null, redraw: null };
function orgLinkMs() { // test hook only: a shorter auto-hide (0.3 s to 10 min) from localStorage
  try { const v = +localStorage.getItem('pz-orglink-ms'); if (v >= 300 && v <= 600000) return v; } catch (e) { }
  return ORGLINK_MS;
}
function orgLinkShown(key) { return !!key && ORGLINK.key === key && Date.now() < ORGLINK.until; }
function orgLinkStop() { clearTimeout(ORGLINK.timer); clearInterval(ORGLINK.tick); ORGLINK.timer = ORGLINK.tick = null; }
function orgLinkHide(redraw) {
  const was = ORGLINK.key; orgLinkStop();
  ORGLINK.key = null; ORGLINK.url = ''; ORGLINK.until = 0;
  // Take the link out of the page right away, even if the redraw below is postponed (for example while a field has focus).
  const box = $('#orglink'); if (box && box.dataset.shown === '1') { box.dataset.shown = '0'; box.innerHTML = ORGLINK_HIDDEN; if (ORGLINK.shown) orgLinkBind(ORGLINK.shown.key, ORGLINK.shown.url, ORGLINK.shown.label, ORGLINK.shown.cp); }
  if (was && redraw !== false && ORGLINK.redraw) { try { ORGLINK.redraw(); } catch (e) { } }
}
function orgLinkLeft(key) { if (ORGLINK.key && ORGLINK.key !== key) orgLinkHide(false); }
function orgLinkSecs() { return Math.max(0, Math.ceil((ORGLINK.until - Date.now()) / 1000)); }
function orgLinkHTML(key, url, label, redraw) {
  ORGLINK.redraw = redraw;
  if (ORGLINK.key === key && !orgLinkShown(key)) { orgLinkStop(); ORGLINK.key = null; ORGLINK.url = ''; ORGLINK.until = 0; }
  const on = orgLinkShown(key);
  if (on) { ORGLINK.url = url; ORGLINK.label = label; }
  const body = on
    ? '<div class="copyrow"><input readonly value="' + esc(url) + '" aria-label="' + esc(label) + '" id="orglinkval"><button type="button" class="btn sm" id="orgcopy">Copy</button></div>'
      + '<div class="row orgacts"><span class="small muted orgcount" id="orgcount" role="timer">Hides in ' + orgLinkSecs() + 's</span><button type="button" class="btn sec" id="orghide">Hide now</button></div>'
    : ORGLINK_HIDDEN;
  return '<div class="orglink" id="orglink" data-shown="' + (on ? '1' : '0') + '">' + body + '</div>';
}
function orgLinkBind(key, url, label, cp) {
  cp = cp || ((u) => copy(u, true));
  const box = $('#orglink'); if (!box) return;
  ORGLINK.shown = { key, url, label, cp };
  const cpb = $('#orgcopy'); if (cpb) cpb.onclick = () => cp(url);
  const sh = $('#orgshow'); if (sh) sh.onclick = () => {
    orgLinkStop(); ORGLINK.key = key; ORGLINK.url = url; ORGLINK.label = label; ORGLINK.until = Date.now() + orgLinkMs();
    ORGLINK.timer = setTimeout(() => orgLinkHide(true), Math.max(0, ORGLINK.until - Date.now()));
    ORGLINK.tick = setInterval(() => { const c = $('#orgcount'); if (!orgLinkShown(key)) { orgLinkHide(true); return; } if (c) c.textContent = 'Hides in ' + orgLinkSecs() + 's'; }, 500);
    if (ORGLINK.redraw) ORGLINK.redraw();
    const hn = $('#orghide'); if (hn) { try { hn.focus({ preventScroll: true }); } catch (e) { hn.focus(); } }
  };
  const hd = $('#orghide'); if (hd) hd.onclick = () => { orgLinkHide(true); const s = $('#orgshow'); if (s) { try { s.focus({ preventScroll: true }); } catch (e) { s.focus(); } } };
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') orgLinkHide(true); });
window.addEventListener('pagehide', () => orgLinkHide(true));
window.addEventListener('pageshow', e => { if (e.persisted) orgLinkHide(true); });

function adminShare() {
  if (LOCAL) return `<div class="card"><h2 style="margin-top:0">Offline mode</h2><p>This copy runs only on this device, so players can't open it on their phones or enter their own scores. You enter scores here. Show the <b>TV</b> view on a screen, the <b>Spectator</b> view for a read-only phone or tablet, or the <b>Player</b> view on this device.</p><div class="row"><a class="btn" href="#/tv">TV view</a><a class="btn sec" href="#/watch">Spectator view</a><a class="btn sec" href="#/player">Player view</a><a class="btn sec" href="#/admin">Organizer</a></div><p class="small muted">Tip: open TV or Spectator view in a second browser tab or on a tablet; it updates as you score.</p></div>`;
  const pl = playerLink(), sp = spectatorLink(), tv = abs(sl(S.id, 'tv')), ad = abs(sl(S.id, 'admin', KEY));
  const row = (l, u, org, note) => `<div style="margin:8px 0"><b>${l}</b>${note ? ` <span class="small muted">${note}</span>` : ''}<div class="copyrow"><input readonly value="${esc(u)}" aria-label="${l}"><button class="btn sm" data-copy="${esc(u)}"${org ? ' data-orgcopy="1"' : ''}>Copy</button></div></div>`;
  const shareBox = (kind, title, note, u, shareId, shareLabel) => {
    const body = u
      ? `<div class="shareqr">${qrImg(u, 0)}</div><div class="copyrow"><input readonly value="${esc(u)}" aria-label="${title}"><button class="btn sm" data-copy="${esc(u)}">Copy</button></div><button type="button" class="btn${kind === 'spectators' ? ' sec' : ''}" id="${shareId}">${shareLabel}</button>`
      : `<p class="small muted" style="margin:12px 0 0">Preparing the player link…</p>`;
    return `<div class="sharebox ${kind}"${u ? '' : ' id="plpending"'}><h3 class="sharebox-h">${title}</h3>${note ? `<p class="sharebox-note">${esc(note)}</p>` : ''}${body}</div>`;
  };
  return `<div class="card"><h2 style="margin-top:0">Player and spectator links</h2><p>Text the <b>player</b> link to people who will enter scores, or the <b>spectator</b> link to people who just want to follow along. They can also scan the matching QR.</p>
  <div class="shareqrs sharegrid">${shareBox('players', 'Players', 'For players in this session', pl, 'sharebtn', 'Share player link…')}${shareBox('spectators', 'Spectators', 'For anyone following along', sp, 'sharespectator', 'Share spectator link…')}</div>
  <div class="row"><a class="btn sec" href="${esc(tv)}" target="_blank" rel="noopener">Open TV mode</a></div>
  <p class="small muted">Each player picks their name once on their phone; only that phone can then enter their scores. If the player link got out to the wrong people, make a new one: the old link and QR stop working, and players who already picked a name keep it once they open the new link.</p><div class="row"><button class="btn sec sm" id="regenpc">New player link…</button></div></div>
  <div class="card">${row('TV / big screen', tv)}</div>
  <div class="card"><h2 style="margin-top:0">Organizer link — keep private</h2><div class="orgwarn" id="orgwarn" role="alert"><b>⚠ Anyone with this link can change or delete this entire session.</b><br>Only share it with people you trust. To invite players, send the player link above instead.</div><p class="small muted">Bookmark this link so you can manage the session later.</p>${orgLinkHTML('s:' + S.id, ad, 'Organizer', () => { if (S && route && route.view === 'admin' && tab === 'share') render(); })}</div>`;
}
function adminData() {
  const endBit = S.ended
    ? `<div class="card"><h2 style="margin-top:0">Session ended</h2><p class="small muted">Standings are from the completed rounds. You can still change how they're ranked. Export still works. Reopen to add rounds or change the roster.</p><button class="btn sec" data-act="reopen">Reopen session</button></div>`
    : (S.rounds.some(r => r.matches.some(m => m.status === 'final')) ? `<div class="card"><h2 style="margin-top:0">End session</h2><p class="small muted">Drops unplayed rounds (including a generated next round with no scores). Standings use the completed rounds; you can still change how players are ranked. You can reopen later.</p><button class="btn" data-act="endSession">End session</button></div>` : '');
  return endBit + `<div class="card"><h2 style="margin-top:0">Export & print</h2><div class="row">${LOCAL || REMOTE ? '<button class="btn" data-act="csvLocal">⬇ CSV of all results</button>' : `<a class="btn" href="/api/s/${S.id}/export.csv">⬇ CSV of all results</a>`}<label class="btn sec" for="csvfile">⬆ Import CSV</label><input id="csvfile" class="file-sr" type="file" accept=".csv,text/csv,text/plain" aria-label="Import CSV"><a class="btn sec" href="${vlink('print')}" ${LOCAL ? '' : 'target="_blank" rel="noopener"'}>🖨 Printable schedule</a></div><p class="small muted">Import creates a <b>new</b> session from a CSV exported here (current or earlier exports) and leaves this one as is.</p></div>
  <div class="card"><h2 style="margin-top:0">Undo</h2><p class="small muted">Rolls back the last change (including a score a player just entered).</p><button class="btn sec" data-act="undo">↶ Undo last change</button></div>
  <div class="card"><h2 style="margin-top:0">Recent activity</h2>${(S.log || []).slice(-15).reverse().map(l => `<div class="small">${new Date(l.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} — ${esc(l.msg)}</div>`).join('') || '<p class="muted">Nothing yet.</p>'}</div>
  <div class="card"><h2 style="margin-top:0">New session</h2><p class="small muted">For another day: copies players (all checked out), fixed teams, courts and settings. No games.</p><div class="row"><input id="newname" data-keep="newname" placeholder="Session name" aria-label="New session name"><button class="btn sec" data-act="newCopy">Create</button></div></div>
  <div class="card"><h2 style="margin-top:0">Danger zone</h2><div class="row"><button class="btn warn" data-act="reset">Reset games (keep players)</button><button class="btn bad" data-act="delete">Delete session from database</button></div></div>`;
}

// Draw teams: a blind draw of everyone checked in who has no partner yet. The preview saves nothing; Confirm saves every team at once.
function drawBar(free) {
  const n = free.length, off = S.ended || n < 2;
  const why = S.ended ? 'This session has ended.' : n < 2 ? (n ? 'Only one player has no partner yet.' : 'Everyone checked in has a partner.') : n + ' checked-in players have no partner yet. Pairs them at random and leaves existing teams alone.';
  return `<div class="row" id="drawbar"><button class="btn" data-act="drawTeams" ${off ? 'disabled aria-disabled="true"' : ''}>🎲 Draw teams</button><span class="small muted grow">${esc(why)}</span></div>`;
}
function openDrawTeams() {
  const E = window.PLEngine; if (!E || !E.drawTeams) return;
  const free = S.players.filter(p => p.active && !p.removed && !S.teams.some(t => t.p1 === p.id || t.p2 === p.id));
  if (S.ended || free.length < 2) return toast(S.ended ? 'This session has ended. Reopen it to make changes.' : 'Fewer than 2 players are without a partner.');
  const hasM = free.some(p => p.g === 'M'), hasF = free.some(p => p.g === 'F');
  let mixed = hasM && hasF, res = null, busy = false;
  const close = () => { const m = $('#modal'); m.hidden = true; m.innerHTML = ''; };
  const tag = id => { const g = P(id).g; return `<span class="pill">${g || '–'}</span>`; };
  const modal = $('#modal'); modal.hidden = false;
  const draw = () => { res = E.drawTeams(S, { mixed }); paint(); };
  const paint = () => {
    const n = res.pairs.length;
    modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Draw teams"><h2 style="margin-top:0">Draw teams</h2>
      <p class="small muted">A blind draw of the ${res.pool.length} checked-in players who have no partner. Teams already set stay as they are. Nothing is saved until you confirm.</p>
      <label class="chk"><input type="checkbox" id="dtmixed" ${mixed ? 'checked' : ''}> Keep it mixed</label>
      <p class="small muted" id="dtmixhint">${mixed ? 'Makes as many M + F teams as possible and pairs the rest together. Players with no gender set fill in where they fit. Set genders on the Players tab.' : (hasM && hasF ? 'Off: a fully random draw, so two men or two women can end up together.' : 'Off: add M and F genders on the Players tab to keep teams mixed.')}</p>
      <ol class="dtlist" id="dtlist" style="padding-left:22px;margin:10px 0">${res.pairs.map(pr => `<li style="padding:5px 0"><b>${nm(pr[0])}</b> ${tag(pr[0])} &amp; <b>${nm(pr[1])}</b> ${tag(pr[1])}</li>`).join('')}</ol>
      ${res.sitting ? `<p class="warnbox small" id="dtsit"><b>${nm(res.sitting)}</b> stays without a partner (odd number of players). Press Draw teams again when someone else arrives.</p>` : ''}
      <p class="small muted" id="dtsum">${n} team${n === 1 ? '' : 's'}${mixed || (hasM && hasF) ? ', ' + res.mixedCount + ' mixed (M + F)' : ''}.</p>
      <div id="dterr" class="warnbox" hidden></div>
      <div class="row" style="margin-top:12px"><button class="btn grow" id="dtok" ${n ? '' : 'disabled'}>Confirm</button><button class="btn sec" id="dtredraw">🔀 Redraw</button><button class="btn sec" id="dtcancel">Cancel</button></div></div>`;
    $('#dtmixed').onchange = e => { mixed = e.target.checked; draw(); };
    $('#dtredraw').onclick = draw; $('#dtcancel').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
    $('#dtok').onclick = async () => {
      if (busy) return; busy = true; $('#dtok').disabled = true;
      try { await act({ type: 'setTeams', pairs: res.pairs }, true); close(); toast(n + ' team' + (n === 1 ? '' : 's') + ' saved. Undo is on the Data tab.', 4000); }
      catch (e) { busy = false; const b = $('#dterr'); if (b) { b.hidden = false; b.textContent = e.message; $('#dtok').disabled = false; } }
    };
    $('#dtok').focus();
  };
  draw();
}
async function applyCourts(courts) {
  if (S.ended) { toast('This session has ended. Reopen it to make changes.'); return; }
  const plan = window.PLEngine.courtChangePlan(S, courts);
  if (!plan.courts.length && (cur() || (S.rounds || []).some(r => r.status !== 'upcoming'))) return toast('Keep at least one court while a session is in progress.');
  const close = () => { const modal = $('#modal'); modal.hidden = true; modal.innerHTML = ''; };
  if (plan.retiredInCurrent.length && !plan.currentHasScores) {
    const remapTxt = plan.canRemap && plan.remap ? Object.keys(plan.remap).map(k => 'court ' + k + ' → ' + plan.remap[k]).join(', ') : '';
    const modal = $('#modal'); modal.hidden = false;
    modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Change courts"><h2 style="margin-top:0">Change courts?</h2>
      <p>The current round is using <b>${plan.retiredInCurrent.map(n => 'court ' + n).join(', ')}</b>, and it has no scores yet.</p>
      <p class="small muted">Finished rounds keep their original court numbers either way.</p>
      <div class="row" style="margin-top:12px"><button class="btn grow" id="creassign">Reassign this round${remapTxt ? ' (' + esc(remapTxt) + ')' : ''}</button></div>
      <div class="row" style="margin-top:8px"><button class="btn sec grow" id="ckeep">Keep this round; use new courts next</button></div>
      <div class="row" style="margin-top:8px"><button class="btn sec" id="ccancel">Cancel</button></div></div>`;
    $('#ccancel').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
    $('#creassign').onclick = async () => { try { await act({ type: 'setCourts', courts: plan.courts, reassignCurrent: true }); } finally { close(); } };
    $('#ckeep').onclick = async () => { try { await act({ type: 'setCourts', courts: plan.courts, reassignCurrent: false }); } finally { close(); } };
    return;
  }
  if (plan.retiredInCurrent.length && plan.currentHasScores) {
    if (!confirm('Court ' + plan.retiredInCurrent.join(', ') + ' already has a game in this round with scores entered. Those games will stay as they are. The new courts will be used from the next unplayed round.')) return;
  }
  await act({ type: 'setCourts', courts: plan.courts, reassignCurrent: false });
}

function openLeave(pid) {
  if (S.ended) { toast('This session has ended. Reopen it to make changes.'); return; }
  const p = P(pid); if (!p || p.name === '?') return;
  const rounds = (S.rounds || []).filter(r => r.status !== 'upcoming');
  const curR = cur();
  const def = curR ? curR.n : (rounds.length ? rounds[rounds.length - 1].n : 1);
  const opts = [];
  const maxN = Math.max(def, ...rounds.map(r => r.n), 1);
  for (let n = 1; n <= maxN + 1; n++) {
    const r = (S.rounds || []).find(x => x.n === n && x.status !== 'upcoming');
    const label = r ? ('Round ' + n + (r.status === 'playing' ? ' (current)' : r.status === 'done' ? ' (played)' : '')) : ('Round ' + n + (n === def ? ' (current)' : ''));
    opts.push(`<option value="${n}" ${n === def ? 'selected' : ''}>${label}</option>`);
  }
  const modal = $('#modal'); modal.hidden = false;
  modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Player leaving"><h2 style="margin-top:0">${esc(p.name)} is leaving early</h2>
    <p class="small muted">This is a mid-session roster change, not a one-game fill-in. For a one-game sub, use <b>Sub / swap</b> on the Board.</p>
    <label class="grow">First round they miss
      <select id="leavefrom" aria-label="First round they miss">${opts.join('')}</select>
    </label>
    <div class="card" style="margin:12px 0">
      <label class="chk"><input type="radio" name="leavemode" id="leavenone" value="none" checked> No replacement — they sit out from that round on, and later unplayed rounds are rebuilt for everyone still here.</label>
      <label class="chk"><input type="radio" name="leavemode" id="leaverep" value="rep"> Replace with a new player, who takes ${esc(p.name)}'s remaining assignments from that round on. ${esc(p.name)} keeps earlier results. Both names stay in the standings.</label>
      <div id="repfields" hidden style="margin-top:8px">
        <div class="row"><input id="repname" placeholder="Replacement name" aria-label="Replacement name" class="grow">
        <div class="seg" role="group" aria-label="Replacement gender"><button type="button" data-repg="M">M</button><button type="button" data-repg="F">F</button><button type="button" data-repg="" aria-pressed="true">–</button></div></div>
      </div>
    </div>
    <div id="leaveerr" class="warnbox" hidden></div>
    <div class="row" style="margin-top:12px"><button class="btn grow" id="leaveok">Confirm</button><button class="btn sec" id="leavecancel">Cancel</button></div></div>`;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; };
  let repG = '';
  const sync = () => { $('#repfields').hidden = !$('#leaverep').checked; };
  $('#leavenone').onchange = sync; $('#leaverep').onchange = sync;
  modal.querySelectorAll('[data-repg]').forEach(b => b.onclick = () => { repG = b.dataset.repg; modal.querySelectorAll('[data-repg]').forEach(x => x.setAttribute('aria-pressed', x === b ? 'true' : 'false')); });
  $('#leavecancel').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
  $('#leaveok').onclick = async () => {
    const fromRound = +$('#leavefrom').value;
    const a = { type: 'leavePlayer', pid, fromRound };
    if ($('#leaverep').checked) {
      const name = ($('#repname').value || '').trim();
      if (!name) { const box = $('#leaveerr'); box.hidden = false; box.textContent = 'Type a name for the replacement, or choose “No replacement”.'; return; }
      a.replacement = { name, g: repG };
    }
    if (!confirm($('#leaverep').checked
      ? `${p.name} will leave starting in round ${fromRound}. ${($('#repname').value || '').trim()} will take their remaining assignments. This can be undone from the Data tab.`
      : `${p.name} will leave starting in round ${fromRound} with no replacement. Later unplayed rounds will be rebuilt. This can be undone from the Data tab.`)) return;
    const btn = $('#leaveok'); btn.disabled = true;
    try { await act(a); close(); toast('Roster updated'); }
    catch (e) { btn.disabled = false; const box = $('#leaveerr'); box.hidden = false; box.textContent = e.message; }
  };
}

function bindAdmin() {
  app.querySelectorAll('[data-gametype]').forEach(b => b.onclick = async () => {
    const gt = b.dataset.gametype; if (gt === (SINGLES() ? 'singles' : 'doubles') || STARTED()) return;
    if (gt === 'singles' && S.teams.length && !confirm('Singles has no fixed teams. Your fixed teams are kept but not used while the session plays singles. Continue?')) return;
    try { await act({ type: 'settings', settings: { gameType: gt } }); } catch (e) { }
  });
  app.querySelectorAll('[data-act]').forEach(b => b.onclick = () => adminAct(b.dataset.act, b));
  app.querySelectorAll('[data-gotab]').forEach(b => b.onclick = () => { tab = b.dataset.gotab; LS.set('pz-tab', tab); render(); window.scrollTo(0, 0); });
  app.querySelectorAll('[data-attchg]').forEach(b => b.onclick = () => openAttChange(b.dataset.attchg));
  app.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => act({ type: 'setNextMode', mode: b.dataset.mode }));
  const chOn = $('#champon'); if (chOn) chOn.onchange = () => act({ type: 'settings', settings: { champOn: chOn.checked } });
  const chW = $('#champwins'); if (chW) chW.onchange = () => act({ type: 'settings', settings: { champWins: +chW.value } });
  app.querySelectorAll('[data-seedskill]').forEach(b => b.onchange = () => act({ type: 'settings', settings: { seedBySkill: b.checked } }));
  const bSit = $('#bottomsit'); if (bSit) bSit.onchange = () => act({ type: 'settings', settings: { bottomSit: bSit.checked } });
  app.querySelectorAll('[data-fmt]').forEach(b => b.onclick = () => act({ type: 'settings', settings: { format: b.dataset.fmt }, pickNext: true }));
  app.querySelectorAll('[data-mbo]').forEach(sel => sel.onchange = () => act({ type: 'setMatchBestOf', matchId: sel.dataset.mbo, bestOf: +sel.value }));
  const bos = $('#bestofsel'); if (bos) bos.onchange = () => act({ type: 'settings', settings: { bestOf: +bos.value } });
  const setRank = el => { if (el) el.onchange = () => act({ type: 'settings', settings: { rankBy: el.value } }); };
  setRank($('#rankbysel')); setRank($('#rankBy'));
  app.querySelectorAll('[data-pg]').forEach(b => b.onclick = () => act({ type: 'settings', settings: { perGame: b.dataset.pg === 'true' } }));
  const mc = $('#medalCounts'); if (mc) mc.onchange = () => act({ type: 'settings', settings: { medalCounts: mc.checked } });
  const setOrder = ord => act({ type: 'settings', settings: { courtOrder: ord } });
  app.querySelectorAll('[data-cup],[data-cdown]').forEach(b => b.onclick = () => { const ord = window.PLEngine.orderedCourts(S); const c = +(b.dataset.cup || b.dataset.cdown), i = ord.indexOf(c), j = b.dataset.cup ? i - 1 : i + 1; if (i < 0 || j < 0 || j >= ord.length) return; [ord[i], ord[j]] = [ord[j], ord[i]]; setOrder(ord); });
  app.querySelectorAll('[data-corder]').forEach(b => b.onclick = () => setOrder(S.courts.slice().sort((x, y) => b.dataset.corder === 'asc' ? x - y : y - x)));
  app.querySelectorAll('[data-in]').forEach(b => b.onclick = () => act({ type: 'updatePlayer', pid: b.dataset.in, active: b.getAttribute('aria-pressed') !== 'true' }, true));
  app.querySelectorAll('[data-g]').forEach(b => b.onclick = () => act({ type: 'updatePlayer', pid: b.dataset.pid, g: b.dataset.g }, true));
  app.querySelectorAll('[data-pname]').forEach(i => i.onchange = () => act({ type: 'updatePlayer', pid: i.dataset.pname, name: i.value }, true));
  app.querySelectorAll('[data-rm]:not([disabled])').forEach(b => b.onclick = async () => {
    const pid = b.dataset.rm; if (!confirm(`Remove ${P(pid).name}? If they already played and are leaving early, use Leave instead.`)) return;
    const wasClaimed = REMOTE && (S.claimed || []).includes(pid);
    try { await act({ type: 'removePlayer', pid }); } catch (e) { return; }
    if (wasClaimed) { try { await window.PLRemote.rpc('pl_release_claim', { p_id: S.id, p_key: KEY, p_player_id: pid }); } catch (e) { } load(); }
  });
  app.querySelectorAll('[data-selfcheck]').forEach(b => b.onclick = () => act({ type: 'settings', settings: { selfCheck: b.dataset.selfcheck === 'true' } }));
  app.querySelectorAll('[data-regopen]').forEach(b => b.onclick = () => act({ type: 'settings', settings: { regOpen: b.dataset.regopen === 'true' } }));
  app.querySelectorAll('[data-leave]').forEach(b => b.onclick = () => openLeave(b.dataset.leave));
  app.querySelectorAll('[data-teaminfo]').forEach(b => b.onclick = () => toast(b.getAttribute('aria-label') || 'Fixed team'));
  app.querySelectorAll('[data-unteam]').forEach(b => b.onclick = () => act({ type: 'unsetTeam', teamId: b.dataset.unteam }));
  app.querySelectorAll('[data-court]').forEach(b => b.onclick = () => { if (S.ended) return; const n = +b.dataset.court; const c = new Set(S.courts); c.has(n) ? c.delete(n) : c.add(n); applyCourts([...c]); });
  app.querySelectorAll('[data-copy]').forEach(b => b.onclick = () => copy(b.dataset.copy, !!b.dataset.orgcopy));
  if (tab === 'share' && !LOCAL && KEY) orgLinkBind('s:' + S.id, abs(sl(S.id, 'admin', KEY)), 'Organizer');
  app.querySelectorAll('[data-swap]').forEach(b => b.onclick = () => { const id = b.dataset.swap; act({ type: 'swap', roundId: id, a: $(`[data-swapa="${id}"]`).value, b: $(`[data-swapb="${id}"]`).value }); });
  const sb = $('#sharebtn'); if (sb) sb.onclick = sharePlayer;
  const ss = $('#sharespectator'); if (ss) ss.onclick = shareSpectator;
  app.querySelectorAll('[data-rate]').forEach(b => b.onclick = () => openRating(b.dataset.rate));
  app.querySelectorAll('[data-maxg]').forEach(b => b.onclick = () => openMaxGames(b.dataset.maxg));
  app.querySelectorAll('[data-release]').forEach(b => b.onclick = () => releaseClaim(b.dataset.release));
  const rg = $('#regenpc'); if (rg) rg.onclick = () => { if (confirm('Make a new player link? The current player link and QR stop working right away. Players who already picked their name keep it once they open the new link.')) ensurePlayerCode(true); };
  const fi = $('#csvfile'); if (fi) fi.onchange = () => { if (fi.files && fi.files[0]) importCsvFile(fi.files[0]).finally(() => { fi.value = ''; }); };
}
async function adminAct(k) {
  try {
    switch (k) {
      case 'drawTeams': openDrawTeams(); break;
      case 'seedSave': await act({ type: 'setTopSeed', p1: $('#seed1').value, p2: $('#seed2').value }); break;
      case 'seedClear': await act({ type: 'setTopSeed', clear: true }); break;
      case 'start': await act({ type: 'start' }); break;
      case 'advance': await act({ type: 'advance' }); window.scrollTo(0, 0); break;
      case 'advanceForce': if (confirm('Some games have no score. Mark them skipped and start the next round?')) { await act({ type: 'advance', force: true }); window.scrollTo(0, 0); } break;
      case 'startTimer': await act({ type: 'startTimer' }); break;
      case 'regen': await act({ type: 'regenUpcoming' }); break;
      case 'medal': await act({ type: 'medal', format: $('#medfmt').value }); toast('Medal round is up next. Press Next round when ready.'); break;
      case 'cancelMedal': await act({ type: 'cancelMedal' }); break;
      case 'bulkAdd': {
        const lines = $('#bulk').value.split(/\n|;/).map(l => l.trim()).filter(Boolean);
        const players = lines.map(l => { const m = l.match(/^(.*?)[,\s]+\(?\s*(m|f|male|female|man|woman|w)\s*\)?$/i); if (m && m[1].trim()) { const g = m[2].toLowerCase(); return { name: m[1].trim(), g: g[0] === 'f' || g === 'w' || g === 'woman' ? 'F' : 'M' }; } return { name: l.replace(/,$/, '') }; });
        if (!players.length) return toast('Type at least one name.');
        await act({ type: 'addPlayers', players }); $('#bulk').value = ''; break;
      }
      case 'allIn': case 'allOut': for (const p of S.players.filter(p => !p.removed && p.active !== (k === 'allIn'))) await act({ type: 'updatePlayer', pid: p.id, active: k === 'allIn' }, true); toast('Done'); break;
      case 'team': await act({ type: 'setTeam', p1: $('#tm1').value, p2: $('#tm2').value }); break;
      case 'setCourts': await applyCourts($('#courtlist').value.split(/[^0-9]+/).filter(Boolean)); break;
      case 'equalGames': await act({ type: 'settings', settings: { winBy: 1, timeCapMin: 0 } }); toast('Games are now win by 1 with no time cap'); break;
      case 'rename': await act({ type: 'rename', name: $('#sname').value }); break;
      case 'setdate': { const d = $('#sdate').value; if (!d) { toast('Pick a date first.'); break; } await act({ type: 'setDate', date: d, time: $('#stime').value || null }); break; }
      case 'cleardate': await act({ type: 'setDate', date: null }); break;
      case 'saveEvent': {
        const mn = $('#evmin').value.trim(), mx = $('#evmax').value.trim();
        const bad = v => v !== '' && EN().normCount(v) === undefined;
        if (bad(mn) || bad(mx)) { toast('Player counts must be whole numbers from 2 to 120, or blank.', 4500); break; }
        if (mn && mx && +mn > +mx) { toast('The minimum can’t be more than the maximum.', 4500); break; }
        await act({ type: 'setEvent', loc: $('#evloc').value, min: mn || null, max: mx || null }); break;
      }
      case 'cancelsess': if (confirm('Cancel this session? Everyone with the link sees a red Cancelled banner. The site never sends messages, so let your group know yourself. You can undo this.')) { await act({ type: 'cancelSession', on: true }); toast('Session cancelled', 3000); } break;
      case 'uncancel': await act({ type: 'cancelSession', on: false }); toast('The session is back on', 3000); break;
      case 'saveSettings': await act({ type: 'settings', settings: { gameTo: +$('#gameTo').value, winBy: +$('#winBy').value, timeCapMin: +$('#timeCapMin').value, autoAdvance: $('#autoAdvance').checked, allowPlayerScores: $('#allowPlayerScores').checked, preferMixed: $('#preferMixed').checked, medalCounts: $('#medalCounts').checked, smallCourt: $('#smallCourt').value, format: $('#format').value, rankBy: $('#rankBy').value, bestOf: +$('#bestOf').value, bestOfMedal: +$('#bestOfMedal').value } }); break;
      case 'endSession': if (confirm('End this session? Unplayed rounds (including any with no scores) will be removed. Standings will use the completed rounds. You can still change how players are ranked, or reopen later.')) { await act({ type: 'endSession' }); tab = 'board'; LS.set('pz-tab', tab); window.scrollTo(0, 0); } break;
      case 'reopen': await act({ type: 'reopen' }); toast('Session reopened'); break;
      case 'csvLocal': { const b = new Blob([REMOTE ? window.PLEngine.csv(S) : window.PLLocal.csv()], { type: 'text/csv' }); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'pickleball-zero-results.csv'; document.body.appendChild(a); a.click(); a.remove(); break; }
      case 'undo': undoing = true; try { await act({ type: 'undo' }); } finally { undoing = false; } toast('Undone'); await releaseOrphanClaims(); break;
      case 'reset': { const t = prompt('This clears every round and score but keeps players and courts. Type RESET to confirm.'); if (t === 'RESET') await act({ type: 'reset', confirm: 'RESET' }); break; }
      case 'delete': openDeleteDialog({ id: S.id, key: KEY, name: S.name, state: S }); break;
      case 'newCopy': { const j = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ name: $('#newname').value || 'Pickleball Zero', copyFrom: S.id, copyKey: KEY }) }); if (LOCAL) { location.hash = '#/admin'; location.reload(); break; } rememberSession(j.id, j.key, $('#newname').value || 'Pickleball Zero'); go(sl(j.id, 'admin', j.key)); break; }
    }
  } catch (e) { }
}
async function importCsvFile(file) {
  if (!file) return;
  let text = '';
  try { text = await file.text(); } catch (e) { toast('Could not read that file.'); return; }
  let result;
  try { result = window.PLEngine.importCsv(text, { name: file.name || '' }); }
  catch (e) { toast((e && e.message) || 'Could not import that CSV.', 5500); return; }
  const session = result && result.session, notes = (result && result.notes) || [];
  if (!session || (!(session.players && session.players.length) && !(session.rounds && session.rounds.length))) {
    toast('That file does not look like a results CSV from this app.'); return;
  }
  const name = (session.name || 'Imported session').slice(0, 40);
  try {
    const j = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ name, importState: session }) });
    rememberSession(j.id, j.key, name);
    try { sessionStorage.setItem('pz-import-notes', JSON.stringify(notes)); } catch (e) { }
    if (LOCAL) { location.hash = '#/admin'; location.reload(); }
    else go(sl(j.id, 'admin', j.key));
  } catch (e) { toast((e && e.message) || 'Could not save the imported session.', 5500); }
}
function showImportNotes(notes) {
  if (!notes || !notes.length) return;
  const modal = $('#modal'); modal.hidden = false;
  modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Import complete"><h2 style="margin-top:0">CSV imported</h2>
    <ul style="padding-left:1.2em">${notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>
    <div class="row" style="margin-top:12px"><button class="btn grow" id="impok">OK</button></div></div>`;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; };
  $('#impok').onclick = close; modal.onclick = e => { if (e.target === modal) close(); };
}
function downloadCsv(state, name) {
  const text = window.PLEngine.csv(state);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  a.download = 'pickleball-zero-results.csv';
  document.body.appendChild(a); a.click(); a.remove();
}
function openDeleteDialog(sess) {
  if (!sess || !sess.id || !sess.key) return;
  const modal = $('#modal'); modal.hidden = false;
  const warn = 'Are you sure you want to delete all data? This cannot be undone. Export the session first if you want a backup.';
  modal.innerHTML = `<div class="sheet danger-sheet" role="dialog" aria-modal="true" aria-labelledby="deltitle">
    <h2 id="deltitle" style="margin-top:0;color:var(--bad)">Delete session from database</h2>
    <p id="delwarn">${esc(warn)}</p>
    <p class="small muted">This removes the session for everyone, not just from this device.</p>
    <div class="row" style="margin-top:8px"><button type="button" class="btn" id="delexport">Export</button></div>
    <label class="grow" style="display:block;margin-top:12px">Type DELETE or the session name to confirm
      <input id="delconfirm" autocomplete="off" aria-label="Type DELETE or the session name to confirm">
    </label>
    <p class="small" id="delerr" style="color:var(--bad);display:none"></p>
    <div class="row" style="margin-top:12px"><button type="button" class="btn bad" id="delgo" disabled>Delete session from database</button><button type="button" class="btn sec" id="delcancel">Cancel</button></div>
  </div>`;
  const close = () => { modal.hidden = true; modal.innerHTML = ''; };
  const name = (sess.name || '').trim();
  const unlock = () => {
    const v = ($('#delconfirm').value || '').trim();
    $('#delgo').disabled = !(v === 'DELETE' || (name && v === name));
  };
  $('#delconfirm').oninput = unlock; unlock();
  $('#delcancel').onclick = close;
  modal.onclick = e => { if (e.target === modal) close(); };
  $('#delexport').onclick = async () => {
    try {
      let state = sess.state;
      if (!state) {
        const prev = KEY; KEY = sess.key;
        try { state = await api('/api/s/' + sess.id); } finally { KEY = prev; }
      }
      downloadCsv(state, name);
    } catch (e) { const err = $('#delerr'); err.style.display = ''; err.textContent = (e && e.message) || 'Could not export.'; }
  };
  $('#delgo').onclick = async () => {
    if ($('#delgo').disabled) return;
    $('#delgo').disabled = true;
    try {
      const prev = KEY; KEY = sess.key;
      let r;
      try { r = await api('/api/s/' + sess.id + '/action', { method: 'POST', body: JSON.stringify({ type: 'deleteSession' }) }); }
      finally { KEY = prev; }
      forgetSession(sess.id);
      close();
      if (LOCAL) { location.hash = '#/admin'; location.reload(); return; }
      if (route && route.id === sess.id) {
        app.innerHTML = `<div class="card"><h1>This session was deleted by the organizer</h1><p>The session and its games are gone. <a href="${HOME}">Go home</a></p></div>`;
        stopLive();
        setTimeout(() => go(HOME), 600);
      } else renderHome();
    } catch (e) {
      const err = $('#delerr'); err.style.display = ''; err.textContent = (e && e.message) || 'Could not delete.';
      unlock();
    }
  };
}
function sessionRole(s) {
  if (s && s.role === 'organizer') return 'organizer';
  if (s && s.role === 'player') return (REMOTE && !s.code) ? 'spectator' : 'player';
  if (s && s.role === 'spectator') return 'spectator';
  return (s && s.key) ? 'organizer' : (REMOTE ? 'spectator' : 'player');
}
const ROLE_RANK = { spectator: 1, player: 2, organizer: 3 };
function rememberSession(id, key, name, role, code, meta) {
  if (!id) return;
  const l = LS.get('pz-mine', []);
  const prev = l.find(x => x.id === id);
  const want = (role === 'player' && REMOTE && !code) ? 'spectator' : (role || (key ? 'organizer' : 'player'));
  const prevRole = prev ? sessionRole(prev) : null;
  const nextRole = (ROLE_RANK[want] || 0) > (ROLE_RANK[prevRole] || 0) ? want : (prevRole || want);
  const nextKey = nextRole === 'organizer' ? (key || (prev && prev.key) || null) : null;
  const nextName = name || (prev && prev.name) || 'Session';
  const rest = l.filter(x => x.id !== id);
  const nextCode = nextRole === 'player' ? (code || (prev && prev.code) || null) : null;
  const entry = { id, key: nextKey, name: nextName, at: Date.now(), role: nextRole };
  if (nextCode) entry.code = nextCode;
  // date / time / ended / started drive the Current / Upcoming / Previous sections on the home list
  const mt = meta || prev || {};
  ['date', 'time'].forEach(k => { if (mt[k]) entry[k] = mt[k]; });
  if (mt.ended) entry.ended = true;
  if (mt.started) entry.started = true;
  if (prev && prev.poll) entry.poll = prev.poll;
  rest.unshift(entry);
  LS.set('pz-mine', rest.slice(0, 30));
  if (nextKey) LS.set('pz-key-' + id, nextKey);
}
function forgetSession(id) {
  LS.set('pz-mine', LS.get('pz-mine', []).filter(x => x.id !== id));
  try { localStorage.removeItem('pz-key-' + id); localStorage.removeItem('pz-me-' + id); } catch (e) { }
}
function confirmForget(s) {
  const name = (s && s.name) || 'this session';
  const where = syncOn() && window.PLSync.linked() ? 'this device’s list and your linked devices? This only hides it from those lists.' : 'this device’s list? This only hides it here.';
  if (!confirm('Remove “' + name + '” from ' + where + ' The session is not deleted, and anyone with the link can still open it.')) return;
  forgetSession(s.id);
  renderHome();
}
// ---------- PP-53: session cards (PP-57: on the Play tab)
// Each card shows title, date and start time, location, game type, players as going/max and the waitlist, plus this phone's own answer as a badge.
// pl_session_status only returns name, date, time, ended and started, so the details come from pl_get_session (no database change) and are kept
// on this phone in pz-sdet (never synced) so the list paints at once and still shows something with no signal.
const SDET = 'pz-sdet';
const sdetAll = () => { const v = LS.get(SDET, {}); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; };
const ANS_LABEL = { going: 'Going', wait: 'Waitlist', cant: 'Can’t', none: 'Not signed up' };
const ANS_MARK = { going: '✓', wait: '⏳', cant: '✕', none: '○' };
// A session that is over says "Went" instead of "Going"; the other answers keep their words.
function ansBadgeHTML(ans, ended) {
  const a = ANS_LABEL[ans] ? ans : 'none';
  const lab = a === 'going' && ended ? 'Went' : ANS_LABEL[a];
  return `<span class="ansbadge ans-${a}" data-ans="${a}"><span aria-hidden="true">${ANS_MARK[a]}</span> ${lab}</span>`;
}
// d = { loc, gt, going, wait, min, max, cancelled } or null while not loaded.
function cardDetailHTML(d, o) {
  o = o || {};
  if (!d) return `<span class="sdl small muted evsub sdload">Loading details…</span>`;
  const gt = d.gt === 'singles' ? 'Singles' : 'Doubles';
  const where = d.loc ? esc(d.loc) : '<span class="sdnone">No location set</span>';
  const need = d.min ? Math.max(0, d.min - d.going) : 0;
  const pill = d.cancelled ? '<span class="pill cancelled" data-evstate="cancelled">Cancelled</span>'
    : (o.ended || o.started) ? '' : need > 0 ? `<span class="pill warn" data-evstate="short">Needs ${need} more</span>`
    : (d.max && d.going >= d.max) ? '<span class="pill" data-evstate="full">Full</span>' : d.min ? '<span class="pill ok" data-evstate="on">On</span>' : '';
  const players = d.max ? `<b class="sdn">${d.going}/${d.max}</b> players` : `<b class="sdn">${d.going}</b> players <span class="sdnone">(no max)</span>`;
  return `<span class="sdl small muted evsub sdwhere"><span aria-hidden="true">📍</span> ${where} · ${gt}</span><span class="sdl small sdcount"><span aria-hidden="true">👥</span> ${players} · Waitlist <b class="sdw">${d.wait || 0}</b>${pill ? ' ' + pill : ''}</span>`;
}
function detOfState(id, st, name, ver) {
  const E = window.PLEngine, e = E.eventOf(st), a = E.attendance(st);
  let ans = 'none';
  const tok = LS.get('pz-ptok-' + id, null), meId = LS.get('pz-me-' + id, '');
  if (tok && meId) { const p = (st.players || []).find(x => x.id === meId && !x.removed); if (p) ans = E.rsvpOf(p) || 'none'; }
  return { at: Date.now(), loc: e.loc, gt: (st.settings || {}).gameType === 'singles' ? 'singles' : 'doubles', going: a.count, wait: a.wait.length, min: e.min, max: e.max, cancelled: e.cancelled, end: !!st.ended, ans, fp: sessionFP(st, name), ver: +ver || +st.version || 0 };
}
// PP-58: whenever this phone loads or changes a session, its Play card details are refreshed too, so an ended session that was
// reopened and edited (location, counts, name) shows the new details on the Play tab instead of the day-old saved copy.
function cacheDetail(id, st) {
  if (!REMOTE || !id || !st || st.id !== id || !window.PLEngine) return;
  try {
    const all = sdetAll(), d = detOfState(id, st, st.name, st.version), c = all[id];
    markSeen(id, d.fp); // PP-62: this phone has the session open (or just changed it), so it has seen this state
    if (c && ['loc', 'gt', 'going', 'wait', 'min', 'max', 'cancelled', 'end', 'ans', 'fp'].every(k => c[k] === d[k])) return;
    all[id] = d; LS.set(SDET, all);
  } catch (e) { }
}
let detAgain = false;
// This phone's answer counts only while it holds a claim for a player (token + player id); otherwise "Not signed up".
const myAnswerOf = (id, d) => (d && d.ans && LS.get('pz-ptok-' + id, null) && LS.get('pz-me-' + id, '')) ? d.ans : 'none';
let detBusy = false;
async function refreshDetails() {
  if (!REMOTE || !window.PLRemote || !window.PLRemote.rpc || !window.PLEngine) return;
  if (detBusy) { detAgain = true; return; }
  const mine = LS.get('pz-mine', []), cache = sdetAll(), now = Date.now();
  // Sessions that ended are read once and reused for a day; the others at most every 15 seconds.
  // PP-58: a saved copy that says the session ended while the list says it is open again (or the other way round) is stale.
  const need = mine.filter(s => { const c = cache[s.id]; return !s.gone && !(c && !!s.ended === !!c.end && now - c.at < (c.end ? 86400000 : 15000)); }).slice(0, 30);
  detAgain = false;
  if (!need.length) return;
  detBusy = true;
  const got = {}; let i = 0;
  const worker = async () => { while (i < need.length) { const s = need[i++]; try { const g = await window.PLRemote.rpc('pl_get_session', { p_id: s.id }); if (g && g.state) got[s.id] = detOfState(s.id, g.state, g.name, g.version); } catch (e) { } } };
  try { await Promise.all([worker(), worker(), worker(), worker()]); } finally { detBusy = false; if (detAgain) { detAgain = false; setTimeout(refreshDetails, 0); } }
  const ids = Object.keys(got); if (!ids.length) return;
  const keep = new Set(LS.get('pz-mine', []).map(x => x.id)), next = {}, old = sdetAll();
  Object.keys(old).forEach(k => { if (keep.has(k)) next[k] = old[k]; });
  ids.forEach(k => { if (keep.has(k) && !(old[k] && old[k].ver > got[k].ver)) next[k] = got[k]; }); // PP-62: a read older than what this phone already holds never replaces it
  LS.set(SDET, next);
  rerenderHomeList();
}
function mineRow(s, state) {
  const role = sessionRole(s);
  const d = sdetAll()[s.id] || null, ended = !!s.ended || !!(d && d.end);
  const date = s.date ? fmtWhen(s.date, s.time, true) : (s.at > 1e12 ? 'Opened ' + new Date(s.at).toLocaleDateString() : '');
  const dateLine = `<span class="sdl small muted minedate">${s.date ? '📅 ' : ''}${esc(date)}${s.date && !s.time ? ' <span class="sdnone">· start time not set</span>' : ''}</span>`;
  let sub = dateLine + cardDetailHTML(d, { ended, started: !!s.started });
  if (state === 'gone') sub = `<span class="sdl small minerow-gone">No longer available</span>`;
  if (state === 'error') sub = dateLine + `<span class="sdl small muted">Couldn’t check this session</span>` + (d ? cardDetailHTML(d, { ended, started: !!s.started }) : '');
  const pcode = (s && s.code) || LS.get('pz-pcode-' + s.id, null);
  const playerHref = pcode ? sl(s.id, 'p/' + pcode) : sl(s.id);
  const openHref = role === 'organizer' ? sl(s.id, 'admin', s.key) : role === 'spectator' ? sl(s.id) : playerHref;
  const roleLabel = role === 'organizer' ? 'Organizer' : role === 'spectator' ? 'Spectator' : 'Player';
  const ans = myAnswerOf(s.id, d);
  const label = `<span class="pill ptype">Session</span> <span class="pill role-${role}">${roleLabel}</span>` + (state === 'gone' ? '' : ' ' + ansBadgeHTML(ans, ended));
  const rm = `<button type="button" class="btn sec sm minerm" data-forget="${esc(s.id)}" aria-label="Remove ${esc(s.name || 'session')} from this device">×</button>`;
  const del = (role === 'organizer' && s.key && state !== 'gone') ? `<button type="button" class="btn bad sm" data-dbdel="${esc(s.id)}">Delete from database</button>` : '';
  const links = state === 'gone'
    ? `<button type="button" class="btn sm sec" data-forget="${esc(s.id)}">Remove</button>`
    : (role === 'organizer'
      ? `<a class="btn sm" href="${sl(s.id, 'admin', s.key)}">Organize</a>${pcode ? `<a class="btn sec sm" href="${playerHref}">Player view</a>` : ''}<a class="btn sec sm" href="${sl(s.id)}">Spectator view</a>${del}${rm}`
      : role === 'spectator'
        ? `<a class="btn sm" href="${sl(s.id)}">Spectator view</a>${rm}`
        : `<a class="btn sm" href="${playerHref}">Player view</a>${rm}`);
  return `<div class="row minerow sesscard${d && d.cancelled ? ' cancelledcard' : ''}" data-sid="${esc(s.id)}" data-role="${role}" data-ans="${state === 'gone' ? '' : ans}"><span class="grow"><span class="sdl sdtitle">${unreadDot(s.id)}<a class="mineopen" href="${openHref}"><b>${esc(s.name || 'Session')}</b></a></span><span class="sdl sdpills">${label}</span>${sub}</span><span class="mineacts">${links}</span></div>`;
}
function bindMineList() {
  app.querySelectorAll('#playfilter .pfpill').forEach(b => {
    b.onclick = () => {
      const t = b.dataset.pftype;
      playSel = t || '';  // single-select: the tapped pill is the choice; All clears it
      rerenderHomeList();
    };
  });
  const pb = $('#home-previous-btn');
  if (pb) pb.onclick = () => {
    const open = pb.getAttribute('aria-expanded') !== 'true', box = $('#home-previous-list');
    pb.setAttribute('aria-expanded', String(open)); if (box) box.hidden = !open; playPast = open;
    try { sessionStorage.setItem('pz-play-past', open ? '1' : '0'); } catch (e) { }
  };
  app.querySelectorAll('[data-forget]').forEach(b => {
    b.onclick = ev => {
      ev.preventDefault(); ev.stopPropagation();
      const id = b.getAttribute('data-forget');
      const s = LS.get('pz-mine', []).find(x => x.id === id) || { id, name: 'this session' };
      confirmForget(s);
    };
  });
  app.querySelectorAll('[data-dbdel]').forEach(b => {
    b.onclick = ev => {
      ev.preventDefault(); ev.stopPropagation();
      const id = b.getAttribute('data-dbdel');
      const s = LS.get('pz-mine', []).find(x => x.id === id);
      if (s && s.key) openDeleteDialog(s);
    };
  });
}
let detStale = false;
async function refreshMineList() {
  if (!REMOTE || !window.PLRemote || !window.PLRemote.rpc) return;
  detStale = false;
  const mine = LS.get('pz-mine', []);
  const rowOf = id => app.querySelector('.minerow[data-sid="' + id + '"]');
  // Entries already known to be gone are not re-checked, so a stale list can't keep counting as bad links.
  mine.filter(s => s.gone).forEach(s => { const el = rowOf(s.id); if (el) el.outerHTML = mineRow(s, 'gone'); });
  const ask = mine.filter(s => !s.gone).map(s => s.id).slice(0, 30);
  let rows = [];
  if (ask.length) {
    try { const j = await window.PLRemote.rpc('pl_session_status', { p_ids: ask }); rows = (j && j.rows) || []; }
    catch (e) { ask.forEach(id => { homeStates[id] = 'error'; const s = mine.find(x => x.id === id); const el = rowOf(id); if (s && el) el.outerHTML = mineRow(s, 'error'); }); bindMineList(); return; }
  }
  const l = LS.get('pz-mine', []);
  for (const r of rows) {
    const it = l.find(x => x.id === r.id); const el = rowOf(r.id);
    if (!it) continue;
    if (r.status === 'deleted') { forgetSession(r.id); if (el) el.remove(); continue; }
    if (r.status === 'missing') { it.gone = true; if (el) el.outerHTML = mineRow(it, 'gone'); continue; }
    if (r.status === 'ok') {
      // PP-58: an ended session edited on another device (reopened, changed, ended again) can keep the same ended flag,
      // so a change in its name, date or time, or in whether it has ended, drops this phone's saved card details.
      {
        const c = sdetAll()[r.id];
        if (c) {
          const endNow = 'date' in r ? !!r.ended : !!it.ended;
          const renamed = !!(r.name && r.name !== it.name);
          const moved = 'date' in r && ((r.date || null) !== (it.date || null) || (r.time || null) !== (it.time || null));
          if (!!c.end !== endNow || ((c.end || endNow) && (renamed || moved))) { const all = sdetAll(); delete all[r.id]; LS.set(SDET, all); detStale = true; }
        }
      }
      if (r.name && r.name !== it.name) it.name = r.name;
      if ('date' in r) { it.date = r.date || null; it.time = r.time || null; it.ended = !!r.ended; it.started = !!r.started; it.metaOk = true; }
      if (el) el.outerHTML = mineRow(it, 'ok'); continue;
    }
    if (el) el.outerHTML = mineRow(it, 'error');
  }
  const fresh = LS.get('pz-mine', []);
  LS.set('pz-mine', fresh.map(x => { const u = l.find(y => y.id === x.id); if (!u) return x; const o = Object.assign({}, x, { name: u.name, gone: !!u.gone }); if (u.metaOk) { ['date', 'time'].forEach(k => { if (u[k]) o[k] = u[k]; else delete o[k]; }); o.ended = !!u.ended; o.started = !!u.started; } return o; }));
  rerenderHomeList();
  if (detStale) { detStale = false; refreshDetails(); }
  refreshUnread(); updateUnreadUI();
}
// ---------- PP-62: unread update dots
// Each phone remembers, per session and poll, the fingerprint of what it last saw (pz-lastseen, this device only, never synced).
// A fingerprint is a short hash of the user-visible state: sessions use name, date, time, ended / started, location, game type,
// min / max, cancelled, going and waitlist counts, roster size, rounds and scored games; polls use the title and how many answered.
// A dot shows when the latest fingerprint this phone knows differs from the one it last saw. Opening the item, or changing it
// on this phone, records the new fingerprint. Items seen for the first time (a first launch, a newly saved item) are recorded
// silently, so nothing lights up on day one. Past items never get dots. The Settings toggle (default on) only hides the dots.
const UNREAD_PREF = 'pz-unread-dots', SEEN_KEY = 'pz-lastseen';
const unreadOn = () => LS.get(UNREAD_PREF, true) !== false;
const DOT_TAB = '<span class="udot udot-tab" role="img" aria-label="Unseen updates"></span>';
const DOT_CARD = '<span class="udot udot-card" role="img" aria-label="Unseen update"></span>';
let unreadSet = new Set(), unreadFp = new Map();
function fpHash(s) { let a = 5381, b = 52711; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = (((a << 5) + a) ^ c) >>> 0; b = (((b << 5) + b) ^ (c * 31)) >>> 0; } return a.toString(36) + b.toString(36); }
function sessionFP(st, name) {
  const E = window.PLEngine; if (!E || !st) return '';
  const e = E.eventOf(st), a = E.attendance(st), rs = st.rounds || [];
  const scored = rs.reduce((n, r) => n + (r.matches || []).filter(m => m.status === 'final').length, 0);
  return fpHash(JSON.stringify(['s', name || st.name || '', st.date || '', st.time || '', st.ended ? 1 : 0, rs.some(r => r.status !== 'upcoming') ? 1 : 0, e.loc || '',
    (st.settings || {}).gameType === 'singles' ? 1 : 0, e.min || 0, e.max || 0, e.cancelled ? 1 : 0, a.count, a.wait.length, (st.players || []).filter(p => !p.removed).length, rs.length, scored]));
}
// A session listed from a poll the phone answered, before it has been joined: only what the poll's session row carries.
function inviteFP(x) {
  const v = x && x.ev; if (!v) return '';
  return fpHash(JSON.stringify(['i', x.name || '', x.date || '', x.time || '', x.ended ? 1 : 0, x.started ? 1 : 0, v.loc || '', v.gt === 'singles' ? 1 : 0, v.min || 0, v.max || 0, v.cancelled ? 1 : 0, v.going || 0, v.wait || 0]));
}
const pollFP = (name, n) => typeof n === 'number' ? fpHash(JSON.stringify(['p', name || '', n])) : '';
function seenMap() { const v = LS.get(SEEN_KEY, null); return v && typeof v === 'object' && v.m && typeof v.m === 'object' && !Array.isArray(v.m) ? v.m : null; }
function markSeen(id, fp) {
  if (!id || !fp) return;
  const m = seenMap() || {};
  if (m[id] !== fp) LS.set(SEEN_KEY, { v: 1, m: Object.assign({}, m, { [id]: fp }) });
  if (unreadSet.delete(id)) updateUnreadUI();
}
// A poll page records what it just loaded (and keeps the Play list's saved copy the same, so the card never lags behind).
function markPoll(id, name, n) {
  if (!id || typeof n !== 'number') return;
  const l = LS.get('pz-polls', []), it = l.find(x => x.id === id);
  if (it && (it.responses !== n || (name && it.name !== name))) { if (name) it.name = name; it.responses = n; LS.set('pz-polls', l); }
  markSeen(id, pollFP(name || (it && it.name) || '', n));
}
// The items that can show a dot, as [id, latest fingerprint]. Past items are left out.
function unreadCandidates() {
  const out = [], all = new Set();
  const dets = sdetAll(), mine = LS.get('pz-mine', []), ids = new Set(mine.map(x => x.id));
  mine.forEach(s => {
    all.add(s.id); if (s.gone) return;
    const d = dets[s.id]; if (!d || !d.fp || d.end || s.ended) return;
    if (sessionBucket(Object.assign({}, s, { cancelled: !!d.cancelled })) === 'previous') return;
    out.push([s.id, d.fp]);
  });
  (pollsOn() ? window.PLPollUI.homeSessions(pollHelpers()) : []).forEach(x => {
    all.add(x.sid); if (ids.has(x.sid)) return;
    const f = inviteFP(x); if (f && sessionBucket(x) !== 'previous') out.push([x.sid, f]);
  });
  LS.get('pz-polls', []).forEach(x => { all.add(x.id); if (x.gone) return; const f = pollFP(x.name, x.responses); if (f) out.push([x.id, f]); });
  return { out, all };
}
function refreshUnread() {
  try {
    const { out, all } = unreadCandidates(), cur = seenMap(), m = Object.assign({}, cur || {});
    const next = new Set(), fps = new Map(); let dirty = false;
    for (const [id, fp] of out) {
      fps.set(id, fp);
      if (m[id] == null) { m[id] = fp; dirty = true; } else if (m[id] !== fp) next.add(id);
    }
    Object.keys(m).forEach(k => { if (!all.has(k)) { delete m[k]; dirty = true; } });
    if (dirty && (cur || out.length)) LS.set(SEEN_KEY, { v: 1, m });
    unreadSet = next; unreadFp = fps;
  } catch (e) { unreadSet = new Set(); }
}
const unreadDot = id => unreadOn() && unreadSet.has(id) ? DOT_CARD : '';
function updateUnreadUI() {
  const any = unreadOn() && unreadSet.size > 0;
  document.querySelectorAll('.hometab[data-tab="play"] .htico').forEach(ic => { const d = ic.querySelector('.udot'); if (any && !d) ic.insertAdjacentHTML('beforeend', DOT_TAB); else if (!any && d) d.remove(); });
  document.querySelectorAll('#minelist .minerow[data-sid], #minelist .minerow[data-pid]').forEach(row => {
    const id = row.dataset.sid || row.dataset.pid, host = row.querySelector('.sdtitle') || row.querySelector('.grow'), d = host && host.querySelector('.udot');
    const want = unreadOn() && unreadSet.has(id);
    if (host && want && !d) host.insertAdjacentHTML('afterbegin', DOT_CARD); else if (d && !want) d.remove();
  });
}
// Opening a card from the Play tab clears its dot at once; the session or poll page records the exact state it loads.
app.addEventListener('click', ev => {
  const a = ev.target.closest && ev.target.closest('.minerow a[href]'); if (!a) return;
  const row = a.closest('.minerow'), id = row && (row.dataset.sid || row.dataset.pid);
  if (id && unreadSet.has(id) && unreadFp.get(id)) markSeen(id, unreadFp.get(id));
}, true);
// Refresh what the Play tab shows when this phone returns to the app, switches to Play, or stays on it.
let playRefAt = 0;
function refreshPlay(force) {
  if (!REMOTE || !route || route.view !== 'home') return;
  if (!force && Date.now() - playRefAt < 8000) return;
  playRefAt = Date.now();
  if (LS.get('pz-mine', []).length) { refreshMineList(); refreshDetails(); }
  if (pollsOn() && window.PLPollUI.refresh) window.PLPollUI.refresh(pollHelpers());
}
const playShown = () => { const p = document.getElementById('panel-play'); return !!(p && !p.hidden); };
if (REMOTE) {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && playShown()) refreshPlay(); });
  window.addEventListener('focus', () => { if (playShown()) refreshPlay(); });
  setInterval(() => { if (document.visibilityState === 'visible' && playShown()) refreshPlay(); }, 30000);
}
function unreadCardHTML() {
  if (!REMOTE) return '';
  return '<div class="card" id="setunread"><h2>🔔 Updates</h2><label class="chk tgl" for="pf-unread"><input type="checkbox" id="pf-unread"' + (unreadOn() ? ' checked' : '') + '><span>Unread update dots<br><span class="small muted">Shows a red dot on the Play tab and on a session or poll card when it changes after you last opened it.</span></span></label></div>';
}
function bindUnreadCard() {
  const c = $('#pf-unread'); if (!c) return;
  c.onchange = () => { LS.set(UNREAD_PREF, !!c.checked); refreshUnread(); updateUnreadUI(); toast(c.checked ? 'Unread update dots on' : 'Unread update dots off'); };
}
// The home list (PP-57: the Play tab). Needs your reply (polls this device has not answered), Current (in progress, highlighted),
// Upcoming (sessions with a future date), Leagues, Open Polls (polls you answered or organize, kept open long term; PP-60: below Leagues, above Past), Past (ended sessions,
// polls and leagues that are gone; folded by default). Quick filter pills (PP-59) show when more than one type is present. Empty groups are hidden; with nothing at all the Play tab shows a short note and a way to Create.
// Sessions created from a poll this device answered appear here too, with a one-tap Join (see live/poll.js).
const homeStates = {};
// PP-59: quick filter pills (single-select: one of All, Sessions, Polls, Leagues at a time) and the Past group, collapsed
// by default (the choice is kept for the browser session). playSel holds the selected type code: '' = All, s = sessions, p = polls, l = leagues.
const PLAY_TYPES = [['s', 'Sessions'], ['p', 'Polls'], ['l', 'Leagues']];
let playSel = '', playPast = null;
try { const v = sessionStorage.getItem('pz-play-past'); playPast = v === '1' ? true : v === '0' ? false : null; } catch (e) { }
function homeListHTML() {
  refreshUnread();
  const mine = LS.get('pz-mine', []);
  const ids = new Set(mine.map(x => x.id));
  const extra = pollsOn() ? window.PLPollUI.homeSessions(pollHelpers()).filter(x => !ids.has(x.sid)) : [];
  const wrap = t => x => ({ at: x.at, t, html: () => x.html });
  const polls = pollsOn() && window.PLPollUI.playItems ? window.PLPollUI.playItems(pollHelpers()) : [];
  const lgs = leaguesOn() && window.PLLeagueUI.playItems ? window.PLLeagueUI.playItems(leagueHelpers()) : [];
  if (!mine.length && !extra.length && !polls.length && !lgs.length) return REMOTE ? '<div id="minelist">' + playEmptyHTML() + '</div>' : '';
  const dets = sdetAll();
  const items = mine.map(s => ({ t: 's', b: s.gone ? 'previous' : sessionBucket(Object.assign({}, s, { cancelled: !!(dets[s.id] && dets[s.id].cancelled) })), s, html: () => mineRow(s, s.gone ? 'gone' : homeStates[s.id]) }))
    .concat(extra.map(x => { const f = window.PLPollUI.fitOf ? window.PLPollUI.fitOf(pollHelpers(), x) : null; return { t: 's', b: sessionBucket(x), s: { id: x.sid, date: x.date, time: x.time, at: x.added || 0 }, fit: f && f.state === 'whole' ? 0 : 1, html: () => window.PLPollUI.sessionRow(pollHelpers(), x) }; }));
  const key = x => (x.s.date || '') + ' ' + (x.s.time || '');
  const byAt = (p, q) => (q.at || 0) - (p.at || 0);
  // Which types does this device have at all? The pill bar only shows with two or more; a stale choice is dropped.
  const have = { s: items.length > 0, p: polls.length > 0, l: lgs.length > 0 };
  const avail = PLAY_TYPES.map(x => x[0]).filter(t => have[t]);
  const sel = avail.length >= 2 && avail.includes(playSel) ? playSel : '';
  playSel = sel;
  const on = x => !sel || x.t === sel;
  const cur = items.filter(x => x.b === 'current' && on(x)).sort((p, q) => (q.s.at || 0) - (p.s.at || 0));
  // Open Polls: polls this device answered or organizes, in their own group below Leagues and above Past (PP-60; they stay open long term, so they are not dated events).
  const openPolls = polls.filter(p => !p.needs && !p.past).map(wrap('p')).filter(on).sort(byAt);
  // Upcoming: poll sessions this device is free for ("You're free then") first, then by date and time.
  const up = items.filter(x => x.b === 'upcoming' && on(x)).sort((p, q) => ((p.fit == null ? 1 : p.fit) - (q.fit == null ? 1 : q.fit)) || (key(p) < key(q) ? -1 : key(p) > key(q) ? 1 : 0));
  const prev = items.filter(x => x.b === 'previous' && on(x)).sort((p, q) => (key(q) || '') > (key(p) || '') ? 1 : (key(q) || '') < (key(p) || '') ? -1 : (q.s.at || 0) - (p.s.at || 0))
    .concat(polls.filter(p => p.past).map(wrap('p')).filter(on).sort(byAt), lgs.filter(l => l.past).map(wrap('l')).filter(on).sort(byAt));
  const reply = polls.filter(p => p.needs).map(wrap('p')).filter(on).sort(byAt);
  const leagues = lgs.filter(l => !l.past).map(wrap('l')).filter(on).sort(byAt);
  const sec = (id, cls, title, list, note) => list.length ? `<section class="homesec ${cls}" id="${id}"><h2>${title}</h2>${note || ''}${list.map(x => x.html()).join('')}</section>` : '';
  const pills = avail.length > 1 ? `<div class="playfilter" id="playfilter" role="group" aria-label="Show on Play"><button type="button" class="pfpill" data-pfall aria-pressed="${!sel}">All</button>${PLAY_TYPES.filter(x => have[x[0]]).map(([t, n]) => `<button type="button" class="pfpill" data-pftype="${t}" aria-pressed="${sel === t}">${n}</button>`).join('')}</div>` : '';
  // Past stays folded until tapped; with a filter on and nothing else to show it opens by itself so the list is not empty.
  const pastOpen = playPast != null ? playPast : (!!sel && !(reply.length || cur.length || openPolls.length || up.length || leagues.length));
  const past = prev.length ? `<section class="homesec homeprev card" id="home-previous"><h2><button type="button" class="homeprevbtn" id="home-previous-btn" aria-expanded="${pastOpen}" aria-controls="home-previous-list"><span>Past (${prev.length})</span><span class="chev" aria-hidden="true"></span></button></h2><div id="home-previous-list"${pastOpen ? '' : ' hidden'}>${prev.map(x => x.html()).join('')}</div></section>` : '';
  return `<div id="minelist">${pills}${sec('home-reply', 'homereply card', 'Needs your reply', reply, '<p class="small muted homesub">Mark the hours you are usually free so the organizer can pick a time.</p>')}${sec('home-current', 'homecur card', cur.length > 1 ? 'Current Sessions' : 'Current Session', cur)}${sec('home-upcoming', 'card', 'Upcoming', up)}${sec('home-leagues', 'card', 'Leagues', leagues)}${sec('home-polls', 'homepolls card', 'Open Polls', openPolls)}${past}
  <p class="small muted homenote">Your sessions, polls and leagues on this device. This list lives on this phone or computer. Removing an entry here does not delete it for anyone else.</p></div>`;
}
function playEmptyHTML() {
  return `<div class="card" id="playempty"><h2>Nothing here yet</h2><p>When an organizer sends you a session or poll link, open it and it shows up here, with your sign-ups and answers.</p>
  <p class="small muted">Organizing games? Start a session, a Find a time poll or a league on the Create tab.</p><div class="row"><button type="button" class="btn" data-gohome="create" id="playgocreate">Go to Create</button></div></div>`;
}
function rerenderHomeList() {
  if (!route || route.view !== 'home') return;
  // A redraw (live refresh, filter pill, remove) keeps keyboard focus on the Past button or filter pill it was on.
  const fa = document.activeElement, fk = fa && fa.closest && fa.closest('#minelist') ? (fa.id ? '#' + fa.id : fa.dataset && fa.dataset.pftype ? '[data-pftype="' + fa.dataset.pftype + '"]' : fa.hasAttribute && fa.hasAttribute('data-pfall') ? '[data-pfall]' : '') : '';
  const box = $('#minelist'); const html = homeListHTML();
  if (box) box.outerHTML = html || ''; else if (html) { const c = app.querySelector('.card'); if (c) c.insertAdjacentHTML('afterend', html); }
  bindMineList();
  if (pollsOn()) { if (window.PLPollUI.bindList) window.PLPollUI.bindList(pollHelpers()); else window.PLPollUI.bindRows(pollHelpers()); }
  if (leaguesOn() && window.PLLeagueUI.bindList) window.PLLeagueUI.bindList(leagueHelpers());
  bindGoHome();
  updateUnreadUI();
  if (fk) { const again = $('#minelist ' + fk); if (again && again !== document.activeElement) again.focus(); }
}
function bindGoHome() { app.querySelectorAll('[data-gohome]').forEach(b => { b.onclick = ev => { ev.preventDefault(); goTab(b.dataset.gohome); }; }); }

// ---------- TV
function renderTV() {
  document.body.classList.add('tv');
  if (S.ended) {
    app.innerHTML = `<div class="tvgrid"><div>${endedBanner()}${podiumHTML()}<h2>Final standings</h2><div class="card">${standingsTable()}</div></div></div>`;
    return;
  }
  const c = cur(), u = upc();
  app.innerHTML = `<div class="tvgrid"><div>${podiumHTML()}${c ? `<h1>Now playing · ${esc(roundLabel(c))} ${timerHTML(c)}</h1><div class="courts">${c.matches.map(m => courtCard(c, m, {})).join('')}</div>${sittingBox(c)}` : '<h1>Waiting for round 1…</h1>'}
  ${u ? (nextPending(u) ? `<h2>Up next · ${esc(roundLabel(u))}</h2><p class="muted">${NEXT_PENDING}</p>` : `<h2>Up next · ${esc(roundLabel(u))}</h2><div class="courts next-mini">${u.matches.map(m => courtCard(u, m, {})).join('')}</div>${sittingBox(u, 'Sitting next')}`) : ''}</div>
  <div><h2>Top players</h2><div class="card">${standingsTable(8)}</div><div class="card" style="text-align:center">${playerLink() ? `<b>Scan for your next game & to enter scores</b><br>${qrImg(playerLink(), 220)}` : `<b>Scan to follow along</b><br>${qrImg(spectatorLink(), 220)}`}</div></div></div>`;
}
// ---------- PRINT
function renderPrint() {
  const rs = S.rounds.filter(r => r.status !== 'upcoming').concat(S.rounds.filter(r => r.status === 'upcoming'));
  app.innerHTML = `<div class="row noprint"><button class="btn" onclick="print()">🖨 Print</button><a class="btn sec" href="${vlink(LOCAL ? 'admin' : '')}">Back</a></div><h1>${esc(S.name)}</h1><p class="small">Courts ${S.courts.join(', ')} · game to ${S.settings.gameTo}, win by ${S.settings.winBy} · printed ${new Date().toLocaleString()}</p>
  ${rs.map(r => `<div class="card"><h3>${esc(roundLabel(r))}${r.status === 'upcoming' ? ' (up next)' : ''}</h3><table><thead><tr><th>Court</th><th>Team 1</th><th>Team 2</th><th>Score</th></tr></thead><tbody>${r.matches.map(m => `<tr><td>${esc(m.court)}</td><td style="text-align:left">${sideText(m.t1)}</td><td style="text-align:left">${sideText(m.t2)}</td><td>${m.status === 'final' ? (m.kind === 'cutthroat' ? m.scores.join('/') : m.s1 + '–' + m.s2) : '____'}</td></tr>`).join('')}</tbody></table>${r.sitting.length ? `<p class="small">Sitting: ${r.sitting.map(nm).join(', ')}</p>` : ''}</div>`).join('') || '<p>No rounds yet.</p>'}
  <h2>Standings</h2>${standingsTable()}`;
}
// ---------- HOME
// "Join session" (multi-phone home): paste a session link so a Home Screen app (no address bar, its own storage) can open
// it and save it to this device's list. Only this app's own address and session routes are accepted; the route is
// rebuilt from the parsed parts, so nothing else is ever opened. Opening then goes through the normal path (load ->
// rememberSession), and a player link shows the usual "Who are you?" picker.
const SESS_RE = /^\/s\/([a-f0-9]{32}|[a-f0-9]{16})(?:\/(admin|tv|print|watch)|\/p\/([A-Za-z0-9_-]{1,100}))?\/?$/;
function parseSessionPaste(text) {
  let t = String(text || '').trim();
  if (/^\/?s\//.test(t)) t = '#/' + t.replace(/^\//, '');
  const sp = window.PLSync && window.PLSync.splitPasted ? window.PLSync.splitPasted(t) : (/^#/.test(t) ? { hash: t } : null);
  if (!sp || !sp.hash) return null;
  const h = sp.hash.replace(/^#/, ''), i = h.indexOf('?'), path = i >= 0 ? h.slice(0, i) : h, qs = i >= 0 ? h.slice(i + 1) : '';
  const m = path.match(SESS_RE); if (!m) return null;
  const q = new URLSearchParams(qs); const keys = [...q.keys()];
  const view = m[2] || (m[3] ? 'player' : 'watch');
  if (view === 'admin' || view === 'print') {
    const k = q.get('key');
    if (!k || !/^[A-Za-z0-9_-]{8,100}$/.test(k) || keys.some(x => x !== 'key')) return null;
    return sl(m[1], view, k);
  }
  if (keys.length) return null;
  return m[3] ? sl(m[1], 'p/' + m[3]) : sl(m[1], m[2] === 'tv' ? 'tv' : '');
}
function bindJoinSession() {
  const b = $('#joinsess'), box = $('#joinbox'); if (!b || !box) return;
  b.onclick = () => { box.hidden = !box.hidden; b.setAttribute('aria-expanded', String(!box.hidden)); if (!box.hidden) $('#joinurl').focus(); };
  const goJoin = () => {
    const inp = $('#joinurl'), err = $('#joinerr');
    const h = parseSessionPaste(inp.value);
    if (!h) { err.hidden = false; err.textContent = /#\/link\//.test(inp.value) ? 'That is a device link. Use "Paste a device link" in Your devices.' : 'That is not a session link from this app. Paste the whole player, spectator or organizer link.'; return; }
    err.hidden = true; inp.value = '';
    go(h);
  };
  $('#joingo').onclick = goJoin;
  $('#joinurl').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); goJoin(); } };
}

// ---------- PP-49 / PP-54 / PP-57: tabs on the /live/ main screen (Play, History, Create, Settings). Multi-phone build only; the one-device root site has no home screen.
// Mapping: Play = everything on this device you take part in or organize (sessions, polls, leagues), grouped, with no creation forms;
// History = the Play History card (including its empty-state Restore / Add a game); Create = start a Session, a Find a time poll or a League;
// Settings = Your profile (with Usual availability), Your devices, theme, Terms of Use and the app version (it was the Devices tab; #/home/devices still opens it).
// Routes: #/home/<tab>, and #/home/create/<session|poll|league> opens that option. #/ (bare) shows the last tab (localStorage pz-home-tab,
// default play) without adding a history entry. The old tabs Sessions, Leagues and Polls (saved tab or link) open Play.
const HOME_TABS = [['play', 'Play'], ['history', 'History'], ['create', 'Create'], ['settings', 'Settings']];
const TAB_ICON = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="2.5" width="12" height="13" rx="6"/><path d="M10 15.5V21"/><circle cx="19" cy="18.5" r="2"/></svg>',
  create: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>',
  sessions: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v14M3 12h18"/></svg>',
  leagues: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10v4a5 5 0 0 1-10 0z"/><path d="M7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4M12 13v4M8 20h8M9 17h6v3H9z"/></svg>',
  polls: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M12 13v3l2 1"/></svg>',
  history: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h11l3 3v13H5z"/><path d="M8 9h8M8 13h8M8 17h5"/></svg>',
  settings: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>'
};
// ---------- PP-57: Create tab. Three options, each a card that opens to its full form; one is open at a time (kept for this browser tab).
const CREATE_OPTS = [['session', 'Session', 'A round robin with live scores from every phone.', 'sessions'], ['poll', 'Find a time poll', 'Ask your group when they are free, then pick the best time.', 'polls'], ['league', 'League', 'Link weekly sessions into one league with overall standings.', 'leagues']];
let createOpen = null; try { createOpen = sessionStorage.getItem('pz-create-open'); } catch (e) { }
function sessionCreateHTML() {
  return `<p>Run a social round robin: fair sit-outs, rotating mixed partners, live scores from every phone, standings, bonus games and medal matches.</p>
  <div class="row"><input id="newname" placeholder="Session name (e.g. Saturday Mixed)" class="grow" aria-label="Session name"><button class="btn" id="create">Create session</button></div>
  <div class="row gametype" id="newgt"><b>Game type:</b><div class="seg" role="group" aria-label="Game type"><button type="button" data-newgt="doubles" aria-pressed="true">Doubles</button><button type="button" data-newgt="singles" aria-pressed="false">Singles</button></div><span class="small muted">Pick the format after creating.</span></div>
  <p class="small muted">You'll get a private organizer link, a player link and a spectator link to share. No accounts.</p>
  <div class="row"><button class="btn sec sm" id="demo">Try a demo session</button><label class="btn sec sm" for="csvfile">⬆ Import CSV</label><input id="csvfile" class="file-sr" type="file" accept=".csv,text/csv,text/plain" aria-label="Import CSV"></div>
  <p class="small muted">Have results from an earlier session? Import the CSV — it opens as a new session.</p>`;
}
function createHubHTML() {
  const body = { session: sessionCreateHTML(), poll: pollsOn() ? window.PLPollUI.createHTML(pollHelpers()) : '<p class="muted">Polls are not available right now.</p>', league: leaguesOn() ? window.PLLeagueUI.createHTML(leagueHelpers()) : '<p class="muted">Leagues are not available right now.</p>' };
  return `<div class="card" id="createhub"><h1>Create</h1><p class="small muted">For organizers. Each one gives you private organizer controls and links to share. Just playing? Nothing to do here: open the link your organizer sends and it shows up on Play.</p></div>` +
    CREATE_OPTS.map(([k, t, d, ic]) => { const on = createOpen === k; return `<div class="card copt${on ? ' open' : ''}" id="copt-${k}" data-copt="${k}"><button type="button" class="copthead" id="copth-${k}" data-coptbtn="${k}" aria-expanded="${on}" aria-controls="coptb-${k}"><span class="coptico">${TAB_ICON[ic]}</span><span class="copttxt"><b>${t}</b><span class="small muted">${d}</span></span><span class="coptchev" aria-hidden="true"></span></button><div class="coptbody" id="coptb-${k}" role="region" aria-labelledby="copth-${k}"${on ? '' : ' hidden'}>${body[k]}</div></div>`; }).join('');
}
function setCreateOpen(k, scroll) {
  createOpen = CREATE_OPTS.some(x => x[0] === k) ? k : null;
  try { if (createOpen) sessionStorage.setItem('pz-create-open', createOpen); else sessionStorage.removeItem('pz-create-open'); } catch (e) { }
  document.querySelectorAll('.copt').forEach(c => { const on = c.dataset.copt === createOpen; c.classList.toggle('open', on); const b = c.querySelector('.copthead'); if (b) b.setAttribute('aria-expanded', String(on)); const bd = c.querySelector('.coptbody'); if (bd) bd.hidden = !on; });
  if (createOpen && scroll) { const c = $('#copt-' + createOpen); if (c && c.scrollIntoView) c.scrollIntoView({ block: 'nearest' }); }
}
function bindCreateHub() { document.querySelectorAll('[data-coptbtn]').forEach(b => { b.onclick = () => setCreateOpen(createOpen === b.dataset.coptbtn ? null : b.dataset.coptbtn, true); }); }
function playJoinHTML() {
  return `<div class="card" id="playjoin"><div class="row"><span class="grow small muted">Got a session link in a text or chat?</span><button class="btn sec" id="joinsess" type="button" aria-expanded="false" aria-controls="joinbox">🔗 Join session</button></div>
  <div id="joinbox" class="joinbox" hidden><p class="small muted">Paste a player, spectator or organizer link you got for a session. It opens here and is saved to this device's list.</p><div class="row"><input id="joinurl" class="grow" type="text" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Paste the session link" aria-label="Session link"><button class="btn sm" id="joingo" type="button">Open</button></div><p class="small err" id="joinerr" role="alert" hidden></p></div>
  ${privacyHTML()}</div>`;
}
const privacyHTML = () => `<p class="small muted" id="privacyline">Pickleball Zero uses no cookies or tracking. It saves your session and poll lists, settings, and the player name and skill ratings you use in your browser on this device (and, if you link devices or turn on a recovery code, an encrypted copy that only your devices and your code can read), and you can remove them anytime.</p>`;
// ---------- PP-54: Settings tab (profile on this phone, devices, theme, terms, version)
// "Your profile" shows what pz-profile holds (name, gender, doubles and singles level) and edits it through the same helpers the sign-up and poll cards use.
let setEdit = false, setDraft = null;
const GENDER_WORD = { M: 'Male', F: 'Female', '': 'Not set' };
function profileCardHTML() {
  const p = profile();
  if (!setEdit) {
    return `<div class="card" id="setprofile"><h2>👤 Your profile</h2>
    <p class="small muted">Saved on this device, and copied to your linked devices and your recovery copy if you use them. It fills in your name and skill level when you join a session or answer a poll, and your usual times can mark a poll for you with one tap.</p>
    <dl class="setlist"><div><dt>Name</dt><dd id="pf-name">${p.name ? esc(p.name) : '<span class="muted">Not set</span>'}</dd></div><div><dt>Gender</dt><dd id="pf-gender">${GENDER_WORD[p.g]}</dd></div><div><dt>Doubles level</dt><dd id="pf-dr">${p.dr == null ? 'Not rated' : fmtRating(p.dr)}</dd></div><div><dt>Singles level</dt><dd id="pf-sr">${p.sr == null ? 'Not rated' : fmtRating(p.sr)}</dd></div><div><dt>Usual availability</dt><dd id="pf-av">${p.avh.length ? esc(usualSummaryH(p.avh)) : '<span class="muted">Not set</span>'}</dd></div></dl>
    <div class="row"><button type="button" class="btn sec" id="pf-edit">Edit</button></div>${REMOTE ? gearHTML() : ''}</div>`;
  }
  return `<div class="card" id="setprofile"><h2>👤 Your profile</h2>
    <label for="pf-nameinp"><b>Name</b></label>
    <input id="pf-nameinp" class="setinput" type="text" autocomplete="off" maxlength="30" placeholder="Your name" value="${esc(setDraft.name)}">
    <div class="row pgend" style="margin-top:10px"><span class="small muted grow">Gender (for mixed pairing, optional)</span>${genderPickHTML('data-sg', setDraft.g, 'Gender (optional)')}</div>
    <p class="small muted" style="margin:10px 0 4px">Self-reported skill level. NR = not rated.</p>${rpHTML('settings')}
    ${availEditHTML(setDraft.avh)}
    <div class="small warnbox" id="pf-err" role="alert" hidden></div>
    <div class="row" style="margin-top:10px"><button type="button" class="btn grow" id="pf-save">Save profile</button><button type="button" class="btn sec" id="pf-cancel">Cancel</button></div></div>`;
}
// PP-61: paddle bag and preferences (saved right away, no Edit step).
function gearHTML() {
  const g = gear();
  const rows = g.paddles.map((x, i) => { const d = x === g.defaultPaddle; return `<li class="padrow${d ? ' def' : ''}" data-paddle="${esc(x)}"><span class="grow padname">${esc(x)}</span>${d ? '<span class="pill ok paddef">Default</span>' : `<button type="button" class="btn sec sm" data-paddef="${i}" aria-label="Make ${esc(x)} the default paddle">Make default</button>`}<button type="button" class="btn bad sm padrm" data-padrm="${i}" aria-label="Remove ${esc(x)}">Remove</button></li>`; }).join('');
  return `<div class="pfgear" id="pf-gear"><h3>🏓 Paddle bag</h3>
  ${rows ? `<ul class="padlist" id="pf-padlist">${rows}</ul>` : '<p class="small muted" id="pf-padempty">No paddles yet. Add the ones you play with; the first one becomes your default.</p>'}
  <div class="row padadd"><input id="pf-padinp" class="grow" type="text" maxlength="${PADDLE_MAX}" autocomplete="off" placeholder="Paddle name" aria-label="Paddle name"><button type="button" class="btn sec" id="pf-padadd">Add</button></div>
  <p class="small err" id="pf-paderr" role="alert" hidden></p>
  <h3>Preferences</h3>
  <label class="chk tgl" for="pf-rated"><input type="checkbox" id="pf-rated"${g.ratedInterest ? ' checked' : ''}><span>Interested in ${esc(ratedPlural())}</span></label>
  <label class="chk tgl" for="pf-histopt"><input type="checkbox" id="pf-histopt"${g.historyOptIn ? ' checked' : ''}><span>Show my game history<br><span class="small muted">Off by default. Off only hides the History tab: your games keep being saved and nothing is deleted.</span></span></label></div>`;
}
function bindGear() {
  const box = $('#pf-gear'); if (!box) return;
  const inp = $('#pf-padinp'), err = $('#pf-paderr');
  const add = () => {
    const n = cleanPaddle(inp.value), g = gear(); err.hidden = true;
    const bad = !n ? 'Type a paddle name.' : g.paddles.some(x => x.toLowerCase() === n.toLowerCase()) ? 'That paddle is already in your bag.' : g.paddles.length >= BAG_MAX ? 'Your bag is full (' + BAG_MAX + ' paddles).' : '';
    if (bad) { err.hidden = false; err.textContent = bad; inp.focus(); return; }
    saveGear({ paddles: g.paddles.concat(n), defaultPaddle: g.defaultPaddle || n }); toast('Paddle added'); const i2 = $('#pf-padinp'); if (i2) i2.focus();
  };
  $('#pf-padadd').onclick = add; inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
  box.querySelectorAll('[data-paddef]').forEach(b => b.onclick = () => { const g = gear(), x = g.paddles[+b.dataset.paddef]; if (x) { saveGear({ defaultPaddle: x }); toast('Default paddle: ' + x); } });
  box.querySelectorAll('[data-padrm]').forEach(b => b.onclick = () => {
    const g = gear(), i = +b.dataset.padrm, x = g.paddles[i]; if (x == null) return;
    const rest = g.paddles.filter((_, j) => j !== i), def = x === g.defaultPaddle ? (rest[i] || rest[i - 1] || null) : g.defaultPaddle;
    saveGear({ paddles: rest, defaultPaddle: def }); toast('Paddle removed');
  });
  $('#pf-rated').onchange = e => { saveGear({ ratedInterest: e.target.checked }); toast(e.target.checked ? 'Interested in ' + ratedPlural() : 'Not looking for ' + ratedPlural()); };
  $('#pf-histopt').onchange = e => { saveGear({ historyOptIn: e.target.checked }); toast(e.target.checked ? 'Game history on' : 'Game history hidden. Your games are kept.'); };
}
// Usual availability editor: one row per day (Monday first), three toggles per row, each at least 48 px tall.
// PP-66: the toggles edit hours (avh). A block is pressed when all of its hours are saved, "mixed" (half filled) when only
// some are (hours saved from a poll answer); tapping a pressed block clears its hours, tapping any other block fills it.
const avPressed = (set, d, b) => { const st = blockState(set, d, b); return st === 'on' ? 'true' : st === 'part' ? 'mixed' : 'false'; };
const avAria = (set, d, b) => AV_DL[d] + ' ' + AV_BLOCKS[b][0].toLowerCase() + (blockState(set, d, b) === 'part' ? ', partly: ' + dayHoursText(dayHours(set, d).filter(x => x >= AVB_HOURS[b][0] && x < AVB_HOURS[b][1])) : '');
function availEditHTML(avh) {
  const on = new Set(avhClean(avh)), anyPart = AV_DAYS.some(d => [0, 1, 2].some(b => blockState(on, d, b) === 'part'));
  return `<fieldset class="avset" id="pf-av-edit"><legend><b>Usual availability</b> <span class="small muted">(optional)</span></legend>
  <p class="small muted" style="margin:2px 0 8px">Tap the times you can usually play. On a Find a time poll, “Apply my usual times” marks the matching hours for you (you still send your answer yourself). After you answer a poll, you can save its hours here too.</p>
  <div class="avtbl" role="group" aria-label="Usual availability"><span class="avh"></span>${AV_BLOCKS.map(([l, s]) => `<span class="avh">${l}<small>${s}</small></span>`).join('')}
  ${AV_DAYS.map(d => `<span class="avday" title="${AV_DL[d]}">${AV_DS[d]}</span>` + [0, 1, 2].map(b => `<button type="button" class="avc" data-av="${d * 3 + b}" aria-pressed="${avPressed(on, d, b)}" aria-label="${esc(avAria(on, d, b))}"></button>`).join('')).join('')}</div>
  <p class="small muted avpartnote" id="pf-avpart"${anyPart ? '' : ' hidden'}><span class="avkey" aria-hidden="true"></span> Half filled = some hours of that block, saved from a poll. Tap it to fill the whole block.</p>
  <div class="row" style="margin-top:8px"><span class="small muted grow" id="pf-avsum">${on.size ? esc(usualSummaryH([...on])) : 'Not set'}</span><button type="button" class="btn sec sm" id="pf-avclear">Clear times</button></div></fieldset>`;
}
function bindProfileCard() {
  const card = $('#setprofile'); if (!card) return;
  bindGear();
  const redraw = () => { card.outerHTML = profileCardHTML(); bindProfileCard(); };
  const eb = $('#pf-edit'); if (eb) eb.onclick = () => { const p = profile(); delete RPS.settings; rpState('settings', { dr: p.dr, sr: p.sr }); setDraft = { name: p.name, g: p.g, avh: p.avh.slice() }; setEdit = true; redraw(); const i = $('#pf-nameinp'); if (i) i.focus(); };
  const inp = $('#pf-nameinp'); if (!inp) return;
  inp.oninput = () => { setDraft.name = inp.value; };
  card.querySelectorAll('[data-sg]').forEach(b => b.onclick = () => { setDraft.g = b.dataset.sg; card.querySelectorAll('[data-sg]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.sg === setDraft.g))); });
  rpBind(card);
  const avSync = () => {
    const s = new Set(setDraft.avh); let part = false;
    card.querySelectorAll('[data-av]').forEach(x => { const v = +x.dataset.av, d = Math.floor(v / 3), b = v % 3; x.setAttribute('aria-pressed', avPressed(s, d, b)); x.setAttribute('aria-label', avAria(s, d, b)); if (blockState(s, d, b) === 'part') part = true; });
    const pn = $('#pf-avpart'); if (pn) pn.hidden = !part;
    const sm = $('#pf-avsum'); if (sm) sm.textContent = s.size ? usualSummaryH(setDraft.avh) : 'Not set';
  };
  card.querySelectorAll('[data-av]').forEach(b => b.onclick = () => {
    const v = +b.dataset.av, d = Math.floor(v / 3), bl = v % 3, s = new Set(setDraft.avh), hs = blockHrs(d, bl);
    if (blockState(s, d, bl) === 'on') hs.forEach(x => s.delete(x)); else hs.forEach(x => s.add(x));
    setDraft.avh = avhClean([...s]); avSync();
  });
  const avc = $('#pf-avclear'); if (avc) avc.onclick = () => { setDraft.avh = []; avSync(); };
  $('#pf-cancel').onclick = () => { setEdit = false; setDraft = null; delete RPS.settings; redraw(); };
  $('#pf-save').onclick = () => {
    const err = $('#pf-err'), name = window.PLEngine.cleanName(setDraft.name, 30);
    const bad = !name || name.length < 2 ? 'Type your name (at least 2 characters).' : rpErr('settings') ? 'Fix the level first: a number from 2.000 to 8.000, or pick a level.' : '';
    if (bad) { err.hidden = false; err.textContent = bad; return; }
    const st = RPS.settings;
    saveProfile(st.dr, st.sr, name, setDraft.g, undefined, setDraft.avh); LS.set('pz-last-name', name);
    setEdit = false; setDraft = null; delete RPS.settings; redraw(); toast('Profile saved');
  };
}
const themeNow = () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
function appearanceHTML() {
  const t = themeNow();
  return `<div class="card" id="setlook"><h2>🎨 Appearance</h2><div class="row"><span class="grow">Theme</span><div class="seg" role="group" aria-label="Theme">${[['light', 'Light'], ['dark', 'Dark']].map(([k, l]) => `<button type="button" data-themepick="${k}" aria-pressed="${t === k}">${l}</button>`).join('')}</div></div></div>`;
}
function aboutHTML() {
  const href = (window.PZTerms && window.PZTerms.termsUrl) ? window.PZTerms.termsUrl() : 'terms.html';
  const ext = href.indexOf('terms.html') >= 0;
  const bt = /^\d{10}$/.test(BUILD_V) ? new Date(+BUILD_V * 1000).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '';
  return `<div class="card" id="setabout"><h2>ℹ️ About</h2><div class="row"><a class="btn sec" id="termslink" href="${esc(href)}"${ext ? ' target="_blank" rel="noopener"' : ''}>Terms of Use</a></div>
    <p class="small muted" id="appver" style="margin-bottom:0">Version ${esc(BUILD_V)}${bt ? ' · ' + esc(bt) : ''}</p></div>`;
}
function dataInfoHTML() {
  return `<div class="card" id="setdata"><details class="datainfo" id="datainfo"><summary><span class="dsico" aria-hidden="true">\u{1F512}</span> How your data is stored</summary>
  <p class="small muted">There are no accounts. Here is where each kind of information lives.</p>
  <h3>On this phone</h3>
  <p>Your list of sessions, leagues and polls (with the organizer links you hold), the player you picked in each session, your poll answers, your profile (name, gender, skill level, usual availability by the hour, paddle bag and game preferences), your Play History, your theme choice and any scores waiting to be sent when there is no signal. These are saved in this browser on this phone. Nothing here is sent anywhere unless a section below says so. When you join a session or answer a poll, the name and skill level you give become part of that session or poll on the server.</p>
  <h3>On your linked devices</h3>
  <p>If you link devices (Your devices, above), they share what you organize (with the organizer links), the sessions you joined or follow (with the player you picked, so the other device shows who you are and can act as that player), your poll answers, your profile and your Play History. The copy is encrypted on your devices before it is uploaded, so the server only keeps scrambled data that it cannot read. If two devices picked different players in the same session, or answered a poll as different people, each device keeps its own. Play History is combined, so no game is lost. Your theme choice stays on each device.</p>
  <h3>Your recovery code</h3>
  <p>Turning on the recovery code (Backup and recovery, above) keeps one more encrypted copy online: your Play History, profile, sign-ups, poll answers, lists and your device link. You get one code to save. On a new or cleared device, enter it in Settings and everything comes back, including the link to your other devices. Nobody can read the copy without the code, not even the site owner. If the code is lost and every device is cleared, the copy cannot be opened. A backup code you saved before is your recovery code now and works the same. When you unlink a device, the code changes and the old one stops working, so save the new one.</p>
  <h3>On the server</h3>
  <ul class="datalist"><li>Sessions: the name, date, location, players, games, scores and who is going. Anyone who has a session link can see it. That is how everyone's phones show the same session.</li>
  <li>Poll answers: the name and free hours each person gave. The organizer sees them.</li>
  <li>The encrypted copies above: the linked-devices copy and the recovery copy, if you turn them on. Only a device that has your link or your recovery code can read them. Recovery copies that nobody opens for a year are removed.</li></ul>
  <h3>If you do not visit for a while</h3>
  <p>Browsers can clear a website's saved data on their own. On iPhone, Safari clears it after about a week without a visit, unless the site was added to the Home Screen. Other browsers, such as Chrome on Android, normally keep it, but can clear it when the phone is running low on space. Adding the site to your Home Screen makes clearing less likely. Either way, your recovery code brings everything back.</p>
  <h3>If you clear your cache or website data</h3>
  <ul class="datalist"><li>Clearing only the cache (temporary files) normally keeps your lists and history. It removes the saved copy of the app that lets it open with no signal, and that copy is downloaded again the next time you are online.</li>
  <li>Clearing website data (on iPhone, Clear History and Website Data; on Android, Cookies and site data) removes everything saved on this phone for this site: your lists and organizer links, the players you picked, your poll answers, your profile, your Play History, your recovery code and your device link.</li>
  <li>What stays: sessions and polls on the server, which anyone with their link can still open, and everything on your linked devices. To get it all back on this phone, enter your recovery code in Settings, or use Link another device from a device that still has it. A Play History Export file can also be imported.</li></ul>
  <p class="small muted">Before you clear anything: turn on the recovery code and save the code, or link your other devices.</p>
  <h3>Add this site to your Home Screen</h3>
  <details class="datasteps" id="hs-iphone"><summary>iPhone</summary><ol><li>Open this page in Safari.</li><li>Tap the Share button (a square with an arrow pointing up).</li><li>Scroll down and tap Add to Home Screen, then tap Add.</li><li>Open the app from the new icon.</li></ol></details>
  <details class="datasteps" id="hs-android"><summary>Android</summary><ol><li>Open this page in Chrome.</li><li>Tap the menu button (three dots).</li><li>Tap Add to Home screen (or Install app), then confirm.</li><li>Open the app from the new icon.</li></ol></details>
  <p class="small muted">An app opened from the Home Screen keeps its own storage, separate from the browser, so it starts empty. Enter your recovery code there, or use Paste a device link (Your devices) with a link from your browser, and everything comes over.</p>
  </details></div>`;
}
function settingsHTML() { return profileCardHTML() + unreadCardHTML() + (syncOn() ? window.PLSync.homeHTML() : '<div class="card"><p class="muted">Device linking is not available right now.</p></div>') + (window.PLHistory && window.PLHistory.settingsHTML ? window.PLHistory.settingsHTML() : '') + dataInfoHTML() + appearanceHTML() + aboutHTML(); }
function bindSettings() {
  bindProfileCard();
  bindUnreadCard();
  if (window.PLHistory && window.PLHistory.bindSettings) window.PLHistory.bindSettings();
  document.querySelectorAll('[data-themepick]').forEach(b => b.onclick = () => { LS.set('pz-theme', b.dataset.themepick); applyTheme(); });
}

const TAB_KEY = 'pz-home-tab';
const tabOk = t => HOME_TABS.some(x => x[0] === t);
// The Devices tab became Settings (PP-54); the Sessions, Leagues and Polls tabs became Play (PP-57). Old links and a saved tab still land on the right tab.
const tabAlias = t => t === 'devices' ? 'settings' : (t === 'sessions' || t === 'leagues' || t === 'polls') ? 'play' : t;
function hashTab() { if (/^#\/history\/(restore|backup)\/?$/.test(location.hash)) return 'settings'; if (/^#\/history\/?$/.test(location.hash)) return 'history'; const m = location.hash.match(/^#\/home\/([a-z]+)(?:\/(session|poll|league))?\/?$/); if (m && m[2] && m[1] !== 'create') return null; const t = m && tabAlias(m[1]); return t && tabOk(t) ? t : null; } // PP-51: #/history and #/history/restore show the main screen on the History tab
function storedTab() { try { let t = localStorage.getItem(TAB_KEY); try { t = JSON.parse(t); } catch (e) { } t = tabAlias(t); return tabOk(t) ? t : 'play'; } catch (e) { return 'play'; } }
function homeTabsBarHTML() {
  return '<div class="hometabs" id="hometabs" role="tablist" aria-label="Main sections">' + HOME_TABS.map(([k, l]) => '<button type="button" role="tab" class="hometab" id="tab-' + k + '" data-tab="' + k + '" aria-controls="panel-' + k + '" aria-selected="false" tabindex="-1"><span class="htico">' + TAB_ICON[k] + (k === 'play' && unreadOn() && unreadSet.size ? DOT_TAB : '') + '</span><span class="htlbl">' + l + '</span></button>').join('') + '</div>';
}
function homeTabsRest() {
  const hist = window.PLHistory ? window.PLHistory.homeHTML() : '';
    const panel = (k, inner, empty) => '<div class="homepanel" data-panel="' + k + '" role="tabpanel" id="panel-' + k + '" aria-labelledby="tab-' + k + '" hidden>' + (inner || '<div class="card"><p class="muted">' + empty + '</p></div>') + '</div>';
  return panel('history', hist, 'Play History is not available right now.') + panel('create', createHubHTML(), '') + panel('settings', settingsHTML(), 'Settings are not available right now.') + homeTabsBarHTML();
}
function applyHomeTab() {
  const fromHash = hashTab();
  const t = fromHash || storedTab();
  if (fromHash) { try { localStorage.setItem(TAB_KEY, fromHash); } catch (e) { } }
  const lm = location.hash.match(/^#\/home\/(sessions|leagues|polls)\/?$/); if (lm) { try { history.replaceState(null, '', '#/home/play'); } catch (e) { } } // an old tab link shows as Play
  const cm = location.hash.match(/^#\/home\/create\/(session|poll|league)\/?$/); if (cm) setCreateOpen(cm[1], false);
  document.querySelectorAll('.homepanel').forEach(pn => { pn.hidden = pn.dataset.panel !== t; });
  document.querySelectorAll('.hometab').forEach(b => { const on = b.dataset.tab === t; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; });
  document.body.classList.add('hometabbed');
}
function bindHomeTabs() {
  const bars = [...document.querySelectorAll('.hometabs')];
  bars.forEach(bar => {
    const tabs = [...bar.querySelectorAll('.hometab')];
    tabs.forEach((b, i) => {
      b.onclick = () => goTab(b.dataset.tab);
      b.onkeydown = e => {
        let j = null;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % tabs.length;
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') j = 0; else if (e.key === 'End') j = tabs.length - 1;
        if (j == null) return;
        e.preventDefault(); goTab(tabs[j].dataset.tab); const nb = document.querySelector('.hometabs:not(.bottom) .hometab[data-tab="' + tabs[j].dataset.tab + '"]') || tabs[j]; nb.focus();
      };
    });
  });
}
function goTab(t) {
  if (!tabOk(t)) return;
  try { localStorage.setItem(TAB_KEY, t); } catch (e) { }
  if (location.hash !== '#/home/' + t) history.pushState(null, '', '#/home/' + t);
  applyHomeTab();
  window.scrollTo(0, 0);
  if (t === 'play') refreshPlay();
}
function homeTabKeyboard() {
  const typing = () => { const a = document.activeElement; return !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && !/^(checkbox|radio|button|submit|file)$/.test(a.type || '')); };
  const upd = () => document.body.classList.toggle('kbopen', typing());
  document.addEventListener('focusin', () => setTimeout(upd, 0));
  document.addEventListener('focusout', () => setTimeout(upd, 50));
}
if (REMOTE) homeTabKeyboard();
function renderHome() {
  $('#sessname').textContent = '';
  // Multi-phone: Play (the grouped list and Join session), then History, Create, Settings and the tab bar.
  // The one-device build keeps its single home card with the session list under it.
  app.innerHTML = REMOTE
    ? '<div class="homepanel" data-panel="play" role="tabpanel" id="panel-play" aria-labelledby="tab-play">' + homeListHTML() + playJoinHTML() + '</div>' + homeTabsRest()
    : `<div class="card"><h1>🏓 Pickleball Zero</h1>${sessionCreateHTML()}${privacyHTML()}</div>${homeListHTML()}`;
  bindMineList();
  if (syncOn()) window.PLSync.bindHome();
  if (leaguesOn()) window.PLLeagueUI.bindHome(leagueHelpers());
  if (pollsOn()) window.PLPollUI.bindHome(pollHelpers());
  playRefAt = Date.now();
  if (REMOTE && LS.get('pz-mine', []).length) { refreshMineList(); refreshDetails(); }
  if (REMOTE) { bindHomeTabs(); bindCreateHub(); applyHomeTab(); bindSettings(); bindGoHome(); }
  if (REMOTE && window.PLHistory && window.PLHistory.bindHome) window.PLHistory.bindHome();
  bindJoinSession();
  $('#create').onclick = async () => { const raw = $('#newname').value; const name = (window.PLEngine && window.PLEngine.cleanName ? window.PLEngine.cleanName(raw, 60) : raw.trim()) || 'Pickleball Zero'; try { const gb = app.querySelector('[data-newgt][aria-pressed=true]'); const gameType = gb ? gb.dataset.newgt : 'doubles'; const j = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ name, gameType }) }); rememberSession(j.id, j.key, name); go(sl(j.id, 'admin', j.key)); } catch (e) { toast((e && e.message) || 'Could not create the session.', 5000); } };
  const fi = $('#csvfile'); if (fi) fi.onchange = () => { if (fi.files && fi.files[0]) importCsvFile(fi.files[0]).finally(() => { fi.value = ''; }); };
  app.querySelectorAll('[data-newgt]').forEach(b => b.onclick = () => app.querySelectorAll('[data-newgt]').forEach(x => x.setAttribute('aria-pressed', String(x === b))));
  $('#demo').onclick = async () => {
    const j = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ name: 'DEMO – sample names', demo: true }) });
    KEY = j.key; route = { id: j.id };
    const names = 'Ava F,Mia F,Zoe F,Lily F,Nora F,Ruby F,Ivy F,Leo M,Max M,Sam M,Ben M,Eli M,Jay M'.split(',').map(x => { const [n, g] = x.split(' '); return { name: n, g }; });
    await api('/api/s/' + j.id + '/action', { method: 'POST', body: JSON.stringify({ type: 'addPlayers', players: names }) });
    await api('/api/s/' + j.id + '/action', { method: 'POST', body: JSON.stringify({ type: 'setCourts', courts: [6, 7, 8] }) });
    const st = await api('/api/s/' + j.id);
    const id = n => st.players.find(p => p.name === n).id;
    await api('/api/s/' + j.id + '/action', { method: 'POST', body: JSON.stringify({ type: 'setTeam', p1: id('Ava'), p2: id('Leo') }) });
    await api('/api/s/' + j.id + '/action', { method: 'POST', body: JSON.stringify({ type: 'setTeam', p1: id('Mia'), p2: id('Max') }) });
    rememberSession(j.id, j.key, 'DEMO – sample names'); go(sl(j.id, 'admin', j.key));
  };
}

// ---------- LEAGUES (multi-phone only; the pages live in live/league.js)
function leagueHelpers() {
  return { app, $, esc, LS, toast, qrImg, medalIcon, api, rememberSession, HOME, rerenderHomeList,
    cleanName: (v, n) => (window.PLEngine && window.PLEngine.cleanName ? window.PLEngine.cleanName(v, n) : String(v || '').trim().slice(0, n)),
    orgLink: { html: (key, url, label, redraw) => orgLinkHTML(key, url, label, redraw), bind: (key, url, label, cp) => orgLinkBind(key, url, label, cp), left: key => orgLinkLeft(key), hide: () => orgLinkHide(false) },
    copy: (t, org) => { const msg = org ? 'League organizer link copied. Anyone with it can change or delete this league. Share only with people you trust.' : 'Link copied'; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast(msg, org ? 6000 : 2600)).catch(() => { prompt(org ? 'League organizer link (keep private):' : 'Copy this link:', t); }); },
    setHeader: name => { $('#sessname').textContent = name || ''; } };
}
const leaguesOn = () => REMOTE && !!window.PLLeagueUI && !!window.PLLeagueCalc;
// ---------- FIND A TIME polls (multi-phone only; the pages live in live/poll.js)
function pollHelpers() {
  return Object.assign(leagueHelpers(), { sl, go, fmtWhen, sessionBucket, cardDetailHTML, ansBadgeHTML, todayStr, derivePlayerCode, rerenderHomeList, unreadDot, markPoll,
    copy: (t, org) => { const msg = org ? 'Poll organizer link copied. Anyone with it can see every answer and create sessions. Keep it private.' : 'Copied'; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast(msg, org ? 6000 : 2600)).catch(() => { prompt(org ? 'Poll organizer link (keep private):' : 'Copy this:', t); }); } });
}
const pollsOn = () => REMOTE && !!window.PLPollUI;

// ---------- boot
function renderTermsPage() {
  document.body.classList.remove('tv');
  const href = (window.PZTerms && window.PZTerms.termsUrl) ? window.PZTerms.termsUrl() : 'terms.html';
  const back = LOCAL ? '<p><a href="#/admin">Back to the app</a></p>' : '<p><a href="./">Back to the app</a></p>';
  app.innerHTML = `<div class="terms-doc">${back}<div id="termsbody"></div></div>`;
  if (window.PZTerms && window.PZTerms.renderInto) window.PZTerms.renderInto($('#termsbody'));
  else app.querySelector('#termsbody').innerHTML = `<p><a href="${esc(href)}">Open the Terms of Use</a></p>`;
}
function boot() {
  if (window.PLLeagueUI) window.PLLeagueUI.stop();
  if (window.PLPollUI) window.PLPollUI.stop();
  route = parseRoute();
  if (route.view === 'terms') { renderTermsPage(); return; }
  if (window.PZTerms && !window.PZTerms.ok()) { window.PZTerms.ensure(() => boot()); return; }
  if (syncOn() && window.PLSync.isLinkRoute()) { route = { view: 'link' }; $('#sessname').textContent = ''; window.PLSync.renderJoin(); return; }
  if (leaguesOn() && window.PLLeagueUI.matchWith(leagueHelpers())) { route = { view: 'league' }; window.PLLeagueUI.boot(leagueHelpers()); return; }
  if (pollsOn() && window.PLPollUI.matchWith(pollHelpers())) { route = { view: 'poll' }; window.PLPollUI.boot(pollHelpers()); return; }
  if (REMOTE && window.PLHistory && window.PLHistory.isRoute()) { route = { view: 'history' }; $('#sessname').textContent = ''; document.title = 'Play History · Pickleball Zero'; window.PLHistory.render(); return; }
  document.body.classList.remove('hometabbed');
  if (route.view === 'home') { renderHome(); return; }
  KEY = route.key;
  if (route.view === 'admin' && !KEY) { app.innerHTML = `<div class="card"><h1>Organizer key missing</h1><p>Open the full organizer link (it ends in <code>?key=…</code>). <a href="${sl(route.id)}">Spectator view</a></p></div>`; return; }
  if (REMOTE && route.view === 'watch') { if (!route.note) route.note = SPECTATOR_NOTE; normalizeSpectatorUrl(); }
  if (REMOTE && route.view === 'player') {
    const r0 = route;
    app.innerHTML = '<div class="card"><p class="muted">Loading…</p></div>';
    resolvePlayerAccess().then(() => { if (route === r0) bootLoad(); });
    return;
  }
  bootLoad();
}
function bootLoad() {
  const bootId = route.id, bootView = route.view;
  load().then(st => {
    if (!route || route.id !== bootId || route.view !== bootView) return;
    if (st === 'ok' && S && (route.view === 'admin' || route.view === 'player' || route.view === 'watch')) {
      rememberSession(route.id, route.view === 'admin' ? KEY : null, S.name, route.view === 'admin' ? 'organizer' : route.view === 'watch' ? 'spectator' : 'player', route.view === 'player' ? route.pcode : null,
        { date: S.date || null, time: S.time || null, ended: !!S.ended, started: S.rounds.some(r => r.status !== 'upcoming') });
    }
    if ((st === 'ok' || st === 'offline' || st === 'error') && route.view !== 'print') startLive(); // offline/error: polling reconnects when the signal is back
    let notes = null;
    try { notes = JSON.parse(sessionStorage.getItem('pz-import-notes') || 'null'); sessionStorage.removeItem('pz-import-notes'); } catch (e) { }
    if (!notes && S && S.importNotes) notes = S.importNotes;
    if (notes && notes.length) showImportNotes(notes);
  });
}
window.addEventListener('popstate', () => { if (route && route.view === 'home' && document.getElementById('hometabs')) applyHomeTab(); });
if (LOCAL || REMOTE) window.addEventListener('hashchange', () => { orgLinkHide(false); document.body.classList.remove('tv', 'watch'); S = null; stopLive(); boot(); });
// "Stay in sync" (multi-phone build only): organizer lists follow the organizer across linked devices.
function syncOn() { return REMOTE && !!window.PLSync && !!(window.crypto && crypto.subtle); }
if (syncOn()) window.PLSync.init({ app, $, esc, LS, toast, qrImg, abs, rpc: (fn, a) => window.PLRemote.rpc(fn, a),
  goHome: () => { S = null; stopLive(); boot(); },
  onLinkPage: () => { route = { view: 'link' }; $('#sessname').textContent = ''; },
  onChange: force => { if (!route || route.view !== 'home') return; const a = document.activeElement; if (!force && a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.value) { setTimeout(() => window.PLSync.schedule(2000), 0); return; } renderHome(); } });
if (REMOTE && window.PLHistory) window.PLHistory.init({ app, $, esc, LS, toast, qrImg, rpc: (fn, a) => window.PLRemote.rpc(fn, a), refreshHome: () => { if (route && route.view === 'home') renderHome(); else if (window.PLHistory.render) window.PLHistory.render(); } });
boot();
})();
