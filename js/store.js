/* store.js — data model, DURABLE persistence (IndexedDB + localStorage mirror),
   auto version-history snapshots, image blobs, and shared helpers. */

const Store = (() => {
  const LS_KEY = 'meraKhata_v1';
  const DB_NAME = 'meraKhataDB';
  const S_KV = 'kv';            // main data (out-of-line key 'data')
  const S_IMG = 'images';       // image dataURLs keyed by imageId
  const S_SNAP = 'snapshots';   // auto version history keyed by ts

  let db = null;
  let data = defaultData();
  let lastSnapTs = 0;

  function defaultData() {
    return {
      shop: {
        name: 'Al Tariq Printers',
        phone: '', viewerBase: '',
        autoWhatsApp: true, waEndpoint: '',
        logo: '', logoSmall: '',
        bizLink: 'https://share.google/CufoPI1IgMa5h0rgc',
        paymentInfo: 'Payment ke liye:\nRaast ID = Aamir Bashir 03135202228\nEasypaisa 1 = Bashir Muhammad 03455084099\nEasypaisa 2 = Aamir Bashir 03480956097\n\nPayment Send karne k baad 03135202228 par Raseed lazmi send karain. Shukriya.',
        cloud: { enabled: false, config: '', syncId: '' }
      },
      customers: [],   // { id, name, phone, txns:[{id,amount,type,note,date,img}], quotes:[{id,job,rate,note,date,status,img}] }
      suppliers: [],   // jinse maal lena/dena hai — same shape as customers
      items: [],
      updatedAt: new Date().toISOString(),
      lastBackup: 0
    };
  }

  /* ---------- IndexedDB helpers ---------- */
  function openDB() {
    return new Promise(resolve => {
      let req;
      try { req = indexedDB.open(DB_NAME, 1); }
      catch (e) { return resolve(null); }
      req.onupgradeneeded = e => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(S_KV)) d.createObjectStore(S_KV);
        if (!d.objectStoreNames.contains(S_IMG)) d.createObjectStore(S_IMG);
        if (!d.objectStoreNames.contains(S_SNAP)) d.createObjectStore(S_SNAP);
      };
      req.onsuccess = e => resolve(e.target.result);
      req.onerror = () => resolve(null);
    });
  }
  function idbReq(request) {
    return new Promise((res, rej) => { request.onsuccess = () => res(request.result); request.onerror = () => rej(request.error); });
  }
  async function idbGet(store, key) {
    if (!db) return null;
    try { return await idbReq(db.transaction(store, 'readonly').objectStore(store).get(key)); }
    catch (e) { return null; }
  }
  async function idbPut(store, val, key) {
    if (!db) return;
    try { await idbReq(db.transaction(store, 'readwrite').objectStore(store).put(val, key)); } catch (e) {}
  }
  async function idbDel(store, key) {
    if (!db) return;
    try { await idbReq(db.transaction(store, 'readwrite').objectStore(store).delete(key)); } catch (e) {}
  }
  async function idbKeys(store) {
    if (!db) return [];
    try { return await idbReq(db.transaction(store, 'readonly').objectStore(store).getAllKeys()); }
    catch (e) { return []; }
  }

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function migrate(d) {
    const def = defaultData();
    d.shop = Object.assign({}, def.shop, d.shop || {});
    if (!d.shop.cloud) d.shop.cloud = { enabled: false, config: '', syncId: '' };
    if (!d.shop.name) d.shop.name = 'Al Tariq Printers';
    // upgrade older multi-line payment default to the new same-line format
    const OLD_PAY = 'Payment ke liye:\nRaast ID = Aamir Bashir\n03135202228\nEasypaisa 1 = Bashir Muhammad\n03455084099\nEasypaisa 2 = Aamir Bashir\n03480956097\n\nPayment Send karne k baad 03135202228 par Raseed lazmi send karain. Shukriya.';
    if (d.shop.paymentInfo === OLD_PAY) d.shop.paymentInfo = def.shop.paymentInfo;
    if (!Array.isArray(d.customers)) d.customers = [];
    d.customers.forEach(c => {
      if (!Array.isArray(c.txns)) c.txns = [];
      if (!Array.isArray(c.quotes)) c.quotes = [];
    });
    if (!Array.isArray(d.suppliers)) d.suppliers = [];
    d.suppliers.forEach(s => {
      if (!Array.isArray(s.txns)) s.txns = [];
      if (!Array.isArray(s.quotes)) s.quotes = [];
    });
    if (!Array.isArray(d.items)) d.items = [];
    // deletedIds: mit chuki entries/parties ke ids (tombstones) — taake sync
    // union-merge inhe dobara wapas na le aaye. { id: deleteTime }
    if (!d.deletedIds || typeof d.deletedIds !== 'object') d.deletedIds = {};
    if (!d.updatedAt) d.updatedAt = new Date().toISOString();
    if (!d.lastBackup) d.lastBackup = 0;
    return d;
  }

  /* ---------- init / load ---------- */
  async function init() {
    db = await openDB();
    let idbData = await idbGet(S_KV, 'data');
    let lsData = null;
    try { const raw = localStorage.getItem(LS_KEY); if (raw) lsData = JSON.parse(raw); } catch (e) {}

    // pick the newer of the two durable copies
    let chosen = null;
    if (idbData && lsData) {
      chosen = (new Date(idbData.updatedAt || 0) >= new Date(lsData.updatedAt || 0)) ? idbData : lsData;
    } else {
      chosen = idbData || lsData;
    }
    if (chosen) data = migrate(chosen);
    // make sure both stores are in sync with chosen copy
    persist(false);
    return data;
  }

  /* ---------- save / persist ---------- */
  let lsTooBig = false; // aik dafa data bara ho jaye to phir har save par stringify na karo (PERF)
  function persist(snapshot = true) {
    data.updatedAt = new Date().toISOString();
    // IndexedDB = asal durable store (barson ka bara data yahan, structured-clone khud hota hai).
    idbPut(S_KV, data, 'data');
    // localStorage sirf chhote data ka mirror — bara hone par bilkul chhod do (har save par
    // poora stringify slow tha; 52k+ entries par lag ki wajah).
    if (!lsTooBig) {
      try {
        const s = JSON.stringify(data);
        if (s.length < 2500000) localStorage.setItem(LS_KEY, s);
        else { lsTooBig = true; localStorage.removeItem(LS_KEY); }
      } catch (e) { lsTooBig = true; try { localStorage.removeItem(LS_KEY); } catch (_) {} }
    }
    if (snapshot) maybeSnapshot();
  }
  const saveCbs = [];
  function onSave(cb) { saveCbs.push(cb); }
  let _batch = 0, _batchDirty = false;
  function save() {
    if (_batch) { _batchDirty = true; return; }
    persist(true); saveCbs.forEach(cb => { try { cb(); } catch (e) {} });
  }
  // Kai tabdeeliyan aik saath (bulk entries): beech me save rok kar aakhir me AIK dafa save.
  function batch(fn) {
    _batch++;
    try { return fn(); }
    finally { _batch--; if (!_batch && _batchDirty) { _batchDirty = false; save(); } }
  }

  function getData() { return data; }
  function replaceAll(d) { data = migrate(d); persist(false); }

  /* ---- Safe MERGE for multi-device sync (never lose entries) ----
     PERF: 52k+ entries par poora JSON.stringify (change detect ke liye) bht slow
     tha aur har sync par chalta tha — lag ki wajah. Ab merge KHUD batata hai kuch
     badla ya nahi (_mergeChg flag), koi poora stringify nahi. */
  let _mergeChg = false;
  // Same id par: jo NAYA (edit) hai wo jeete — 'm' (modify time) se.
  function mergeById(a, b) {
    a = a || []; b = b || [];
    if (!b.length) return a;
    const m = new Map();
    a.forEach(t => m.set(t.id, t));
    b.forEach(t => { const ex = m.get(t.id); if (!ex || (t.m || 0) > (ex.m || 0)) { m.set(t.id, t); _mergeChg = true; } });
    return [...m.values()];
  }
  function mergeParties(a, b) {
    a = a || []; b = b || [];
    if (!b.length) return a;
    const m = new Map();
    a.forEach(p => m.set(p.id, p));
    b.forEach(p => {
      if (!m.has(p.id)) { m.set(p.id, p); _mergeChg = true; return; }
      const x = m.get(p.id);
      x.txns = mergeById(x.txns, p.txns).sort((u, v) => new Date(u.date) - new Date(v.date));
      x.quotes = mergeById(x.quotes, p.quotes).sort((u, v) => new Date(v.date) - new Date(u.date));
      // naam/phone edit bhi sync ho: jo naya (bara m) ho wo jeete, warna khali-fill
      if ((p.m || 0) > (x.m || 0)) {
        if (p.name && p.name !== x.name) { x.name = p.name; _mergeChg = true; }
        if (p.phone != null && p.phone !== '' && p.phone !== x.phone) { x.phone = p.phone; _mergeChg = true; }
        x.m = p.m;
      } else {
        if (!x.name && p.name) { x.name = p.name; _mergeChg = true; }
        if (!x.phone && p.phone) { x.phone = p.phone; _mergeChg = true; }
      }
      if (!x.shareId && p.shareId) { x.shareId = p.shareId; _mergeChg = true; }
    });
    return [...m.values()];
  }
  // Tombstones (mit chuki cheezein) dono taraf se jama karo — sab se nayi delete-time rakho
  function mergeTombstones(a, b) {
    const out = a || {};
    const rb = b || {};
    for (const id in rb) { if (!(id in out) || rb[id] > out[id]) { out[id] = rb[id]; _mergeChg = true; } }
    return out;
  }
  // Union ke baad: jo ids delete ho chuki hain unhe (party/txn/quote) nikaal do
  function pruneDead(list, dead) {
    if (!Object.keys(dead).length) return list || [];
    return (list || []).filter(p => { if (dead[p.id]) { _mergeChg = true; return false; } return true; }).map(p => {
      const nt = (p.txns || []).filter(t => !dead[t.id]);
      if (nt.length !== (p.txns || []).length) {
        let v = Number(p.m) || 0;
        (p.txns || []).forEach(t => { if (dead[t.id]) v = Math.max(v, Number(dead[t.id]) || 0, (Number(t.m) || 0) + 1); });
        p.m = v; p.txns = nt; _mergeChg = true;
      }
      const nq = (p.quotes || []).filter(q => !dead[q.id]); if (nq.length !== (p.quotes || []).length) { p.quotes = nq; _mergeChg = true; }
      return p;
    });
  }
  // Union-merge a remote copy into local; returns true if anything changed.
  function mergeRemote(remote) {
    try { remote = migrate(remote); } catch (e) { return false; }
    _mergeChg = false;
    data.deletedIds = mergeTombstones(data.deletedIds || {}, remote.deletedIds);
    const dead = data.deletedIds;
    data.customers = pruneDead(mergeParties(data.customers, remote.customers), dead);
    data.suppliers = pruneDead(mergeParties(data.suppliers, remote.suppliers), dead);
    data.items = mergeById(data.items, remote.items).filter(t => !dead[t.id]);
    if (new Date(remote.updatedAt || 0) > new Date(data.updatedAt || 0)) {
      // cloud on/off + config PER-DEVICE — doosre phone se KABHI overwrite na ho.
      const localCloud = data.shop.cloud;
      const bshop = JSON.stringify(data.shop);
      data.shop = Object.assign({}, data.shop, remote.shop || {});
      data.shop.cloud = localCloud;
      if (JSON.stringify(data.shop) !== bshop) _mergeChg = true;
    }
    if (_mergeChg) persist(false);
    return _mergeChg;
  }

  async function maybeSnapshot() {
    const now = Date.now();
    if (now - lastSnapTs < 45000) return; // throttle: at most ~1/45s
    lastSnapTs = now;
    await idbPut(S_SNAP, { ts: now, at: new Date(now).toISOString(), data: clone(data) }, now);
    // prune to newest 150 (zyada history — kuch miss ho to door tak wapas ja sakein)
    const keys = (await idbKeys(S_SNAP)).sort((a, b) => a - b);
    while (keys.length > 150) { await idbDel(S_SNAP, keys.shift()); }
  }
  // Foran snapshot (throttle ko nazarandaz) — kisi bhi bari/khatarnak tabdeeli se pehle
  async function forceSnapshot(tag) {
    const now = Date.now(); lastSnapTs = now;
    await idbPut(S_SNAP, { ts: now, at: new Date(now).toISOString(), tag: tag || '', data: clone(data) }, now);
  }
  // Per-device durable meta (sync NAHI hota) — jaise reset-marker. localStorage +
  // IndexedDB dono me, taake localStorage clear ho jaye to bhi mehfooz rahe.
  async function getMeta(key) {
    try { const v = localStorage.getItem('altariq_meta_' + key); if (v != null) return v; } catch (e) {}
    try { const v = await idbGet(S_KV, 'meta_' + key); return v != null ? v : null; } catch (e) { return null; }
  }
  function setMeta(key, val) {
    try { localStorage.setItem('altariq_meta_' + key, val); } catch (e) {}
    idbPut(S_KV, val, 'meta_' + key);
  }

  // Purane shareId (bheje gaye link tokens) auto-backup snapshots se wapis
  // laao — pehle import ne inhe uda diya tha. Naam se match karke current par lagao.
  async function recoverShareIds() {
    const map = loadShareMap(); // persistent map (fullReset ke baad bhi survive)
    // auto-backup snapshots se bhi bharo (jo map me nahi)
    const keys = (await idbKeys(S_SNAP)).sort((a, b) => b - a); // newest first
    for (const k of keys) {
      const s = await idbGet(S_SNAP, k);
      if (!s || !s.data) continue;
      (s.data.customers || []).forEach(c => { if (c.shareId && c.name && !map[c.name]) map[c.name] = c.shareId; });
      (s.data.suppliers || []).forEach(c => { if (c.shareId && c.name && !map[c.name]) map[c.name] = c.shareId; });
    }
    let changed = false;
    data.customers.forEach(c => { if (!c.shareId && map[c.name]) { c.shareId = map[c.name]; changed = true; } });
    data.suppliers.forEach(c => { if (!c.shareId && map[c.name]) { c.shareId = map[c.name]; changed = true; } });
    // current shareIds ko map me save karo (aage kabhi na khoein)
    data.customers.forEach(c => { if (c.shareId) map[c.name] = c.shareId; });
    data.suppliers.forEach(c => { if (c.shareId) map[c.name] = c.shareId; });
    try { localStorage.setItem(SHARE_MAP, JSON.stringify(map)); } catch (e) {}
    if (changed) persist(false);
    return changed;
  }

  async function listSnapshots() {
    const keys = (await idbKeys(S_SNAP)).sort((a, b) => b - a);
    const out = [];
    for (const k of keys.slice(0, 150)) {
      const s = await idbGet(S_SNAP, k);
      if (s) {
        let txns = 0; (s.data.customers || []).forEach(c => txns += (c.txns || []).length); (s.data.suppliers || []).forEach(c => txns += (c.txns || []).length);
        out.push({ ts: s.ts, at: s.at, customers: (s.data.customers || []).length, txns });
      }
    }
    return out;
  }
  // MERGE restore (safe): purane backup ka data mojooda me MILA do — jo purana ghayeb
  // tha wo wapas aa jaye, magar aap ki nayi entries KABHI zaya na hon. Delete ki hui
  // (tombstoned) entries wapas nahi aatin.
  async function mergeSnapshot(ts) {
    const s = await idbGet(S_SNAP, ts);
    if (!s || !s.data) return false;
    try { await forceSnapshot('pre-merge-restore'); } catch (e) {} // pehle mojooda ka bhi backup
    let snap; try { snap = clone(s.data); } catch (e) { return false; }
    mergeRemote(snap);  // union + tombstone + last-write-wins
    save();             // cloud par bhi push (recovered entries sync ho jayein)
    return true;
  }
  // Delete hue customers (poora khata delete) ki entries dhoondo — trash + auto-backups se.
  // Sirf wo entries jin ka customer ab mojood NAHI (ghalti se delete) — single entry jaan
  // boojh kar mitayi ho to wo yahan nahi aati.
  async function findDeletedEntries() {
    const dead = data.deletedIds || {};
    const alive = new Set(); data.customers.concat(data.suppliers).forEach(p => { alive.add(p.id); (p.txns || []).forEach(t => alive.add(t.id)); });
    const out = [], seen = new Set();
    const take = (p, kind) => {
      if (!p || !p.id || alive.has(p.id) || !dead[p.id]) return;
      (p.txns || []).forEach(t => {
        if (!t || seen.has(t.id) || alive.has(t.id) || !(Number(t.amount) > 0)) return;
        seen.add(t.id);
        out.push({ key: t.id, kind, partyName: p.name || '', partyId: p.id, delAt: dead[p.id], txn: clone(t) });
      });
    };
    try { const tr = await idbGet(S_KV, 'trash'); (tr || []).forEach(p => take(p, p.kind || 'customer')); } catch (e) {}
    try {
      const keys = (await idbKeys(S_SNAP)).sort((a, b) => b - a);
      for (const k of keys) {
        const sn = await idbGet(S_SNAP, k); if (!sn || !sn.data) continue;
        (sn.data.customers || []).forEach(p => take(p, 'customer'));
        (sn.data.suppliers || []).forEach(p => take(p, 'supplier'));
      }
    } catch (e) {}
    return out;
  }
  function isDeleted(id) { return !!(data.deletedIds && data.deletedIds[id]); }
  // Wapas laao: NAYI id se (purani id tombstoned hai, sync use phir mita deta). targetId na
  // ho to usi naam ka customer dhoondo, warna naya bana do (link token naam se wapas lagta hai).
  function recoverEntries(kind, partyName, txns, targetId) {
    let p = targetId ? getParty(kind, targetId) : null;
    if (!p) { const n = (partyName || '').trim().toLowerCase(); p = listOf(kind).find(x => (x.name || '').trim().toLowerCase() === n); }
    if (!p) { p = { id: uid(), name: (partyName || 'Wapas aaya customer').trim(), phone: '', txns: [], quotes: [], m: Date.now() }; listOf(kind).push(p); }
    (txns || []).forEach(t => {
      p.txns.push({ id: uid(), amount: Number(t.amount) || 0, type: t.type === 'credit' ? 'credit' : 'debit', note: t.note || '', date: t.date || new Date().toISOString(), img: '', m: Date.now() });
    });
    p.txns.sort((a, b) => new Date(a.date) - new Date(b.date));
    p.m = Date.now(); save();
    return p;
  }
  // Poora replace (khatarnak) — sirf jab jaan boojh kar sab kuch is version par le jana ho
  async function restoreSnapshot(ts) {
    const s = await idbGet(S_SNAP, ts);
    if (!s) return false;
    try { await forceSnapshot('pre-full-restore'); } catch (e) {}
    data = migrate(s.data);
    save();
    return true;
  }

  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  // Kisi id ko "mit chuki" mark karo taake sync use dobara wapas na laaye
  function markDeleted(id) { if (id) { data.deletedIds = data.deletedIds || {}; data.deletedIds[id] = Date.now(); } }

  /* ---------- Images ---------- */
  async function putImage(dataUrl) { const id = 'img_' + uid(); await idbPut(S_IMG, dataUrl, id); return id; }
  async function getImage(id) { if (!id) return null; return await idbGet(S_IMG, id); }
  async function delImage(id) { if (id) await idbDel(S_IMG, id); }

  /* ---------- Shop / branding ---------- */
  function getShop() { return data.shop; }
  function setShop(patch) { Object.assign(data.shop, patch); save(); }

  /* ---------- Parties (customers + suppliers, same shape) ---------- */
  function listOf(kind) { return kind === 'supplier' ? data.suppliers : data.customers; }
  function getParties(kind) { return listOf(kind); }
  function getParty(kind, id) { return listOf(kind).find(p => p.id === id); }
  function addParty(kind, { name, phone }) {
    const p = { id: uid(), name: name.trim(), phone: (phone || '').trim(), txns: [], quotes: [], m: Date.now() };
    listOf(kind).push(p); save(); return p;
  }
  function updateParty(kind, id, patch) { const p = getParty(kind, id); if (p) { Object.assign(p, patch); p.m = Date.now(); save(); } }
  function deleteParty(kind, id) {
    const p = getParty(kind, id);
    if (p) { p.txns.forEach(t => t.img && delImage(t.img)); (p.quotes || []).forEach(q => q.img && delImage(q.img)); }
    // party + uski saari entries/rates ko tombstone karo (sync wapas na laaye)
    if (p) { markDeleted(id); (p.txns || []).forEach(t => markDeleted(t.id)); (p.quotes || []).forEach(q => markDeleted(q.id)); }
    // delete se pehle poori copy 'trash' me rakh do — galti ho to entries wapas laayi ja sakein
    if (p) { try { const copy = Object.assign(clone(p), { kind, deletedAt: Date.now() });
      idbGet(S_KV, 'trash').then(arr => { arr = Array.isArray(arr) ? arr : []; arr.unshift(copy); idbPut(S_KV, arr.slice(0, 200), 'trash'); }).catch(() => {}); } catch (e) {} }
    const l = listOf(kind); const i = l.findIndex(x => x.id === id);
    if (i >= 0) { l.splice(i, 1); save(); }
  }
  function addPartyTxn(kind, id, { amount, type, note, date, img, tid }) {
    const p = getParty(kind, id); if (!p) return null;
    // tid: automation (inbox) ke liye tay-shuda id — do phone ek hi inbox entry par
    // alag id na banayein (warna duplicate). Agar wahi id pehle se hai to dobara na daalo.
    if (tid && p.txns.some(x => x.id === tid)) return p.txns.find(x => x.id === tid);
    if (tid && data.deletedIds && data.deletedIds[tid]) return null; // ye entry delete ki ja chuki — wapas na aaye
    const t = { id: tid || uid(), amount: Math.round(Number(amount) * 100) / 100, type, note: (note || '').trim(), date: date || new Date().toISOString(), img: img || '', m: Date.now() };
    p.txns.push(t); p.txns.sort((a, b) => new Date(a.date) - new Date(b.date)); save(); return t;
  }
  function deletePartyTxn(kind, id, txnId) {
    const p = getParty(kind, id); if (!p) return;
    const t = p.txns.find(x => x.id === txnId); if (t && t.img) delImage(t.img);
    markDeleted(txnId); // tombstone — doosre phone se dobara wapas na aaye
    p.txns = p.txns.filter(x => x.id !== txnId);
    // party ka version barhao (link par purana data overwrite na ho) — tombstone wala hi waqt,
    // taake doosre phone par (pruneDead) bhi bilkul yehi version bane
    p.m = Math.max(Number(p.m) || 0, data.deletedIds[txnId] || Date.now());
    save();
  }
  function updatePartyTxn(kind, id, txnId, patch) {
    const p = getParty(kind, id); if (!p) return null;
    const t = p.txns.find(x => x.id === txnId); if (!t) return null;
    if (patch.amount != null) t.amount = Math.round(Number(patch.amount) * 100) / 100;
    if (patch.type) t.type = patch.type;
    if (patch.note != null) t.note = (patch.note || '').trim();
    if (patch.date) t.date = patch.date;
    if (patch.img !== undefined) t.img = patch.img || '';
    t.m = Date.now(); // edit ka waqt — doosre phone par bhi ye nayi value chali jaye
    p.txns.sort((a, b) => new Date(a.date) - new Date(b.date));
    save(); return t;
  }

  /* ---------- Shareable permanent link token (per party) ---------- */
  function randToken() {
    const a = 'abcdefghijkmnpqrstuvwxyz23456789';
    let s = '';
    for (let i = 0; i < 14; i++) s += a[Math.floor(Math.random() * a.length)];
    return s;
  }
  // Persistent share-token map (localStorage) — fullReset/import ke baad bhi rehta hai,
  // taake bheje gaye link tokens kabhi na khoein.
  const SHARE_MAP = 'altariq_sharemap';
  function loadShareMap() { try { return JSON.parse(localStorage.getItem(SHARE_MAP) || '{}'); } catch (e) { return {}; } }
  function recordShareToken(name, token) {
    if (!name || !token) return;
    try { const m = loadShareMap(); m[name] = token; localStorage.setItem(SHARE_MAP, JSON.stringify(m)); } catch (e) {}
  }
  function ensureShareId(kind, id) {
    const p = getParty(kind, id);
    if (!p) return '';
    if (!p.shareId) { p.shareId = randToken(); save(); }
    recordShareToken(p.name, p.shareId);
    return p.shareId;
  }

  /* ---------- Customer wrappers (backward compatible) ---------- */
  function getCustomers() { return data.customers; }
  function getSuppliers() { return data.suppliers; }
  function getCustomer(id) { return getParty('customer', id); }
  function addCustomer(o) { return addParty('customer', o); }
  function updateCustomer(id, patch) { return updateParty('customer', id, patch); }
  function deleteCustomer(id) { return deleteParty('customer', id); }
  function addTxn(custId, t) { return addPartyTxn('customer', custId, t); }
  function deleteTxn(custId, txnId) { return deletePartyTxn('customer', custId, txnId); }

  /* ---------- Quotes / Rate memory ---------- */
  function addQuote(custId, { job, rate, note, date, status, img }) {
    const c = getCustomer(custId); if (!c) return null;
    const q = { id: uid(), job: (job || '').trim(), rate: Number(rate) || 0, note: (note || '').trim(), date: date || new Date().toISOString(), status: status || 'Rate Diya', img: img || '', m: Date.now() };
    c.quotes.push(q); c.quotes.sort((a, b) => new Date(b.date) - new Date(a.date)); save(); return q;
  }
  function updateQuote(custId, qId, patch) {
    const c = getCustomer(custId); if (!c) return;
    const q = c.quotes.find(x => x.id === qId); if (q) { Object.assign(q, patch); q.m = Date.now(); save(); }
  }
  function deleteQuote(custId, qId) {
    const c = getCustomer(custId); if (!c) return;
    const q = c.quotes.find(x => x.id === qId); if (q && q.img) delImage(q.img);
    markDeleted(qId); // tombstone — sync wapas na laaye
    c.quotes = c.quotes.filter(x => x.id !== qId); save();
  }
  function allQuotes() {
    const out = [];
    data.customers.forEach(c => (c.quotes || []).forEach(q => out.push({ ...q, custId: c.id, custName: c.name, custPhone: c.phone })));
    out.sort((a, b) => new Date(b.date) - new Date(a.date));
    return out;
  }

  /* ---------- Calculations ---------- */
  function balanceOf(c) { return c.txns.reduce((s, t) => s + (t.type === 'debit' ? t.amount : -t.amount), 0); }
  function totals() {
    let lena = 0, dena = 0;
    // customers: +balance = they owe you (lena) ; -balance = you owe them (dena)
    data.customers.forEach(c => { const b = balanceOf(c); if (b > 0) lena += b; else if (b < 0) dena += -b; });
    // suppliers: +balance = you owe supplier (dena) ; -balance = supplier owes you (lena)
    data.suppliers.forEach(s => { const b = balanceOf(s); if (b > 0) dena += b; else if (b < 0) lena += -b; });
    return { lena, dena, customers: data.customers.length, suppliers: data.suppliers.length };
  }
  function recentTxns(limit = 12) {
    const all = [];
    data.customers.forEach(c => c.txns.forEach(t => all.push({ ...t, kind: 'customer', custId: c.id, custName: c.name })));
    data.suppliers.forEach(s => s.txns.forEach(t => all.push({ ...t, kind: 'supplier', custId: s.id, custName: s.name })));
    all.sort((a, b) => new Date(b.date) - new Date(a.date));
    return all.slice(0, limit);
  }

  /* ---------- Backup ---------- */
  function markBackup() { data.lastBackup = Date.now(); save(); }
  function lastBackup() { return data.lastBackup || 0; }
  function exportJSON() { return JSON.stringify(data, null, 2); }
  function importJSON(json) {
    const d = JSON.parse(json);
    if (!d.customers) throw new Error('Ghalat file');
    data = migrate(d); persist(false);
  }

  return {
    init, save, batch, onSave, getData, replaceAll, mergeRemote,
    getShop, setShop,
    getParties, getParty, addParty, updateParty, deleteParty, addPartyTxn, deletePartyTxn, updatePartyTxn,
    ensureShareId,
    getCustomers, getSuppliers, getCustomer, addCustomer, updateCustomer, deleteCustomer,
    addTxn, deleteTxn,
    addQuote, updateQuote, deleteQuote, allQuotes,
    putImage, getImage,
    balanceOf, totals, recentTxns,
    listSnapshots, restoreSnapshot, mergeSnapshot, findDeletedEntries, recoverEntries, isDeleted, recoverShareIds, recordShareToken, forceSnapshot,
    getMeta, setMeta,
    markBackup, lastBackup, exportJSON, importJSON
  };
})();

/* ---------- Shared helpers ---------- */
function fmtMoney(n) {
  const v = Math.abs(Math.round(n * 100) / 100);
  return 'Rs ' + v.toLocaleString('en-PK', { maximumFractionDigits: 2 });
}
function fmtDate(iso) { return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); }
function fmtDateTime(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) + ', ' +
    d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}
function initials(name) {
  const p = (name || '?').trim().split(/\s+/);
  return ((p[0]?.[0] || '') + (p[1]?.[0] || '')).toUpperCase() || '?';
}
const AVATAR_COLORS = ['#0ea5e9', '#8b5cf6', '#f59e0b', '#ef4444', '#10b981', '#ec4899', '#6366f1', '#14b8a6'];
function avatarColor(id) { let h = 0; for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0xffff; return AVATAR_COLORS[h % AVATAR_COLORS.length]; }

function intlPhone(phone) {
  const p = (phone || '').replace(/[^\d]/g, '');
  if (!p) return '';
  if (p.startsWith('0')) return '92' + p.slice(1);
  if (p.startsWith('92')) return p;
  return p;
}

/* image resize -> dataURL (jpeg) */
function fileToDataURL(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const rd = new FileReader();
    rd.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', quality || 0.7));
      };
      img.onerror = reject;
      img.src = rd.result;
    };
    rd.onerror = reject;
    rd.readAsDataURL(file);
  });
}

/* URL-safe UTF-8 base64 */
function encodeData(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = ''; bytes.forEach(b => bin += String.fromCharCode(b));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodeData(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}
