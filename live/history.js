// Play History (multi-phone build): a player's own record of the sessions they played, kept on this device only.
// When this phone has claimed a name in a session (player link, or the organizer's "I'm playing as..."), every finished
// game of that player is saved to localStorage "pz-history" as it becomes final, so the record survives the organizer
// deleting the session. Edited scores update the entry; a cleared score removes it. Notes (per game and per session) carry
// their own time, so imports keep the newest note. A deleted session leaves a small marker so it is not re-added.
// Export / import moves it between devices as a file. Optionally an end-to-end encrypted online copy behind a backup code
// (migration 023) keeps it safe and syncs it both ways between the devices that use that code.
(function () {
  'use strict';
  const K = 'pz-history';
  let H = null;
  const blank = () => ({ v: 1, sessions: {}, lastExport: 0, remindBase: 0 });
  function load() { const d = H.LS.get(K, null); if (!d || typeof d !== 'object' || !d.sessions) return blank(); return Object.assign(blank(), d); }
  function save(d) { H.LS.set(K, d); bkSchedule(); }
  const live = d => Object.values(d.sessions).filter(s => s && !s.del);
  const todayStr = () => { const t = new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };
  const dayOf = ms => { const t = new Date(ms); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };

  // ---------- recording
  function scoreText(m) {
    if (m.kind === 'cutthroat') return Array.isArray(m.scores) ? m.scores.join('\u2013') : '';
    if (Array.isArray(m.games) && m.games.length > 1) return m.s1 + '\u2013' + m.s2 + ' (' + m.games.map(g => g[0] + '\u2013' + g[1]).join(', ') + ')';
    return m.s1 + '\u2013' + m.s2;
  }
  function gameOf(S, r, m, me) {
    const name = id => { const p = (S.players || []).find(x => x.id === id); return p ? p.name : '?'; };
    const ct = m.kind === 'cutthroat';
    const mine = ct ? m.t1 || [] : (m.t1 || []).includes(me) ? m.t1 : m.t2;
    const other = ct ? [] : mine === m.t1 ? m.t2 : m.t1;
    const myS = mine === m.t1 ? m.s1 : m.s2, thS = mine === m.t1 ? m.s2 : m.s1;
    const label = r.type === 'medal' ? 'Medal round' : r.type === 'bonus' ? 'Round ' + r.n + ' \u00b7 Bonus' : 'Round ' + r.n;
    return { rid: r.id, rn: r.n, round: label, court: m.court, kind: ct ? 'cutthroat' : (mine.length > 1 ? 'doubles' : 'singles'),
      partner: (ct ? mine.filter(x => x !== me) : mine.filter(x => x !== me)).map(name), opp: other.map(name),
      score: ct ? scoreText(m) : (myS + '\u2013' + thS + (Array.isArray(m.games) && m.games.length > 1 ? ' (' + m.games.map(g => (mine === m.t1 ? g[0] + '\u2013' + g[1] : g[1] + '\u2013' + g[0])).join(', ') + ')' : '')),
      won: ct ? null : myS > thS, medal: m.medal || null };
  }
  // Called by the app after each state update while this phone holds a claim (me = claimed player id).
  function record(S, me) {
    if (!H || !S || !S.id || !me || !Array.isArray(S.rounds)) return;
    const d = load(); const prev = d.sessions[S.id];
    if (prev && prev.del) return;
    const p = (S.players || []).find(x => x.id === me); if (!p) return;
    const now = Date.now();
    const s = prev ? JSON.parse(JSON.stringify(prev)) : { id: S.id, added: now, games: {}, note: null };
    const firstStart = S.rounds.map(r => r.startedAt).filter(Boolean).sort()[0];
    s.name = S.name; s.me = me; s.meName = p.name; s.date = S.date || s.date || (firstStart ? dayOf(firstStart) : todayStr()); s.ended = !!S.ended;
    const seen = new Set();
    for (const r of S.rounds) {
      if (r.status === 'upcoming') continue;
      for (const m of r.matches || []) {
        const inIt = (m.t1 || []).includes(me) || (m.t2 || []).includes(me);
        if (!inIt) continue;
        if (m.status !== 'final') continue;
        seen.add(m.id);
        const g = gameOf(S, r, m, me), old = s.games[m.id];
        s.games[m.id] = Object.assign(g, { at: (old && old.score === g.score && old.at) || now, note: old ? old.note || null : null });
      }
    }
    // a game whose score was cleared (or whose round was dropped) goes away, unless it carries a note
    for (const id of Object.keys(s.games)) if (!seen.has(id)) { if (s.games[id].note && s.games[id].note.t) s.games[id].gone = true; else delete s.games[id]; }
    const gs = Object.values(s.games).filter(g => !g.gone && g.won !== null);
    s.w = gs.filter(g => g.won).length; s.l = gs.filter(g => !g.won).length;
    const rows = Array.isArray(S.standings) ? S.standings.filter(x => x.gp > 0 || x.active) : [];
    const i = rows.findIndex(x => x.id === me); s.place = i >= 0 && rows[i].gp > 0 ? i + 1 : null; s.of = rows.length || null;
    if (!Object.keys(s.games).length && !prev) return; // nothing played yet: no entry
    const a = JSON.stringify(Object.assign({}, prev || {}, { updated: 0 })), b = JSON.stringify(Object.assign({}, s, { updated: 0 }));
    if (a === b) return;
    s.updated = now; d.sessions[S.id] = s; save(d);
  }

  // ---------- merge (import, and later the online copy)
  const newer = (a, b) => (!a ? b : !b ? a : ((b.at || 0) > (a.at || 0) ? b : a));
  function mergeSession(a, b) {
    if (!a) return b; if (!b) return a;
    if (a.del || b.del) { const ta = a.del || a.updated || 0, tb = b.del || b.updated || 0; return tb > ta ? b : a; }
    const base = (b.updated || 0) > (a.updated || 0) ? b : a, other = base === a ? b : a;
    const out = JSON.parse(JSON.stringify(base)); out.games = out.games || {};
    for (const [id, g] of Object.entries(other.games || {})) {
      if (!out.games[id]) out.games[id] = g; else out.games[id].note = newer(out.games[id].note, g.note);
    }
    out.note = newer(base.note, other.note); out.added = Math.min(a.added || Infinity, b.added || Infinity);
    return out;
  }
  function mergeAll(d, incoming) {
    let added = 0, merged = 0;
    for (const [id, s] of Object.entries((incoming && incoming.sessions) || {})) {
      if (!/^[a-f0-9]{16,32}$/.test(id) || !s || typeof s !== 'object') continue;
      const had = !!d.sessions[id]; const m = mergeSession(d.sessions[id], s);
      if (JSON.stringify(m) !== JSON.stringify(d.sessions[id])) { d.sessions[id] = m; had ? merged++ : added++; }
    }
    return { added, merged };
  }

  // ---------- stats
  function stats(list) {
    const gs = list.flatMap(s => Object.values(s.games || {}).filter(g => !g.gone));
    const res = gs.filter(g => g.won !== null), w = res.filter(g => g.won).length;
    const pc = new Map(); gs.forEach(g => { if (g.kind === 'doubles') g.partner.forEach(n => pc.set(n, (pc.get(n) || 0) + 1)); });
    const top = [...pc.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
    return { sessions: list.length, games: gs.length, w, l: res.length - w, pct: res.length ? Math.round(w / res.length * 100) : null, top };
  }
  const sorted = d => live(d).sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.added || 0) - (a.added || 0));
  function pendingBackup(d) { return live(d).filter(s => (s.added || 0) > (d.lastExport || 0)).length; }
  function showReminder(d) { if (bkOn()) return false; const n = pendingBackup(d); return n >= 3 && n >= (d.remindBase || 0) + 3; }

  // ---------- pages
  const fmtDay = s => { if (!s) return ''; const [y, m, dd] = s.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };
  const isRoute = () => /^#\/history(\/[a-f0-9]{16,32})?$/.test(location.hash);
  function homeHTML() {
    const d = load(), list = live(d); if (!list.length) return '';
    const st = stats(list);
    return '<div class="card histhome" id="histhome"><div class="row"><span class="grow"><b>\u{1F4D2} Play History</b><br><span class="small muted">' + st.sessions + ' session' + (st.sessions === 1 ? '' : 's') + ' \u00b7 ' + st.w + '\u2013' + st.l + (showReminder(d) ? ' \u00b7 time for a backup' : '') + '</span></span><a class="btn sec sm" href="#/history" id="histopen">Open</a></div></div>';
  }
  function render() {
    const m = location.hash.match(/^#\/history\/([a-f0-9]{16,32})$/);
    if (m) return renderOne(m[1]);
    const d = load(), list = sorted(d), st = stats(list);
    const rem = showReminder(d) ? '<div class="card histrem" id="histrem"><p><b>Back up your history?</b> ' + pendingBackup(d) + ' sessions since your last export. It lives only on this device, and some phone browsers clear website data after about a week without a visit, unless the site is on your Home Screen. Export a file and keep it somewhere safe.</p><div class="row"><button class="btn sm" id="histexp2" type="button">Export now</button><button class="btn sec sm" id="histlater" type="button">Not now</button></div></div>' : '';
    const top = st.top.length ? '<p class="small muted">Most games with: ' + st.top.map(t => H.esc(t[0]) + ' (' + t[1] + ')').join(', ') + '</p>' : '';
    const rows = list.map(s => '<a class="histrow" href="#/history/' + H.esc(s.id) + '" data-hid="' + H.esc(s.id) + '"><span class="grow"><b>' + H.esc(s.name || 'Session') + '</b><br><span class="small muted">' + H.esc(fmtDay(s.date)) + ' \u00b7 as ' + H.esc(s.meName || '') + '</span></span><span class="histwl">' + (s.w || 0) + '\u2013' + (s.l || 0) + '</span></a>').join('');
    H.app.innerHTML = '<div class="card" id="histpage"><p><a href="#/" class="small">\u2190 Home</a></p><h1>\u{1F4D2} Play History</h1>' +
      '<div class="histstats"><div><b>' + st.sessions + '</b><span>sessions</span></div><div><b>' + st.games + '</b><span>games</span></div><div><b>' + st.w + '</b><span>wins</span></div><div><b>' + (st.pct == null ? '\u2013' : st.pct + '%') + '</b><span>win %</span></div></div>' + top + '</div>' + rem +
      '<div class="card" id="histlist">' + (rows || '<p class="muted">No games yet. Pick your name on a player link and your finished games are saved here.</p>') + '</div>' +
      '<div class="card"><div class="row"><button class="btn sec sm" id="histexp" type="button">\u2B07 Export</button><label class="btn sec sm" for="histfile">\u2B06 Import</label><input id="histfile" class="file-sr" type="file" accept=".json,application/json" aria-label="Import play history"></div>' +
      '<p class="small muted">' + (bkOn() ? 'Saved on this device and in your encrypted online copy.' : 'Saved only on this device unless you turn on the online backup below.') + ' Export a file to keep a copy or move it to another device, then Import it there (nothing is duplicated; the newest notes are kept).</p></div>' + bkCardHTML();
    H.$('#histexp').onclick = exportFile; const e2 = H.$('#histexp2'); if (e2) e2.onclick = exportFile;
    const later = H.$('#histlater'); if (later) later.onclick = () => { const x = load(); x.remindBase = pendingBackup(x); save(x); render(); };
    const fi = H.$('#histfile'); fi.onchange = () => { if (fi.files && fi.files[0]) importFile(fi.files[0]).finally(() => { fi.value = ''; }); };
    bindBk(); const c = cfg(); if (c && !c.gone && !bkBusy && Date.now() - (c.at || 0) > 30000) bkSchedule(300);
  }
  function noteBox(id, label, note, ph) {
    return '<textarea class="histnote" id="' + id + '" rows="2" maxlength="1000" placeholder="' + H.esc(ph) + '" aria-label="' + H.esc(label) + '">' + H.esc((note && note.t) || '') + '</textarea>';
  }
  function renderOne(sid) {
    const d = load(), s = d.sessions[sid];
    if (!s || s.del) { H.app.innerHTML = '<div class="card"><h1>Not in your history</h1><p><a class="btn sec" href="#/history">Back</a></p></div>'; return; }
    const gs = Object.entries(s.games || {}).sort((a, b) => (a[1].rn || 0) - (b[1].rn || 0) || String(a[1].court).localeCompare(String(b[1].court)));
    const place = s.place ? '<span class="small muted"> \u00b7 ' + (s.ended ? 'finished ' : 'currently ') + '#' + s.place + (s.of ? ' of ' + s.of : '') + '</span>' : '';
    const games = gs.map(([id, g]) => '<div class="histgame' + (g.gone ? ' gone' : '') + '" data-gid="' + H.esc(id) + '"><div class="row"><span class="grow"><b>' + H.esc(g.round) + ' \u00b7 Court ' + H.esc(g.court) + '</b>' + (g.medal ? ' <span class="pill">' + H.esc(g.medal) + '</span>' : '') + '<br><span class="small">' +
      (g.kind === 'cutthroat' ? 'Cut-throat with ' + g.partner.map(H.esc).join(' &amp; ') : (g.partner.length ? 'with ' + g.partner.map(H.esc).join(' &amp; ') + ' ' : '') + 'vs ' + g.opp.map(H.esc).join(' &amp; ')) + '</span></span>' +
      '<span class="histscore">' + (g.won === null ? '' : '<span class="pill ' + (g.won ? 'win' : 'loss') + '">' + (g.won ? 'W' : 'L') + '</span> ') + H.esc(g.score) + '</span></div>' + (g.gone ? '<p class="small muted">This score was cleared in the session.</p>' : '') +
      noteBox('hn-' + id, 'Note for ' + g.round + ', court ' + g.court, g.note, 'Note (e.g. windy, worked on drops)') + '</div>').join('');
    H.app.innerHTML = '<div class="card" id="histone"><p><a href="#/history" class="small">\u2190 Play History</a></p><h1>' + H.esc(s.name || 'Session') + '</h1>' +
      '<p>' + H.esc(fmtDay(s.date)) + ' \u00b7 as <b>' + H.esc(s.meName || '') + '</b><br><b class="histwl">' + (s.w || 0) + '\u2013' + (s.l || 0) + '</b>' + place + '</p>' +
      noteBox('hn-session', 'Session note', s.note, 'Session note (e.g. focused on drop game)') + '</div>' +
      '<div class="card" id="histgames">' + (games || '<p class="muted">No finished games.</p>') + '</div>' +
      '<div class="card"><button class="btn bad sm" id="histdel" type="button">Delete from my history</button><p class="small muted">Removes it from this device only. The session itself is not changed.</p></div>';
    const timers = {};
    H.app.querySelectorAll('.histnote').forEach(ta => ta.oninput = () => {
      clearTimeout(timers[ta.id]);
      timers[ta.id] = setTimeout(() => {
        const x = load(), ss = x.sessions[sid]; if (!ss || ss.del) return;
        const note = ta.value.trim() ? { t: ta.value.slice(0, 1000), at: Date.now() } : { t: '', at: Date.now() };
        if (ta.id === 'hn-session') ss.note = note; else { const g = ss.games[ta.id.slice(3)]; if (g) g.note = note; }
        ss.updated = Date.now(); save(x); ta.classList.add('saved'); setTimeout(() => ta.classList.remove('saved'), 800);
      }, 400);
    });
    H.$('#histdel').onclick = () => {
      if (!confirm('Delete \u201C' + (s.name || 'this session') + '\u201D from your Play History on this device? Its notes go too.')) return;
      const x = load(); x.sessions[sid] = { id: sid, del: Date.now() }; save(x); H.toast('Removed from your history.'); location.hash = '#/history';
    };
  }
  function exportFile() {
    const d = load(); const out = { app: 'pickleball-zero-history', v: 1, exported: Date.now(), sessions: d.sessions };
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }));
    a.download = 'play-history-' + todayStr() + '.json'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    d.lastExport = Date.now(); d.remindBase = 0; save(d); H.toast('History exported. Keep the file somewhere safe.', 4000); if (isRoute()) render();
  }
  async function importFile(f) {
    try {
      if (f.size > 2e6) throw new Error('That file is too big.');
      const j = JSON.parse(await f.text());
      if (!j || j.app !== 'pickleball-zero-history' || typeof j.sessions !== 'object') throw new Error('That is not a Play History file from this app.');
      const d = load(); const r = mergeAll(d, j); save(d);
      H.toast(r.added || r.merged ? 'Imported: ' + r.added + ' new, ' + r.merged + ' updated.' : 'Nothing new in that file.', 4000);
    } catch (e) { H.toast((e && e.message && !/JSON/.test(e.message) ? e.message : 'Could not read that file.'), 5000); }
    if (isRoute()) render();
  }

  // ---------- online copy behind a backup code (migration 023). The code never leaves this device: HKDF over it gives
  // the AES-GCM key and the lookup id; the server keeps only ciphertext under sha256(lookup id). Merges both ways.
  const HK = 'pz-hist-sync', MAXB = 350000, ALPH = '0123456789ABCDEFGHJKMNPQRSTVWXYZ', CODE_RE = /^[0-9A-HJKMNP-TV-Z]{24}$/;
  const tenc = new TextEncoder(), tdec = new TextDecoder();
  const b64u = buf => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const unb64u = s => { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const r = atob(s); const o = new Uint8Array(r.length); for (let i = 0; i < r.length; i++) o[i] = r.charCodeAt(i); return o; };
  const HSALT = tenc.encode('pz-hist-v1');
  const cfg = () => { const c = H.LS.get(HK, null); return c && typeof c.c === 'string' && CODE_RE.test(c.c) ? c : null; };
  const setCfg = c => H.LS.set(HK, c);
  const bkOn = () => { const c = cfg(); return !!(c && !c.gone); };
  const canBk = () => !!(H && H.rpc && window.crypto && crypto.subtle);
  function newCode() { const r = crypto.getRandomValues(new Uint8Array(24)); let s = ''; for (const x of r) s += ALPH[x & 31]; return s; }
  const normCode = t => String(t || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  const showCode = c => c.match(/.{4}/g).join('-');
  async function derive(code) {
    const base = await crypto.subtle.importKey('raw', tenc.encode(code), 'HKDF', false, ['deriveBits', 'deriveKey']);
    const id = b64u(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: HSALT, info: tenc.encode('lookup') }, base, 256));
    const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: HSALT, info: tenc.encode('encrypt') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { id, key };
  }
  async function seal(key, obj) { const n = crypto.getRandomValues(new Uint8Array(12)); const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: n, additionalData: HSALT }, key, tenc.encode(JSON.stringify(obj))); const o = new Uint8Array(12 + ct.byteLength); o.set(n); o.set(new Uint8Array(ct), 12); const s = b64u(o); if (s.length > MAXB) throw new Error('Your history is too big for the online copy. Export a file instead.'); return s; }
  async function unseal(key, s) { const b = unb64u(s); const j = JSON.parse(tdec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12), additionalData: HSALT }, key, b.slice(12)))); return j && typeof j.sessions === 'object' ? j : { sessions: {} }; }
  const payload = d => ({ app: 'pickleball-zero-history', v: 1, sessions: d.sessions });
  const errText = e => (e && e.status === 429) ? (e.message || 'Too many tries. Wait 10 minutes.') : (e && e.message && !/fetch|network|JSON/i.test(e.message) ? e.message : 'Could not reach the online copy. It will try again.');
  let bkBusy = false, bkAgain = false, bkTimer = null;
  function bkSchedule(ms) { if (!bkOn() || !canBk()) return; clearTimeout(bkTimer); bkTimer = setTimeout(() => { bkSync(); }, ms == null ? 3000 : ms); }
  function typing() { const a = document.activeElement; return !!(a && /^(TEXTAREA|INPUT)$/.test(a.tagName) && a.closest && a.closest('#histone,#histbk')); }
  async function bkSync() {
    const c0 = cfg(); if (!c0 || c0.gone || !canBk()) return;
    if (bkBusy) { bkAgain = true; return; } bkBusy = true; let changed = false;
    try {
      const { id, key } = await derive(c0.c);
      for (let i = 0; i < 5; i++) {
        let g;
        try { g = await H.rpc('pl_hist_get', { p_id: id }); }
        catch (e) { if (e && (e.status === 404 || (e.data && e.data.gone))) { const c = cfg(); if (c && c.c === c0.c) setCfg(Object.assign(c, { gone: true, err: '' })); return; } throw e; }
        const remote = await unseal(key, g.blob);
        const d = load(); const r = mergeAll(d, remote); if (r.added || r.merged) { H.LS.set(K, d); changed = true; }
        const m = { sessions: JSON.parse(JSON.stringify(remote.sessions || {})) }; const r2 = mergeAll(m, d);
        let v = g.version;
        if (r2.added || r2.merged) {
          const p = await H.rpc('pl_hist_put', { p_id: id, p_version: g.version, p_blob: await seal(key, payload(d)) });
          if (p && p.conflict) continue;
          v = p.version;
        }
        const c = cfg(); if (c && c.c === c0.c) setCfg(Object.assign(c, { v, at: Date.now(), err: '', gone: false }));
        return;
      }
    } catch (e) { const c = cfg(); if (c && c.c === c0.c) setCfg(Object.assign(c, { err: errText(e) })); }
    finally {
      bkBusy = false;
      if (isRoute() && !typing()) { if (changed || !/^#\/history\//.test(location.hash)) render(); } else bkStatus();
      if (bkAgain) { bkAgain = false; bkSchedule(1500); }
    }
  }
  const ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' min ago' : new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
  function bkStatusText() {
    const c = cfg(); if (!c) return '';
    if (c.gone) return 'The online copy is no longer there (it was deleted, or not used for a year). Your history on this device is fine.';
    if (c.err) return c.err;
    return c.at ? 'On \u00b7 synced ' + ago(c.at) : 'On \u00b7 syncing\u2026';
  }
  function bkStatus() { const el = H.$ && H.$('#hbstat'); if (el) el.textContent = bkStatusText(); }
  function bkCardHTML() {
    if (!canBk()) return '';
    const c = cfg();
    const restore = '<details class="small" id="hbrestore"' + (c ? '' : '') + '><summary>' + (c ? 'Use a different backup code' : 'Have a backup code? Restore it here') + '</summary>' +
      '<p class="small muted">Enter the code from your other device. Its history is merged with what is on this device (nothing is duplicated; the newest notes are kept), and the two stay in sync.</p>' +
      '<div class="row"><input id="hbcode" class="grow" type="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" aria-label="Backup code" maxlength="40"><button class="btn sec sm" id="hbgo" type="button">Restore</button></div>' +
      '<p class="small err" id="hberr" role="alert" hidden></p></details>';
    if (!c) return '<div class="card" id="histbk"><h2>\u2601 Online backup</h2><p class="small muted">Keep an encrypted copy online so your history survives a cleared browser and follows you to your other devices. You get a backup code; only a device with the code can read the copy, not even the site owner.</p>' +
      '<div class="row"><button class="btn sm" id="hbon" type="button">Turn on online backup</button></div>' + restore + '</div>';
    const fresh = c.fresh ? '<div class="warnbox" id="hbfresh"><p><b>Your backup code</b></p><p class="hbcode" id="hbfreshcode">' + H.esc(showCode(c.c)) + '</p><p class="small">Save this code somewhere safe (a password manager or a note). You need it to restore on another device. Without it, nobody can open the copy.</p><div class="row"><button class="btn sec sm" id="hbcopy" type="button">Copy code</button><button class="btn sm" id="hbsaved" type="button">I saved it</button></div></div>' : '';
    const btns = c.gone ? '<div class="row"><button class="btn sm" id="hbnew" type="button">Start a new online copy</button><button class="btn sec sm" id="hbsync" type="button">Try again</button><button class="btn sec sm" id="hboff" type="button">Turn off</button></div>'
      : '<div class="row"><button class="btn sec sm" id="hbsync" type="button">Sync now</button><button class="btn sec sm" id="hboff" type="button">Turn off on this device</button><button class="btn bad sm" id="hbdel" type="button">Delete online copy</button></div>' +
        (c.fresh ? '' : '<details class="small" id="hbshow"><summary>Show my backup code</summary><p class="hbcode" id="hbcodeshow">' + H.esc(showCode(c.c)) + '</p><div class="row"><button class="btn sec sm" id="hbcopy" type="button">Copy code</button></div>' + (H.qrImg ? H.qrImg(showCode(c.c), 150) : '') + '</details>');
    return '<div class="card" id="histbk"><h2>\u2601 Online backup</h2>' + fresh + '<p class="small' + (c.err || c.gone ? ' warn' : ' muted') + '" id="hbstat" role="status">' + H.esc(bkStatusText()) + '</p>' + btns +
      '<p class="small muted">Changes sync both ways with every device that uses this code. Copies not opened for a year are removed.</p>' + restore + '</div>';
  }
  async function copyCode() { const c = cfg(); if (!c) return; try { await navigator.clipboard.writeText(showCode(c.c)); H.toast('Backup code copied.'); } catch (e) { H.toast('Select the code and copy it.'); } }
  async function bkTurnOn(btn) {
    if (btn) btn.disabled = true;
    try {
      const code = newCode(), { id, key } = await derive(code), d = load();
      await H.rpc('pl_hist_create', { p_id: id, p_blob: await seal(key, payload(d)) });
      setCfg({ c: code, v: 1, at: Date.now(), fresh: true });
      H.toast('Online backup is on.');
    } catch (e) { H.toast(errText(e), 5000); }
    render();
  }
  async function bkRestore() {
    const inp = H.$('#hbcode'), err = H.$('#hberr'), btn = H.$('#hbgo');
    const fail = t => { err.hidden = false; err.textContent = t; };
    const code = normCode(inp.value);
    if (!CODE_RE.test(code)) return fail('A backup code has 24 letters and numbers, like XXXX-XXXX-XXXX-XXXX-XXXX-XXXX.');
    const cur = cfg();
    if (cur && cur.c === code && !cur.gone) return fail('This device already uses that code.');
    if (cur && !cur.gone && !confirm('This device already backs up with another code. Switch to the code you entered? Your history here is merged into that copy; the old copy stays online as it is.')) return;
    btn.disabled = true; err.hidden = true;
    try {
      const { id, key } = await derive(code);
      let g;
      try { g = await H.rpc('pl_hist_get', { p_id: id }); }
      catch (e) { btn.disabled = false; return fail(e && e.status === 404 ? 'No online copy matches that backup code. Check it and try again.' : errText(e)); }
      let remote; try { remote = await unseal(key, g.blob); } catch (e) { btn.disabled = false; return fail('That code does not open this copy.'); }
      const d = load(); const r = mergeAll(d, remote); H.LS.set(K, d);
      inp.value = '';
      setCfg({ c: code, v: g.version, at: 0 });
      H.toast(r.added || r.merged ? 'Restored: ' + r.added + ' new, ' + r.merged + ' updated.' : 'Connected. Nothing new to add.', 4000);
      render(); await bkSync();
    } catch (e) { btn.disabled = false; fail(errText(e)); }
  }
  async function bkDelete() {
    if (!confirm('Delete the online copy? Every device that uses this code stops syncing. Your history on this device stays.')) return;
    const c = cfg(); if (!c) return;
    try { const { id } = await derive(c.c); await H.rpc('pl_hist_delete', { p_id: id }); }
    catch (e) { if (!(e && e.status === 404)) { H.toast(errText(e), 5000); return; } }
    H.LS.set(HK, null); H.toast('Online copy deleted.'); render();
  }
  function bindBk() {
    const on = H.$('#hbon'); if (on) on.onclick = () => bkTurnOn(on);
    const nw = H.$('#hbnew'); if (nw) nw.onclick = () => { H.LS.set(HK, null); bkTurnOn(nw); };
    const go = H.$('#hbgo'); if (go) go.onclick = bkRestore;
    const ci = H.$('#hbcode'); if (ci) ci.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); bkRestore(); } };
    const sy = H.$('#hbsync'); if (sy) sy.onclick = () => { const c = cfg(); if (c && c.gone) setCfg(Object.assign(c, { gone: false })); sy.disabled = true; bkSync(); };
    const off = H.$('#hboff'); if (off) off.onclick = () => { if (!confirm('Stop syncing on this device? The online copy and your history here both stay. You can enter the code again later.')) return; H.LS.set(HK, null); render(); };
    const del = H.$('#hbdel'); if (del) del.onclick = bkDelete;
    const cp = H.$('#hbcopy'); if (cp) cp.onclick = copyCode;
    const sv = H.$('#hbsaved'); if (sv) sv.onclick = () => { const c = cfg(); if (c) { delete c.fresh; setCfg(c); } render(); };
  }
  function init(h) {
    H = h;
    if (bkOn()) bkSchedule(1500);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') bkSchedule(800); });
  }
  window.PLHistory = { init, record, render, isRoute, homeHTML, load, save, mergeAll, stats, bkSync, normCode };
})();
