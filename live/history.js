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
    if (validT(S.time)) s.stime = S.time;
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
    if (editId && !isPickup(old)) { H.app.innerHTML = '<div class="card"><h1>Not in your history</h1><p><a class="btn sec" href="#/history">Back</a></p></div>'; return; }
    const og = old ? old.games.g : null, E = window.PLEngine;
    let kind = og ? (og.kind === 'singles' ? 'singles' : 'doubles') : 'doubles', w = null, typedMode = false, to = (og && og.to) || 11;
    const nameIn = (id, label, val) => '<label for="' + id + '"><b>' + label + '</b></label><div class="pkwrap"><input id="' + id + '" type="text" maxlength="40" autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false" placeholder="Pick or type a player" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="' + id + '-list" value="' + H.esc(val || '') + '"><div class="pklist" id="' + id + '-list" role="listbox" aria-label="' + label + ' choices" hidden></div></div>';
    H.app.innerHTML = '<div class="card" id="histform"><p><a href="#/history' + (old ? '/' + H.esc(editId) : '') + '" class="small">\u2190 ' + (old ? 'Back' : 'Play History') + '</a></p><h1>' + (old ? 'Edit game' : 'Add a game') + '</h1>' +
      '<p class="small muted">A game you played outside a session. Saved only on this device, tagged \u201CPickup game\u201D, and counted in your totals.</p>' +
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
      ofgFormHTML(og ? ofgOf(og) : 'unsure') + '<label for="pfnote" style="display:block;margin-top:14px"><b>Notes</b> <span class="small muted">(optional)</span></label><textarea class="histnote" id="pfnote" rows="2" maxlength="1000" placeholder="Note (e.g. windy, worked on drops)" aria-label="Notes">' + H.esc((og && og.note && og.note.t) || '') + '</textarea>' +
      '<p class="small err" id="pferr" role="alert" hidden></p>' +
      '<div class="row" style="margin-top:12px"><button type="button" class="btn" id="pfsave">' + (old ? 'Save changes' : 'Save game') + '</button><a class="btn sec" href="#/history' + (old ? '/' + H.esc(editId) : '') + '">Cancel</a>' + (old ? '<button type="button" class="btn bad sm" id="pfdel">Delete game</button>' : '') + '</div></div>';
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
      if (oldO && oldO.v === ofgV) g.ofg = oldO; else if (ofgV !== 'unsure' || oldO) g.ofg = { v: ofgV, at: now };
      const x = load();
      x.sessions[id] = { id, pickup: true, name: 'Pickup game', me: null, meName: '', date: wv.slice(0, 10), time: wv.slice(11), ended: true, w: won ? 1 : 0, l: won ? 0 : 1, place: null, of: null, added: old ? old.added : now, updated: now, note: null, games: { g } };
      save(x); H.toast(old ? 'Game updated.' : 'Game saved.'); location.hash = '#/history/' + id;
    };
    bindOfg(); bindPickers(d);
    const del = $('#pfdel'); if (del) del.onclick = () => deletePickup(editId);
  }
  function deletePickup(id) {
    if (!confirm('Delete this pickup game from your Play History on this device?')) return;
    const x = load(); x.sessions[id] = { id, del: Date.now() }; save(x); H.toast('Game deleted.'); location.hash = '#/history';
  }
  function renderPickup(s) {
    const g = s.games.g, side = g.kind === 'singles' ? 'vs ' + sideText(g.opp) : 'with ' + sideText(g.partner) + ' vs ' + sideText(g.opp);
    H.app.innerHTML = '<div class="card" id="histpickup"><p><a href="#/history" class="small">\u2190 Play History</a></p><h1>Pickup game</h1><p>' + H.esc(fmtDay(s.date)) + (s.time ? ' \u00b7 ' + H.esc(fmtTime(s.time)) : '') + '</p>' +
      '<p>' + side + '</p><p><span class="pill ' + (g.won ? 'win' : 'loss') + '">' + (g.won ? 'W' : 'L') + '</span> <b class="histscore">' + H.esc(g.score) + '</b></p>' +
      ofgHTML(s.id, 'g', g) + (g.note && g.note.t ? '<p class="small" id="pknote"><b>Notes:</b> ' + H.esc(g.note.t) + '</p>' : '') +
      '<div class="row"><a class="btn sec" id="pkedit" href="#/history/' + H.esc(s.id) + '/edit">Edit</a><button class="btn bad sm" id="pkdel" type="button">Delete game</button></div>' +
      '<p class="small muted">Saved only on this device (and in your online backup if it is on).</p></div>';
    bindOfg();
    H.$('#pkdel').onclick = () => deletePickup(s.id);
  }
  const rowHTML = s => {
    if (isPickup(s)) { const g = (s.games || {}).g || { partner: [], opp: [], score: '', won: false };
      return '<a class="histrow" href="#/history/' + H.esc(s.id) + '" data-hid="' + H.esc(s.id) + '" data-pickup="1"><span class="grow"><b>Pickup game</b> <span class="pill">Pickup</span><br><span class="small muted">' + H.esc(fmtDay(s.date)) + (s.time ? ' \u00b7 ' + H.esc(fmtTime(s.time)) : '') + ' \u00b7 ' + (g.partner.length ? 'with ' + sideText(g.partner) + ' ' : '') + 'vs ' + sideText(g.opp) + '</span></span><span class="histwl"><span class="pill ' + (g.won ? 'win' : 'loss') + '">' + (g.won ? 'W' : 'L') + '</span> ' + H.esc(g.score) + '</span></a>'; }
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
    // PP-47: on focus, scroll so the field's label (Partner, Opponent 1, ...) sits just under the sticky header, then size the
    // list to about 4 rows, or to the space left in the visible area (above the keyboard) if that is smaller.
    const vv = window.visualViewport;
    const headerH = () => { const h = document.querySelector('header.top'); if (!h) return 0; const cs = getComputedStyle(h); return (cs.position === 'sticky' || cs.position === 'fixed') ? h.getBoundingClientRect().height : 0; };
    const labelOf = inp => { const w = inp.closest('.pkwrap'); return (w && w.previousElementSibling && w.previousElementSibling.tagName === 'LABEL') ? w.previousElementSibling : inp; };
    let padBase = null;
    const ensureRoom = () => {
      const f = H.$('#histform'); if (!f) return;
      if (padBase == null) padBase = parseFloat(getComputedStyle(f).paddingBottom) || 0;
      const vis = vv ? vv.height : innerHeight;
      f.style.paddingBottom = Math.round(padBase + vis) + 'px';
    };
    const clearRoom = () => { const f = H.$('#histform'); if (f && padBase != null) f.style.paddingBottom = ''; };
    function sizeList(inp) {
      const box = H.$('#' + inp.id + '-list'); if (!box || box.hidden) return;
      const visTop = vv ? vv.offsetTop : 0, vis = vv ? vv.height : innerHeight;
      const below = (visTop + vis) - box.getBoundingClientRect().top - 10;
      const four = 4 * 49 + 6;
      box.style.maxHeight = Math.max(2 * 49, Math.min(four, below)) + 'px';
    }
    function scrollToLabel(inp) {
      ensureRoom();
      const lab = labelOf(inp), visTop = vv ? vv.offsetTop : 0;
      const want = headerH() + 8;
      const dy = (lab.getBoundingClientRect().top - visTop) - want;
      if (Math.abs(dy) > 2) window.scrollBy(0, dy);
      sizeList(inp);
    }
    let scrollT = null, scrollInp = null;
    const scheduleScroll = (inp, ms) => { scrollInp = inp; clearTimeout(scrollT); scrollT = setTimeout(() => { if (scrollInp && document.activeElement === scrollInp) scrollToLabel(scrollInp); }, ms); };
    if (vv && !vv.__pk47) { vv.__pk47 = 1; vv.addEventListener('resize', () => { const a = document.activeElement; if (a && NAME_IDS.includes(a.id)) scheduleScroll(a, 150); }); }
    const close = () => { if (!open) return; open.box.hidden = true; open.inp.setAttribute('aria-expanded', 'false'); open.inp.removeAttribute('aria-activedescendant'); open = null; };
    const taken = me => new Set(NAME_IDS.filter(id => id !== me.id).map(id => { const e = H.$('#' + id); return e && !e.closest('[hidden]') ? cn(e.value).toLowerCase() : ''; }).filter(Boolean));
    function draw(inp) {
      const box = open.box, q = cn(inp.value).toLowerCase(), tk = taken(inp);
      const list = all.filter(c => !tk.has(c.name.toLowerCase()) && (!q || c.name.toLowerCase().includes(q)));
      const typed = cn(inp.value), exact = all.some(c => c.name.toLowerCase() === typed.toLowerCase());
      let h = list.map((c, i) => '<div class="pkopt" role="option" id="' + inp.id + '-o' + i + '" data-name="' + H.esc(c.name) + '" aria-selected="false"><span>' + H.esc(c.name) + '</span>' + (c.saved ? ' <span class="pksv small muted">\u2605 Saved</span>' : '') + '</div>').join('');
      if (typed && !exact && !tk.has(typed.toLowerCase())) h += '<div class="pkopt pkuse" role="option" id="' + inp.id + '-use" data-name="' + H.esc(typed) + '" aria-selected="false"><span>Use \u201C' + H.esc(typed) + '\u201D</span> <span class="small muted">new name</span></div>';
      if (!h) h = '<div class="pkempty small muted">' + (all.length ? 'No matching names.' : 'No names saved on this device yet. Type a name to use it.') + '</div>';
      box.innerHTML = h; open.items = [...box.querySelectorAll('.pkopt')]; open.act = -1; sizeList(inp);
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
      inp.addEventListener('focus', () => { show(inp); scheduleScroll(inp, 60); scheduleScroll(inp, 450); });
      inp.addEventListener('click', () => { show(inp); scheduleScroll(inp, 350); });
      inp.addEventListener('blur', () => setTimeout(() => { const a = document.activeElement; if (!(a && NAME_IDS.includes(a.id))) clearRoom(); }, 200));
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
    el.querySelector('#undobtn').onclick = () => { el.hidden = true; clearTimeout(undoT); undoTo(beforeStr); H.toast('Undone.'); if (isRoute()) render(); };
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
    H.app.innerHTML = '<div class="card" id="namespage"><p><a href="#/history" class="small">\u2190 Play History</a></p><h1>Manage names</h1>' +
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
  const isRoute = () => /^#\/history(\/(add|names|restore|[a-f0-9]{16,32}(\/edit)?))?$/.test(location.hash);
  function homeHTML() {
    const d = load(), list = live(d);
    if (!list.length) return '<div class="card histhome" id="histhome"><div class="row"><span class="grow"><b>\u{1F4D2} Play History</b><br><span class="small muted" id="histempty">No games on this device yet.</span></span></div>' +
      '<div class="row hhacts"><a class="btn sm" href="#/history/restore" id="histrestore">Restore from backup code</a><a class="btn sec sm" href="#/history/add" id="histadd2">Add a game</a></div></div>';
    const st = stats(list);
    return '<div class="card histhome" id="histhome"><div class="row"><span class="grow"><b>\u{1F4D2} Play History</b><br><span class="small muted">' + st.sessions + ' session' + (st.sessions === 1 ? '' : 's') + (st.pickups ? ' \u00b7 ' + st.pickups + ' pickup' : '') + ' \u00b7 ' + st.w + '\u2013' + st.l + (showReminder(d) ? ' \u00b7 time for a backup' : '') + '</span></span><a class="btn sec sm" href="#/history" id="histopen">Open</a></div></div>';
  }
  function render() {
    if (location.hash === '#/history/add') return renderForm(null);
    if (location.hash === '#/history/names') return renderNames();
    const me_ = location.hash.match(/^#\/history\/([a-f0-9]{16,32})\/edit$/);
    if (me_) return renderForm(me_[1]);
    const m = location.hash.match(/^#\/history\/([a-f0-9]{16,32})$/);
    if (m) return renderOne(m[1]);
    const d = load(), list = sorted(d), st = stats(list), wantRestore = location.hash === '#/history/restore';
    const rem = showReminder(d) ? '<div class="card histrem" id="histrem"><p><b>Back up your history?</b> ' + pendingBackup(d) + ' sessions since your last export. It lives only on this device, and some phone browsers clear website data after about a week without a visit, unless the site is on your Home Screen. Export a file and keep it somewhere safe.</p><div class="row"><button class="btn sm" id="histexp2" type="button">Export now</button><button class="btn sec sm" id="histlater" type="button">Not now</button></div></div>' : '';
    const top = st.top.length ? '<p class="small muted">Most games with: ' + st.top.map(t => H.esc(t[0]) + ' (' + t[1] + ')').join(', ') + '</p>' : '';
    const rows = list.map(rowHTML).join('');
    H.app.innerHTML = '<div class="card" id="histpage"><p><a href="#/" class="small">\u2190 Home</a></p><h1>\u{1F4D2} Play History</h1>' +
      '<p class="small muted histcounts">' + st.sessions + ' session' + (st.sessions === 1 ? '' : 's') + (st.pickups ? ' \u00b7 ' + st.pickups + ' pickup game' + (st.pickups === 1 ? '' : 's') : '') + '</p>' + splitHTML(list) + top + '</div>' + rem +
      '<div class="card" id="histlist"><div class="row"><button class="btn sm" id="histadd" type="button">\uFF0B Add a game</button><a class="btn sec sm" href="#/history/names" id="histnames">Manage names</a><span class="small muted">Played outside a session? Log it here.</span></div>' + (rows || '<p class="muted">No games yet. Pick your name on a player link and your finished games are saved here, or add a pickup game.</p>') + '</div>' +
      '<div class="card"><div class="row"><button class="btn sec sm" id="histexp" type="button">\u2B07 Export</button><label class="btn sec sm" for="histfile">\u2B06 Import</label><input id="histfile" class="file-sr" type="file" accept=".json,application/json" aria-label="Import play history"></div>' +
      '<p class="small muted">' + (bkOn() ? 'Saved on this device and in your encrypted online copy.' : 'Saved only on this device unless you turn on the online backup below.') + ' Export a file to keep a copy or move it to another device, then Import it there (nothing is duplicated; the newest notes are kept).</p></div>' + bkCardHTML();
    H.$('#histadd').onclick = () => { location.hash = '#/history/add'; };
    H.$('#histexp').onclick = exportFile; const e2 = H.$('#histexp2'); if (e2) e2.onclick = exportFile;
    const later = H.$('#histlater'); if (later) later.onclick = () => { const x = load(); x.remindBase = pendingBackup(x); save(x); render(); };
    const fi = H.$('#histfile'); fi.onchange = () => { if (fi.files && fi.files[0]) importFile(fi.files[0]).finally(() => { fi.value = ''; }); };
    if (wantRestore) { const dt = H.$('#hbrestore'), inp = H.$('#hbcode'); if (dt) { dt.open = true; dt.scrollIntoView({ block: 'center' }); if (inp) inp.focus({ preventScroll: true }); } }
    bindBk(); const c = cfg(); if (c && !c.gone && !bkBusy && Date.now() - (c.at || 0) > 30000) bkSchedule(300);
  }
  function noteBox(id, label, note, ph) {
    return '<textarea class="histnote" id="' + id + '" rows="2" maxlength="1000" placeholder="' + H.esc(ph) + '" aria-label="' + H.esc(label) + '">' + H.esc((note && note.t) || '') + '</textarea>';
  }
  function renderOne(sid) {
    const d = load(), s = d.sessions[sid];
    if (isPickup(s)) return renderPickup(s);
    if (!s || s.del) { H.app.innerHTML = '<div class="card"><h1>Not in your history</h1><p><a class="btn sec" href="#/history">Back</a></p></div>'; return; }
    const gs = Object.entries(s.games || {}).sort((a, b) => (a[1].rn || 0) - (b[1].rn || 0) || String(a[1].court).localeCompare(String(b[1].court)));
    const place = s.place ? '<span class="small muted"> \u00b7 ' + (s.ended ? 'finished ' : 'currently ') + '#' + s.place + (s.of ? ' of ' + s.of : '') + '</span>' : '';
    const games = gs.map(([id, g]) => '<div class="histgame' + (g.gone ? ' gone' : '') + '" data-gid="' + H.esc(id) + '"><div class="row"><span class="grow"><b>' + H.esc(g.round) + ' \u00b7 Court ' + H.esc(g.court) + '</b>' + (g.medal ? ' <span class="pill">' + H.esc(g.medal) + '</span>' : '') + '<br><span class="small">' +
      (g.kind === 'cutthroat' ? 'Cut-throat with ' + g.partner.map(H.esc).join(' &amp; ') : (g.partner.length ? 'with ' + g.partner.map(H.esc).join(' &amp; ') + ' ' : '') + 'vs ' + g.opp.map(H.esc).join(' &amp; ')) + '</span></span>' +
      '<span class="histscore">' + (g.won === null ? '' : '<span class="pill ' + (g.won ? 'win' : 'loss') + '">' + (g.won ? 'W' : 'L') + '</span> ') + H.esc(g.score) + '</span></div>' + (g.gone ? '<p class="small muted">This score was cleared in the session.</p>' : ofgHTML(sid, id, g)) +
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
    bindOfg();
    H.$('#histdel').onclick = () => {
      if (!confirm('Delete \u201C' + (s.name || 'this session') + '\u201D from your Play History on this device? Its notes go too.')) return;
      const x = load(); x.sessions[sid] = { id: sid, del: Date.now() }; save(x); H.toast('Removed from your history.'); location.hash = '#/history';
    };
  }
  function exportFile() {
    const d = load(); const out = Object.assign({ app: 'pickleball-zero-history', v: 1, exported: Date.now(), sessions: d.sessions }, namesOut(d));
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
  const payload = d => Object.assign({ app: 'pickleball-zero-history', v: 1, sessions: d.sessions }, namesOut(d));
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
      if (isRoute() && !typing() && !/\/(add|edit)$/.test(location.hash)) { if (changed || !/^#\/history\//.test(location.hash)) render(); } else bkStatus();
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
