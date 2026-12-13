// Play History (multi-phone build): a player's own record of the sessions they played, kept on this device (and, PP-56,
// copied to linked devices through the encrypted device link).
// When this phone has claimed a name in a session (player link, or the organizer's "I'm playing as..."), every finished
// game of that player is saved to localStorage "pz-history" as it becomes final, so the record survives the organizer
// deleting the session. Edited scores update the entry; a cleared score removes it. Notes (per game and per session) carry
// their own time, so imports keep the newest note. A deleted session leaves a small marker so it is not re-added.
// Export / import moves it between devices as a file. Optionally an end-to-end encrypted online copy behind a backup code
// (migration 023) keeps it safe and syncs it both ways between the devices that use that code. PP-56: that copy is the
// recovery copy: it also carries the lists, claims, poll answers, profile and the device-link secret (see live/sync.js).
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
  // PP-61: game details on a session game. This phone's own picks (paddle, Rated match, Tournament match; PLGear.gfGet) win;
  // otherwise the flags the organizer saved on the game. Only set fields are stored.
  function gameExtras(sid, m) {
    const gf = window.PLGear && window.PLGear.gfGet ? window.PLGear.gfGet(sid, m.id) : null, o = {};
    if (gf && typeof gf.paddle === 'string' && gf.paddle) o.paddle = gf.paddle.slice(0, 40);
    if (gf ? gf.rated : m.rated) o.rated = true;
    if (gf ? gf.tournament : m.tournament) o.tournament = true;
    // PP-63: tournament level / bracket from this phone's own pick (or one saved on the game)
    const lv = cleanLevel(gf && gf.level !== undefined ? gf.level : m.level); if (o.tournament && lv) o.level = lv;
    return o;
  }
  const ratedLabel = () => (window.PLGear && window.PLGear.RATED_LABEL) || '';
  function tagsHTML(g) {
    const t = [];
    if (g.rated && ratedLabel()) t.push('<span class="pill gtag" data-gtag="rated">' + H.esc(ratedLabel()) + '</span>');
    if (g.tournament) { const lv = cleanLevel(g.level); t.push('<span class="pill gtag" data-gtag="tournament">Tournament' + (lv ? ' \u00b7 ' + H.esc(lv) : '') + '</span>'); }
    if (g.paddle) t.push('<span class="small muted gpad" data-gtag="paddle">Paddle: ' + H.esc(g.paddle) + '</span>');
    return t.length ? '<span class="gtags">' + t.join(' ') + '</span>' : '';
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
    if (validT(S.time)) s.stime = S.time;
    const seen = new Set();
    for (const r of S.rounds) {
      if (r.status === 'upcoming') continue;
      for (const m of r.matches || []) {
        const inIt = (m.t1 || []).includes(me) || (m.t2 || []).includes(me);
        if (!inIt) continue;
        if (m.status !== 'final') continue;
        seen.add(m.id);
        const g = Object.assign(gameOf(S, r, m, me), gameExtras(S.id, m)), old = s.games[m.id];
        s.games[m.id] = Object.assign(g, { at: (old && old.score === g.score && old.at) || now, note: old ? old.note || null : null });
        if (old && old.ofg) s.games[m.id].ofg = old.ofg;
        const st0 = r.startedAt || (old && old.start) || null; if (st0) s.games[m.id].start = st0;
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
      if (!out.games[id]) out.games[id] = g; else { out.games[id].note = newer(out.games[id].note, g.note); const o = newerO(out.games[id].ofg, g.ofg); if (o) out.games[id].ofg = o; if (!out.games[id].start && g.start) out.games[id].start = g.start; }
    if (!out.stime && other.stime) out.stime = other.stime;
    }
    out.note = newer(base.note, other.note); out.added = Math.min(a.added || Infinity, b.added || Infinity);
    return out;
  }
  function mergeAll(d, incoming) {
    let added = 0, merged = 0;
    const nameCh = mergeNames(d, incoming && incoming.names);
    for (const [id, s] of Object.entries((incoming && incoming.sessions) || {})) {
      if (!/^[a-f0-9]{16,32}$/.test(id) || !s || typeof s !== 'object') continue;
      let inc = s; if (s.pickup && !s.del) { inc = cleanPickup(Object.assign({}, s, { id })); if (!inc) continue; }
      const had = !!d.sessions[id]; const m = mergeSession(d.sessions[id], inc);
      if (JSON.stringify(m) !== JSON.stringify(d.sessions[id])) { d.sessions[id] = m; had ? merged++ : added++; }
    }
    if (applyAliases(d) || nameCh) merged++;
    return { added, merged };
  }

  // ---------- stats
  function stats(list) {
    const gs = list.flatMap(s => Object.values(s.games || {}).filter(g => !g.gone));
    const res = gs.filter(g => g.won !== null), w = res.filter(g => g.won).length;
    const pc = new Map(); gs.forEach(g => { if (g.kind === 'doubles') g.partner.forEach(n => pc.set(n, (pc.get(n) || 0) + 1)); });
    const top = [...pc.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
    return { sessions: list.filter(s => !s.pickup).length, pickups: list.filter(s => s.pickup).length, games: gs.length, w, l: res.length - w, pct: res.length ? Math.round(w / res.length * 100) : null, top };
  }
  const sorted = d => live(d).sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.time || '').localeCompare(a.time || '') || (b.added || 0) - (a.added || 0));
  function pendingBackup(d) { return live(d).filter(s => (s.added || 0) > (d.lastExport || 0)).length; }
  function showReminder(d) { if (bkOn()) return false; const n = pendingBackup(d); return n >= 3 && n >= (d.remindBase || 0) + 3; }

  // ---------- pickup games: a game you log by hand (not from a session). Stored in the same map as sessions (32-hex id,
  // pickup: true, one game "g"), so export/import and the encrypted online copy carry it with the normal merge: the
  // newest edit wins and a deleted one stays deleted. Older files and copies without pickup games are unaffected.
  const PNAME = 30, PTO = [11, 15, 21, 9, 7];
  const isPickup = s => !!(s && s.pickup && !s.del);
  // PP-63: game title. A custom title (s.title) shows as typed; otherwise "Pickup game", or "Tournament game" when the
  // game is marked as a Tournament match (also for older tournament games saved before titles existed).
  const TITLE_MAX = 60;
  const cleanLevel = v => window.PLGear && window.PLGear.cleanLevel ? window.PLGear.cleanLevel(v) : String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
  const cleanTitle = v => String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  const isDefaultTitle = t => /^(pickup|tournament) game$/i.test(t);
  function customTitle(s) { const t = cleanTitle(s && s.title); return t && !isDefaultTitle(t) ? t : ''; }
  function pickupTitle(s) { return customTitle(s) || ((s && s.games && s.games.g && s.games.g.tournament) ? 'Tournament game' : 'Pickup game'); }
  const cn = v => (window.PLEngine && window.PLEngine.cleanName ? window.PLEngine.cleanName(v, PNAME) : String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, PNAME));
  function cleanPickup(s) {
    try {
      const g = s && s.games && s.games.g; if (!g || !Array.isArray(g.partner) || !Array.isArray(g.opp) || typeof g.score !== 'string' || typeof g.won !== 'boolean') return null;
      const nm = a => a.slice(0, 2).map(cn).filter(Boolean);
      const o = JSON.parse(JSON.stringify(s));
      o.pickup = true; o.name = 'Pickup game'; o.id = String(s.id); o.meName = ''; o.place = null; o.of = null;
      o.date = /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : todayStr(); o.time = /^\d{2}:\d{2}$/.test(s.time) ? s.time : '';
      const og = o.games.g; og.partner = nm(g.partner); og.opp = nm(g.opp); og.score = g.score.slice(0, 20); og.kind = og.opp.length > 1 ? 'doubles' : 'singles';
      if (!og.opp.length) return null;
      if (typeof og.paddle === 'string' && og.paddle.replace(/[<>]/g, '').trim()) og.paddle = og.paddle.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40); else delete og.paddle;
      if (og.rated === true) og.rated = true; else delete og.rated;
      if (og.tournament === true) og.tournament = true; else delete og.tournament;
      const lv = cleanLevel(og.level); if (og.tournament && lv) og.level = lv; else delete og.level;
      // PP-63: optional custom title (kept only when set; blank = "Pickup game", or "Tournament game" when marked)
      const tt = cleanTitle(s.title); if (tt && !isDefaultTitle(tt)) o.title = tt; else delete o.title;
      if (og.note && typeof og.note === 'object') og.note = { t: String(og.note.t || '').slice(0, 1000), at: +og.note.at || 0 }; else og.note = null;
      Object.keys(o.games).forEach(k => { if (k !== 'g') delete o.games[k]; });
      o.w = g.won ? 1 : 0; o.l = g.won ? 0 : 1; o.note = null; o.ended = true;
      return o;
    } catch (e) { return null; }
  }
  // names already in this device's history, most frequent first (spellings merged ignoring case)
  function nameChoices(d) {
    const mine = new Set(live(d).map(s => (s.meName || '').toLowerCase()).filter(Boolean)), m = new Map();
    live(d).forEach(s => Object.values(s.games || {}).forEach(g => { if (g.gone) return; (g.partner || []).concat(g.opp || []).forEach(n => {
      const k = String(n).toLowerCase(); if (!n || n === '?' || mine.has(k)) return; const e = m.get(k) || { name: n, n: 0, c: new Map() }; e.n++; e.c.set(n, (e.c.get(n) || 0) + 1); m.set(k, e); }); }));
    return [...m.values()].map(e => ({ name: [...e.c.entries()].sort((a, b) => b[1] - a[1])[0][0], n: e.n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  }
  const nowLocal = () => { const t = new Date(); return dayOf(t.getTime()) + 'T' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0'); };
  const fmtTime = t => { if (!/^\d{2}:\d{2}$/.test(t || '')) return ''; const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
  const sideText = a => a.map(H.esc).join(' &amp; ');
  function renderForm(editId) {
    const d = load(), old = editId ? d.sessions[editId] : null;
    if (editId && !isPickup(old)) { H.app.innerHTML = '<div class="card"><h1>Not in your history</h1><p><a class="btn sec" href="#/home/history">Back</a></p></div>'; return; }
    const og = old ? old.games.g : null, E = window.PLEngine;
    let kind = og ? (og.kind === 'singles' ? 'singles' : 'doubles') : 'doubles', w = null, typedMode = false, to = (og && og.to) || 11;
    const nameIn = (id, label, val) => '<label for="' + id + '"><b>' + label + '</b></label><div class="pkwrap"><input id="' + id + '" type="text" maxlength="40" autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false" placeholder="Pick or type a player" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="' + id + '-list" value="' + H.esc(val || '') + '"><div class="pklist" id="' + id + '-list" role="listbox" aria-label="' + label + ' choices" hidden></div></div>';
    H.app.innerHTML = '<div class="card" id="histform"><p><a href="' + (old ? '#/history/' + H.esc(editId) : '#/home/history') + '" class="small">\u2190 ' + (old ? 'Back' : 'Play History') + '</a></p><h1>' + (old ? 'Edit game' : 'Add a game') + '</h1>' +
      '<p class="small muted">A game you played outside a session. Saved only on this device, listed as \u201CPickup game\u201D (or \u201CTournament game\u201D when marked as a tournament match), and counted in your totals.</p>' +
      '<label for="pftitle"><b>Title</b> <span class="small muted">(optional)</span></label><input id="pftitle" type="text" maxlength="' + TITLE_MAX + '" autocomplete="off" value="' + H.esc(old ? customTitle(old) : '') + '" placeholder="' + (og && og.tournament ? 'Tournament game' : 'Pickup game') + '">' +
      '<label for="pfwhen"><b>Date and time</b></label><input id="pfwhen" type="datetime-local" value="' + H.esc(old ? old.date + 'T' + (old.time || '12:00') : nowLocal()) + '">' +
      '<div class="row" style="margin-top:12px"><b>Format</b><div class="seg" role="group" aria-label="Format"><button type="button" data-pfk="doubles" aria-pressed="' + (kind === 'doubles') + '">Doubles</button><button type="button" data-pfk="singles" aria-pressed="' + (kind === 'singles') + '">Singles</button></div></div>' +
      '<div id="pfpartner"' + (kind === 'singles' ? ' hidden' : '') + '>' + nameIn('pfp', 'Partner', og && og.partner[0]) + '</div>' +
      nameIn('pfo1', kind === 'singles' ? 'Opponent' : 'Opponent 1', og && og.opp[0]) + '<div id="pfopp2"' + (kind === 'singles' ? ' hidden' : '') + '>' + nameIn('pfo2', 'Opponent 2', og && og.opp[1]) + '</div>' +
      '<div class="row" style="margin-top:12px"><label for="pfto"><b>Game to</b></label><select id="pfto" class="bigsel" style="font-size:18px;min-height:44px;min-width:4em">' + PTO.slice().sort((a, b) => a - b).map(v => '<option value="' + v + '">' + v + '</option>').join('') + '</select><span class="small muted">win by 2</span></div>' +
      '<div class="whowon" id="pfwho" role="group" aria-label="Who won?"><p class="qlabel">Who won?</p><button type="button" class="wbtn" id="pfw0" aria-pressed="false">We won</button><button type="button" class="wbtn" id="pfw1" aria-pressed="false">They won</button></div>' +
      '<div id="pfpick" class="scpick" hidden><label class="losel">Losing score<select id="pfl" class="bigsel"></select></label><label class="winsel">Winning score<select id="pfwin" class="bigsel"></select></label></div>' +
      '<p id="pfconf" class="confirmline" aria-live="polite"></p>' +
      '<button type="button" class="btn sec sm typebtn" id="pftype" aria-expanded="false">\u2328 Type both scores</button>' +
      '<div id="pftyped" class="scorer" hidden><div class="side"><div class="nm">Our score</div><input id="pfs0" type="number" inputmode="numeric" min="0" max="99" aria-label="Our score"></div><div class="side"><div class="nm">Their score</div><input id="pfs1" type="number" inputmode="numeric" min="0" max="99" aria-label="Their score"></div></div>' +
      ofgFormHTML(og ? ofgOf(og) : 'unsure') + (window.PLGear ? window.PLGear.fieldsHTML(og ? { paddle: og.paddle || '', rated: !!og.rated, tournament: !!og.tournament, level: og.level || '' } : null) : '') + '<label for="pfnote" style="display:block;margin-top:14px"><b>Notes</b> <span class="small muted">(optional)</span></label><textarea class="histnote" id="pfnote" rows="2" maxlength="1000" placeholder="Note (e.g. windy, worked on drops)" aria-label="Notes">' + H.esc((og && og.note && og.note.t) || '') + '</textarea>' +
      '<p class="small err" id="pferr" role="alert" hidden></p>' +
      '<div class="row" style="margin-top:12px"><button type="button" class="btn" id="pfsave">' + (old ? 'Save changes' : 'Save game') + '</button><a class="btn sec" href="' + (old ? '#/history/' + H.esc(editId) : '#/home/history') + '">Cancel</a>' + (old ? '<button type="button" class="btn bad sm" id="pfdel">Delete game</button>' : '') + '</div></div>';
    const $ = s => H.$(s), tsel = $('#pfto'), wsel = $('#pfwin'), lsel = $('#pfl'), conf = $('#pfconf'), typed = $('#pftyped'), tbtn = $('#pftype'), pick = $('#pfpick'), who = $('#pfwho'), i0 = $('#pfs0'), i1 = $('#pfs1'), err = $('#pferr');
    const st = () => ({ gameTo: +tsel.value || 11, winBy: 2 });
    const fillWin = keep => { const g = st().gameTo, hi = Math.min(99, g + 15), cur = keep != null ? keep : (+wsel.value || g); wsel.innerHTML = ''; for (let v = g; v <= hi; v++) wsel.add(new Option(String(v), String(v))); wsel.value = String(Math.max(g, Math.min(hi, cur))); };
    const fillLose = keep => { const o = E.loserChoices(st(), +wsel.value, false), cur = keep != null ? String(keep) : lsel.value; lsel.innerHTML = ''; lsel.add(new Option(o.length ? 'Pick\u2026' : 'None', '')); o.slice().reverse().forEach(v => lsel.add(new Option(String(v), String(v)))); lsel.value = cur !== '' && o.includes(+cur) ? String(+cur) : (o.length === 1 ? String(o[0]) : ''); };
    let sc = null; // { a: my side, b: their side } when valid
    const update = () => {
      let a = null, b = null, msg = ''; sc = null;
      if (!typed.hidden) { a = i0.value === '' ? NaN : +i0.value; b = i1.value === '' ? NaN : +i1.value; if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a > 99 || b > 99) msg = 'Type both scores (whole numbers, 0 to 99).'; else if (a === b) msg = 'A game can\u2019t end tied.'; }
      else if (w == null) msg = 'Tap the side that won.';
      else if (lsel.value === '') msg = 'Pick the losing score.';
      else { const hi = +wsel.value, lo = +lsel.value; a = w === 0 ? hi : lo; b = w === 0 ? lo : hi; }
      const good = !msg; if (good) { sc = { a, b }; msg = '<b>' + (a > b ? 'We' : 'They') + '</b> ' + (a > b ? 'win' : 'win') + ' ' + Math.max(a, b) + '\u2013' + Math.min(a, b); }
      conf.innerHTML = msg; conf.classList.toggle('ok', good);
    };
    const setW = k => { w = k; ['#pfw0', '#pfw1'].forEach((s, i) => $(s).setAttribute('aria-pressed', String(i === k))); pick.hidden = false; update(); };
    $('#pfw0').onclick = () => setW(0); $('#pfw1').onclick = () => setW(1);
    tsel.onchange = () => { fillWin(); fillLose(); update(); }; wsel.onchange = () => { fillLose(); update(); }; lsel.onchange = update;
    [i0, i1].forEach(i => { i.oninput = update; i.onfocus = () => i.select(); });
    tbtn.onclick = () => { const open = typed.hidden; typed.hidden = !open; tbtn.setAttribute('aria-expanded', String(open)); tbtn.textContent = open ? 'Use the quick picker' : '\u2328 Type both scores'; who.hidden = open; pick.hidden = open || w == null; update(); };
    const ttEl = $('#pftitle'), trEl = $('#gftourn');
    const phTitle = () => { if (ttEl) ttEl.placeholder = trEl && trEl.checked ? 'Tournament game' : 'Pickup game'; };
    if (trEl) trEl.addEventListener('change', phTitle); phTitle();
    H.app.querySelectorAll('[data-pfk]').forEach(b => b.onclick = () => { kind = b.dataset.pfk; H.app.querySelectorAll('[data-pfk]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.pfk === kind))); $('#pfpartner').hidden = $('#pfopp2').hidden = kind === 'singles'; $('#pfo1').closest('.pkwrap').previousElementSibling.querySelector('b').textContent = kind === 'singles' ? 'Opponent' : 'Opponent 1'; });
    // start values: from the saved game when editing (typed boxes when the picker can't show it)
    let startTyped = false;
    tsel.value = String(to); fillWin(); fillLose();
    if (og) {
      const m = String(og.score).match(/^(\d+)\u2013(\d+)/), a0 = m ? +m[1] : null, b0 = m ? +m[2] : null;
      if (m && a0 !== b0) {
        const hi = Math.max(a0, b0), lo = Math.min(a0, b0), pickTo = [to].concat(PTO).find(t => hi >= t && E.loserChoices({ gameTo: t, winBy: 2 }, hi, false).includes(lo));
        if (pickTo) { tsel.value = String(pickTo); fillWin(hi); fillLose(lo); setW(a0 > b0 ? 0 : 1); } else { startTyped = true; i0.value = a0; i1.value = b0; }
      } else startTyped = true;
    }
    if (startTyped) tbtn.click(); else update();
    $('#pfsave').onclick = () => {
      err.hidden = true; const bad = t => { err.hidden = false; err.textContent = t; };
      const p = kind === 'doubles' ? cn($('#pfp').value) : '', o1 = cn($('#pfo1').value), o2 = kind === 'doubles' ? cn($('#pfo2').value) : '';
      const wv = $('#pfwhen').value; if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(wv) || isNaN(new Date(wv).getTime())) return bad('Pick the date and time of the game.');
      if (kind === 'doubles' && p.length < 2) return bad('Add your partner\u2019s name (at least 2 characters).');
      if (o1.length < 2 || (kind === 'doubles' && o2.length < 2)) return bad(kind === 'doubles' ? 'Add both opponents\u2019 names (at least 2 characters each).' : 'Add your opponent\u2019s name (at least 2 characters).');
      const all = [p, o1, o2].filter(Boolean).map(x => x.toLowerCase()); if (new Set(all).size !== all.length) return bad('Each person can only be in the game once. Check the names.');
      if (!sc) return bad(conf.textContent || 'Enter the score.');
      const nt = $('#pfnote').value.slice(0, 1000).trim(), oldNote = og && og.note, now = Date.now();
      const note = (oldNote && oldNote.t === nt) ? oldNote : (nt || oldNote ? { t: nt, at: now } : null);
      const won = sc.a > sc.b, id = old ? old.id : [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
      const ofgEl = $('#pfofg'), ofgV = ofgEl ? ofgEl.dataset.v : 'unsure', oldO = og && og.ofg;
      const g = { rid: 'p', rn: 0, round: 'Pickup game', court: '', kind: kind, partner: p ? [p] : [], opp: o2 ? [o1, o2] : [o1], score: sc.a + '\u2013' + sc.b, won, to: +tsel.value, medal: null, at: now, note };
      const gfv = window.PLGear ? window.PLGear.readFields(H.app) : {}; if (gfv.paddle) g.paddle = gfv.paddle; if (gfv.rated) g.rated = true; if (gfv.tournament) g.tournament = true; if (gfv.tournament && gfv.level) g.level = gfv.level;
      if (oldO && oldO.v === ofgV) g.ofg = oldO; else if (ofgV !== 'unsure' || oldO) g.ofg = { v: ofgV, at: now };
      const x = load();
      x.sessions[id] = { id, pickup: true, name: 'Pickup game', me: null, meName: '', date: wv.slice(0, 10), time: wv.slice(11), ended: true, w: won ? 1 : 0, l: won ? 0 : 1, place: null, of: null, added: old ? old.added : now, updated: now, note: null, games: { g } };
      const ctitle = ttEl ? cleanTitle(ttEl.value) : ''; if (ctitle && !isDefaultTitle(ctitle)) x.sessions[id].title = ctitle;
      save(x); H.toast(old ? 'Game updated.' : 'Game saved.'); location.hash = '#/history/' + id;
    };
    bindOfg(); bindPickers(d); if (window.PLGear) window.PLGear.bindFields(H.app);
    const del = $('#pfdel'); if (del) del.onclick = () => deletePickup(editId);
  }
  function deletePickup(id) {
    if (!confirm('Delete this pickup game from your Play History on this device?')) return;
    const x = load(); x.sessions[id] = { id, del: Date.now() }; save(x); H.toast('Game deleted.'); location.hash = '#/home/history';
  }
  function renderPickup(s) {
    const g = s.games.g, side = g.kind === 'singles' ? 'vs ' + sideText(g.opp) : 'with ' + sideText(g.partner) + ' vs ' + sideText(g.opp);
    H.app.innerHTML = '<div class="card" id="histpickup"><p><a href="#/home/history" class="small">\u2190 Play History</a></p><h1 id="pktitle">' + H.esc(pickupTitle(s)) + '</h1><p>' + H.esc(fmtDay(s.date)) + (s.time ? ' \u00b7 ' + H.esc(fmtTime(s.time)) : '') + '</p>' +
      '<p>' + side + '</p><p><span class="pill ' + (g.won ? 'win' : 'loss') + '">' + (g.won ? 'W' : 'L') + '</span> <b class="histscore">' + H.esc(g.score) + '</b></p>' + (tagsHTML(g) ? '<p id="pktags">' + tagsHTML(g) + '</p>' : '') +
      ofgHTML(s.id, 'g', g) + (g.note && g.note.t ? '<p class="small" id="pknote"><b>Notes:</b> ' + H.esc(g.note.t) + '</p>' : '') +
      '<div class="row"><a class="btn sec" id="pkedit" href="#/history/' + H.esc(s.id) + '/edit">Edit</a><button class="btn bad sm" id="pkdel" type="button">Delete game</button></div>' +
      '<p class="small muted">Saved on this device (and on your linked devices and in your recovery copy, if you use them).</p></div>';
    bindOfg();
    H.$('#pkdel').onclick = () => deletePickup(s.id);
  }
  const rowHTML = s => {
    if (isPickup(s)) { const g = (s.games || {}).g || { partner: [], opp: [], score: '', won: false };
      return '<a class="histrow" href="#/history/' + H.esc(s.id) + '" data-hid="' + H.esc(s.id) + '" data-pickup="1"><span class="grow"><b class="pktitle">' + H.esc(pickupTitle(s)) + '</b>' + (g.tournament ? '' : ' <span class="pill" data-pickuppill="1">Pickup</span>') + tagsHTML(g) + '<br><span class="small muted">' + H.esc(fmtDay(s.date)) + (s.time ? ' \u00b7 ' + H.esc(fmtTime(s.time)) : '') + ' \u00b7 ' + (g.partner.length ? 'with ' + sideText(g.partner) + ' ' : '') + 'vs ' + sideText(g.opp) + '</span></span><span class="histwl"><span class="pill ' + (g.won ? 'win' : 'loss') + '">' + (g.won ? 'W' : 'L') + '</span> ' + H.esc(g.score) + '</span></a>'; }
    return '<a class="histrow" href="#/history/' + H.esc(s.id) + '" data-hid="' + H.esc(s.id) + '"><span class="grow"><b>' + H.esc(s.name || 'Session') + '</b><br><span class="small muted">' + H.esc(fmtDay(s.date)) + ' \u00b7 as ' + H.esc(s.meName || '') + '</span></span><span class="histwl">' + (s.w || 0) + '\u2013' + (s.l || 0) + '</span></a>';
  };

  // ---------- first-game split (computed on the fly; nothing stored) and "Opponents' first game?" (optional per game)
  const hm = ms => { const t = new Date(ms); return String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0'); };
  const validT = t => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t);
  // minutes of day for ordering on a date; null = unknown
  function timeOf(s, g) {
    if (s.pickup) return validT(s.time) ? s.time : null;
    if (g.start) return hm(g.start);
    if (validT(s.stime)) return s.stime;
    return null;
  }
  const OFG = [['yes', 'Yes'], ['no', 'No'], ['unsure', 'Not sure']];
  const ofgOf = g => (g && g.ofg && (g.ofg.v === 'yes' || g.ofg.v === 'no')) ? g.ofg.v : 'unsure';
  const newerO = (a, b) => (!a ? b : !b ? a : ((b.at || 0) > (a.at || 0) ? b : a));
  const roundOrder = (a, b) => (a[1].rn || 0) - (b[1].rn || 0) || String(a[1].court).localeCompare(String(b[1].court), undefined, { numeric: true }) || String(a[0]).localeCompare(String(b[0]));
  // Every non-cleared game with a result (cut-throat games have no W/L and are left out), tagged first: true/false
  function classify(list) {
    const all = [];
    list.forEach(s => {
      const gs = Object.entries(s.games || {}).filter(([, g]) => !g.gone && g.won !== null);
      let firstId = null;
      if (!s.pickup) { const o = gs.slice().sort(roundOrder); firstId = o.length ? o[0][0] : null; }
      gs.forEach(([id, g]) => all.push({ s, id, g, first: !s.pickup && id === firstId, t: timeOf(s, g) }));
    });
    // per local calendar date: order by time (unknown times go first: session games lead), ties -> session games before pickup games,
    // then session round order, then added/id
    const byDate = {};
    all.forEach(x => { const k = x.s.date || ''; (byDate[k] = byDate[k] || []).push(x); });
    Object.values(byDate).forEach(day => {
      day.sort((a, b) => {
        const ta = a.t == null ? '' : a.t, tb = b.t == null ? '' : b.t;
        if (ta !== tb) return ta < tb ? -1 : 1;
        if (!!a.s.pickup !== !!b.s.pickup) return a.s.pickup ? 1 : -1;
        if (!a.s.pickup && a.s.id === b.s.id) return roundOrder([a.id, a.g], [b.id, b.g]);
        return (a.s.added || 0) - (b.s.added || 0) || String(a.s.id).localeCompare(String(b.s.id));
      });
      day.forEach((x, i) => { x.ord = i; });
      const e = day[0]; if (e.s.pickup) e.first = true;
    });
    return all.filter(x => x.g.won !== null);
  }
  const rec = arr => { const w = arr.filter(x => x.g.won).length; return { games: arr.length, w, pct: arr.length ? Math.round(w / arr.length * 100) : null }; };
  function splitStats(list) {
    const all = classify(list);
    return { first: rec(all.filter(x => x.first)), after: rec(all.filter(x => !x.first)), total: rec(all),
      oppYes: rec(all.filter(x => ofgOf(x.g) === 'yes')), oppUnsure: all.filter(x => ofgOf(x.g) === 'unsure').length };
  }
  const pctTxt = r => r.pct == null ? '\u2013' : r.pct + '%';
  function splitHTML(list) {
    const x = splitStats(list);
    const row = (label, r, cls, id) => '<tr class="' + (cls || '') + '" data-row="' + id + '"><th scope="row">' + label + '</th><td>' + r.games + '</td><td>' + r.w + '</td><td>' + pctTxt(r) + '</td></tr>';
    return '<div class="tablewrap hsplitwrap"><table class="hsplit" id="hsplit"><thead><tr><th scope="col"></th><th scope="col">Games</th><th scope="col">Wins</th><th scope="col">Win %</th></tr></thead><tbody>' +
      row('First games', x.first, '', 'first') + row('After first', x.after, '', 'after') + row('Total', x.total, 'tot', 'total') +
      '<tr class="sep" data-row="oppf"><th scope="row">Opponents on their first game</th><td>' + x.oppYes.games + '</td><td>' + x.oppYes.w + '</td><td>' + pctTxt(x.oppYes) + '</td></tr>' +
      '</tbody></table></div><p class="small muted hsplitnote">First games: your first game of each session, and a pickup game only if it is the earliest game that day.' +
      (x.oppUnsure ? ' Opponents\u2019 first game: ' + x.oppUnsure + ' game' + (x.oppUnsure === 1 ? '' : 's') + ' marked Not sure.' : '') + '</p>';
  }
  function ofgHTML(sid, gid, g) {
    const v = ofgOf(g);
    return '<div class="ofg" data-osid="' + H.esc(sid) + '" data-ogid="' + H.esc(gid) + '"><span class="small ofglabel" id="ofgl-' + H.esc(gid) + '">Opponents\u2019 first game?</span><div class="seg ofgseg" role="group" aria-labelledby="ofgl-' + H.esc(gid) + '">' +
      OFG.map(o => '<button type="button" data-ofg="' + o[0] + '" aria-pressed="' + (v === o[0]) + '">' + o[1] + '</button>').join('') + '</div></div>';
  }
  // form version: keeps the choice in the page until Save
  function ofgFormHTML(v) {
    return '<div class="ofg" id="pfofg" data-v="' + v + '"><span class="small ofglabel" id="pfofgl">Opponents\u2019 first game?</span><div class="seg ofgseg" role="group" aria-labelledby="pfofgl">' +
      OFG.map(o => '<button type="button" data-fofg="' + o[0] + '" aria-pressed="' + (v === o[0]) + '">' + o[1] + '</button>').join('') + '</div></div>';
  }
  function bindOfg() {
    H.app.querySelectorAll('.ofg[data-osid] [data-ofg]').forEach(b => b.onclick = () => {
      const box = b.closest('.ofg'), x = load(), ss = x.sessions[box.dataset.osid]; if (!ss || ss.del) return;
      const g = ss.games && ss.games[box.dataset.ogid]; if (!g) return;
      if (ofgOf(g) === b.dataset.ofg && g.ofg) { }
      g.ofg = { v: b.dataset.ofg, at: Date.now() }; ss.updated = Date.now(); save(x);
      box.querySelectorAll('[data-ofg]').forEach(y => y.setAttribute('aria-pressed', String(y === b)));
    });
    H.app.querySelectorAll('#pfofg [data-fofg]').forEach(b => b.onclick = () => {
      const box = b.closest('.ofg'); box.dataset.v = b.dataset.fofg;
      box.querySelectorAll('[data-fofg]').forEach(y => y.setAttribute('aria-pressed', String(y === b)));
    });
  }

  // ---------- name picker for pickup games: our own list (not the native suggestion list, which phones show poorly or not at all).
  // Names come from this device's Play History games (partners/opponents, per game) and from the players of sessions saved on this
  // device (the saved copies of sessions on the home list), counted once per session. Deduped ignoring case, most frequent first,
  // the user's own names left out.
  function savedSessionPlayers() {
    const out = [];
    try {
      const mine = H.LS.get('pz-mine', []) || [], lasts = new Set(H.LS.get('pz-lasts', []) || []);
      mine.forEach(x => {
        if (!x || !x.id || !lasts.has(x.id)) return;
        const c = H.LS.get('pz-last-' + x.id, null), st = c && (c.s || c);
        if (st && Array.isArray(st.players)) out.push(st.players.filter(p => p && !p.removed && p.name).map(p => p.name));
      });
    } catch (e) { }
    return out;
  }
  function myNames(d) {
    const s = new Set(live(d).map(x => (x.meName || '').toLowerCase()).filter(Boolean));
    try { const ln = H.LS.get('pz-last-name', ''); if (ln) s.add(String(ln).toLowerCase()); const pr = H.LS.get('pz-profile', null); if (pr && pr.name) s.add(String(pr.name).toLowerCase()); } catch (e) { }
    return s;
  }
  function allNameChoices(d) {
    const mine = myNames(d), m = new Map();
    const add = (n, w) => { n = cn(resolveAlias(d, n)); const k = n.toLowerCase(); if (!n || n === '?' || mine.has(k)) return; const e = m.get(k) || { name: n, n: 0, c: new Map() }; e.n += w; e.c.set(n, (e.c.get(n) || 0) + w); m.set(k, e); };
    live(d).forEach(s => Object.values(s.games || {}).forEach(g => { if (g.gone) return; (g.partner || []).concat(g.opp || []).forEach(n => add(n, 1)); }));
    savedSessionPlayers().forEach(list => new Set(list.map(x => cn(x).toLowerCase())).forEach(k => { const n = list.find(x => cn(x).toLowerCase() === k); add(n, 1); }));
    const rest = [...m.values()].map(e => ({ name: [...e.c.entries()].sort((a, b) => b[1] - a[1])[0][0], n: e.n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    const sv = savedList(d).filter(n => !mine.has(n.toLowerCase())).map(n => ({ name: n, n: (m.get(n.toLowerCase()) || { n: 0 }).n, saved: true })), sk = new Set(sv.map(x => x.name.toLowerCase()));
    return sv.concat(rest.filter(x => !sk.has(x.name.toLowerCase())));
  }
  const NAME_IDS = ['pfp', 'pfo1', 'pfo2'];
  function bindPickers(d) {
    const all = allNameChoices(d);
    let open = null; // { inp, box, items, act }
    const close = () => { if (!open) return; open.box.hidden = true; open.inp.setAttribute('aria-expanded', 'false'); open.inp.removeAttribute('aria-activedescendant'); open = null; };
    const taken = me => new Set(NAME_IDS.filter(id => id !== me.id).map(id => { const e = H.$('#' + id); return e && !e.closest('[hidden]') ? cn(e.value).toLowerCase() : ''; }).filter(Boolean));
    function draw(inp) {
      const box = open.box, q = cn(inp.value).toLowerCase(), tk = taken(inp);
      const list = all.filter(c => !tk.has(c.name.toLowerCase()) && (!q || c.name.toLowerCase().includes(q)));
      const typed = cn(inp.value), exact = all.some(c => c.name.toLowerCase() === typed.toLowerCase());
      let h = list.map((c, i) => '<div class="pkopt" role="option" id="' + inp.id + '-o' + i + '" data-name="' + H.esc(c.name) + '" aria-selected="false"><span>' + H.esc(c.name) + '</span>' + (c.saved ? ' <span class="pksv small muted">\u2605 Saved</span>' : '') + '</div>').join('');
      if (typed && !exact && !tk.has(typed.toLowerCase())) h += '<div class="pkopt pkuse" role="option" id="' + inp.id + '-use" data-name="' + H.esc(typed) + '" aria-selected="false"><span>Use \u201C' + H.esc(typed) + '\u201D</span> <span class="small muted">new name</span></div>';
      if (!h) h = '<div class="pkempty small muted">' + (all.length ? 'No matching names.' : 'No names saved on this device yet. Type a name to use it.') + '</div>';
      box.innerHTML = h; open.items = [...box.querySelectorAll('.pkopt')]; open.act = -1;
      open.items.forEach(el => { el.onpointerdown = ev => ev.preventDefault(); el.onclick = () => pick(el.dataset.name); });
    }
    function pick(name) { if (!open) return; const inp = open.inp; inp.value = name; close(); inp.dispatchEvent(new Event('change')); }
    function show(inp) {
      const box = H.$('#' + inp.id + '-list'); if (!box) return;
      if (open && open.inp === inp) { draw(inp); return; }
      close(); open = { inp, box, items: [], act: -1 }; box.hidden = false; inp.setAttribute('aria-expanded', 'true'); draw(inp);
    }
    const mark = () => { if (!open) return; open.items.forEach((el, i) => { el.classList.toggle('act', i === open.act); el.setAttribute('aria-selected', String(i === open.act)); }); if (open.act >= 0) { open.inp.setAttribute('aria-activedescendant', open.items[open.act].id); open.items[open.act].scrollIntoView({ block: 'nearest' }); } };
    NAME_IDS.forEach(id => {
      const inp = H.$('#' + id); if (!inp) return;
      inp.addEventListener('focus', () => show(inp));
      inp.addEventListener('click', () => show(inp));
      inp.addEventListener('input', () => show(inp));
      inp.addEventListener('keydown', e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault(); if (!open || open.inp !== inp) show(inp);
          const n = open.items.length; if (!n) return;
          open.act = e.key === 'ArrowDown' ? (open.act + 1) % n : (open.act <= 0 ? n - 1 : open.act - 1); mark();
        } else if (e.key === 'Enter') {
          if (open && open.inp === inp && !open.box.hidden) { e.preventDefault(); if (open.act >= 0) pick(open.items[open.act].dataset.name); else close(); }
        } else if (e.key === 'Escape') { if (open) { e.preventDefault(); close(); } }
        else if (e.key === 'Tab') close();
      });
      inp.addEventListener('blur', () => setTimeout(() => { if (open && open.inp === inp && !open.box.contains(document.activeElement)) close(); }, 120));
    });
    document.addEventListener('pointerdown', e => { if (open && !open.box.contains(e.target) && e.target !== open.inp) close(); }, true);
  }

  // ---------- names: renames/merges and saved players (all local; they travel inside the history file like sessions do).
  // d.names = { alias: { <lowercase old name>: { to, at } }, saved: { <lowercase name>: { name, at, del? } } }. Entries merge per key,
  // newest "at" wins; removals stay as tombstones (to: null / del: 1). An alias is applied after every merge to each session last edited
  // before it (updated < at), so an old file or old backup cannot bring an old name back; touched sessions also get updated = at.
  const NM = d => { const n = (d.names && typeof d.names === 'object') ? d.names : (d.names = {}); if (!n.alias || typeof n.alias !== 'object') n.alias = {}; if (!n.saved || typeof n.saved !== 'object') n.saved = {}; return n; };
  const namesEmpty = d => !d.names || (!Object.keys(d.names.alias || {}).length && !Object.keys(d.names.saved || {}).length);
  const namesOut = d => (namesEmpty(d) ? {} : { names: d.names });
  const nextAt = d => { const n = NM(d); let m = 0; Object.values(n.alias).concat(Object.values(n.saved)).forEach(e => { if (e && e.at > m) m = e.at; }); return Math.max(Date.now(), m + 1); };
  function resolveAlias(d, name, before) {
    const al = NM(d).alias; let cur = String(name), seen = {};
    for (let i = 0; i < 8; i++) {
      const k = cur.toLowerCase(), e = al[k];
      if (!e || !e.to || e.to === cur || seen[k]) break;
      if (before != null && !(before < e.at)) break;
      seen[k] = 1; cur = e.to;
    }
    return cur;
  }
  function applyAliases(d) {
    if (!Object.keys(NM(d).alias).length) return 0; let n = 0;
    live(d).forEach(s => {
      const t = s.updated || s.added || 0; let ch = false;
      Object.values(s.games || {}).forEach(g => ['partner', 'opp'].forEach(f => { if (!Array.isArray(g[f])) return; g[f] = g[f].map(x => { const y = resolveAlias(d, x, t); if (y !== x) ch = true; return y; }); }));
      if (ch) n++;
    });
    return n;
  }
  function mergeNames(d, inc) {
    if (!inc || typeof inc !== 'object') return false; const cur = NM(d); let ch = false;
    Object.entries(inc.alias || {}).slice(0, 600).forEach(([k, e]) => {
      if (typeof k !== 'string' || !k || k.length > 80 || !e || typeof e !== 'object' || !Number.isFinite(+e.at)) return;
      const to = e.to == null ? null : cn(e.to); if (e.to != null && !to) return;
      const o = cur.alias[k]; if (!o || +e.at > (o.at || 0)) { cur.alias[k] = { to, at: +e.at }; ch = true; }
    });
    Object.entries(inc.saved || {}).slice(0, 600).forEach(([k, e]) => {
      if (typeof k !== 'string' || !e || typeof e !== 'object' || !Number.isFinite(+e.at)) return;
      const name = cn(e.name); if (!name || name.toLowerCase() !== k) return;
      const o = cur.saved[k]; if (!o || +e.at > (o.at || 0)) { const n = { name, at: +e.at }; if (e.del) n.del = 1; cur.saved[k] = n; ch = true; }
    });
    return ch;
  }
  const savedList = d => Object.entries(NM(d).saved).filter(([k, e]) => e && !e.del && e.name).map(([k, e]) => e.name).sort((a, b) => a.localeCompare(b));
  // every partner/opponent name in history with the number of games it appears in (own names left out)
  function historyNames(d) {
    const mine = myNames(d), m = new Map();
    live(d).forEach(s => Object.values(s.games || {}).forEach(g => { if (g.gone) return; new Set((g.partner || []).concat(g.opp || [])).forEach(n => { if (!n || n === '?' || mine.has(String(n).toLowerCase())) return; m.set(n, (m.get(n) || 0) + 1); }); }));
    return [...m.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  }
  // ---- likely matches (suggestions only)
  const normN = n => String(n).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  function lev(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let prev = []; for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) { const cur = [i]; let lo = i; for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (cur[j] < lo) lo = cur[j]; } if (lo > max) return max + 1; prev = cur; }
    return prev[b.length];
  }
  function likeReason(a, b) {
    const na = normN(a), nb = normN(b); if (!na || !nb) return null;
    const ca = na.replace(/ /g, ''), cb = nb.replace(/ /g, '');
    if (ca === cb) return 'case, spacing or punctuation';
    const ta = na.split(' '), tb = nb.split(' '), sh = ta.length <= tb.length ? ta : tb, lg = sh === ta ? tb : ta;
    const rest = sh.slice(1).every((t, i) => lg[i + 1] && lg[i + 1].startsWith(t));
    if (rest && (sh[0] === lg[0] || (sh.length > 1 && sh[0].length === 1 && lg[0].startsWith(sh[0])))) return 'prefix or initial';
    const mn = Math.min(ca.length, cb.length);
    if (mn >= 5 && lev(ca, cb, mn >= 9 ? 2 : 1) <= (mn >= 9 ? 2 : 1)) return 'small typo';
    return null;
  }
  function likelyGroups(list) {
    const p = list.map((_, i) => i), f = i => (p[i] === i ? i : (p[i] = f(p[i]))), why = {};
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { const r = likeReason(list[i].name, list[j].name); if (r) { p[f(i)] = f(j); (why[i] = why[i] || r); (why[j] = why[j] || r); } }
    const gs = {}; list.forEach((x, i) => { (gs[f(i)] = gs[f(i)] || []).push(i); });
    return Object.values(gs).filter(g => g.length > 1).map(g => ({ names: g.map(i => list[i]), why: why[g[0]] || why[g[1]] || 'similar' })).sort((a, b) => b.names.reduce((s, x) => s + x.n, 0) - a.names.reduce((s, x) => s + x.n, 0));
  }
  // ---- changes (all produce one undo step)
  function renameAll(d, from, to) {
    const at = nextAt(d), fl = from.toLowerCase(), tl = to.toLowerCase(), n = NM(d); let games = 0;
    Object.keys(n.alias).forEach(k => { const e = n.alias[k]; if (e && e.to && e.to.toLowerCase() === fl && k !== fl) n.alias[k] = { to, at }; });
    n.alias[fl] = { to, at };
    if (tl !== fl && n.alias[tl]) n.alias[tl] = { to: null, at };
    live(d).forEach(s => {
      let ch = false;
      Object.values(s.games || {}).forEach(g => { let hit = false; ['partner', 'opp'].forEach(f => { if (!Array.isArray(g[f])) return; g[f] = g[f].map(x => { if (String(x).toLowerCase() === fl && x !== to) { hit = true; return to; } return x; }); }); if (hit) { ch = true; games++; } });
      if (ch) s.updated = at;
    });
    const sv = n.saved[fl];
    if (sv && !sv.del) { if (tl !== fl) n.saved[fl] = { name: sv.name, del: 1, at }; if (!n.saved[tl] || n.saved[tl].del || tl === fl) n.saved[tl] = { name: to, at }; }
    return games;
  }
  function addSaved(d, name) { const n = NM(d), k = name.toLowerCase(); n.saved[k] = { name, at: nextAt(d) }; }
  function removeSaved(d, name) { const n = NM(d), k = name.toLowerCase(), e = n.saved[k]; n.saved[k] = { name: e ? e.name : name, del: 1, at: nextAt(d) }; }
  function renameSavedOnly(d, from, to) { const n = NM(d), fl = from.toLowerCase(), tl = to.toLowerCase(), at = nextAt(d); if (tl !== fl) n.saved[fl] = { name: from, del: 1, at }; n.saved[tl] = { name: to, at }; }
  function undoTo(beforeStr) {
    const d = load(), b = JSON.parse(beforeStr), at = nextAt(d), cur = NM(d), bn = b.names || {};
    Object.keys(b.sessions || {}).forEach(id => { if (JSON.stringify(d.sessions[id]) !== JSON.stringify(b.sessions[id])) { d.sessions[id] = b.sessions[id]; d.sessions[id].updated = at; } });
    ['alias', 'saved'].forEach(kind => {
      const old = bn[kind] || {}; new Set(Object.keys(cur[kind]).concat(Object.keys(old))).forEach(k => {
        const c = cur[kind][k], o = old[k]; if (JSON.stringify(c) === JSON.stringify(o)) return;
        cur[kind][k] = o ? Object.assign({}, o, { at }) : (kind === 'alias' ? { to: null, at } : { name: (c && c.name) || k, del: 1, at });
      });
    });
    save(d);
  }
  let undoT = null;
  function showUndo(msg, beforeStr) {
    let el = document.getElementById('undobar');
    if (!el) { el = document.createElement('div'); el.id = 'undobar'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    el.innerHTML = '<span class="undomsg"></span><button type="button" class="btn sm" id="undobtn">Undo</button>';
    el.querySelector('.undomsg').textContent = msg; el.hidden = false; clearTimeout(undoT);
    undoT = setTimeout(() => { el.hidden = true; }, 12000);
    el.querySelector('#undobtn').onclick = () => { el.hidden = true; clearTimeout(undoT); undoTo(beforeStr); H.toast('Undone.'); if (isRoute() || inTab()) render(); };
  }
  function change(msg, fn) {
    const d = load(), before = JSON.stringify(d); const r = fn(d); if (r === false) return false;
    save(d); showUndo(msg, before); render(); return true;
  }
  let nmOpen = null, svOpen = null, nmMsg = '';
  function renderNames() {
    const d = load(), mine = myNames(d), list = historyNames(d), groups = likelyGroups(list), saved = savedList(d), cnt = new Map(list.map(x => [x.name.toLowerCase(), x.n]));
    const rowN = x => '<span class="mnname"><b>' + H.esc(x.name) + '</b> <span class="small muted">' + x.n + (x.n === 1 ? ' game' : ' games') + '</span></span>';
    const editor = nm => {
      const others = list.filter(x => x.name !== nm);
      const g = groups.find(gr => gr.names.some(x => x.name === nm)), mates = g ? g.names.filter(x => x.name !== nm).map(x => x.name) : [];
      const opts = mates.concat(others.map(x => x.name).filter(n => !mates.includes(n)));
      return '<div class="mned" data-ed="' + H.esc(nm) + '"><label for="mnnew"><b>New name</b></label><input id="mnnew" type="text" maxlength="40" autocomplete="off" autocapitalize="words" value="' + H.esc(nm) + '">' +
        '<div class="row"><button type="button" class="btn mnbtn" id="mnren">Rename everywhere</button></div>' +
        (opts.length ? '<label for="mnmerge"><b>Or merge into another name</b></label><select id="mnmerge" class="bigsel">' + opts.map(n => '<option value="' + H.esc(n) + '">' + H.esc(n) + '</option>').join('') + '</select><div class="row"><button type="button" class="btn sec mnbtn" id="mnmergego">Merge into this name</button></div>' : '') +
        '<p class="small err" id="mnerr" role="alert" hidden></p><div class="row"><button type="button" class="btn sec mnbtn" id="mncancel">Cancel</button></div></div>';
    };
    const nameRow = x => '<li class="mnitem"><button type="button" class="mnopen" data-nm="' + H.esc(x.name) + '" aria-expanded="' + (nmOpen === x.name) + '">' + rowN(x) + '<span class="mnchev" aria-hidden="true">' + (nmOpen === x.name ? '\u25B2' : '\u25BC') + '</span></button>' + (nmOpen === x.name ? editor(x.name) : '') + '</li>';
    const svRow = nm => '<li class="mnitem" data-sv="' + H.esc(nm) + '"><div class="mnsv"><span class="mnname"><b>' + H.esc(nm) + '</b>' + (cnt.has(nm.toLowerCase()) ? ' <span class="small muted">' + cnt.get(nm.toLowerCase()) + ' games</span>' : '') + '</span>' +
      '<button type="button" class="btn sec mnbtn" data-svren="' + H.esc(nm) + '">Rename</button><button type="button" class="btn sec mnbtn" data-svdel="' + H.esc(nm) + '">Remove</button></div>' +
      (svOpen === nm ? '<div class="mned" data-sved="' + H.esc(nm) + '"><label for="svnew2"><b>New name</b></label><input id="svnew2" type="text" maxlength="40" autocomplete="off" autocapitalize="words" value="' + H.esc(nm) + '">' +
        (cnt.has(nm.toLowerCase()) ? '<label class="mncheck"><input type="checkbox" id="svalso" checked> Also rename in my history (' + cnt.get(nm.toLowerCase()) + ' games)</label>' : '') +
        '<p class="small err" id="sverr2" role="alert" hidden></p><div class="row"><button type="button" class="btn mnbtn" id="svsave">Save</button><button type="button" class="btn sec mnbtn" id="svcancel">Cancel</button></div></div>' : '') + '</li>';
    H.app.innerHTML = '<div class="card" id="namespage"><p><a href="#/home/history" class="small">\u2190 Play History</a></p><h1>Manage names</h1>' +
      '<p class="small muted">The partners and opponents in your Play History on this device. A rename or merge changes every game, session and pickup alike, and is kept in your export and backup. Your own played-as name is never listed or changed here. Nobody else\u2019s data changes.</p></div>' +
      '<div class="card" id="savedcard"><h2>Saved players</h2><p class="small muted">Add the people you play with ahead of time. They show first when you pick a name for a pickup game.</p>' +
      '<div class="mnadd"><input id="svnew" type="text" maxlength="40" autocomplete="off" autocapitalize="words" placeholder="Add a name" aria-label="Add a saved player"><button type="button" class="btn mnbtn" id="svadd">Add</button></div><p class="small err" id="sverr" role="alert" hidden></p>' +
      (saved.length ? '<ul class="mnlist" id="svlist">' + saved.map(svRow).join('') + '</ul>' : '<p class="muted" id="svnone">No saved players yet.</p>') + '</div>' +
      (groups.length ? '<div class="card" id="matchcard"><h2>Likely matches</h2><p class="small muted">These may be the same person. Tap a name to rename it or merge it into the other.</p>' + groups.map((g, i) => '<div class="mngroup" data-grp="' + i + '"><p class="small muted mnwhy">Looks alike: ' + H.esc(g.why) + '</p><ul class="mnlist">' + g.names.map(nameRow).join('') + '</ul></div>').join('') + '</div>' : '') +
      '<div class="card" id="allcard"><h2>All names</h2>' + (list.length ? '<ul class="mnlist" id="alllist">' + list.map(nameRow).join('') + '</ul>' : '<p class="muted" id="nonames">No partner or opponent names in your history yet.</p>') + '</div>';
    const bad = (id, t) => { const e = H.$(id); e.hidden = false; e.textContent = t; };
    const chk = (v, errId, skip) => { const t = cn(v); if (t.length < 2) { bad(errId, 'Type a name (at least 2 characters).'); return null; } if (mine.has(t.toLowerCase())) { bad(errId, 'That is your own name. Pick a different one.'); return null; } return t; };
    H.app.querySelectorAll('.mnopen').forEach(b => b.onclick = () => { nmOpen = nmOpen === b.dataset.nm ? null : b.dataset.nm; svOpen = null; renderNames(); const i = H.$('#mnnew'); if (i) i.focus(); });
    const cancel = H.$('#mncancel'); if (cancel) cancel.onclick = () => { nmOpen = null; renderNames(); };
    const ren = H.$('#mnren'); if (ren) { const go = () => { const from = nmOpen, to = chk(H.$('#mnnew').value, '#mnerr'); if (!to) return; if (to === from) { bad('#mnerr', 'That is already the name.'); return; } nmOpen = null; change('Renamed \u201C' + from + '\u201D to \u201C' + to + '\u201D.', dd => { renameAll(dd, from, to); }); }; ren.onclick = go; H.$('#mnnew').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(); } else if (e.key === 'Escape') { nmOpen = null; renderNames(); } }; }
    const mg = H.$('#mnmergego'); if (mg) mg.onclick = () => { const from = nmOpen, to = H.$('#mnmerge').value; if (mine.has(String(to).toLowerCase())) { bad('#mnerr', 'That is your own name.'); return; } nmOpen = null; change('Merged \u201C' + from + '\u201D into \u201C' + to + '\u201D.', dd => { renameAll(dd, from, to); }); };
    const add = H.$('#svadd'); if (add) { const go = () => { const t = chk(H.$('#svnew').value, '#sverr'); if (!t) return; if (savedList(load()).some(x => x.toLowerCase() === t.toLowerCase())) { bad('#sverr', 'Already saved.'); return; } change('Saved \u201C' + t + '\u201D.', dd => { addSaved(dd, t); }); const i = H.$('#svnew'); if (i) i.focus(); }; add.onclick = go; H.$('#svnew').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(); } }; }
    H.app.querySelectorAll('[data-svdel]').forEach(b => b.onclick = () => { const nm = b.dataset.svdel; change('Removed \u201C' + nm + '\u201D from saved players.', dd => { removeSaved(dd, nm); }); });
    H.app.querySelectorAll('[data-svren]').forEach(b => b.onclick = () => { svOpen = svOpen === b.dataset.svren ? null : b.dataset.svren; nmOpen = null; renderNames(); const i = H.$('#svnew2'); if (i) { i.focus(); i.select(); } });
    const sc = H.$('#svcancel'); if (sc) sc.onclick = () => { svOpen = null; renderNames(); };
    const ss = H.$('#svsave'); if (ss) { const go = () => { const from = svOpen, to = chk(H.$('#svnew2').value, '#sverr2'); if (!to) return; if (to === from) { svOpen = null; renderNames(); return; } const also = H.$('#svalso') && H.$('#svalso').checked; svOpen = null; change('Renamed saved player \u201C' + from + '\u201D to \u201C' + to + '\u201D' + (also ? ' and in history.' : '.'), dd => { if (also) renameAll(dd, from, to); else renameSavedOnly(dd, from, to); }); }; ss.onclick = go; H.$('#svnew2').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(); } else if (e.key === 'Escape') { svOpen = null; renderNames(); } }; }
  }

  // ---------- pages
  const fmtDay = s => { if (!s) return ''; const [y, m, dd] = s.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };
  // ---------- Stats page (#/history/stats): worked out on the fly from the games already on this device; nothing is stored or sent.
  // Cutoffs: partners and opponents 5+ games (3-4 shown greyed as "early", under 3 hidden); adjusted win % = (wins + 5 x overall win rate) / (games + 5);
  // lift = win % with them minus overall win %; trend = last min(10, half) games vs the earlier ones, steady inside 15 points;
  // rolling window 10 games; close = a single game decided by 2 points or fewer, wide = 5 or more; time of day and day of week need 10+ games;
  // doubles/singles and session/pickup need 5+; a comparison is only called out when the groups are 10+ points apart.
  const SK = { k: 5, min: 5, early: 3, win: 10, td: 15, close: 2, wide: 5, when: 10, kind: 5, gap: 10 };
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  // points ahead (+) or behind (-) from your side; a best-of series averages the points per game
  function marginOf(score) {
    const s = String(score == null ? '' : score), par = s.match(/\(([^)]*)\)/);
    if (par) { const gs = par[1].split(',').map(x => x.trim().match(/^(\d+)\D+(\d+)$/)).filter(Boolean); return gs.length ? { m: gs.reduce((t, x) => t + (+x[1] - +x[2]), 0) / gs.length, single: false } : null; }
    const m = s.match(/^\s*(\d+)\D+(\d+)\s*$/); return m ? { m: +m[1] - +m[2], single: true } : null;
  }
  const rr = a => { const w = a.filter(x => x.won).length; return { n: a.length, w, l: a.length - w, f: a.length ? w / a.length : null }; };
  const pc = f => (f == null ? null : Math.round(f * 100));
  function analytics(d) {
    const mine = myNames(d), all = classify(live(d));
    all.sort((a, b) => (a.s.date || '').localeCompare(b.s.date || '') || (a.ord || 0) - (b.ord || 0));
    const posOf = new Map(), bySess = {};
    all.forEach(x => { if (!x.s.pickup) (bySess[x.s.id] = bySess[x.s.id] || []).push(x); });
    Object.values(bySess).forEach(arr => arr.slice().sort((a, b) => roundOrder([a.id, a.g], [b.id, b.g])).forEach((x, i) => posOf.set(x, i + 1)));
    const cleanN = (n, t) => { if (n == null) return null; if (mine.has(String(n).toLowerCase())) return null; const y = String(resolveAlias(d, n, t)).trim(); return (!y || y === '?' || mine.has(y.toLowerCase())) ? null : y; };
    const sp = {};
    const recs0 = all.map(x => {
      const t = x.s.updated || x.s.added || 0, p = (x.g.partner || []).map(n => cleanN(n, t)), o = (x.g.opp || []).map(n => cleanN(n, t));
      p.concat(o).forEach(n => { if (n) { const k = n.toLowerCase(); sp[k] = sp[k] || {}; sp[k][n] = (sp[k][n] || 0) + 1; } });
      return { x, p, o };
    });
    const canon = n => { const e = Object.entries(sp[n.toLowerCase()] || {}); return e.length ? e.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0] : n; };
    const recs = recs0.map(({ x, p, o }) => {
      const mg = marginOf(x.g.score), opps = [...new Map(o.filter(Boolean).map(n => [n.toLowerCase(), canon(n)])).values()];
      const partner = x.g.kind === 'doubles' && (x.g.partner || []).length === 1 && p[0] ? canon(p[0]) : null;
      const pair = (x.g.opp || []).length === 2 && opps.length === 2 ? opps.slice().sort((a, b) => a.localeCompare(b)) : null;
      return { won: !!x.g.won, kind: x.g.kind === 'singles' ? 'singles' : 'doubles', pickup: !!x.s.pickup, date: x.s.date || '', t: x.t, partner, opps, pair, m: mg ? mg.m : null, single: !!(mg && mg.single), pos: x.s.pickup ? (x.ord || 0) + 1 : posOf.get(x) };
    });
    const tot = rr(recs), p = tot.f;
    const row = (name, arr) => { const t = rr(arr), ms = arr.filter(r => r.m != null); return { name, n: t.n, w: t.w, l: t.l, pct: pc(t.f), lift: Math.round((t.f - p) * 100), adj: (t.w + SK.k * p) / (t.n + SK.k), adjPct: Math.round((t.w + SK.k * p) / (t.n + SK.k) * 100), margin: ms.length ? ms.reduce((s, r) => s + r.m, 0) / ms.length : null, arr }; };
    const groups = keyFn => { const m = new Map(); recs.forEach(r => keyFn(r).forEach(([key, name]) => { if (!m.has(key)) m.set(key, { name, arr: [] }); m.get(key).arr.push(r); })); return [...m.values()].map(g => row(g.name, g.arr)); };
    const byAdj = (a, b) => b.adj - a.adj || b.n - a.n || a.name.localeCompare(b.name);
    const byN = (a, b) => b.n - a.n || b.adj - a.adj || a.name.localeCompare(b.name);
    // partners
    const pr = groups(r => (r.partner ? [[r.partner.toLowerCase(), r.partner]] : []));
    const main = pr.filter(r => r.n >= SK.min).sort(byAdj), early = pr.filter(r => r.n >= SK.early && r.n < SK.min).sort(byN);
    const trends = main.map(r => {
      const k = Math.min(10, Math.floor(r.n / 2)), rec = rr(r.arr.slice(-k)), ear = rr(r.arr.slice(0, r.n - k)), diff = Math.round((rec.f - ear.f) * 100);
      return { name: r.name, k, e: r.n - k, rec, ear, diff, dir: (rec.f - ear.f) * 100 >= SK.td ? 'up' : (rec.f - ear.f) * 100 <= -SK.td ? 'down' : 'steady' };
    });
    // opponents
    const oi = groups(r => r.opps.map(n => [n.toLowerCase(), n])).filter(r => r.n >= SK.min);
    const op = groups(r => (r.pair ? [[r.pair.map(n => n.toLowerCase()).join('|'), r.pair.join(' & ')]] : [])).filter(r => r.n >= SK.min);
    const faced = oi.slice().sort(byN), pairs = op.slice().sort(byN);
    const tcand = oi.map(r => Object.assign({ type: 'player' }, r)).concat(op.map(r => Object.assign({ type: 'pair' }, r))).filter(r => r.adj < p);
    // a player whose games are exactly a listed pair's games is left out (the pair already says it)
    const toughest = tcand.filter(r => !(r.type === 'player' && tcand.some(q => q.type === 'pair' && q.n === r.n && q.name.split(' & ').includes(r.name)))).sort((a, b) => a.adj - b.adj || b.n - a.n || a.name.localeCompare(b.name)).slice(0, 3);
    // form
    const roll = [], rollM = [];
    for (let i = SK.win - 1; i < recs.length; i++) { const w = recs.slice(i - SK.win + 1, i + 1), ms = w.filter(r => r.m != null); roll.push(rr(w).f * 100); rollM.push(ms.length ? ms.reduce((s, r) => s + r.m, 0) / ms.length : null); }
    let run = 0, best = 0; recs.forEach(r => { if (r.won) { run++; if (run > best) best = run; } else run = 0; });
    let cur = null; if (recs.length) { const lw = recs[recs.length - 1].won; let i = recs.length - 1, c = 0; while (i >= 0 && recs[i].won === lw) { c++; i--; } cur = { won: lw, n: c }; }
    const lastWin = recs.length >= SK.win ? rr(recs.slice(-SK.win)) : null;
    // close games and game order
    const sg = recs.filter(r => r.single && r.m != null);
    const closeR = rr(sg.filter(r => Math.abs(r.m) <= SK.close));
    const close = { close: closeR, pct: pc(closeR.f), mid: sg.filter(r => Math.abs(r.m) > SK.close && Math.abs(r.m) < SK.wide).length, wideW: sg.filter(r => r.won && r.m >= SK.wide).length, wideL: sg.filter(r => !r.won && r.m <= -SK.wide).length, series: recs.filter(r => r.m != null && !r.single).length, noScore: recs.filter(r => r.m == null).length };
    const ob = (id, label, f) => { const t = rr(recs.filter(f)); return { id, label, n: t.n, w: t.w, l: t.l, pct: pc(t.f), show: t.n >= SK.min }; };
    const order = [ob('g1', 'Game 1', r => r.pos === 1), ob('g23', 'Games 2\u20133', r => r.pos >= 2 && r.pos <= 3), ob('g4', 'Game 4+', r => r.pos >= 4)];
    // when and how
    const hr = r => (/^\d{2}:\d{2}$/.test(r.t || '') ? +r.t.slice(0, 2) : null);
    const wb = (id, label, f, min) => { const t = rr(recs.filter(f)); return { id, label, n: t.n, w: t.w, l: t.l, pct: pc(t.f), show: t.n >= min }; };
    const dow = r => { const m = String(r.date).match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getDay() : -1; };
    const tod = [wb('morning', 'Morning (before noon)', r => hr(r) != null && hr(r) < 12, SK.when), wb('afternoon', 'Afternoon (noon to 4:59 pm)', r => hr(r) != null && hr(r) >= 12 && hr(r) < 17, SK.when), wb('evening', 'Evening (5 pm on)', r => hr(r) != null && hr(r) >= 17, SK.when)];
    const days = DAYS.map((nm, i) => wb('d' + i, nm, r => dow(r) === i, SK.when));
    const kinds = [wb('doubles', 'Doubles', r => r.kind === 'doubles', SK.kind), wb('singles', 'Singles', r => r.kind === 'singles', SK.kind)];
    const srcs = [wb('session', 'Sessions', r => !r.pickup, SK.kind), wb('pickup', 'Pickup games', r => r.pickup, SK.kind)];
    return { n: tot.n, w: tot.w, l: tot.l, p, pct: pc(p), sessionGames: recs.filter(r => !r.pickup).length, pickupGames: recs.filter(r => r.pickup).length,
      partners: { main, early }, trends, opp: { faced, pairs, toughest }, form: { roll, rollM, cur, bestWin: best, lastWin }, close, order, when: { tod, days, kinds, srcs, noTime: recs.filter(r => hr(r) == null).length } };
  }
  const NEG = '\u2212', DASH = '\u2013';
  const sgn = n => (n > 0 ? '+' : n < 0 ? NEG : '') + Math.abs(n);
  const fm = m => { if (m == null) return DASH; const r = Math.round(m * 10) / 10; return (r > 0 ? '+' : r < 0 ? NEG : '') + Math.abs(r).toFixed(1); };
  const wlt = r => r.w + DASH + r.l;
  const joinN = a => (a.length < 3 ? a.join(' and ') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]);
  const NOT = 'Not enough games yet';
  function gapLine(rows, what) {
    const q = rows.filter(r => r.show); if (q.length < 2) return null;
    const hi = q.slice().sort((a, b) => b.pct - a.pct || b.n - a.n)[0], lo = q.slice().sort((a, b) => a.pct - b.pct || b.n - a.n)[0];
    if (hi.pct - lo.pct < SK.gap) return null;
    return { hi, lo, what };
  }
  function insights(a) {
    const I = {}, P = a.partners, own = a.pct;
    if (!P.main.length) I.partners = [NOT + ': a partner needs ' + SK.min + ' or more games together.' + (P.early.length ? ' Pairings with 3\u20134 games are shown as early.' : '')];
    else {
      I.partners = []; const b = P.main[0], w = P.main[P.main.length - 1];
      if (b.lift >= 5) I.partners.push('You win ' + b.lift + ' points more often with ' + b.name + ' than your average (' + b.pct + '% vs ' + own + '%).');
      else I.partners.push('Your best results so far are with ' + b.name + ' (' + wlt(b) + ', ' + b.pct + '%), ' + (b.lift >= -4 ? 'about your average of ' + own + '%.' : 'still below your average of ' + own + '%.'));
      if (P.main.length > 1 && w.lift <= -5) I.partners.push('You win ' + Math.abs(w.lift) + ' points less often with ' + w.name + ' than your average (' + w.pct + '% vs ' + own + '%).');
    }
    if (!a.trends.length) I.trends = [NOT + ': a partner needs ' + SK.min + ' or more games together to show a trend.'];
    else {
      const up = a.trends.filter(t => t.dir === 'up').map(t => t.name), dn = a.trends.filter(t => t.dir === 'down').map(t => t.name); I.trends = [];
      if (up.length) I.trends.push('Improving lately with ' + joinN(up) + '.');
      if (dn.length) I.trends.push('Slipping lately with ' + joinN(dn) + '.');
      if (!up.length && !dn.length) I.trends.push('No partnership has changed much lately.');
    }
    const O = a.opp;
    if (!O.faced.length && !O.pairs.length) I.opp = [NOT + ': an opponent or a pair needs ' + SK.min + ' or more games against you.'];
    else {
      I.opp = []; const f = O.faced[0] || O.pairs[0];
      I.opp.push('Most faced: ' + f.name + ' (' + f.n + ' games, ' + wlt(f) + ').');
      I.opp.push(O.toughest.length ? 'Toughest matchup: ' + O.toughest[0].name + ' (' + wlt(O.toughest[0]) + ', adjusted ' + O.toughest[0].adjPct + '%).' : 'No opponent is below your average yet.');
    }
    const F = a.form; I.form = [];
    if (F.cur) I.form.push('Current streak: ' + F.cur.n + (F.cur.won ? ' win' : ' loss') + (F.cur.n === 1 ? '' : (F.cur.won ? 's' : 'es')) + '. Longest win streak: ' + F.bestWin + '.');
    if (F.lastWin) I.form.push('Over your last ' + SK.win + ' games you won ' + pc(F.lastWin.f) + '% (' + wlt(F.lastWin) + '), compared with ' + own + '% overall.');
    if (a.n <= SK.win) I.form.push(NOT + ': the charts need ' + (SK.win + 1) + ' or more games.');
    const C = a.close;
    if (C.close.n < SK.min) I.close = [NOT + ': close games need ' + SK.min + ' or more single games decided by ' + SK.close + ' points or fewer.'];
    else { const df = C.pct - own; I.close = ['You win ' + C.pct + '% of close games (' + wlt(C.close) + '), ' + (Math.abs(df) < 5 ? 'about the same as' : Math.abs(df) + ' points ' + (df > 0 ? 'above' : 'below')) + ' your overall ' + own + '%.']; }
    if (C.wideW + C.wideL) I.close.push('Games decided by ' + SK.wide + ' or more points: ' + C.wideW + ' won, ' + C.wideL + ' lost.');
    const g = gapLine(a.order, 'order'), oq = a.order.filter(r => r.show);
    I.order = oq.length < 2 ? [NOT + ': each group needs ' + SK.min + ' or more games to compare.'] : [g ? 'Your win % is highest in ' + g.hi.label.toLowerCase() + ' (' + g.hi.pct + '%) and lowest in ' + g.lo.label.toLowerCase() + ' (' + g.lo.pct + '%).' : 'Your win % is about the same across game order (within ' + SK.gap + ' points).'];
    const W = a.when, gt = gapLine(W.tod, 'time'), gd = gapLine(W.days, 'day'), qt = W.tod.filter(r => r.show).length, qd = W.days.filter(r => r.show).length; I.when = [];
    if (qt < 2 && qd < 2) I.when.push(NOT + ': time of day and day of week show once a group has ' + SK.when + ' or more games, and need two groups to compare.');
    else {
      const bits = []; if (gt) bits.push('in the ' + gt.hi.id + ' (' + gt.hi.pct + '%)'); if (gd) bits.push('on ' + gd.hi.label + 's (' + gd.hi.pct + '%)');
      I.when.push(bits.length ? 'You win most often ' + bits.join(' and ') + '.' : 'Your results look about the same across the times and days with ' + SK.when + ' or more games.');
    }
    const gk = gapLine(W.kinds, 'kind'), gs = gapLine(W.srcs, 'src'), bits2 = [];
    if (gk) bits2.push('You win more in ' + gk.hi.label.toLowerCase() + ' (' + gk.hi.pct + '%) than ' + gk.lo.label.toLowerCase() + ' (' + gk.lo.pct + '%)');
    if (gs) bits2.push('more in ' + gs.hi.label.toLowerCase() + ' (' + gs.hi.pct + '%) than ' + gs.lo.label.toLowerCase() + ' (' + gs.lo.pct + '%)');
    if (bits2.length) I.when.push(bits2.join(', and ') + '.');
    return I;
  }
  const stTable = (id, cap, heads, rows) => '<table class="stt" id="' + id + '"><caption class="file-sr">' + H.esc(cap) + '</caption><thead><tr>' + heads.map(h => '<th scope="col">' + h + '</th>').join('') + '</tr></thead><tbody>' + rows + '</tbody></table>';
  const stSec = (id, title, body) => '<details class="card statsec" id="st-' + id + '" open><summary><h2>' + title + '</h2></summary><div class="statbody">' + body + '</div></details>';
  const stIns = (id, lines) => '<div class="statins" id="ins-' + id + '">' + lines.map(t => '<p>' + H.esc(t) + '</p>').join('') + '</div>';
  function stPartnerRow(r, early) {
    return '<tr class="' + (early ? 'early' : '') + '" data-name="' + H.esc(r.name) + '" data-games="' + r.n + '" data-w="' + r.w + '" data-l="' + r.l + '" data-pct="' + r.pct + '" data-lift="' + r.lift + '" data-adj="' + r.adjPct + '" data-margin="' + (r.margin == null ? '' : Math.round(r.margin * 10) / 10) + '">' +
      '<th scope="row">' + H.esc(r.name) + '<span class="stsub">' + (early ? '<span class="pill">early</span> needs ' + SK.min + '+' : 'adjusted ' + r.adjPct + '%') + '</span></th><td>' + r.n + '</td><td>' + wlt(r) + '</td><td>' + r.pct + '%</td><td>' + sgn(r.lift) + '</td><td>' + fm(r.margin) + '</td></tr>';
  }
  const stOppRow = r => '<tr data-name="' + H.esc(r.name) + '" data-games="' + r.n + '" data-w="' + r.w + '" data-l="' + r.l + '" data-pct="' + r.pct + '" data-adj="' + r.adjPct + '"><th scope="row">' + H.esc(r.name) + '</th><td>' + r.n + '</td><td>' + wlt(r) + '</td><td>' + r.pct + '%</td><td>' + r.adjPct + '%</td></tr>';
  const stCountRow = r => '<tr data-id="' + r.id + '" data-games="' + r.n + '" data-w="' + r.w + '" data-pct="' + (r.pct == null ? '' : r.pct) + '"><th scope="row">' + H.esc(r.label) + '</th><td>' + r.n + '</td><td>' + (r.n ? wlt(r) : DASH) + '</td><td>' + (r.pct == null ? DASH : r.pct + '%') + '</td></tr>';
  function stChart(id, label, vals, o) {
    const w = 320, h = 130, L = 36, R = 8, T = 10, B = 22, n = vals.length, v = vals.filter(x => x != null);
    if (v.length < 2) return '';
    let lo = o.min != null ? o.min : Math.floor(Math.min.apply(null, v)), hi = o.max != null ? o.max : Math.ceil(Math.max.apply(null, v));
    if (o.ref != null) { lo = Math.min(lo, o.ref); hi = Math.max(hi, o.ref); }
    if (hi - lo < 1) { hi += 1; lo -= 1; }
    const X = i => L + i * (w - L - R) / (n - 1), Y = x => T + (hi - x) * (h - T - B) / (hi - lo);
    const pts = vals.map((x, i) => (x == null ? null : X(i).toFixed(1) + ',' + Y(x).toFixed(1))).filter(Boolean).join(' ');
    const lab = (x, y) => '<text x="' + (L - 4) + '" y="' + (Y(y) + 3).toFixed(1) + '" text-anchor="end">' + o.fmt(x) + '</text>';
    const aria = label + ': from ' + o.fmt(v[0]) + ' to ' + o.fmt(v[v.length - 1]) + ', low ' + o.fmt(Math.min.apply(null, v)) + ', high ' + o.fmt(Math.max.apply(null, v));
    return '<svg class="stchart" id="' + id + '" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="' + H.esc(aria) + '"><title>' + H.esc(label) + '</title>' +
      (o.ref != null ? '<line class="ref" x1="' + L + '" x2="' + (w - R) + '" y1="' + Y(o.ref).toFixed(1) + '" y2="' + Y(o.ref).toFixed(1) + '"/>' : '') +
      '<polyline class="ln" points="' + pts + '"/>' + lab(hi, hi) + lab(lo, lo) + (o.ref != null && o.ref !== hi && o.ref !== lo ? lab(o.ref, o.ref) : '') +
      '<text x="' + L + '" y="' + (h - 6) + '">game ' + o.x0 + '</text><text x="' + (w - R) + '" y="' + (h - 6) + '" text-anchor="end">game ' + o.x1 + '</text></svg>';
  }
  function statsHTML(d) {
    const a = analytics(d), I = insights(a);
    const hdr = '<div class="card" id="statshead"><p><a href="#/home/history" class="small" id="statsback">\u2190 Play History</a></p><h1>\u{1F4CA} Stats</h1>' +
      (a.n ? '<p class="small muted" id="statsbase">Based on ' + a.n + ' game' + (a.n === 1 ? '' : 's') + ' with a result (' + a.sessionGames + ' from sessions, ' + a.pickupGames + ' pickup): ' + a.w + DASH + a.l + ', ' + a.pct + '%. Names you merged in Manage names count as one player, and your own name is left out. Small samples can mislead, so partners and opponents need ' + SK.min + '+ games.</p>' : '<p id="statsempty">' + NOT + '. Play a session or log a pickup game and your stats show up here.</p>') + '</div>';
    if (!a.n) return hdr;
    const P = a.partners, hd6 = ['Partner', 'Games', 'W' + DASH + 'L', 'Win %', 'Lift', 'Margin'];
    const partners = stIns('partners', I.partners) + (P.main.length || P.early.length ? stTable('stpartners', 'Partners ranked by adjusted win percentage', hd6, P.main.map(r => stPartnerRow(r, false)).join('') + P.early.map(r => stPartnerRow(r, true)).join('')) +
      '<p class="stnote muted">Ranked by adjusted win %: (wins + ' + SK.k + ' \u00d7 your overall win rate) \u00f7 (games + ' + SK.k + '), so a few games count less. Lift is the points your win % with them is above (+) or below (' + NEG + ') your overall ' + a.pct + '%. Margin is your average points ahead (+) or behind (' + NEG + ').</p>' : '');
    const trends = stIns('trends', I.trends) + (a.trends.length ? stTable('sttrends', 'Recent games with each partner compared with earlier games', ['Partner', 'Recent', 'Earlier', 'Trend'], a.trends.map(t => '<tr data-name="' + H.esc(t.name) + '" data-dir="' + t.dir + '" data-recent="' + t.k + '" data-earlier="' + t.e + '"><th scope="row">' + H.esc(t.name) + '<span class="stsub">last ' + t.k + ' vs earlier ' + t.e + '</span></th><td>' + pc(t.rec.f) + '% (' + wlt(t.rec) + ')</td><td>' + pc(t.ear.f) + '% (' + wlt(t.ear) + ')</td><td class="sttrend">' + (t.dir === 'up' ? '\u25B2 Up' : t.dir === 'down' ? '\u25BC Down' : '\u25AC Steady') + '</td></tr>').join('')) +
      '<p class="stnote muted">Last ' + 10 + ' games together (fewer if you have played less) against the rest. Up or down means a swing of ' + SK.td + ' points or more.</p>' : '');
    const O = a.opp, oh = ['Opponent', 'Games', 'W' + DASH + 'L', 'Win %', 'Adjusted'];
    const opp = stIns('opp', I.opp) + (O.faced.length ? '<h3>Most faced</h3>' + stTable('stfaced', 'Most faced opponents', oh, O.faced.slice(0, 5).map(stOppRow).join('')) : '') + (O.pairs.length ? '<h3>Opponent pairs</h3>' + stTable('stpairs', 'Most faced opponent pairs in doubles', ['Pair', 'Games', 'W' + DASH + 'L', 'Win %', 'Adjusted'], O.pairs.slice(0, 5).map(stOppRow).join('')) : '') +
      (O.toughest.length ? '<h3>Toughest matchups</h3>' + stTable('sttough', 'Toughest matchups by adjusted win percentage', oh, O.toughest.map(stOppRow).join('')) : '');
    const F = a.form, n0 = SK.win;
    const form = stIns('form', I.form) + (F.roll.length >= 2 ? '<h3>Rolling win % (last ' + n0 + ' games)</h3>' + stChart('stwinchart', 'Rolling win percentage over ' + n0 + ' game windows', F.roll, { min: 0, max: 100, ref: 50, fmt: x => Math.round(x) + '%', x0: n0, x1: a.n }) +
      '<h3>Average point margin (last ' + n0 + ' games)</h3>' + stChart('stmarginchart', 'Average point margin over ' + n0 + ' game windows', F.rollM, { ref: 0, fmt: x => fm(x), x0: n0, x1: a.n }) : '');
    const C = a.close;
    const close = stIns('close', I.close) + stTable('stclose', 'Close games compared with wide margins', ['Games', 'Count', 'W' + DASH + 'L', 'Win %'],
      '<tr data-id="close" data-games="' + C.close.n + '" data-w="' + C.close.w + '" data-pct="' + (C.pct == null ? '' : C.pct) + '"><th scope="row">Close (' + SK.close + ' points or fewer)</th><td>' + C.close.n + '</td><td>' + (C.close.n ? wlt(C.close) : DASH) + '</td><td>' + (C.pct == null ? DASH : C.pct + '%') + '</td></tr>' +
      '<tr data-id="mid" data-games="' + C.mid + '"><th scope="row">In between (3\u20134 points)</th><td>' + C.mid + '</td><td>' + DASH + '</td><td>' + DASH + '</td></tr>' +
      '<tr data-id="widew" data-games="' + C.wideW + '"><th scope="row">Won by ' + SK.wide + '+ points</th><td>' + C.wideW + '</td><td>' + DASH + '</td><td>' + DASH + '</td></tr>' +
      '<tr data-id="widel" data-games="' + C.wideL + '"><th scope="row">Lost by ' + SK.wide + '+ points</th><td>' + C.wideL + '</td><td>' + DASH + '</td><td>' + DASH + '</td></tr>') +
      '<p class="stnote muted">Single games only. Win-by rules are not saved in your history, so close means 2 points or fewer, which covers win-by-1 and win-by-2.' + (C.series ? ' ' + C.series + ' best-of game' + (C.series === 1 ? '' : 's') + ' not counted here.' : '') + (C.noScore ? ' ' + C.noScore + ' game' + (C.noScore === 1 ? ' has' : 's have') + ' no readable score.' : '') + '</p>';
    const order = stIns('order', I.order) + stTable('storder', 'Results by game order in a session', ['Game', 'Games', 'W' + DASH + 'L', 'Win %'], a.order.map(r => stCountRow(Object.assign({}, r, { pct: r.show ? r.pct : null }))).join('')) +
      '<p class="stnote muted">Order within a session, ignoring cut-throat games. A pickup game is numbered by its place among that day\u2019s games. A win % shows once a group has ' + SK.min + '+ games.</p>';
    const W = a.when, shown = rows => rows.filter(r => r.show);
    const when = stIns('when', I.when) + (shown(W.tod).length ? '<h3>Time of day</h3>' + stTable('sttod', 'Results by time of day', ['Time', 'Games', 'W' + DASH + 'L', 'Win %'], shown(W.tod).map(stCountRow).join('')) : '') +
      (shown(W.days).length ? '<h3>Day of week</h3>' + stTable('stdow', 'Results by day of week', ['Day', 'Games', 'W' + DASH + 'L', 'Win %'], shown(W.days).map(stCountRow).join('')) : '') +
      (shown(W.kinds).length || shown(W.srcs).length ? '<h3>How you play</h3>' + stTable('sthow', 'Results by doubles or singles and session or pickup', ['Type', 'Games', 'W' + DASH + 'L', 'Win %'], shown(W.kinds).concat(shown(W.srcs)).map(stCountRow).join('')) : '') +
      '<p class="stnote muted">Time of day and day of week show once a group has ' + SK.when + '+ games; doubles, singles, sessions and pickup games need ' + SK.min + '+.' + (W.noTime ? ' ' + W.noTime + ' game' + (W.noTime === 1 ? ' has' : 's have') + ' no start time.' : '') + '</p>';
    const how = '<details class="card statsec" id="st-how"><summary><h2>How this is worked out</h2></summary><div class="statbody stnote"><ul><li>Only games with a win or loss count. Cut-throat games and cleared scores are left out.</li><li>Adjusted win % = (wins + ' + SK.k + ' \u00d7 overall win rate) \u00f7 (games + ' + SK.k + '). Lift = win % \u2212 overall win %.</li><li>Partners and opponents: ' + SK.min + '+ games to be ranked, 3\u20134 shown greyed as early, fewer hidden.</li><li>Trend: your last 10 games with a partner (or half of them if fewer) against the earlier ones; up or down is ' + SK.td + '+ points apart.</li><li>Rolling charts use a ' + SK.win + '-game window and need ' + (SK.win + 1) + '+ games.</li><li>Close = a single game decided by ' + SK.close + ' points or fewer; wide = ' + SK.wide + ' or more. Best-of series use the average points per game for margins.</li><li>A difference is only pointed out when groups are ' + SK.gap + '+ points apart.</li></ul></div></details>';
    return hdr + stSec('partners', 'Best partners', partners) + stSec('trends', 'Partner trends', trends) + stSec('opp', 'Opponents', opp) + stSec('form', 'Form', form) + stSec('close', 'Close games', close) + stSec('order', 'Game order', order) + stSec('when', 'When and how you play', when) + how;
  }
  function renderStats() {
    document.title = 'Stats \u00b7 Play History \u00b7 Pickleball Zero';
    H.app.innerHTML = statsHTML(load());
  }
  const isRoute = () => /^#\/history\/(add|names|stats|[a-f0-9]{16,32}(\/edit)?)$/.test(location.hash);
  // PP-51: the History tab of the main screen shows the full Play History page (no separate "Open" step).
  function homeHTML() { return listHTML(); }
  // true when the list is shown inside the History tab panel (main screen)
  const inTab = () => !!document.getElementById('panel-history');
  const wantRestore = () => location.hash === '#/history/restore';
  // PP-61: History is opt-in (profile historyOptIn, off by default). Off only hides these views: record() keeps saving
  // games and nothing is deleted, so turning it on again shows everything.
  const optedIn = () => !!(window.PLGear && window.PLGear.gear().historyOptIn);
  function optInHTML(back) {
    return '<div class="card histoptin" id="histoptin">' + (back ? '<p><a href="#/home/history" class="small">\u2190 Play History</a></p>' : '') + '<h1>\u{1F4D2} Play History</h1>' +
      '<p class="optlead"><b>Game history is off.</b> You haven\u2019t opted in to see your game history.</p>' +
      '<p class="small muted">Your games are still saved on this device while it is off, and nothing is deleted. Turn it on to see your games, totals and stats.</p>' +
      '<button class="btn optbtn" type="button" id="histoptbtn">Enable game history</button>' +
      '<p class="small muted">You can turn it off again anytime in Settings, Your profile.</p></div>';
  }
  function bindOptIn(after) {
    const b = H.$('#histoptbtn'); if (!b) return;
    b.onclick = () => { if (window.PLGear) window.PLGear.saveGear({ historyOptIn: true }); H.toast('Game history on'); if (after) after(); };
  }
  function gate() { if (optedIn()) return false; H.app.innerHTML = optInHTML(true); bindOptIn(render); return true; }
  function listHTML() {
    if (!optedIn()) return optInHTML(false);
    const d = load(), list = sorted(d), st = stats(list);
    const rem = showReminder(d) ? '<div class="card histrem" id="histrem"><p><b>Back up your history?</b> ' + pendingBackup(d) + ' sessions since your last export. It lives only on this device' + (linkedNow() ? ' and your linked devices' : '') + ', and some phone browsers clear website data after about a week without a visit, unless the site is on your Home Screen. Turn on the recovery code or export a file in Settings.</p><div class="row"><a class="btn sm" id="histexp2" href="#/history/backup">Open Backup and recovery</a><button class="btn sec sm" id="histlater" type="button">Not now</button></div></div>' : '';
    const top = st.top.length ? '<p class="small muted">Most games with: ' + st.top.map(t => H.esc(t[0]) + ' (' + t[1] + ')').join(', ') + '</p>' : '';
    const rows = list.map(rowHTML).join('');
    const empty = '<p class="muted" id="histempty">No games on this device yet. Pick your name on a player link and your finished games are saved here, or add a pickup game.</p>' +
      '<div class="row hhacts"><a class="btn sec sm" href="#/history/restore" id="histrestore">Restore with recovery code</a></div>';
    return '<div class="card" id="histpage"><h1>\u{1F4D2} Play History</h1>' +
      '<p class="small muted histcounts">' + st.sessions + ' session' + (st.sessions === 1 ? '' : 's') + (st.pickups ? ' \u00b7 ' + st.pickups + ' pickup game' + (st.pickups === 1 ? '' : 's') : '') + '</p>' + splitHTML(list) + top + '<div class="row"><a class="btn" href="#/history/stats" id="histstats">\u{1F4CA} Stats</a><button class="btn sec" id="histbkopen" type="button">\u2601 Backup</button></div></div>' + rem +
      '<div class="card" id="histlist"><div class="row"><button class="btn sm" id="histadd" type="button">\uFF0B Add a game</button><a class="btn sec sm" href="#/history/names" id="histnames">Manage names</a><span class="small muted">Played outside a session? Log it here.</span></div>' + (rows || empty) + '</div>';
  }
  function bindList(restore) {
    if (!H.$('#histadd')) { bindOptIn(); return; }
    H.$('#histadd').onclick = () => { location.hash = '#/history/add'; };
    const bo = H.$('#histbkopen'); if (bo) bo.onclick = backupDialog;
    const later = H.$('#histlater'); if (later) later.onclick = () => { const x = load(); x.remindBase = pendingBackup(x); save(x); render(); };
  }
  // Called by the main screen after it has drawn the tabs: binds the list inside the History tab.
  function bindHome() { if (inTab()) bindList(); }
  // Redraws the list in the History tab in place. Does nothing when the tab panel is not on screen.
  function refreshTab() { const pn = document.getElementById('panel-history'); if (!pn) return; pn.innerHTML = listHTML(); bindList(); }
  function render() {
    if (location.hash === '#/history/add') return renderForm(null);
    if (location.hash === '#/history/names') return gate() || renderNames();
    if (location.hash === '#/history/stats') return gate() || renderStats();
    const me_ = location.hash.match(/^#\/history\/([a-f0-9]{16,32})\/edit$/);
    if (me_) return renderForm(me_[1]);
    const m = location.hash.match(/^#\/history\/([a-f0-9]{16,32})$/);
    if (m) return gate() || renderOne(m[1]);
    refreshTab(); refreshSettings();
  }
  function noteBox(id, label, note, ph) {
    return '<textarea class="histnote" id="' + id + '" rows="2" maxlength="1000" placeholder="' + H.esc(ph) + '" aria-label="' + H.esc(label) + '">' + H.esc((note && note.t) || '') + '</textarea>';
  }
  function renderOne(sid) {
    const d = load(), s = d.sessions[sid];
    if (isPickup(s)) return renderPickup(s);
    if (!s || s.del) { H.app.innerHTML = '<div class="card"><h1>Not in your history</h1><p><a class="btn sec" href="#/home/history">Back</a></p></div>'; return; }
    const gs = Object.entries(s.games || {}).sort((a, b) => (a[1].rn || 0) - (b[1].rn || 0) || String(a[1].court).localeCompare(String(b[1].court)));
    const place = s.place ? '<span class="small muted"> \u00b7 ' + (s.ended ? 'finished ' : 'currently ') + '#' + s.place + (s.of ? ' of ' + s.of : '') + '</span>' : '';
    const games = gs.map(([id, g]) => '<div class="histgame' + (g.gone ? ' gone' : '') + '" data-gid="' + H.esc(id) + '"><div class="row"><span class="grow"><b>' + H.esc(g.round) + ' \u00b7 Court ' + H.esc(g.court) + '</b>' + (g.medal ? ' <span class="pill">' + H.esc(g.medal) + '</span>' : '') + tagsHTML(g) + '<br><span class="small">' +
      (g.kind === 'cutthroat' ? 'Cut-throat with ' + g.partner.map(H.esc).join(' &amp; ') : (g.partner.length ? 'with ' + g.partner.map(H.esc).join(' &amp; ') + ' ' : '') + 'vs ' + g.opp.map(H.esc).join(' &amp; ')) + '</span></span>' +
      '<span class="histscore">' + (g.won === null ? '' : '<span class="pill ' + (g.won ? 'win' : 'loss') + '">' + (g.won ? 'W' : 'L') + '</span> ') + H.esc(g.score) + '</span></div>' + (g.gone ? '<p class="small muted">This score was cleared in the session.</p>' : ofgHTML(sid, id, g)) +
      noteBox('hn-' + id, 'Note for ' + g.round + ', court ' + g.court, g.note, 'Note (e.g. windy, worked on drops)') + '</div>').join('');
    H.app.innerHTML = '<div class="card" id="histone"><p><a href="#/home/history" class="small">\u2190 Play History</a></p><h1>' + H.esc(s.name || 'Session') + '</h1>' +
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
    bindOfg();
    H.$('#histdel').onclick = () => {
      if (!confirm('Delete \u201C' + (s.name || 'this session') + '\u201D from your Play History on this device? Its notes go too.')) return;
      const x = load(); x.sessions[sid] = { id: sid, del: Date.now() }; save(x); H.toast('Removed from your history.'); location.hash = '#/home/history';
    };
  }

  // ---------- Settings tab: the Backup and recovery card (recovery code, plus Export / Import of a Play History file)
  function settingsHTML() {
    return '<div class="card" id="sethist"><h2>\u{1F511} Backup and recovery</h2>' +
      '<p class="small muted">' + (bkOn() ? 'Your recovery code keeps an encrypted copy of your Play History, profile, the sessions you joined (with the player you picked), your poll answers, your lists and your device link.' : 'Your Play History, profile, sign-ups and poll answers are saved only on this device' + (linkedNow() ? ' and your linked devices' : '') + '. Turn on the recovery code to get them back on a new or cleared device.') + '</p>' +
      bkCardHTML() +
      '<div class="bksec" id="histfilesec"><h3>Play History file</h3><p class="small muted">Export a file to keep a copy of your Play History or move it to another device, then Import it there (nothing is duplicated; the newest notes are kept).</p>' +
      '<div class="row"><button class="btn sec sm" id="histexp" type="button">\u2B07 Export</button><label class="btn sec sm" for="histfile">\u2B06 Import</label><input id="histfile" class="file-sr" type="file" accept=".json,application/json" aria-label="Import play history"></div></div></div>';
  }
  function bindSettings() {
    const ex = H.$('#histexp'); if (!ex) return;
    ex.onclick = exportFile;
    const fi = H.$('#histfile'); fi.onchange = () => { if (fi.files && fi.files[0]) importFile(fi.files[0]).finally(() => { fi.value = ''; }); };
    if (wantRestore()) { const dt = H.$('#hbrestore'), inp = H.$('#hbcode'); if (dt) { dt.open = true; dt.scrollIntoView({ block: 'center' }); if (inp) inp.focus({ preventScroll: true }); } }
    else if (location.hash === '#/history/backup') { const c = H.$('#sethist'); if (c) c.scrollIntoView({ block: 'start' }); }
    bindBk(); const c = cfg(); if (c && !c.gone && !bkBusy && Date.now() - (c.at || 0) > 30000) bkSchedule(300);
  }
  function refreshSettings() { const c = H.$ && H.$('#sethist'); if (!c) return; c.outerHTML = settingsHTML(); bindSettings(); }
  // The small dialog on the History tab: backup status, and a way to the backup settings.
  function backupDialog() {
    const d = load(), n = pendingBackup(d), modal = H.$('#modal'); if (!modal) return;
    const online = bkOn() ? 'Recovery code is on. ' + bkStatusText().replace(/^On \u00b7 s/, 'S').replace(/([^.])$/, '$1.') : 'Recovery code is off. Your history is saved only on this device' + (linkedNow() ? ' and your linked devices.' : '.');
    const file = d.lastExport ? 'Last exported to a file: ' + ago(d.lastExport) + '.' : 'You have not exported a file yet.';
    const more = n ? ' ' + n + ' session' + (n === 1 ? '' : 's') + ' added since then.' : '';
    modal.hidden = false;
    modal.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="hbdh"><h2 style="margin-top:0" id="hbdh">Backup and recovery</h2><p id="hbdstat">${H.esc(online)}</p><p class="small muted" id="hbdfile">${H.esc(file + more)}</p><p class="small muted">The recovery code and Export and Import are in Settings.</p><div class="row"><button type="button" class="btn grow" id="hbdgo">Open Backup and recovery</button><button type="button" class="btn sec" id="hbdclose">Close</button></div></div>`;
    const close = () => { modal.hidden = true; modal.innerHTML = ''; modal.onclick = null; modal.onkeydown = null; };
    modal.onclick = e => { if (e.target === modal) close(); };
    modal.onkeydown = e => { if (e.key === 'Escape') close(); };
    H.$('#hbdclose').onclick = close;
    H.$('#hbdgo').onclick = () => { close(); location.hash = '#/history/backup'; };
    H.$('#hbdgo').focus();
  }
  function exportFile() {
    const d = load(); const out = Object.assign({ app: 'pickleball-zero-history', v: 1, exported: Date.now(), sessions: d.sessions }, namesOut(d));
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }));
    a.download = 'play-history-' + todayStr() + '.json'; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    d.lastExport = Date.now(); d.remindBase = 0; save(d); H.toast('History exported. Keep the file somewhere safe.', 4000); if (isRoute() || inTab()) render();
  }
  async function importFile(f) {
    try {
      if (f.size > 2e6) throw new Error('That file is too big.');
      const j = JSON.parse(await f.text());
      if (!j || j.app !== 'pickleball-zero-history' || typeof j.sessions !== 'object') throw new Error('That is not a Play History file from this app.');
      const d = load(); const r = mergeAll(d, j); save(d);
      H.toast(r.added || r.merged ? 'Imported: ' + r.added + ' new, ' + r.merged + ' updated.' : 'Nothing new in that file.', 4000);
    } catch (e) { H.toast((e && e.message && !/JSON/.test(e.message) ? e.message : 'Could not read that file.'), 5000); }
    if (isRoute() || inTab()) render();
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
  const sameX = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
  // PP-56: the copy is also the recovery copy. Older versions read only sessions and names and ignore x.
  const PS = () => window.PLSync && window.PLSync.recoveryBlock ? window.PLSync : null;
  function extras(code, remoteX, link) {
    const S = PS(); if (!S) return remoteX || null;
    const x = S.recoveryBlock(code, link);
    if (!x) return remoteX || null;
    // not linked: keep what another device put in the copy (its items and its link); this device's items win
    if (!(S.linked && S.linked()) && !link && remoteX && typeof remoteX === 'object') {
      x.items = Object.assign({}, (remoteX.items && typeof remoteX.items === 'object') ? remoteX.items : {}, x.items);
      if (!x.link && remoteX.link) x.link = remoteX.link;
    }
    return x;
  }
  const payload = (d, x) => Object.assign({ app: 'pickleball-zero-history', v: 1, sessions: d.sessions }, namesOut(d), x ? { x } : {});
  const errText = e => (e && e.status === 429) ? (e.message || 'Too many tries. Wait 10 minutes.') : (e && e.message && !/fetch|network|JSON/i.test(e.message) ? e.message : 'Could not reach the online copy. It will try again.');
  let bkBusy = false, bkAgain = false, bkTimer = null;
  function bkSchedule(ms) { if (!bkOn() || !canBk()) return; clearTimeout(bkTimer); bkTimer = setTimeout(() => { bkSync(); }, ms == null ? 3000 : ms); }
  function typing() { const a = document.activeElement; return !!(a && /^(TEXTAREA|INPUT)$/.test(a.tagName) && a.closest && a.closest('#histone,#histbk,#histform,#namespage,#savedcard,#allcard,#matchcard')); }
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
        const m = { sessions: JSON.parse(JSON.stringify(remote.sessions || {})), names: JSON.parse(JSON.stringify(remote.names || {})) }; const r2 = mergeAll(m, d);
        let v = g.version;
        const x = extras(c0.c, remote.x);
        if (r2.added || r2.merged || !sameX(x, remote.x)) {
          const p = await H.rpc('pl_hist_put', { p_id: id, p_version: g.version, p_blob: await seal(key, payload(d, x)) });
          if (p && p.conflict) continue;
          v = p.version;
        }
        const c = cfg(); if (c && c.c === c0.c) setCfg(Object.assign(c, { v, at: Date.now(), err: '', gone: false }));
        return;
      }
    } catch (e) { const c = cfg(); if (c && c.c === c0.c) setCfg(Object.assign(c, { err: errText(e) })); }
    finally {
      bkBusy = false;
      document.querySelectorAll('#hbsync').forEach(b => { b.disabled = false; });
      if ((isRoute() || inTab()) && !typing() && !/\/(add|edit)$/.test(location.hash)) { if (changed) render(); else bkStatus(); } else bkStatus();
      if (bkAgain) { bkAgain = false; bkSchedule(1500); }
    }
  }
  const ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' min ago' : new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
  function bkStatusText() {
    const c = cfg(); if (!c) return '';
    if (c.gone) return 'The online copy is no longer there (it was deleted, or not used for a year). Everything on this device is fine.';
    if (c.err) return c.err;
    return c.at ? 'On \u00b7 synced ' + ago(c.at) : 'On \u00b7 syncing\u2026';
  }
  function bkStatus() { const el = H.$ && H.$('#hbstat'); if (el) el.textContent = bkStatusText(); }
  const linkedNow = () => !!(window.PLSync && window.PLSync.linked && window.PLSync.linked());
  function bkCardHTML() {
    if (!canBk()) return '';
    const c = cfg(), lk = linkedNow();
    const restore = '<details class="small" id="hbrestore"><summary>' + (c ? 'Use a different recovery code' : 'Have a recovery code? Restore here') + '</summary>' +
      '<p class="small muted">Enter your recovery code (a backup code you saved before works the same). Your Play History, profile, the sessions you joined, your poll answers and your lists are added to this device (nothing is duplicated), and it is linked to your other devices again.</p>' +
      '<div class="row"><input id="hbcode" class="grow" type="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" aria-label="Recovery code" maxlength="40"><button class="btn sec sm" id="hbgo" type="button">Restore</button></div>' +
      '<p class="small err" id="hberr" role="alert" hidden></p></details>';
    if (!c) return '<div class="bksec" id="histbk"><h3>\u2601 Recovery code</h3><p class="small muted">Keeps an encrypted copy online and gives you one code to save. Only a device with the code can read the copy, not even the site owner.' + (lk ? ' Your linked devices share the same code.' : '') + '</p>' +
      '<div class="row"><button class="btn" id="hbon" type="button">Turn on recovery code</button></div>' + restore + '</div>';
    const fresh = c.fresh ? '<div class="warnbox" id="hbfresh"><p><b>' + (c.changed === 'group' ? 'Your recovery code (shared with your linked devices)' : c.changed ? 'Your recovery code changed' : 'Your recovery code') + '</b></p><p class="hbcode" id="hbfreshcode">' + H.esc(showCode(c.c)) + '</p><p class="small">' + (c.changed === 'group' ? 'Your linked devices use this code, so this device does too. ' + (c.retired ? 'What was in this device\u2019s old copy was added to it, and the old code no longer works.' : 'A code you saved on this device before still opens the older copy, but that copy is no longer updated.') + ' Save this code somewhere safe.' : c.changed ? 'A device was unlinked, so the old code no longer works. Save this new code somewhere safe (a password manager or a note).' : 'Save this code somewhere safe (a password manager or a note). It brings everything back on a new or cleared device. Without it, nobody can open the copy.') + '</p><div class="row"><button class="btn sec sm" id="hbcopy" type="button">Copy code</button><button class="btn sm" id="hbsaved" type="button">I saved it</button></div></div>' : '';
    const btns = c.gone ? '<div class="row"><button class="btn sm" id="hbnew" type="button">Start a new copy</button><button class="btn sec sm" id="hbsync" type="button">Try again</button><button class="btn sec sm" id="hboff" type="button">Turn off</button></div>'
      : '<div class="row"><button class="btn sec sm" id="hbsync" type="button">Sync now</button>' + (lk ? '' : '<button class="btn sec sm" id="hboff" type="button">Turn off on this device</button>') + '<button class="btn bad sm" id="hbdel" type="button">Delete online copy</button></div>' +
        (c.fresh ? '' : '<details class="small" id="hbshow"><summary>Show my recovery code</summary><p class="hbcode" id="hbcodeshow">' + H.esc(showCode(c.c)) + '</p><div class="row"><button class="btn sec sm" id="hbcopy" type="button">Copy code</button></div>' + (H.qrImg ? H.qrImg(showCode(c.c), 150) : '') + '</details>');
    return '<div class="bksec" id="histbk"><h3>\u2601 Recovery code</h3>' + fresh + '<p class="small' + (c.err || c.gone ? ' warn' : ' muted') + '" id="hbstat" role="status">' + H.esc(bkStatusText()) + '</p>' + btns +
      '<p class="small muted">' + (lk ? 'Your linked devices use this same code and keep the copy up to date. ' : 'Changes sync both ways with every device that uses this code. ') + 'Copies not opened for a year are removed.</p>' + restore + '</div>';
  }
  async function copyCode() { const c = cfg(); if (!c) return; try { await navigator.clipboard.writeText(showCode(c.c)); H.toast('Recovery code copied.'); } catch (e) { H.toast('Select the code and copy it.'); } }
  async function bkTurnOn(btn) {
    if (btn) btn.disabled = true;
    try {
      const code = newCode(), { id, key } = await derive(code), d = load(), S = PS();
      if (S) S.setRecoveryCode(code);
      await H.rpc('pl_hist_create', { p_id: id, p_blob: await seal(key, payload(d, extras(code, null))) });
      setCfg({ c: code, v: 1, at: Date.now(), fresh: true });
      if (S) S.setRecoveryCode(code);
      H.toast('Recovery code is on. Save your code.');
    } catch (e) { H.toast(errText(e), 5000); }
    render();
  }
  async function bkRestore() {
    const inp = H.$('#hbcode'), err = H.$('#hberr'), btn = H.$('#hbgo');
    const fail = t => { err.hidden = false; err.textContent = t; };
    const code = normCode(inp.value);
    if (!CODE_RE.test(code)) return fail('A recovery code has 24 letters and numbers, like XXXX-XXXX-XXXX-XXXX-XXXX-XXXX.');
    const cur = cfg();
    if (cur && cur.c === code && !cur.gone) return fail('This device already uses that code.');
    const lk = !!(PS() && PS().linked && PS().linked());
    if (cur && !cur.gone && !confirm('This device already uses another recovery code. Switch to the code you entered? What is on this device is added to that copy; the old copy stays online as it is.' + (lk ? ' Your linked devices switch to it too.' : ''))) return;
    btn.disabled = true; err.hidden = true;
    try {
      const { id, key } = await derive(code);
      let g;
      try { g = await H.rpc('pl_hist_get', { p_id: id }); }
      catch (e) { btn.disabled = false; return fail(e && e.status === 404 ? 'No online copy matches that recovery code. Check it and try again.' : errText(e)); }
      let remote; try { remote = await unseal(key, g.blob); } catch (e) { btn.disabled = false; return fail('That code does not open this copy.'); }
      const d = load(); const r = mergeAll(d, remote); H.LS.set(K, d);
      inp.value = '';
      // PP-56: the rest of the recovery copy (lists, sign-ups, poll answers, profile) and the device link
      const S = PS(); let how = 'none';
      if (S && remote.x) { try { how = await S.restoreFrom(remote.x, code); } catch (e) { how = 'err'; } }
      setCfg({ c: code, v: g.version, at: 0 });
      if (S) S.setRecoveryCode(code);
      const hist = r.added || r.merged ? 'Play History: ' + r.added + ' new, ' + r.merged + ' updated.' : 'No new Play History.';
      const msg = how === 'linked' ? 'Restored. This device is linked to your other devices again. ' + hist
        : how === 'same' ? 'Restored. ' + hist
        : how === 'other' ? 'Restored. This device already syncs with other devices, so it kept that link. ' + hist
        : how === 'gone' || how === 'moved' || how === 'err' ? 'Restored. The device link in this copy no longer works; use Link another device on a device that still syncs. ' + hist
        : (remote.x ? 'Restored. ' : '') + (r.added || r.merged ? 'Restored: ' + r.added + ' new, ' + r.merged + ' updated.' : 'Connected. Nothing new to add.');
      H.toast(msg, 6000);
      if (H.refreshHome) H.refreshHome(); else render();
      await bkSync();
    } catch (e) { btn.disabled = false; fail(errText(e)); }
  }
  async function bkDelete() {
    if (!confirm('Delete the online copy? Every device that uses this code stops syncing. Your history on this device stays.')) return;
    const c = cfg(); if (!c) return;
    try { const { id } = await derive(c.c); await H.rpc('pl_hist_delete', { p_id: id }); }
    catch (e) { if (!(e && e.status === 404)) { H.toast(errText(e), 5000); return; } }
    H.LS.set(HK, null); if (PS()) PS().setRecoveryCode(null); H.toast('Online copy deleted. The recovery code no longer works.'); render();
  }
  function bindBk() {
    const on = H.$('#hbon'); if (on) on.onclick = () => bkTurnOn(on);
    const nw = H.$('#hbnew'); if (nw) nw.onclick = () => { H.LS.set(HK, null); bkTurnOn(nw); };
    const sc = H.$('#hbsaved2'); if (sc) sc.onclick = () => { const c = cfg(); if (c) { delete c.fresh; delete c.changed; setCfg(c); } render(); };
    const go = H.$('#hbgo'); if (go) go.onclick = bkRestore;
    const ci = H.$('#hbcode'); if (ci) ci.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); bkRestore(); } };
    const sy = H.$('#hbsync'); if (sy) sy.onclick = () => { const c = cfg(); if (c && c.gone) setCfg(Object.assign(c, { gone: false })); sy.disabled = true; bkSync(); };
    const off = H.$('#hboff'); if (off) off.onclick = () => { if (!confirm('Stop using the recovery code on this device? The online copy and everything on this device both stay. You can enter the code again later.')) return; H.LS.set(HK, null); if (PS()) PS().setRecoveryCode(null); render(); };
    const del = H.$('#hbdel'); if (del) del.onclick = bkDelete;
    const cp = H.$('#hbcopy'); if (cp) cp.onclick = copyCode;
    const sv = H.$('#hbsaved'); if (sv) sv.onclick = () => { const c = cfg(); if (c) { delete c.fresh; delete c.changed; setCfg(c); } render(); };
  }
  // ---------- PP-56: the recovery code shared by linked devices (PLSync keeps it in the encrypted group as r:code)
  function noteChange() { bkSchedule(); }
  // Another linked device turned the code on, changed it or deleted the copy.
  function followCode(want, why) {
    const c = cfg();
    if (!want) { if (c) H.LS.set(HK, null); }
    else if (!c || c.c !== want) {
      setCfg(Object.assign({ c: want, v: 0, at: 0 }, c && !c.gone ? { fresh: true, changed: why === 'unlink' ? 'unlink' : 'group' } : {}));
      if (c && !c.gone && why !== 'unlink') setTimeout(() => { retireOld(c.c); }, 0);
    } else return;
    if (want) bkSchedule(800);
    setTimeout(() => { try { if (isRoute() || inTab()) render(); else refreshSettings(); } catch (e) { } }, 0);
  }
  // The shared code replaced a code this device had before linking: read the old copy one last time and add everything
  // in it here, let the shared copy take it, and only then delete the old copy (nothing is lost, no stale copy is left).
  // If any step fails, the old copy is left as it is (it still opens with its code, but is no longer updated).
  async function retireOld(oldCode) {
    try {
      const { id, key } = await derive(oldCode);
      let g; try { g = await H.rpc('pl_hist_get', { p_id: id }); } catch (e) { return; }
      const remote = await unseal(key, g.blob);
      const d = load(); const r = mergeAll(d, remote); if (r.added || r.merged) H.LS.set(K, d);
      const S = PS(); if (S && remote.x && remote.x.items) { try { await S.restoreFrom({ v: 1, items: remote.x.items, link: null }, null); } catch (e) { return; } }
      for (let i = 0; i < 20 && bkBusy; i++) await new Promise(res => setTimeout(res, 300));
      await bkSync();
      const c = cfg(); if (!c || c.c === oldCode || c.err || c.gone || !c.at) return;
      await H.rpc('pl_hist_delete', { p_id: id });
      const c2 = cfg(); if (c2) { c2.retired = true; setCfg(c2); }
      setTimeout(() => { try { refreshSettings(); } catch (e) { } }, 0);
    } catch (e) { }
  }
  // This device stopped syncing (or was unlinked): the shared code belongs to the group, so it is turned off here.
  function dropShared(code) { const c = cfg(); if (c && c.c === code) { H.LS.set(HK, null); setTimeout(() => { try { refreshSettings(); } catch (e) { } }, 0); return true; } return false; }
  // Unlinking another device: a new code and a new copy (holding the new sync secret s2), then the old copy is deleted.
  // Throws (and the unlink stops) if the old copy cannot be deleted, so the unlinked device never sees the new secret.
  async function rotateCode(s2) {
    const c = cfg(); if (!c || c.gone || !canBk()) return null;
    const code = newCode(), { id, key } = await derive(code), d = load();
    await H.rpc('pl_hist_create', { p_id: id, p_blob: await seal(key, payload(d, extras(code, null, s2))) });
    try { const o = await derive(c.c); await H.rpc('pl_hist_delete', { p_id: o.id }); }
    catch (e) {
      if (!(e && e.status === 404)) { try { await H.rpc('pl_hist_delete', { p_id: id }); } catch (e2) { } throw new Error('Could not change your recovery code right now, so the device was not unlinked. Try again.'); }
    }
    setCfg({ c: code, v: 1, at: Date.now(), fresh: true, changed: 'unlink' });
    return code;
  }
  function init(h) {
    H = h;
    if (bkOn()) bkSchedule(1500);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') bkSchedule(800); });
  }
  window.PLHistory = { refreshTab, noteChange, followCode, dropShared, rotateCode, bkSchedule, bkOn, init, record, render, isRoute, homeHTML, bindHome, settingsHTML, bindSettings, load, save, mergeAll, stats, bkSync, normCode, analytics };
})();
