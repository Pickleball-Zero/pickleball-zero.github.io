// Play History (multi-phone build): a player's own record of the sessions they played, kept on this device only.
// When this phone has claimed a name in a session (player link, or the organizer's "I'm playing as..."), every finished
// game of that player is saved to localStorage "pz-history" as it becomes final, so the record survives the organizer
// deleting the session. Edited scores update the entry; a cleared score removes it. Notes (per game and per session) carry
// their own time, so imports keep the newest note. A deleted session leaves a small marker so it is not re-added.
// Nothing here is sent anywhere. Export / import moves it between devices as a file.
(function () {
  'use strict';
  const K = 'pz-history';
  let H = null;
  const blank = () => ({ v: 1, sessions: {}, lastExport: 0, remindBase: 0 });
  function load() { const d = H.LS.get(K, null); if (!d || typeof d !== 'object' || !d.sessions) return blank(); return Object.assign(blank(), d); }
  function save(d) { H.LS.set(K, d); }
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
  function showReminder(d) { const n = pendingBackup(d); return n >= 3 && n >= (d.remindBase || 0) + 3; }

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
      '<p class="small muted">Saved only on this device; nothing is uploaded. Export a file to keep a copy or move it to another device, then Import it there (nothing is duplicated; the newest notes are kept).</p></div>';
    H.$('#histexp').onclick = exportFile; const e2 = H.$('#histexp2'); if (e2) e2.onclick = exportFile;
    const later = H.$('#histlater'); if (later) later.onclick = () => { const x = load(); x.remindBase = pendingBackup(x); save(x); render(); };
    const fi = H.$('#histfile'); fi.onchange = () => { if (fi.files && fi.files[0]) importFile(fi.files[0]).finally(() => { fi.value = ''; }); };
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
  function init(h) { H = h; }
  window.PLHistory = { init, record, render, isRoute, homeHTML, load, save, mergeAll, stats };
})();
