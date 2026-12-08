// "Stay in sync": an organizer's devices share their organizer lists (sessions, leagues, polls, with organizer keys).
// End-to-end encrypted. Design:
//  * A random 32-byte sync secret S lives only on linked devices (localStorage "pz-sync").
//  * HKDF-SHA256(S) gives two independent values: an AES-GCM key (encrypts the blob) and a lookup id (addresses the blob).
//    The server stores only sha256(lookup id) and the ciphertext; it can neither read the blob nor derive the key.
//  * Linking: device A makes a one-time link #/link/<T>.<K>. T (random) is the server token; K (random AES key) never leaves
//    the URL fragment, which browsers do not send to servers. A uploads AES-GCM_K(S) under sha256(T) for 10 minutes. Device B
//    redeems T once (the server erases the wrapped secret), decrypts S with K, and joins. A used or expired link is useless.
//  * Each device also has an ECDH P-256 key pair; the public half is listed (with a label and link date) inside the blob.
//    Unlinking another device rotates S: a new group is written under S', and for every remaining device the new secret is
//    wrapped to its public key (ECDH + HKDF + AES-GCM) in the old group's row. The unlinked device can read none of it.
//  * Merge: last-write-wins per item id with timestamps, tombstones for removals, optimistic version + retry on conflict.
// Player claims and spectator entries stay per device; only organizer entries (with keys) sync.
(function () {
  'use strict';
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64u = buf => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const unb64u = s => { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const r = atob(s); const o = new Uint8Array(r.length); for (let i = 0; i < r.length; i++) o[i] = r.charCodeAt(i); return o; };
  const rand = n => crypto.getRandomValues(new Uint8Array(n));
  const C = crypto.subtle, AAD = enc.encode('pz-sync-v1'), SALT = enc.encode('pz-sync-v1');
  const LISTS = { s: 'pz-mine', l: 'pz-leagues', p: 'pz-polls' };
  const KEYPFX = { s: 'pz-key-', l: 'pz-lkey-', p: 'pz-pkey-' };
  const TOMB_DAYS = 120;
  let H = null, busy = false, again = false, applying = false, timer = null, lastRun = 0, iv = null, status = { at: 0, err: '' };

  // ---------- crypto
  async function hkdfBase(raw) { return C.importKey('raw', raw, 'HKDF', false, ['deriveBits', 'deriveKey']); }
  async function derive(sB64) {
    const base = await hkdfBase(unb64u(sB64));
    const gid = b64u(await C.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode('lookup') }, base, 256));
    const key = await C.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode('encrypt') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { gid, key };
  }
  async function seal(key, bytes) { const n = rand(12); const ct = await C.encrypt({ name: 'AES-GCM', iv: n, additionalData: AAD }, key, bytes); const o = new Uint8Array(12 + ct.byteLength); o.set(n); o.set(new Uint8Array(ct), 12); return b64u(o); }
  async function open(key, s) { const b = unb64u(s); return new Uint8Array(await C.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12), additionalData: AAD }, key, b.slice(12))); }
  const rawAes = raw => C.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  async function ecdhAes(privKey, pubJwk) {
    const pub = await C.importKey('jwk', pubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await C.deriveBits({ name: 'ECDH', public: pub }, privKey, 256);
    const base = await hkdfBase(bits);
    return C.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode('rekey') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  const importPriv = jwk => C.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  async function newDeviceKeys() {
    const kp = await C.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    return { priv: await C.exportKey('jwk', kp.privateKey), pub: await C.exportKey('jwk', kp.publicKey) };
  }

  // ---------- local state
  const me = () => H.LS.get('pz-sync', null);
  const setMe = v => { applying = true; try { H.LS.set('pz-sync', v); } finally { applying = false; } };
  const meta = () => H.LS.get('pz-sync-meta', null) || { items: {} };
  const setMeta = m => { applying = true; try { H.LS.set('pz-sync-meta', m); } finally { applying = false; } };
  const linked = () => { const m = me(); return !!(m && m.s && m.dev); };
  function deviceLabel() {
    const u = navigator.userAgent || '';
    const os = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) || (/Macintosh/.test(u) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(u) ? 'Android' : /CrOS/.test(u) ? 'Chromebook' : /Mac OS X|Macintosh/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows' : /Linux/.test(u) ? 'Linux' : 'device';
    const br = /Edg\//.test(u) ? 'Edge' : /SamsungBrowser/.test(u) ? 'Samsung Internet' : /Firefox|FxiOS/.test(u) ? 'Firefox' : /OPR\//.test(u) ? 'Opera' : /Chrome|CriOS/.test(u) ? 'Chrome' : /Safari/.test(u) ? 'Safari' : 'Browser';
    return (os === 'iPhone' || os === 'iPad' || os === 'Android') ? os + ' ' + br : br + ' on ' + os;
  }
  const isOrg = (kind, x) => !!(x && x.id && x.key && (kind !== 's' || (x.role || 'organizer') === 'organizer') && (kind === 's' || x.role === 'organizer'));
  function localItems() {
    const out = {};
    for (const kind of Object.keys(LISTS)) for (const x of H.LS.get(LISTS[kind], []) || []) if (isOrg(kind, x) && !x.gone) out[kind + ':' + x.id] = x;
    return out;
  }
  const strip = x => { const o = Object.assign({}, x); delete o.gone; return o; };
  // Called by the app whenever one of the three lists is written. Records local edits and explicit removals (a list that
  // got shorter). A list that only rotated (the 30-item cap) is not treated as a removal.
  function noteSet(k, oldV, newV) {
    if (applying || !H || !linked()) return;
    const kind = Object.keys(LISTS).find(x => LISTS[x] === k); if (!kind) return;
    const before = new Map((oldV || []).filter(x => isOrg(kind, x)).map(x => [x.id, x])), after = new Map((newV || []).filter(x => isOrg(kind, x)).map(x => [x.id, x]));
    const m = meta(), now = Date.now(); let ch = false;
    for (const [id, x] of after) { const p = before.get(id); if (!p || JSON.stringify(strip(p)) !== JSON.stringify(strip(x))) { m.items[kind + ':' + id] = { t: now }; ch = true; } }
    if ((newV || []).length < (oldV || []).length) for (const id of before.keys()) if (!after.has(id)) { m.items[kind + ':' + id] = { t: now, del: true }; ch = true; }
    if (ch) { setMeta(m); schedule(700); }
  }
  // Apply merged items to the local lists (organizer entries only; a local player/spectator entry for the same id is upgraded).
  function apply(items) {
    applying = true; let any = false;
    try {
      for (const kind of Object.keys(LISTS)) {
        const k = LISTS[kind]; let l = (H.LS.get(k, []) || []).slice(); let ch = false;
        for (const key of Object.keys(items)) {
          if (!key.startsWith(kind + ':')) continue;
          const id = key.slice(2), it = items[key], i = l.findIndex(x => x.id === id);
          if (it.d == null) { if (i >= 0 && isOrg(kind, l[i])) { l.splice(i, 1); ch = true; try { localStorage.removeItem(KEYPFX[kind] + id); } catch (e) { } } continue; }
          const cur = i >= 0 ? l[i] : null;
          const next = Object.assign({}, it.d); if (cur && cur.gone) next.gone = cur.gone;
          if (!cur || JSON.stringify(strip(cur)) !== JSON.stringify(strip(next))) { if (i >= 0) l[i] = next; else l.push(next); ch = true; }
          if (next.key && H.LS.get(KEYPFX[kind] + id, null) !== next.key) H.LS.set(KEYPFX[kind] + id, next.key);
        }
        if (ch) { any = true; l.sort((a, b) => (b.at || 0) - (a.at || 0)); H.LS.set(k, l); }
      }
    } finally { applying = false; }
    return any;
  }
  function merge(remoteItems) {
    const m = meta(), loc = localItems(), out = {}, now = Date.now(), cutoff = now - TOMB_DAYS * 864e5;
    const keys = new Set([...Object.keys(remoteItems || {}), ...Object.keys(loc), ...Object.keys(m.items)]);
    for (const k of keys) {
      const lm = m.items[k], r = (remoteItems || {})[k];
      let l = null;
      if (lm && lm.del) l = { t: lm.t, d: null };
      else if (loc[k]) l = { t: (lm && lm.t) || loc[k].at || 1, d: strip(loc[k]) };
      let w = !l ? r : !r ? l : (l.t > r.t ? l : r);
      if (!w) continue;
      if (w.d == null && w.t < cutoff) continue; // old tombstones expire
      out[k] = w;
    }
    return out;
  }
  const payload = (items, devices) => ({ v: 1, items, devices });
  const GONE = 'Sync is off: the synced copy is not on the server. Link another device to start over, or Unlink to stop.';
  const selfOnly = () => { const m = me(); return m ? [{ id: m.dev, label: m.label || deviceLabel(), at: m.linkedAt || Date.now(), pub: m.pub }] : []; };

  // ---------- server calls
  async function get(gid) {
    try { return await H.rpc('pl_sync_get', { p_gid: gid }); }
    catch (e) { if (e && e.data && (e.data.gone || e.status === 404)) return { gone: true }; throw e; }
  }
  async function readBlob(key, g) { if (!g.blob) return payload({}, []); const j = JSON.parse(dec.decode(await open(key, g.blob))); return { v: 1, items: j.items || {}, devices: Array.isArray(j.devices) ? j.devices : [] }; }
  function forgetLocal(msg) { try { localStorage.removeItem('pz-sync'); localStorage.removeItem('pz-sync-meta'); } catch (e) { } status = { at: Date.now(), err: '' }; if (msg) H.toast(msg, 6000); if (H.onChange) H.onChange(); }
  async function followRotation(g) {
    const m = me(); const mine = (Array.isArray(g.rekey) ? g.rekey : []).find(x => x && x.d === m.dev);
    if (!mine) { forgetLocal('This device was unlinked from your other devices. It keeps what it already has but no longer syncs.'); return false; }
    const k = await ecdhAes(await importPriv(m.priv), mine.e);
    const s2 = b64u(await open(k, mine.c));
    setMe(Object.assign({}, m, { s: s2 })); return true;
  }
  async function syncNow() {
    if (!H || !linked()) return;
    if (busy) { again = true; return; }
    busy = true; lastRun = Date.now(); let changed = false;
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const m = me(); if (!m) return;
        const { gid, key } = await derive(m.s);
        const g = await get(gid);
        // gone: removed by the site owner (maybe restored within 48 hours) or expired; keep the secret, report it
        if (g.gone) { status = { at: status.at, err: GONE, devices: selfOnly() }; return; }
        if (g.moved) { if (!(await followRotation(g))) return; continue; }
        const remote = await readBlob(key, g);
        const items = merge(remote.items);
        let devices = remote.devices.slice();
        const self = devices.find(d => d.id === m.dev);
        if (!self) devices.push({ id: m.dev, label: m.label || deviceLabel(), at: m.linkedAt || Date.now(), pub: m.pub });
        const next = payload(items, devices);
        if (apply(items)) changed = true;
        setMeta({ items: Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v.d == null ? { t: v.t, del: true } : { t: v.t }])) });
        if (JSON.stringify(next) !== JSON.stringify(payload(remote.items, remote.devices))) {
          const r = await H.rpc('pl_sync_put', { p_gid: gid, p_version: g.version, p_blob: await seal(key, enc.encode(JSON.stringify(next))), p_devices: devices.length });
          if (r && r.conflict) continue;
        }
        status = { at: Date.now(), err: '', devices };
        break;
      }
    } catch (e) {
      status = { at: status.at, err: (e && e.message) || 'Sync failed' };
      if (e && e.data && e.data.moved) again = true;
    } finally {
      busy = false;
      if (changed && H.onChange) H.onChange(); else paintStatus();
      if (again) { again = false; schedule(400); }
    }
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(syncNow, ms == null ? 600 : ms); }

  // ---------- create / link / join / unlink
  async function ensureGroup() {
    if (linked()) return me();
    const s = b64u(rand(32)), dev = Array.from(rand(16), b => b.toString(16).padStart(2, '0')).join(''), keys = await newDeviceKeys(), at = Date.now(), label = deviceLabel();
    const { gid, key } = await derive(s);
    // everything this device organizes now becomes the group's starting point
    const items = {}; for (const [k, x] of Object.entries(localItems())) items[k] = { t: x.at || at, d: strip(x) };
    const devices = [{ id: dev, label, at, pub: keys.pub }];
    await H.rpc('pl_sync_create', { p_gid: gid, p_blob: await seal(key, enc.encode(JSON.stringify(payload(items, devices)))), p_devices: 1 });
    setMe({ s, dev, priv: keys.priv, pub: keys.pub, label, linkedAt: at });
    setMeta({ items: Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { t: v.t }])) });
    status = { at: Date.now(), err: '', devices };
    return me();
  }
  // Makes a fresh one-time link (replacing any earlier unused one). Returns { url, expiresAt }.
  async function makeLink(ttl, retried) {
    const m = await ensureGroup(); const { gid } = await derive(m.s);
    if (!retried && (await get(gid)).gone) { forgetLocal(); return makeLink(ttl, true); } // start over with a fresh group
    const T = b64u(rand(32)), K = rand(32);
    const wrapped = await seal(await rawAes(K), unb64u(m.s));
    const r = await H.rpc('pl_sync_link_create', { p_gid: gid, p_token: T, p_wrapped: wrapped, p_ttl: ttl || null });
    return { url: H.abs('#/link/' + T + '.' + b64u(K)), expiresAt: r.expiresAt };
  }
  // Device B: redeem the link, then merge what it already organizes into the group.
  async function join(T, Kb64) {
    const r = await H.rpc('pl_sync_link_join', { p_token: T });
    const s = b64u(await open(await rawAes(unb64u(Kb64)), r.wrapped));
    const prev = me();
    const keys = prev && prev.priv && prev.pub && prev.dev ? { priv: prev.priv, pub: prev.pub } : await newDeviceKeys();
    const dev = prev && prev.dev ? prev.dev : Array.from(rand(16), b => b.toString(16).padStart(2, '0')).join('');
    // local organizer items start with their own timestamps so they merge into (not over) the group
    setMeta({ items: Object.fromEntries(Object.entries(localItems()).map(([k, x]) => [k, { t: x.at || 1 }])) });
    setMe({ s, dev, priv: keys.priv, pub: keys.pub, label: deviceLabel(), linkedAt: Date.now() });
    await syncNow();
    return true;
  }
  async function unlink(devId) {
    const m = me(); if (!m) return;
    await syncNow();
    for (let attempt = 0; attempt < 4; attempt++) {
      const cur = me(); if (!cur) return;
      const { gid, key } = await derive(cur.s);
      const g = await get(gid); if (g.gone) { forgetLocal(); return; }
      if (g.moved) { if (!(await followRotation(g))) return; continue; }
      const remote = await readBlob(key, g);
      const items = merge(remote.items);
      if (devId === cur.dev) {
        // leaving: drop this device from the list; the last one out deletes the group
        const rest = remote.devices.filter(d => d.id !== cur.dev);
        if (!rest.length) await H.rpc('pl_sync_delete', { p_gid: gid });
        else { const r = await H.rpc('pl_sync_put', { p_gid: gid, p_version: g.version, p_blob: await seal(key, enc.encode(JSON.stringify(payload(items, rest)))), p_devices: rest.length }); if (r && r.conflict) continue; }
        forgetLocal('This device no longer syncs. Everything already on it stays here.');
        return;
      }
      // unlinking another device: rotate the secret and hand it only to the devices that stay
      const keep = remote.devices.filter(d => d.id !== devId);
      if (!keep.some(d => d.id === cur.dev)) keep.push({ id: cur.dev, label: cur.label || deviceLabel(), at: cur.linkedAt || Date.now(), pub: cur.pub });
      const s2 = b64u(rand(32)); const d2 = await derive(s2);
      const eph = await C.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']); const ephPub = await C.exportKey('jwk', eph.publicKey);
      const rekey = [];
      for (const d of keep) { if (d.id === cur.dev || !d.pub) continue; rekey.push({ d: d.id, e: ephPub, c: await seal(await ecdhAes(eph.privateKey, d.pub), unb64u(s2)) }); }
      const r = await H.rpc('pl_sync_rotate', { p_gid: gid, p_version: g.version, p_new_gid: d2.gid, p_new_blob: await seal(d2.key, enc.encode(JSON.stringify(payload(items, keep)))), p_rekey: rekey, p_devices: keep.length });
      if (r && r.conflict) continue;
      setMe(Object.assign({}, cur, { s: s2 }));
      status = { at: Date.now(), err: '', devices: keep };
      if (H.onChange) H.onChange();
      return;
    }
    throw new Error('Could not unlink right now. Try again.');
  }
  async function devices() {
    if (!linked()) return [];
    if (status.devices) return status.devices;
    try { const m = me(); const { gid, key } = await derive(m.s); const g = await get(gid); if (g.gone || g.moved) return selfOnly(); return (await readBlob(key, g)).devices; } catch (e) { return selfOnly(); }
  }


  // ---------- UI (home card, link panel, join page)
  let panel = null, tick = null;
  const fmtDate = t => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const LIMITS = 'Your lists are encrypted on your own devices before they are uploaded; the server only keeps a scrambled copy it cannot read. A link works once and expires after 10 minutes, so share it only with yourself. Unlinking a device stops it from getting new items and changes, but it keeps what it already has, including organizer links (an organizer link cannot be taken back). Player and spectator entries stay on each device. Removing an item from your list on one device removes it from the list on all linked devices (it does not delete the session, league or poll). If you clear this browser\u2019s data on every linked device, the synced copy cannot be recovered.';
  function homeHTML() {
    const on = linked();
    return `<div class="card" id="synccard"><h2>\u{1F4F1} Your devices</h2>
    ${on ? `<p>Linked. Sessions, leagues and polls you organize stay in sync on these devices, with full organizer controls.</p><ul class="devlist" id="devlist"><li class="muted small">Loading\u2026</li></ul>`
    : `<p>Organize from your phone and your computer. Link another device and everything you organize (sessions, leagues, polls) shows up on both, with full organizer controls, and stays in sync.</p>`}
    <div class="row"><button class="btn sec sm" id="linkdev">Link another device</button>${on ? '<button class="btn sec sm" id="syncnow">Sync now</button>' : ''}</div>
    ${on ? `<p class="small muted" id="syncstat">${H.esc(statusText())}</p>` : ''}
    <div id="linkpanel"></div>
    <details class="small pastebox" id="pastebox"><summary>Paste a device link</summary>
      ${standalone() ? '<p class="small muted">Opened from your Home Screen? Make a link in your browser and paste it here.</p>' : '<p class="small muted">Copy the one-time link from your other device and paste it here.</p>'}
      <div class="row"><input id="pastelink" class="grow" type="text" inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Paste the one-time device link" aria-label="One-time device link"><button class="btn sec sm" id="pastego" type="button">Continue</button></div>
      <p class="small err" id="pasteerr" role="alert" hidden></p></details>
    <details class="small syncinfo"><summary>How it works and its limits</summary><p>${LIMITS}</p></details></div>`;
  }
  function statusText() { const st = status; return st.err ? 'Sync problem: ' + st.err : st.at ? 'Last synced ' + new Date(st.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'Syncing\u2026'; }
  function paintStatus() { const el = H && H.$('#syncstat'); if (el) el.textContent = statusText(); const ul = H && H.$('#devlist'); if (ul && status.devices) fillDevices(); if (H && H.$('#synccard') && !!H.$('#devlist') !== linked() && H.onChange) H.onChange(); }
  function renderPanel() {
    const el = H.$('#linkpanel'); if (!el) return;
    if (!panel) { el.innerHTML = ''; return; }
    if (panel.err) { el.innerHTML = `<p class="err" role="alert">${H.esc(panel.err)}</p>`; return; }
    if (!panel.url) { el.innerHTML = '<p class="muted small">Making a link\u2026</p>'; return; }
    el.innerHTML = `<div class="linkbox"><p><b>On your other device,</b> scan this code or open the link. It works once.</p>${H.qrImg(panel.url, 180)}
      <div class="row"><input id="linkurl" class="grow" readonly value="${H.esc(panel.url)}" aria-label="One-time device link"><button class="btn sec sm" id="linkcopy">Copy</button></div>
      <p class="small" id="linkcount" aria-live="polite"></p><button class="btn sec sm" id="linkregen">New link</button></div>`;
    H.$('#linkcopy').onclick = () => { (navigator.clipboard ? navigator.clipboard.writeText(panel.url) : Promise.reject()).then(() => H.toast('Link copied. It works once, for 10 minutes. Treat it like a password.', 5000)).catch(() => { const i = H.$('#linkurl'); i.select(); }); };
    H.$('#linkregen').onclick = () => newLink();
    countdown();
  }
  function countdown() {
    clearInterval(tick);
    const upd = () => {
      const el = H.$('#linkcount'); if (!el || !panel || !panel.url) { clearInterval(tick); return; }
      const left = Math.max(0, Math.round((panel.expiresAt - Date.now()) / 1000));
      if (!left) { el.textContent = 'This link expired. Make a new one.'; el.className = 'small err'; const q = document.querySelector('#linkpanel .qr'); if (q) q.style.opacity = '0.15'; clearInterval(tick); return; }
      el.textContent = 'Expires in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
    };
    upd(); tick = setInterval(upd, 1000);
  }
  async function newLink(ttl) {
    panel = { url: null }; renderPanel();
    try { panel = await makeLink(ttl); } catch (e) { panel = { err: (e && e.message) || 'Could not make a link.' }; }
    renderPanel(); paintStatus();
  }
  async function fillDevices() {
    const ul = H.$('#devlist'); if (!ul) return;
    const list = await devices(); const m = me(); if (!ul.isConnected) return;
    if (!list.length) { ul.innerHTML = '<li class="muted small">No other devices yet.</li>'; return; }
    ul.innerHTML = list.map(d => `<li data-dev="${H.esc(d.id)}"><span class="grow"><b>${H.esc(d.label || 'Device')}</b>${m && d.id === m.dev ? ' <span class="muted">(this device)</span>' : ''}<br><span class="small muted">Linked ${H.esc(fmtDate(d.at || Date.now()))}</span></span><button class="btn sec sm" data-unlink="${H.esc(d.id)}">Unlink</button></li>`).join('');
    ul.querySelectorAll('[data-unlink]').forEach(b => b.onclick = async () => {
      const id = b.getAttribute('data-unlink'), self = m && id === m.dev, d = list.find(x => x.id === id) || {};
      const q = self ? 'Stop syncing this device? It keeps everything it has now but stops getting changes from your other devices.'
        : 'Unlink \u201C' + (d.label || 'this device') + '\u201D? It stops getting new items and changes right away. It keeps what it already has, including organizer links (those cannot be taken back). Your other devices switch to a new sync key.';
      if (!confirm(q)) return;
      b.disabled = true;
      try { await unlink(id); if (!self) H.toast('Device unlinked.', 3000); panel = null; } catch (e) { H.toast((e && e.message) || 'Could not unlink.', 5000); }
      if (H.onChange) H.onChange(true);
    });
  }
  function bindHome() {
    const b = H.$('#linkdev'); if (b) b.onclick = () => newLink();
    const sn = H.$('#syncnow'); if (sn) sn.onclick = async () => { sn.disabled = true; await syncNow(); };
    renderPanel(); fillDevices();
    const pb = H.$('#pastego'); if (pb) pb.onclick = pasteDeviceLink;
    const pi = H.$('#pastelink'); if (pi) pi.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); pasteDeviceLink(); } };
  }
  // Shows the same "Link this device?" page as opening the link (renderJoin), without putting the link in the address bar.
  let pastedLink = null;
  function pasteDeviceLink() {
    const inp = H.$('#pastelink'), err = H.$('#pasteerr'); if (!inp) return;
    const p = splitPasted(inp.value), m = p && p.hash ? p.hash.match(LINK_RE) : null;
    if (!m) {
      err.hidden = false;
      err.textContent = p && /^#\/s\//.test(p.hash) ? 'That is a session link. Use "Join session" on the home page for it.' : 'That is not a device link from this app. Paste the whole one-time link (it contains #/link/…).';
      return;
    }
    err.hidden = true; inp.value = '';
    pastedLink = p.hash;
    if (H.onLinkPage) H.onLinkPage();
    renderJoin();
  }

  // ---------- pasted links (Home Screen apps have no address bar: copy the link in the browser, paste it here)
  const standalone = () => { try { return navigator.standalone === true || !!(window.matchMedia && matchMedia('(display-mode: standalone)').matches); } catch (e) { return false; } };
  const normPath = p => { p = String(p || '/').replace(/index\.html$/i, ''); return p.endsWith('/') ? p : p + '/'; };
  // Splits pasted text into the part before "#" and the hash. The part before must be empty or this app's own address
  // (same origin and same folder); anything else is refused. Only reads the text; never navigates by itself.
  function splitPasted(text) {
    let t = String(text || '').trim().replace(/^<|>$/g, '').trim();
    if (!t || /\s/.test(t)) return null;
    const i = t.indexOf('#');
    const before = i >= 0 ? t.slice(0, i) : '', hash = i >= 0 ? t.slice(i) : '';
    if (before) {
      let u; try { u = new URL(before, location.href); } catch (e) { return null; }
      if (u.protocol !== location.protocol || u.origin !== location.origin || normPath(u.pathname) !== normPath(location.pathname) || u.search) return null;
    }
    return { before, hash };
  }
  const LINK_RE = /^#\/link\/([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
  const isLinkRoute = () => /^#\/link\//.test(location.hash);
  function renderJoin() {
    const m = (pastedLink || location.hash).match(LINK_RE);
    pastedLink = null;
    const home = () => { history.replaceState(null, '', location.pathname + location.search + '#/'); H.goHome(); };
    if (location.hash === '#/link/done') { home(); return; }
    if (!m) { H.app.innerHTML = '<div class="card"><h1>This link is not complete</h1><p>Copy the whole link from your other device, or make a new one there.</p><p><a class="btn sec" href="#/" id="linkhome">Back</a></p></div>'; return; }
    const [, T, K] = m;
    H.app.innerHTML = `<div class="card" id="linkjoin"><h1>Link this device?</h1>
      <p>After linking, the sessions, leagues and polls you organize on your other device show up here too, with full organizer controls, and stay in sync both ways.</p>
      <p class="small muted">Only link devices you own. ${linked() ? 'This device is already linked to a group; linking switches it to this one.' : ''}</p>
      <div class="row"><button class="btn" id="linkyes">Link this device</button><button class="btn sec" id="linkno">Cancel</button></div><p id="linkmsg" role="status"></p></div>`;
    H.$('#linkno').onclick = home;
    H.$('#linkyes').onclick = async () => {
      const y = H.$('#linkyes'); y.disabled = true; H.$('#linkmsg').textContent = 'Linking\u2026';
      // the key half of the link is spent either way; drop it from the address bar and history
      history.replaceState(null, '', location.pathname + location.search + '#/link/done');
      try {
        await join(T, K);
        H.app.innerHTML = `<div class="card" id="linkok"><h1>\u2705 Linked</h1><p>This device now stays in sync with your other devices. Everything you organize shows up on both.</p><p><button class="btn" id="linkgo">Go to my lists</button></p></div>`;
        H.$('#linkgo').onclick = home;
      } catch (e) {
        H.$('#linkmsg').innerHTML = `<span class="err" role="alert">${H.esc((e && e.message) || 'Could not link this device.')}</span>`;
        H.$('#linkno').textContent = 'Back';
      }
    };
  }

  function init(helpers) {
    H = helpers;
    if (!window.crypto || !crypto.subtle) return;
    window.addEventListener('focus', () => { if (Date.now() - lastRun > 3000) schedule(100); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - lastRun > 3000) schedule(100); });
    clearInterval(iv); iv = setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 45000);
    if (linked()) schedule(50);
  }
  window.PLSync = { homeHTML, bindHome, renderJoin, isLinkRoute, splitPasted, newLink, init, noteSet, syncNow, schedule, linked, makeLink, join, unlink, devices, deviceLabel, me, status: () => status, LISTS };
})();
