// League pages (multi-phone only): #/l/<id> is the public (spectator) view, #/l/<id>/admin?key=… is the league organizer.
// A league links weekly sessions; standings are computed here from the weeks' results (see league-calc.js).
// app.js hands over its helpers (h) so this file reuses the same escaping, storage, toasts, links and QR codes.
(function () {
'use strict';
const ID = '[a-f0-9]{32}';
const C = () => window.PLLeagueCalc;
const rpc = (fn, args) => window.PLRemote.rpc(fn, args);
let h = null, L = null, R = null, pollT = null, lastSig = '', pending = false, busy = false;

function match() {
  const hs = (location.hash || '').replace(/^#/, ''); const i = hs.indexOf('?');
  const p = i >= 0 ? hs.slice(0, i) : hs, q = new URLSearchParams(i >= 0 ? hs.slice(i) : '');
  const m = p.match(new RegExp('^/l/(' + ID + ')(?:/(admin))?/?$'));
  if (!m) return null;
  const id = m[1]; const admin = m[2] === 'admin';
  if (q.get('key')) h.LS.set('pz-lkey-' + id, q.get('key'));
  return { id, admin, key: admin ? (q.get('key') || h.LS.get('pz-lkey-' + id, null)) : null };
}
const ll = (id, key) => '#/l/' + id + (key ? '/admin?key=' + encodeURIComponent(key) : '');
const absL = u => location.origin + location.pathname + u;
const pct1 = x => (Math.round(x * 1000) / 10).toFixed(1) + '%';
const sf2 = x => { const v = Math.round(x * 100) / 100; return (v > 0 ? '+' : '') + (Object.is(v, -0) ? 0 : v).toFixed(2); };
const pts = x => (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '');
const ss = { get: (k, d) => { try { const v = sessionStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set: (k, v) => { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch (e) { } } };

// ---------- this device's league list ("pz-leagues"), kept apart from the session list so older pages never mix them up.
// Role precedence matches sessions: organizer beats spectator; a spectator visit never drops a saved organizer key.
function remember(id, key, name, role) {
  const l = h.LS.get('pz-leagues', []); const prev = l.find(x => x.id === id);
  const rank = { spectator: 1, organizer: 3 };
  const prevRole = prev ? prev.role : null;
  const nextRole = (rank[role] || 0) > (rank[prevRole] || 0) ? role : (prevRole || role);
  const nextKey = nextRole === 'organizer' ? (key || (prev && prev.key) || null) : null;
  const entry = { id, name: name || (prev && prev.name) || 'League', role: nextRole, key: nextKey, at: Date.now() };
  h.LS.set('pz-leagues', [entry].concat(l.filter(x => x.id !== id)).slice(0, 30));
  if (nextKey) h.LS.set('pz-lkey-' + id, nextKey);
}
function forget(id) {
  h.LS.set('pz-leagues', h.LS.get('pz-leagues', []).filter(x => x.id !== id));
  try { localStorage.removeItem('pz-lkey-' + id); } catch (e) { }
}
function homeRow(x, state) {
  const org = x.role === 'organizer' && x.key;
  const sub = state === 'gone' ? `<span class="small minerow-gone">No longer available</span>` : state === 'error' ? `<span class="small muted">Couldn’t check this league</span>` : `<span class="small muted">${h.esc(x.at ? new Date(x.at).toLocaleDateString() : '')}</span>`;
  const rm = `<button type="button" class="btn sec sm minerm" data-lforget="${h.esc(x.id)}" aria-label="Remove ${h.esc(x.name)} from this device">×</button>`;
  const links = state === 'gone' ? `<button type="button" class="btn sm sec" data-lforget="${h.esc(x.id)}">Remove</button>`
    : (org ? `<a class="btn sm" href="${ll(x.id, x.key)}">Organize</a><a class="btn sec sm" href="${ll(x.id)}">Spectator view</a>${rm}` : `<a class="btn sm" href="${ll(x.id)}">Spectator view</a>${rm}`);
  return `<div class="row minerow lgrow" data-lid="${h.esc(x.id)}"><span class="grow"><a class="mineopen" href="${org ? ll(x.id, x.key) : ll(x.id)}"><b>${h.esc(x.name)}</b></a> <span class="pill ptype">League</span> <span class="pill role-${org ? 'organizer' : 'spectator'}">${org ? 'Organizer' : 'Spectator'}</span><br>${sub}</span><span class="mineacts">${links}</span></div>`;
}
// PP-57: the league list is on the Play tab (app.js groups it, hidden when empty); creating a league is on the Create tab.
function createHTML() {
  return `<div class="createform" id="leaguecard"><p class="small muted">Link weekly sessions into one league with overall standings: league points each week, plus best-weeks tables.</p>
  <div class="row"><input id="newleague" placeholder="League name (e.g. Winter League)" class="grow" aria-label="League name" maxlength="60"><button class="btn" id="createleague">Create league</button></div></div>`;
}
function playItems() { return h.LS.get('pz-leagues', []).map(x => ({ id: x.id, at: x.at || 0, past: !!x.gone, html: homeRow(x, x.gone ? 'gone' : null) })); }
function bindCreate() {
  const b = h.$('#createleague'); if (b) b.onclick = async () => {
    const name = h.cleanName(h.$('#newleague').value, 60) || 'League';
    b.disabled = true;
    try { const j = await rpc('pl_create_league', { p_name: name }); remember(j.id, j.key, name, 'organizer'); ss.set('pz-ltab-' + j.id, 'manage'); location.hash = ll(j.id, j.key).slice(1); }
    catch (e) { h.toast((e && e.message) || 'Could not create the league.', 5000); b.disabled = false; }
  };
}
function bindHome(helpers) {
  h = helpers;
  bindCreate();
  bindForget();
  refreshHome();
}
function bindForget() {
  h.app.querySelectorAll('[data-lforget]').forEach(b => b.onclick = ev => {
    ev.preventDefault();
    const id = b.getAttribute('data-lforget'); const x = h.LS.get('pz-leagues', []).find(y => y.id === id) || { name: 'this league' };
    if (!confirm('Remove “' + x.name + '” from this device’s list? This only hides it here. The league is not deleted.')) return;
    forget(id); const el = h.app.querySelector('.lgrow[data-lid="' + id + '"]'); if (el) el.remove();
    if (h.rerenderHomeList) h.rerenderHomeList();
  });
}
async function refreshHome() {
  const mine = h.LS.get('pz-leagues', []); const ask = mine.filter(x => !x.gone).map(x => x.id).slice(0, 30);
  if (!ask.length) return;
  let rows = [];
  try { const j = await rpc('pl_league_status', { p_ids: ask }); rows = (j && j.rows) || []; } catch (e) { return; }
  const l = h.LS.get('pz-leagues', []);
  for (const r of rows) {
    const it = l.find(x => x.id === r.id); const el = h.app.querySelector('.lgrow[data-lid="' + r.id + '"]'); if (!it) continue;
    if (r.status === 'deleted') { forget(r.id); if (el) el.remove(); continue; }
    if (r.status === 'missing') { it.gone = true; if (el) el.outerHTML = homeRow(it, 'gone'); continue; }
    if (r.status === 'ok' && r.name) { it.name = r.name; if (el) el.outerHTML = homeRow(it); }
  }
  const fresh = h.LS.get('pz-leagues', []);
  const wasGone = new Set(fresh.filter(x => x.gone).map(x => x.id));
  h.LS.set('pz-leagues', fresh.map(x => { const u = l.find(y => y.id === x.id); return u ? Object.assign({}, x, { name: u.name, gone: !!u.gone }) : x; }));
  if (h.rerenderHomeList && l.some(x => x.gone && !wasGone.has(x.id))) h.rerenderHomeList(); // a league that is gone moves to Past
  bindForget();
}

// ---------- league page
function stop() { if (h && h.orgLink) h.orgLink.hide(); clearInterval(pollT); pollT = null; L = null; R = null; lastSig = ''; pending = false; }
async function boot(helpers) {
  h = helpers; stop();
  R = match(); if (!R) return false;
  h.app.innerHTML = '<div class="card"><p class="muted">Loading league…</p></div>';
  if (R.admin) {
    if (!R.key) { h.app.innerHTML = `<div class="card"><h1>League organizer key missing</h1><p>Open the full league organizer link (it ends in <code>?key=…</code>). <a href="${ll(R.id)}">Open the league</a></p></div>`; return true; }
    let ok = false; const r0 = R;
    try { ok = await rpc('pl_check_league_key', { p_id: R.id, p_key: R.key }); } catch (e) { ok = null; }
    if (R !== r0) return true;
    if (ok === false) { h.app.innerHTML = `<div class="card" id="lbadkey"><h1>League organizer link not valid</h1><p>The key in this link is wrong. <a href="${ll(R.id)}">Open the league</a></p></div>`; return true; }
  }
  const st = await load();
  if (st === 'ok') {
    remember(R.id, R.admin ? R.key : null, L.name, R.admin ? 'organizer' : 'spectator');
    pollT = setInterval(() => { if (document.visibilityState === 'visible' && !busy) load(); }, 15000);
  }
  return true;
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && R && L) load(); });
document.addEventListener('focusout', () => setTimeout(() => { if (pending && R && L) { pending = false; render(); } }, 60));
async function load() {
  const r0 = R; if (!r0) return 'stale';
  let j;
  try { j = await rpc('pl_get_league', { p_id: r0.id }); }
  catch (e) {
    if (R !== r0) return 'stale';
    if (e.status === 429 && e.data && e.data.code === 'locked') { if (!L) h.app.innerHTML = `<div class="card" id="lockedcard"><h1>Too many invalid links</h1><p>Too many invalid links, try again in a few minutes.</p><div class="row"><a class="btn" href="#/">Go home</a></div></div>`; return 'locked'; }
    if (!L) h.app.innerHTML = `<div class="card"><h1>Couldn’t load this league</h1><p>${h.esc((e && e.message) || 'No connection.')}</p><div class="row"><button class="btn" id="lretry">Try again</button><a class="btn sec" href="#/">Go home</a></div></div>`;
    const b = h.$('#lretry'); if (b) b.onclick = () => load();
    return 'error';
  }
  if (R !== r0) return 'stale';
  if (!j) { stop(); h.app.innerHTML = `<div class="card" id="lmissing"><h1>League not found</h1><p>This league may have been deleted.</p><div class="row"><a class="btn" href="#/">Go home</a></div></div>`; return 'gone'; }
  if (j.deleted) { forget(r0.id); stop(); h.app.innerHTML = `<div class="card" id="lremoved"><h1>${h.esc(j.message || 'This league was removed by the organizer.')}</h1><p>The weekly sessions are separate and are not affected.</p><div class="row"><a class="btn" href="#/">Go home</a></div></div>`; return 'deleted'; }
  const sig = JSON.stringify([j.version, j.name, j.view, j.merges, (j.weeks || []).map(w => [w.sid, w.status, w.version, w.name])]);
  L = j; L.calc = C().compute(j);
  document.title = j.name + ' · Pickleball Zero'; h.setHeader(j.name);
  if (sig !== lastSig) { lastSig = sig; render(); }
  return 'ok';
}
function tabNow() { const t = ss.get('pz-ltab-' + R.id, 'overall'); return t; }
function setTab(t) { ss.set('pz-ltab-' + R.id, t); render(); window.scrollTo(0, 0); }
function render() {
  if (!L || !R) return;
  const ae = document.activeElement;
  if (ae && h.app.contains(ae) && ae.matches('input,select,textarea')) { pending = true; return; }
  const x = window.scrollX, y = window.scrollY;
  const weeks = L.calc.weeks;
  let t = tabNow();
  const tabs = [['overall', 'Overall']].concat(weeks.map(w => ['w' + w.n, 'Week ' + w.n])).concat(R.admin ? [['manage', 'Manage'], ['share', 'Share']] : []);
  if (!tabs.some(([k]) => k === t)) t = 'overall';
  if (h.orgLink) { if (t === 'share' && R.admin) h.orgLink.left('l:' + R.id); else h.orgLink.left(null); }
  const body = t === 'manage' ? manageHTML() : t === 'share' ? shareHTML() : t === 'overall' ? overallHTML() : weekHTML(weeks[+t.slice(1) - 1]);
  const sub = `${weeks.length} week${weeks.length === 1 ? '' : 's'} · official standings: <b>${L.view === 'tiers' ? 'Tiers' : 'Points'}</b>`;
  h.app.innerHTML = `<div class="card lghead"><h1 style="margin:0">🏆 ${h.esc(L.name)}</h1><p class="small muted" style="margin:4px 0 0">League · ${sub}${R.admin ? ' · <span class="pill role-organizer">Organizer</span>' : ''}</p></div>
  <div class="tabs noprint" role="tablist" id="ltabs">${tabs.map(([k, l]) => `<button role="tab" aria-selected="${t === k}" data-ltab="${k}">${l}</button>`).join('')}</div>${body}`;
  h.app.querySelectorAll('[data-ltab]').forEach(b => b.onclick = () => setTab(b.dataset.ltab));
  bind();
  window.scrollTo(x, y);
}
// ---------- Overall
const RULE = 'Week finish order: PD % (points won ÷ points played), then point differential per game (PD/G), then win %.';
function med(m) { return h.medalIcon(m); }
function pointsHTML() {
  const c = L.calc, rows = c.points;
  if (!rows.length) return '<p class="muted">No scored games yet.</p>';
  const wk = c.weeks.filter(w => w.played);
  return `<div class="tablewrap"><table class="standtbl lgtbl" id="lgpoints"><thead><tr><th>#</th><th>Player</th><th class="rk">Points</th><th title="Weeks attended">Wks</th>${wk.map(w => `<th title="League points in week ${w.n}">W${w.n}</th>`).join('')}<th>PD %</th></tr></thead><tbody>${rows.map(r => `<tr data-key="${h.esc(r.key)}"><td>${r.rank}</td><td>${h.esc(r.name)}</td><td class="rk hasmedal">${med(r.medal)}${pts(r.total)}</td><td>${r.attended}</td>${wk.map(w => `<td>${r.weekPts[w.n] != null ? pts(r.weekPts[w.n]) : '<span class="muted">–</span>'}</td>`).join('')}<td>${pct1(r.pct)}</td></tr>`).join('')}</tbody></table></div>
  <p class="small muted" id="lgpointsrule">League points: each week the winner gets 10 and everyone else gets 10 × (N − place + 1) ÷ N, where N is that week’s number of players, so big and small weeks count the same. Everyone also gets 2 points for each week they play. Most points wins; ties go to the higher PD % across all weeks played. ${RULE}</p>`;
}
function tierTable(tr) {
  if (!tr.rows.length) return `<p class="muted small">Nobody has played ${tr.t} weeks yet.</p>`;
  return `<div class="tablewrap"><table class="standtbl lgtbl lgtier" data-tier="${tr.t}"><thead><tr><th>#</th><th>Player</th><th class="rk">PD %</th><th>PD/G</th><th>Win %</th><th>W–L</th><th title="Points won – points lost">PF–PA</th><th>Weeks</th></tr></thead><tbody>${tr.rows.map(r => `<tr data-key="${h.esc(r.key)}"><td>${r.rank}</td><td>${h.esc(r.name)}${tr.all && r.rank === 1 ? ' <span class="pill gold">Champion</span>' : ''}</td><td class="rk hasmedal">${med(r.medal)}${pct1(r.pct)}</td><td>${r.gm ? sf2(r.pdg) : '–'}</td><td>${r.w + r.l ? Math.round(r.win * 100) + '%' : '–'}</td><td>${r.w}–${r.l}</td><td>${r.pf}–${r.pa}</td><td class="small">${r.used.map(n => 'W' + n).join(' ')}</td></tr>`).join('')}</tbody></table></div>`;
}
function tiersHTML() {
  const c = L.calc;
  if (!c.K) return '<p class="muted">No scored games yet.</p>';
  return c.tiers.map((tr, i) => `<div class="lgtierbox" id="tier${tr.t}"><h3>${tr.all ? '🏆 ' : ''}${h.esc(tr.label)}${tr.all && c.K > 1 ? ' <span class="small muted">· players who played every week · crowns the champion</span>' : ''}</h3>${tierTable(tr)}</div>`).join('') +
    `<p class="small muted" id="lgtiersrule">Each table only lists players who played at least that many weeks. Best N uses each player’s N best weeks, combined by adding up points won and points played (not by averaging percentages). ${RULE}</p>`;
}
function overallHTML() {
  const off = L.view === 'tiers' ? 'tiers' : 'points';
  const other = off === 'points' ? 'tiers' : 'points';
  const name = { points: 'Points', tiers: 'Tiers' };
  const pick = R.admin ? `<div class="row rankpick"><b>Official standings</b><div class="seg" role="group" aria-label="Official standings"><button type="button" data-lview="points" aria-pressed="${off === 'points'}">Points</button><button type="button" data-lview="tiers" aria-pressed="${off === 'tiers'}">Tiers</button></div></div><p class="small muted">Everyone sees the official view first. The other view is listed below it.</p>` : '';
  const html = { points: pointsHTML, tiers: tiersHTML };
  const openOther = ss.get('pz-lother-' + R.id, false);
  return `<div class="card" id="lgoverall">${pick}<h2 style="margin-top:0" id="lgofficial" data-view="${off}">Overall · ${name[off]} <span class="pill ok">Official</span></h2>${html[off]()}</div>
  <details class="card" id="lgother" data-view="${other}"${openOther ? ' open' : ''}><summary><b>${name[other]} view</b> <span class="small muted">(not official)</span></summary>${html[other]()}</details>
  ${L.calc.weeks.length ? '' : `<p class="muted small">No weeks yet.${R.admin ? ' Add one on the Manage tab.' : ''}</p>`}`;
}
// ---------- Week tab
function weekHTML(w) {
  if (!w) return '<div class="card"><p class="muted">Week not found.</p></div>';
  const raw = L.weeks[w.n - 1];
  if (w.status !== 'ok') return `<div class="card" id="lgweek"><h2 style="margin-top:0">Week ${w.n}</h2><p>This week’s session was removed, so it no longer counts.</p>${R.admin ? `<button class="btn sec sm" data-lremove="${h.esc(w.sid)}">Remove week ${w.n} from the league</button>` : ''}</div>`;
  const skey = h.LS.get('pz-key-' + w.sid, null);
  const links = `<div class="row"><a class="btn sm" href="#/s/${h.esc(w.sid)}" id="lgweekopen">Open full session</a>${R.admin && skey ? `<a class="btn sec sm" href="#/s/${h.esc(w.sid)}/admin?key=${encodeURIComponent(skey)}">Organize this week</a>` : ''}</div>`;
  const tbl = w.rows.length ? `<div class="tablewrap"><table class="standtbl lgtbl" id="lgweektbl"><thead><tr><th>Place</th><th>Player</th><th class="rk">PD %</th><th>PD/G</th><th>Win %</th><th>W–L</th><th>PF–PA</th><th title="League points: place points + 2 for playing">League pts</th></tr></thead><tbody>${w.rows.map(r => `<tr data-key="${h.esc(r.key)}"><td>${r.place}</td><td>${h.esc(r.name)}</td><td class="rk hasmedal">${med(r.medal)}${pct1(r.pct)}</td><td>${r.gm ? sf2(r.pdg) : '–'}</td><td>${r.w + r.l ? Math.round(r.win * 100) + '%' : '–'}</td><td>${r.w}–${r.l}</td><td>${r.pf}–${r.pa}</td><td>${pts(r.total)}</td></tr>`).join('')}</tbody></table></div><p class="small muted">${RULE} League pts = place points (${w.rows.length} players) + 2 for playing. Names merged on the Manage tab show as one player.</p>`
    : '<p class="muted">No scored games yet this week.</p>';
  return `<div class="card" id="lgweek" data-week="${w.n}"><h2 style="margin-top:0">Week ${w.n} · ${h.esc(w.name)} ${raw && raw.ended ? '<span class="pill">Ended</span>' : '<span class="pill ok">Live</span>'}</h2>${links}${tbl}</div>`;
}
// ---------- Share (organizer)
function shareHTML() {
  const sp = absL(ll(R.id)), ad = absL(ll(R.id, R.key));
  return `<div class="card"><h2 style="margin-top:0">League link for players and fans</h2><p>Anyone with this link can follow the overall standings and every week. It can’t change anything.</p>
  <div class="sharegrid"><div class="sharebox spectators"><h3 class="sharebox-h">League</h3><div class="shareqr">${h.qrImg(sp, 0)}</div><div class="copyrow"><input readonly value="${h.esc(sp)}" aria-label="League link" id="lgspec"><button class="btn sm" data-lcopy="${h.esc(sp)}">Copy</button></div><button type="button" class="btn sec" id="lgsharebtn">Share league link…</button></div></div>
  <p class="small muted">To enter scores, players still use each week’s player link from that session.</p></div>
  <div class="card"><h2 style="margin-top:0">League organizer link — keep private</h2><div class="orgwarn" role="alert"><b>⚠ Anyone with this link can change or delete this league.</b><br>Only share it with people you trust.</div><p class="small muted">Bookmark it so you can manage the league later. Each week’s session keeps its own organizer link.</p>${h.orgLink ? h.orgLink.html('l:' + R.id, ad, 'League organizer link', () => { if (L && R && R.admin && tabNow() === 'share') render(); }) : ''}</div>`;
}
// ---------- Manage (organizer)
function manageHTML() {
  const weeks = L.calc.weeks, n = weeks.length + 1;
  const inLeague = new Set(L.weeks.map(w => w.sid));
  const mine = h.LS.get('pz-mine', []).filter(s => s.role === 'organizer' && s.key && !s.gone && !inLeague.has(s.id));
  const names = C().rawNames(L);
  const merges = Array.isArray(L.merges) ? L.merges : [];
  const disp = k => { const x = names.find(y => y.key === k); return x ? x.name : k; };
  return `<div class="card" id="lgweeks"><h2 style="margin-top:0">Weeks</h2>${weeks.length ? weeks.map((w, i) => `<div class="row minerow" data-wk="${w.n}"><span class="grow"><b>Week ${w.n}</b> · ${w.status === 'ok' ? h.esc(w.name) : '<span class="minerow-gone">removed</span>'} <span class="small muted">${w.rows.length} players</span></span><span class="mineacts">${i ? `<button class="btn sec sm" data-lmove="${i}" data-dir="-1" aria-label="Move week ${w.n} earlier">↑</button>` : ''}${i < weeks.length - 1 ? `<button class="btn sec sm" data-lmove="${i}" data-dir="1" aria-label="Move week ${w.n} later">↓</button>` : ''}<button class="btn sec sm" data-lremove="${h.esc(w.sid)}">Remove</button></span></div>`).join('') : '<p class="muted">No weeks yet.</p>'}
  <h3>Add week ${n}</h3>
  <p class="small muted">Each week is a normal session in any format. Its players enter scores with that session’s player link.</p>
  <div class="row"><input id="lgnewweek" class="grow" maxlength="60" aria-label="New week session name" value="${h.esc((L.name + ' - Week ' + n).slice(0, 60))}"><button class="btn" id="lgcreateweek">Create new session</button></div>
  ${mine.length ? `<div class="row" style="margin-top:8px"><select id="lgpickmine" class="grow" aria-label="A session you organize on this device">${mine.map(s => `<option value="${h.esc(s.id)}">${h.esc(s.name)}</option>`).join('')}</select><button class="btn sec" id="lgaddmine">Add this session</button></div>` : ''}
  <div class="row" style="margin-top:8px"><input id="lgpaste" class="grow" aria-label="Organizer link of an existing session" placeholder="Or paste an existing session’s organizer link"><button class="btn sec" id="lgaddpaste">Add</button></div>
  <p class="small muted">Adding an existing session needs its organizer link, so only its organizer can add it. Removing a week doesn’t delete the session.</p></div>
  <div class="card" id="lgmerge"><h2 style="margin-top:0">Same player, different names</h2><p class="small muted">Names already match when only capitals or spaces differ. If one person used two names (for example “Sam” and “Sam K.”), merge them here.</p>
  ${names.length > 1 ? `<div class="row"><label>Merge <select id="lgmfrom" aria-label="Name to merge">${names.map(x => `<option value="${h.esc(x.key)}">${h.esc(x.name)}</option>`).join('')}</select></label><label>into <select id="lgmto" aria-label="Keep this name">${names.map((x, i) => `<option value="${h.esc(x.key)}"${i === 1 ? ' selected' : ''}>${h.esc(x.name)}</option>`).join('')}</select></label><button class="btn sec" id="lgmerge-go">Merge</button></div>` : '<p class="muted small">Names show up here once weeks have scores.</p>'}
  ${merges.length ? `<h3>Merged names</h3>${merges.map(m => `<div class="row minerow lgmergerow" data-from="${h.esc(m.from)}"><span class="grow">${h.esc(disp(m.from))} → <b>${h.esc(disp(m.to))}</b></span><button class="btn sec sm" data-lunmerge="${h.esc(m.from)}">Undo</button></div>`).join('')}` : ''}</div>
  <div class="card"><h2 style="margin-top:0">League name</h2><div class="row"><input id="lgname" class="grow" maxlength="60" aria-label="League name" value="${h.esc(L.name)}"><button class="btn sec" id="lgrename">Save</button></div></div>
  <div class="card"><h2 style="margin-top:0">Delete league</h2><p class="small muted">Removes the league for everyone. The weekly sessions are not deleted.</p><button class="btn bad" id="lgdelete">Delete league from database…</button></div>`;
}
async function save(args, msg) {
  busy = true;
  try {
    const r = await rpc('pl_league_save', Object.assign({ p_id: R.id, p_key: R.key, p_expected_version: L.version }, args));
    if (r && r.conflict) { await load(); h.toast('The league changed on another device. Check it and try again.', 4500); return false; }
    if (msg) h.toast(msg); lastSig = ''; await load(); return true;
  } catch (e) { h.toast((e && e.message) || 'Could not save.', 4500); return false; }
  finally { busy = false; }
}
async function addWeek(sid, skey) {
  busy = true;
  try { await rpc('pl_league_add_week', { p_id: R.id, p_key: R.key, p_sid: sid, p_skey: skey }); lastSig = ''; await load(); h.toast('Week added'); return true; }
  catch (e) { h.toast((e && e.message) || 'Could not add that week.', 5000); return false; }
  finally { busy = false; }
}
function bind() {
  const $ = s => h.$(s);
  h.app.querySelectorAll('[data-lview]').forEach(b => b.onclick = () => { if (b.dataset.lview !== L.view) save({ p_view: b.dataset.lview }, 'Official standings: ' + (b.dataset.lview === 'tiers' ? 'Tiers' : 'Points')); });
  const det = $('#lgother'); if (det) det.addEventListener('toggle', () => ss.set('pz-lother-' + R.id, det.open));
  h.app.querySelectorAll('[data-lcopy]').forEach(b => b.onclick = () => h.copy(b.dataset.lcopy, !!b.dataset.lorg, true));
  if (h.orgLink && R.admin && $('#orglink')) h.orgLink.bind('l:' + R.id, absL(ll(R.id, R.key)), 'League organizer link', u => h.copy(u, true));
  const sb = $('#lgsharebtn'); if (sb) sb.onclick = async () => { const u = absL(ll(R.id)); if (navigator.share) { try { await navigator.share({ title: L.name, text: 'League standings on Pickleball Zero', url: u }); return; } catch (e) { } } h.copy(u); };
  h.app.querySelectorAll('[data-lremove]').forEach(b => b.onclick = async () => {
    if (!confirm('Remove this week from the league? The session itself is not deleted, and you can add it back later.')) return;
    busy = true;
    try { await rpc('pl_league_remove_week', { p_id: R.id, p_key: R.key, p_sid: b.dataset.lremove }); lastSig = ''; await load(); h.toast('Week removed'); }
    catch (e) { h.toast((e && e.message) || 'Could not remove the week.', 4500); } finally { busy = false; }
  });
  h.app.querySelectorAll('[data-lmove]').forEach(b => b.onclick = () => {
    const i = +b.dataset.lmove, j = i + +b.dataset.dir; const ids = L.weeks.map(w => w.sid);
    if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]];
    save({ p_order: ids }, 'Weeks reordered');
  });
  const cw = $('#lgcreateweek'); if (cw) cw.onclick = async () => {
    const name = h.cleanName($('#lgnewweek').value, 60) || (L.name + ' - Week ' + (L.weeks.length + 1)).slice(0, 60);
    cw.disabled = true;
    try {
      const j = await h.api('/api/sessions', { method: 'POST', body: JSON.stringify({ name }) });
      h.rememberSession(j.id, j.key, name);
      if (await addWeek(j.id, j.key)) h.toast('Week ' + L.weeks.length + ' created. Open it from its tab to add players and courts.', 5000);
    } catch (e) { h.toast((e && e.message) || 'Could not create the session.', 5000); }
    cw.disabled = false;
  };
  const am = $('#lgaddmine'); if (am) am.onclick = () => { const id = $('#lgpickmine').value; const s = h.LS.get('pz-mine', []).find(x => x.id === id); if (s && s.key) addWeek(s.id, s.key); };
  const ap = $('#lgaddpaste'); if (ap) ap.onclick = () => {
    const v = ($('#lgpaste').value || '').trim();
    const m = v.match(/#\/s\/([a-f0-9]{32}|[a-f0-9]{16})\/admin\?(?:.*&)?key=([^&\s]+)/);
    if (!m) { h.toast('Paste the session’s full organizer link (it has /admin?key= in it).', 5000); return; }
    let key = m[2]; try { key = decodeURIComponent(key); } catch (e) { }
    addWeek(m[1], key).then(ok => { if (ok) { const el = $('#lgpaste'); if (el) el.value = ''; } });
  };
  const mg = $('#lgmerge-go'); if (mg) mg.onclick = () => {
    const from = $('#lgmfrom').value, to = $('#lgmto').value;
    if (!from || !to || from === to) { h.toast('Pick two different names.'); return; }
    const res = C().resolver(L.merges); if (res(to) === from) { h.toast('That would merge a name into itself. Undo the other merge first.', 4500); return; }
    save({ p_merges: (L.merges || []).filter(x => x.from !== from).concat([{ from, to }]) }, 'Names merged');
  };
  h.app.querySelectorAll('[data-lunmerge]').forEach(b => b.onclick = () => save({ p_merges: (L.merges || []).filter(x => x.from !== b.dataset.lunmerge) }, 'Merge undone'));
  const rn = $('#lgrename'); if (rn) rn.onclick = async () => { const v = h.cleanName($('#lgname').value, 60); if (!v) return; if (await save({ p_name: v }, 'League renamed')) remember(R.id, R.key, L.name, 'organizer'); };
  const del = $('#lgdelete'); if (del) del.onclick = async () => {
    const typed = prompt('Delete “' + L.name + '” for everyone? The weekly sessions are not deleted. Type DELETE to confirm.');
    if (typed == null) return;
    if (typed.trim() !== 'DELETE' && typed.trim() !== L.name) { h.toast('Not deleted. Type DELETE to confirm.'); return; }
    try { await rpc('pl_delete_league', { p_id: R.id, p_key: R.key }); forget(R.id); stop(); h.toast('League deleted'); location.hash = '/'; }
    catch (e) { h.toast((e && e.message) || 'Could not delete.', 4500); }
  };
}
window.PLLeagueUI = { match: () => (h ? match() : null), matchWith: helpers => { h = helpers; return match(); }, boot, stop, createHTML: helpers => { h = helpers; return createHTML(); }, bindHome,
  playItems: helpers => { h = helpers; return playItems(); }, bindList: helpers => { h = helpers; bindForget(); } };
})();
