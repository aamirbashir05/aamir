/* cloud.js — Firebase (optional).
   - LIVE share links: publishes each shared customer's hisaab to a public
     `share/{token}` doc so a permanent link always shows the current hisaab.
   - Cross-device sync (optional): mirrors the whole dataset to `khatas/{syncId}`.
   Stays a no-op until a Firebase config is present (firebase-config.js or Settings). */

const Cloud = (() => {
  let baseRev = '', staleTries = 0;
  let ready = false, syncOn = false, db = null, docRef = null, unsub = null, pushT = null, onRemote = null;
  let status = 'idle', onStatusCb = null, dirty = false, retryT = null, onlineHooked = false, curSyncId = null;
  let shareDb = null; // share/PDF links ke liye alag instance (persistence OFF — seedha server)
  // FAST BACKUP: delta doc — sirf nayi/badli hui entries chhoti si upload hoti hain
  // (slow net par bhi foran), poora bara snapshot background me kabhi kabhi jata hai.
  let deltaRef = null, deltaUnsub = null, deltaT = null, fullT = null;
  let inboxRef = null, inboxUnsub = null, inboxCb = null; // n8n/automation ki nayi entries ka box
  let cashUnsub = null, cashCb = null, cashData = []; // Cash Book (rozana jama: cash/easypaisa)
  // Oghi Garri (Atif): alag hisab — customers + monthly payments + driver payout
  let oghiCb = null, oghiCustUnsub = null, oghiPayUnsub = null, oghiDrvUnsub = null;
  let oghiCustData = [], oghiPayData = [], oghiDrvData = [];
  // CLOUD BASE me kya hai: id -> m (txn/quote), 'P:'+id -> m (party). Jo is me nahi (ya
  // yahan naya/edit hua) wo "unpushed" hai aur chhote DELTA me jata hai.
  let fullPushed = new Map();
  let baseDel = new Set();       // tombstones jo cloud base me pohanch chuke
  let lastDeltaJson = '';        // aakhri delta jo server ne qabool kiya (dobara wahi na bhejo)
  let deltaBusy = false, deltaAgain = false, deltaFails = 0, deltaRetryT = null;
  let fullRunning = false, fullFails = 0, fullDeferSince = 0, busyFn = null, pullingRev = '';
  // POORA backup (1.7MB+) har entry par NAHI: sirf jab delta bara ho jaye, settings badlein,
  // ya aakhri poore backup ko FULL_MAX_AGE ho jaye. Beech me har entry chhote delta se mehfooz.
  const FULL_AFTER_N = 80, FULL_MAX_AGE = 60 * 60000, DELTA_MAX_BYTES = 250000;
  const LFKEY = 'altariq_lastfull', MKEY = 'altariq_metasig';
  const CHUNK = 700000; // base64 chars per chunk doc (Firestore 1 MiB limit ke neeche)
  function setStatus(s) { if (s === status) return; status = s; if (onStatusCb) { try { onStatusCb(s); } catch (e) {} } }

  function loadScript(src) {
    return new Promise((res, rej) => {
      if (document.querySelector(`script[src="${src}"]`)) return res();
      const s = document.createElement('script');
      s.src = src; s.onload = () => res(); s.onerror = () => rej(new Error('load ' + src));
      document.head.appendChild(s);
    });
  }
  async function loadSDK() {
    if (window.firebase && window.firebase.firestore) return;
    const base = 'https://www.gstatic.com/firebasejs/10.12.2/';
    await loadScript(base + 'firebase-app-compat.js');
    await loadScript(base + 'firebase-auth-compat.js');
    await loadScript(base + 'firebase-firestore-compat.js');
  }

  function getActiveConfig() {
    const c = (Store.getShop().cloud) || {};
    if (c.config) { try { return typeof c.config === 'string' ? JSON.parse(c.config) : c.config; } catch (e) {} }
    if (typeof window !== 'undefined' && window.FIREBASE_CONFIG) return window.FIREBASE_CONFIG;
    return null;
  }

  async function init(cb) {
    onRemote = cb;
    const cfg = getActiveConfig();
    if (!cfg) { ready = false; return { ok: false }; }
    try {
      await loadSDK();
      firebase.apps.length ? firebase.app() : firebase.initializeApp(cfg);
      await firebase.auth().signInAnonymously();
      db = firebase.firestore();
      // OFFLINE PERSISTENCE: data local par cache ho jaye taake net na hone par bhi
      // aakhri synced hisaab dikhe, aur net aate hi khud (bina refresh) update ho jaye.
      try { await db.enablePersistence({ synchronizeTabs: true }); } catch (e) { console.warn('persistence', e && e.code); }
      // Share/PDF links ke liye ALAG Firestore instance jisme persistence NAHI —
      // is se share write offline-queue (bade backup writes) me nahi phasta, SEEDHA
      // server par jata hai, aur customer ko PDF foran updated milti hai.
      try {
        const sApp = (firebase.apps || []).find(a => a && a.name === 'share') || firebase.initializeApp(cfg, 'share');
        await sApp.auth().signInAnonymously();
        shareDb = sApp.firestore(); // koi enablePersistence nahi -> writes direct-to-server
      } catch (e) { console.warn('shareApp', e); shareDb = null; }
      ready = true;
      // reset-marker ko durable (IndexedDB) rakho: localStorage clear ho jaye to bhi
      // marker mehfooz — taake purana import-reset dobara chal kar entries na mita de.
      try {
        const dm = await Store.getMeta('reset');
        let lm = null; try { lm = localStorage.getItem(RKEY); } catch (e) {}
        if (dm && !lm) { try { localStorage.setItem(RKEY, dm); } catch (e) {} }     // localStorage bahal
        else if (lm && dm !== lm) { try { Store.setMeta('reset', lm); } catch (e) {} } // mojooda marker durable karo
      } catch (e) {}
      const c = (Store.getShop().cloud) || {};
      if (c.enabled && c.syncId) { try { await startSync(String(c.syncId).trim()); } catch (e) { console.warn('sync', e); } }
      return { ok: true };
    } catch (e) { ready = false; console.warn('cloud init', e); return { ok: false, error: e.message || String(e) }; }
  }

  /* ---- gzip helpers (bara data Firestore ki 1MB limit me fit karne ke liye) ---- */
  async function gzipB64(str) {
    if (typeof CompressionStream === 'undefined') return null;
    const cs = new CompressionStream('gzip');
    const buf = await new Response(new Blob([new TextEncoder().encode(str)]).stream().pipeThrough(cs)).arrayBuffer();
    const bytes = new Uint8Array(buf); let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return btoa(bin);
  }
  async function gunzipB64(b64) {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ds = new DecompressionStream('gzip');
    const buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    return new TextDecoder().decode(buf);
  }
  const RKEY = 'altariq_reset';
  const PSIG = 'altariq_pushsig_v3'; // aakhri kamyab push ka signature (v3: ek dafa poora
  // re-push force — v2 me concurrent chunk writes se base gzip corrupt ho gaya tha; ab
  // atomic batch se har device apna poora data saaf dobara bhej dega, base theek ho jaye)
  // Reset-marker DURABLE: localStorage + IndexedDB dono me. Agar localStorage clear
  // ho jaye to bhi marker mehfooz — warna purana ek-baar ka import-reset dobara chal
  // kar (baad ki) entries mita sakta tha. Ye us khatarnak data-loss ko rokta hai.
  function getResetMarker() { try { return localStorage.getItem(RKEY) || ''; } catch (e) { return ''; } }
  function setResetMarker(m) { try { localStorage.setItem(RKEY, m); } catch (e) {} try { Store.setMeta('reset', m); } catch (e) {} }

  // Data ka halka signature (bina poora stringify) — add/edit/delete pakadta hai
  function dataSig() { return sigOf(Store.getData()); }
  function sigOf(d) {
    let n = 0, s = 0;
    const acc = arr => (arr || []).forEach(c => (c.txns || []).forEach(t => { n++; s += (t.amount || 0); }));
    acc(d.customers); acc(d.suppliers);
    return (d.customers || []).length + '/' + (d.suppliers || []).length + '/' + n + '/' + Math.round(s);
  }
  // Agar local data cloud par bheje gaye se mukhtalif hai to push karo (unpushed entries mehfooz)
  function pushIfNeeded() {
    if (!docRef || !syncOn) return;
    try { clearTimeout(deltaT); pushDelta(); planFull(); } catch (e) {}
  }

  // Clean rebuild: sirf LEDGER (customers/suppliers/items) replace karo — har device
  // ke apne shop settings (Sync ID, PIN, viewerBase) bilkul mehfooz rehte hain.
  function applyReset(rd) {
    const cur = Store.getData();
    // purane shared links (shareId) naam se match karke barqarar rakho — taake
    // pehle bheje gaye link band na hon aur naye data se update hote rahein.
    const keep = {};
    (cur.customers || []).forEach(c => { if (c.shareId) keep['c:' + c.name] = c.shareId; });
    (cur.suppliers || []).forEach(c => { if (c.shareId) keep['s:' + c.name] = c.shareId; });
    (rd.customers || []).forEach(c => { const k = keep['c:' + c.name]; if (k && !c.shareId) c.shareId = k; });
    (rd.suppliers || []).forEach(c => { const k = keep['s:' + c.name]; if (k && !c.shareId) c.shareId = k; });
    const merged = Object.assign({}, cur, {
      customers: rd.customers || [],
      suppliers: rd.suppliers || [],
      items: rd.items || []
    });
    Store.replaceAll(merged); // shop reference cur se aata hai — preserve
  }

  /* ---- dataset sync ---- */
  // Normal: union-merge (koi entry na khoye). Lekin agar remote par naya "fullReset"
  // marker ho (ek dafa clean rebuild) to ledger replace kar do — taake purana/
  // duplicate data saaf ho jaye. Bara data gzip me store hota hai.
  async function pull(sd, capture) {
    if (!sd) return false;
    // Ye version pehle hi mila chuke (apna hi backup, ya resume par wahi purana) -> 1.7MB
    // dobara download/parse NA karo. (Naya fullReset marker ho to zaroor chalao.)
    const rv = sd.rev || sd.updatedAt || '';
    const newReset = !!(sd.fullReset && String(sd.fullReset) !== getResetMarker());
    if (!capture && rv && !newReset && (rv === baseRev || rv === pullingRev)) return false;
    pullingRev = rv;
    try { return await pullInner(sd, capture); } finally { if (pullingRev === rv) pullingRev = ''; }
  }
  async function pullInner(sd, capture) {
    let json = null;
    const rdb = shareDb || db; // chunks seedha server se (700KB docs ko local cache me likhna slow tha)
    try {
      if (sd.chunks && sd.chunks > 0) {           // bara data — kai docs me
        let b64 = '';
        for (let i = 0; i < sd.chunks; i++) {
          const cs = await rdb.collection('khatas').doc(curSyncId + '_c' + i).get();
          if (!cs.exists) return false;
          b64 += (cs.data().part || '');
        }
        json = await gunzipB64(b64);
      } else if (sd.gz) json = await gunzipB64(sd.gz);
      else if (sd.payload) json = sd.payload;
    } catch (e) { console.warn('decompress', e); return false; }
    if (!json) return false;
    let rd; try { rd = JSON.parse(json); } catch (e) { return false; }
    baseRev = sd.rev || sd.updatedAt || baseRev; // cloud ka ye version hum ne dekh liya

    // cloud base me jo hai wahi "pushed" hai — is se aage ki entries chhote delta me jati hain.
    fullPushed = idMapOf(rd);
    baseDel = new Set(Object.keys(rd.deletedIds || {}));
    lastDeltaJson = '';

    // one-time clean replace — SIRF jab marker waqai naya ho (durable marker se check)
    if (sd.fullReset && String(sd.fullReset) !== getResetMarker()) {
      try {
        // ledger replace karne se PEHLE mojooda data ka snapshot le lo (kuch bhi ho to
        // 'Purani Backups' se wapas laaya ja sake) — safety net.
        try { await Store.forceSnapshot('pre-reset'); } catch (e) {}
        applyReset(rd); setResetMarker(String(sd.fullReset)); if (onRemote) onRemote(); schedulePush(); return true;
      }
      catch (e) { console.warn('reset', e); return false; }
    }
    let changed = false;
    try { changed = Store.mergeRemote(rd); } catch (e) { console.warn('merge', e); return false; }
    if (changed && onRemote) onRemote();
    // SELF-HEAL: is phone par jo entries/deletes cloud base me NAHI wo delta me (dobara) bhejo.
    // Doosre phone ka data aane par POORA backup dobara NAHI bhejte (pehle har entry par dono
    // phone 1.7MB upload+download karte the — isi se links/backup late hote the).
    if (syncOn) { clearTimeout(deltaT); deltaT = setTimeout(pushDelta, 300); planFull(); }
    return changed;
  }
  function idMapOf(d) {
    const mp = new Map();
    const add = list => (list || []).forEach(p => {
      mp.set('P:' + p.id, Number(p.m) || 0);
      (p.txns || []).forEach(t => mp.set(t.id, Number(t.m) || 0));
      (p.quotes || []).forEach(q => mp.set(q.id, Number(q.m) || 0));
    });
    add(d.customers); add(d.suppliers);
    return mp;
  }
  function covered(mp, id, m) { return mp.has(id) && mp.get(id) >= (Number(m) || 0); }
  function metaSig() { // shop settings + items (ye delta me nahi jate -> badlein to poora backup)
    try {
      const d = Store.getData(); const str = JSON.stringify(d.shop || {}) + '|' + JSON.stringify(d.items || []);
      let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
      return str.length + ':' + h;
    } catch (e) { return ''; }
  }
  /* ---- FAST delta backup ---- */
  function markAllPushed() { const d = Store.getData(); fullPushed = idMapOf(d); baseDel = new Set(Object.keys(d.deletedIds || {})); }
  // Jo cloud base me nahi: nayi entries, EDIT hui entries (m naya), naye/badle customers, naye deletes
  function buildDelta() {
    const d = Store.getData();
    const pick = list => {
      const out = [];
      (list || []).forEach(p => {
        const nt = (p.txns || []).filter(t => !covered(fullPushed, t.id, t.m));
        const nq = (p.quotes || []).filter(q => !covered(fullPushed, q.id, q.m));
        if (nt.length || nq.length || !covered(fullPushed, 'P:' + p.id, p.m)) out.push({ id: p.id, name: p.name, phone: p.phone, shareId: p.shareId, m: Number(p.m) || 0, txns: nt, quotes: nq });
      });
      return out;
    };
    const del = {}; const all = d.deletedIds || {};
    for (const k in all) if (!baseDel.has(k)) del[k] = all[k];
    return { v: 1, c: pick(d.customers), s: pick(d.suppliers), del };
  }
  function deltaCount(p) { let n = 0; (p.c || []).concat(p.s || []).forEach(x => { n += (x.txns || []).length + (x.quotes || []).length; }); return n; }
  function deltaEmpty(p) { return !(p.c || []).length && !(p.s || []).length && !Object.keys(p.del || {}).length; }
  // Chhota delta SEEDHA server par, mojooda delta ke sath MERGE ho kar (dono phone ka jama).
  // "Backup save ho gaya" sirf tab jab SERVER ne qabool kar liya. Fail -> khud dobara koshish.
  async function pushDelta(force) {
    if (!deltaRef || !syncOn) return;
    if (deltaBusy) { deltaAgain = true; return; }
    const payload = buildDelta();
    const json = JSON.stringify(payload);
    if (deltaEmpty(payload) || (force !== true && json === lastDeltaJson)) { if (status === 'pending' || status === 'error' || status === 'offline') setStatus('saved'); return; }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { setStatus('offline'); return; }
    deltaBusy = true; clearTimeout(deltaRetryT);
    try {
      const body = { d: json, updatedAt: new Date().toISOString() };
      const write = (shareDb && curSyncId)
        ? shareDb.runTransaction(async tx => {
            const dref = shareDb.collection('khatas').doc(curSyncId + '_d');
            const cur = await tx.get(dref);
            let pl = payload;
            if (cur.exists) { try { pl = mergeDeltaPayload(JSON.parse(cur.data().d || '{}'), payload); } catch (e) {} }
            tx.set(dref, { d: JSON.stringify(pl), updatedAt: new Date().toISOString() });
          })
        : deltaRef.set(body);
      const r = await Promise.race([write.then(() => 'ok'), new Promise(res => setTimeout(() => res('timeout'), 30000))]);
      if (r !== 'ok') throw new Error('delta timeout');
      lastDeltaJson = json; deltaFails = 0;
      setStatus('saved');
    } catch (e) {
      console.warn('delta', e); deltaFails++;
      setStatus((typeof navigator !== 'undefined' && navigator.onLine === false) ? 'offline' : 'error');
      deltaRetryT = setTimeout(() => pushDelta(true), Math.min(60000, 4000 * Math.pow(2, Math.min(deltaFails, 5) - 1)));
    } finally {
      deltaBusy = false;
      if (deltaAgain) { deltaAgain = false; pushDelta(); }
    }
  }

  // Do delta jama karo: same id par jis ka 'm' (edit time) naya ho wo jeete
  function mergeDeltaPayload(a, b) {
    const mi = (dst, src) => {
      const idx = new Map(dst.map((t, i) => [t.id, i]));
      (src || []).forEach(t => { const i = idx.get(t.id); if (i == null) { idx.set(t.id, dst.length); dst.push(t); } else if ((Number(t.m) || 0) > (Number(dst[i].m) || 0)) dst[i] = t; });
    };
    const ml = (x, y) => {
      const m = new Map();
      (x || []).concat(y || []).forEach(p => {
        const o = m.get(p.id);
        if (!o) { m.set(p.id, { id: p.id, name: p.name, phone: p.phone, shareId: p.shareId, m: Number(p.m) || 0, txns: (p.txns || []).slice(), quotes: (p.quotes || []).slice() }); return; }
        mi(o.txns, p.txns); mi(o.quotes, p.quotes);
        if ((Number(p.m) || 0) > o.m) { o.m = Number(p.m) || 0; if (p.name) o.name = p.name; if (p.phone != null) o.phone = p.phone; }
        if (!o.shareId && p.shareId) o.shareId = p.shareId;
      });
      return [...m.values()];
    };
    const del = Object.assign({}, a.del || {});
    for (const k in (b.del || {})) if (!(k in del) || b.del[k] > del[k]) del[k] = b.del[k];
    return { v: 1, c: ml(a.c, b.c), s: ml(a.s, b.s), del };
  }
  async function push() {
    if (!docRef) return;
    if (fullRunning) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { dirty = true; return; }
    fullRunning = true; clearTimeout(fullT);
    try {
      const snapData = Store.getData();
      const json = JSON.stringify(snapData);
      const pushedMap = idMapOf(snapData), pushedMeta = metaSig();
      const pushedDelSet = new Set(Object.keys(snapData.deletedIds || {}));
      // JIS data ko abhi bhej rahe hain, USI ke ids ko "pushed" mark karo — await ke
      // DAURAN agar nayi entry add ho jaye, wo agle delta me jaye (cloud se na chhoote).
      const doc = { updatedAt: new Date().toISOString() };
      const r = getResetMarker(); if (r) doc.fullReset = r; // marker barqarar rakho
      // FULL backup SEEDHA server par (shareDb = persistence OFF). db (persistence ON)
      // se await sirf local-cache tak resolve hota tha — app "save" samajh leti thi
      // magar data server tak na pohanchta (Abu/doosre phone ko na milta). shareDb se
      // await tab resolve hota hai jab server ne likh liya — is liye backup pakka.
      const wdb = shareDb || db;
      const wcol = wdb.collection('khatas');
      const gz = await gzipB64(json);
      // ATOMIC: saare chunks + main doc aik hi commit me (neeche transaction) — do device
      // aik waqt me push karein to chunks mix ho kar base gzip corrupt na ho.
      const pushedSig = sigOf(snapData); // isi data ka signature (upload ke doran nayi entry alag pakri jaye)
      const parts = [];
      if (gz) {
        if (gz.length <= 900000) { doc.gz = gz; doc.chunks = 0; }
        else {                                    // 1 MiB se bara — kai docs me tor do
          for (let i = 0; i < gz.length; i += CHUNK) parts.push(gz.slice(i, i + CHUNK));
          doc.chunks = parts.length;
        }
      } else { doc.payload = json; doc.chunks = 0; }
      const rev = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      doc.rev = rev;
      // TRANSACTION: likhne se pehle dekho cloud wahi version hai jo hum ne aakhri dafa dekha
      // tha. Agar beech me kisi aur phone ne naya backup daal diya (ya hamara upload slow net
      // par der tak atka raha) to PURANA data us par overwrite NAHI hoga — pehle naya mila
      // kar phir bhejenge. Delta doc bhi sirf tab khaali hoga jab us ki sab entries is
      // backup me shamil hon (doosre phone ki taaza entries mitein nahi).
      const mainRef = wcol.doc(curSyncId), dRef = wcol.doc(curSyncId + '_d');
      let stale = null, extraDelta = null;
      await wdb.runTransaction(async tx => {
        stale = null; extraDelta = null;
        const cur = await tx.get(mainRef);
        const ds = await tx.get(dRef);
        const cd = cur.exists ? cur.data() : null;
        const curRev = cd ? (cd.rev || cd.updatedAt || '') : '';
        if (baseRev && curRev && curRev !== baseRev) { stale = cd; return; }
        let clearDelta = true;
        if (ds.exists) {
          try {
            const p = JSON.parse(ds.data().d || '{}');
            // delta sirf tab khaali karo jab us ki har entry (isi ya naye version me) is backup me ho,
            // ya wo delete ho chuki ho
            const dead = snapData.deletedIds || {};
            const miss = (p.c || []).concat(p.s || []).some(x => (!dead[x.id] && !covered(pushedMap, 'P:' + x.id, x.m)) ||
              (x.txns || []).some(t => !dead[t.id] && !covered(pushedMap, t.id, t.m)) || (x.quotes || []).some(q => !dead[q.id] && !covered(pushedMap, q.id, q.m)));
            const missDel = Object.keys(p.del || {}).some(k => !pushedDelSet.has(k));
            if (miss || missDel) { clearDelta = false; extraDelta = ds.data(); }
          } catch (e) {}
        }
        for (let i = 0; i < parts.length; i++) tx.set(wcol.doc(curSyncId + '_c' + i), { part: parts[i] });
        tx.set(mainRef, doc);
        if (clearDelta) tx.set(dRef, { d: JSON.stringify({ v: 1, c: [], s: [], del: {} }), updatedAt: new Date().toISOString() });
      });
      if (stale) {
        // cloud par naya version hai — pehle use mila lo, phir dobara (zyada se zyada 3 dafa)
        staleTries++;
        const ok = await pull(stale);
        baseRev = stale.rev || stale.updatedAt || '';
        if (staleTries <= 3) { fullRunning = false; return push(); }
        if (!ok) throw new Error('stale base');
      }
      staleTries = 0; baseRev = rev;
      dirty = false; clearTimeout(retryT); fullFails = 0; fullDeferSince = 0;
      fullPushed = pushedMap; baseDel = pushedDelSet; lastDeltaJson = ''; // JO bheja wahi base (race-safe)
      try { localStorage.setItem(PSIG, pushedSig); localStorage.setItem(LFKEY, String(Date.now())); localStorage.setItem(MKEY, pushedMeta); } catch (e) {}
      fullRunning = false;
      if (extraDelta) pullDelta(extraDelta); // doosre phone ki delta entries bhi le lo
      // upload ke doran koi nayi entry aayi thi (jo bheji nahi gayi) -> delta me bhej do
      clearTimeout(deltaT); deltaT = setTimeout(pushDelta, 200); planFull();
    } catch (e) {
      // poora backup fail: entries delta me pehle hi mehfooz hain, is liye warning nahi —
      // bas thori der baad khud dobara (30s, 1m, 2m … 10m), har 8s par 7MB dobara nahi banate
      console.warn('push', e); dirty = true; fullRunning = false; fullFails++;
      clearTimeout(retryT); retryT = setTimeout(tryFull, Math.min(600000, 30000 * Math.pow(2, Math.min(fullFails, 6) - 1)));
    }
  }
  // Har change par: FORAN chhota delta. Poora backup sirf zaroorat par (planFull).
  function schedulePush() {
    if (!syncOn) return;
    dirty = true; setStatus('pending');
    clearTimeout(deltaT); deltaT = setTimeout(pushDelta, 150);
    planFull();
  }
  function lastFullAt() { try { return Number(localStorage.getItem(LFKEY)) || 0; } catch (e) { return 0; } }
  function planFull() {
    clearTimeout(fullT);
    if (!syncOn || fullRunning) return;
    const pl = buildDelta();
    let meta = false; try { meta = metaSig() !== (localStorage.getItem(MKEY) || ''); } catch (e) {}
    if (deltaEmpty(pl) && !meta) return;                    // cloud base bilkul barabar hai
    const n = deltaCount(pl);
    let wait;
    if (meta) wait = 15000;                                 // settings badli — jaldi
    else if (n >= FULL_AFTER_N || lastDeltaJson.length > DELTA_MAX_BYTES) wait = 30000; // delta bara ho gaya
    else wait = Math.max(90000, FULL_MAX_AGE - (Date.now() - lastFullAt()));          // warna ghante me aik dafa
    fullT = setTimeout(tryFull, wait);
  }
  function tryFull() {
    if (!syncOn || fullRunning) return;
    // jab tak customer LINKS update ho rahe hon, bara upload rok do (links pehle) — max 10 min
    let busy = false; try { busy = !!(busyFn && busyFn()); } catch (e) {}
    if (busy) {
      if (!fullDeferSince) fullDeferSince = Date.now();
      if (Date.now() - fullDeferSince < 600000) { clearTimeout(fullT); fullT = setTimeout(tryFull, 20000); return; }
    }
    fullDeferSince = 0;
    push();
  }
  // bar par tap / manual retry: delta foran dobara, poora backup apne waqt par
  function retry() { clearTimeout(deltaRetryT); deltaFails = 0; return pushDelta(true).then(planFull); }
  // Receiver: chhota delta aaya to foran mila do (mergeRemote union+tombstone safe hai)
  function pullDelta(dd, live) {
    if (!dd || !dd.d) return;
    let p; try { p = JSON.parse(dd.d); } catch (e) { return; }
    if (!p) return;
    const rd = { customers: p.c || [], suppliers: p.s || [], items: [], deletedIds: p.del || {}, updatedAt: 0 };
    let changed = false; try { changed = Store.mergeRemote(rd); } catch (e) { return; }
    if (changed && onRemote) onRemote(); // sirf UI update — receiver dobara push na kare (loop se bacho)
    // SELF-HEAL: meri koi unpushed entry/delete cloud ke delta me nahi (kisi ne overwrite kar
    // diya)? -> apna delta dobara mila do
    if (live && syncOn && !deltaBusy) {
      try {
        const mine = buildDelta(); const mp = idMapOf({ customers: p.c, suppliers: p.s }); const rdel = p.del || {};
        const miss = mine.c.concat(mine.s).some(x => x.txns.some(t => !covered(mp, t.id, t.m)) || x.quotes.some(q => !covered(mp, q.id, q.m))) ||
          Object.keys(mine.del).some(k => !(k in rdel));
        if (miss) { clearTimeout(deltaT); deltaT = setTimeout(() => pushDelta(true), 1500); }
      } catch (e) {}
    }
  }
  async function startSync(syncId) {
    curSyncId = String(syncId).trim();
    docRef = db.collection('khatas').doc(curSyncId);
    deltaRef = db.collection('khatas').doc(curSyncId + '_d');
    const snap = await docRef.get();
    if (snap.exists) {
      const d = snap.data();
      const hasData = d && (d.gz || d.payload || d.chunks); // doc me pehle se data hai?
      const adopted = await pull(d, true); // cloud ke ids ko base bana lo
      // Agar doc me data mojood hai lekin hum use padh nahi paye, to us par apna data
      // OVERWRITE mat karo (warna clean data zaya ho jaye). Sirf khaali doc par push.
      if (!adopted && !hasData) await push();
    } else { await push(); }
    // koi pending delta (jo abhi main doc me na aaya ho) foran mila lo
    try { const ds = await deltaRef.get(); if (ds.exists) pullDelta(ds.data()); } catch (e) {}
    if (fullPushed.size === 0) markAllPushed(); // fallback agar base set na hua
    unsub = docRef.onSnapshot(s => { if (s.exists) pull(s.data()); }, e => console.warn('sub', e));
    deltaUnsub = deltaRef.onSnapshot(s => { if (s.exists && !s.metadata.hasPendingWrites) pullDelta(s.data(), !s.metadata.fromCache); }, e => console.warn('dsub', e));
    // INBOX: n8n (ya koi automation) yahan seedhi plain-JSON entry daal sakta hai — app khud
    // usko sahi customer me daal deti hai. subcollection: khatas/{syncId}/inbox
    inboxRef = docRef.collection('inbox');
    inboxUnsub = inboxRef.onSnapshot(snap => {
      snap.docChanges().forEach(ch => {
        if (ch.type === 'removed') return;
        const d = ch.doc.data() || {};
        if (d.pending) return;              // pehle se flag — dobara process na karo
        if (inboxCb) { try { inboxCb(ch.doc.id, d); } catch (e) { console.warn('inbox', e); } }
      });
    }, e => console.warn('inboxsub', e));
    // CASH BOOK: rozana payment jama (cash / easypaisa) — Muzammil + Aamir dono live.
    // subcollection: khatas/{syncId}/cashbook. Har doc: {method,dir,amount,note,ts,by}
    cashUnsub = docRef.collection('cashbook').onSnapshot(snap => {
      cashData = snap.docs.map(d => Object.assign({ id: d.id }, d.data()));
      if (cashCb) { try { cashCb(cashData); } catch (e) { console.warn('cash', e); } }
    }, e => console.warn('cashsub', e));
    // OGHI GARRI (Atif): 3 subcollections — oghi_custs (naam+monthly), oghi_pays
    // (custId+month+amount), oghi_driver (month -> driver ko diya). Atif ke page +
    // Aamir ke app dono live. Har snapshot par combined callback.
    const fireOghi = () => { if (oghiCb) { try { oghiCb({ custs: oghiCustData, pays: oghiPayData, drivers: oghiDrvData }); } catch (e) { console.warn('oghi', e); } } };
    oghiCustUnsub = docRef.collection('oghi_custs').onSnapshot(snap => { oghiCustData = snap.docs.map(d => Object.assign({ id: d.id }, d.data())); fireOghi(); }, e => console.warn('oghicust', e));
    oghiPayUnsub = docRef.collection('oghi_pays').onSnapshot(snap => { oghiPayData = snap.docs.map(d => Object.assign({ id: d.id }, d.data())); fireOghi(); }, e => console.warn('oghipay', e));
    oghiDrvUnsub = docRef.collection('oghi_driver').onSnapshot(snap => { oghiDrvData = snap.docs.map(d => Object.assign({ id: d.id }, d.data())); fireOghi(); }, e => console.warn('oghidrv', e));
    syncOn = true;
    Store.onSave(schedulePush);
    pushIfNeeded(); // app khulte hi: koi local entry jo pichli dafa push na hui thi, ab bhej do
    if (!onlineHooked && typeof window !== 'undefined') {
      onlineHooked = true;
      window.addEventListener('online', () => { if (docRef) refresh().then(pushIfNeeded); });
      window.addEventListener('offline', () => setStatus('offline'));
      // App wapis khulte/foreground aate hi: FORAN taza data lo aur local unpushed changes bhej do
      // focus + visibilitychange dono aik saath aate hain — 4s me aik hi dafa
      let lastResume = 0;
      const onResume = () => {
        if (!docRef) return; if (typeof document !== 'undefined' && document.hidden) return;
        const now = Date.now(); if (now - lastResume < 4000) return; lastResume = now;
        refresh().then(pushIfNeeded);
      };
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
        // App band/background hote hi: abhi ka chhota delta FORAN bhej do (taake aakhri
        // entry band karne se pehle mehfooz ho jaye — bara snapshot ka intezaar na ho).
        if (document.hidden) { clearTimeout(deltaT); pushDelta(); } else onResume();
      });
      window.addEventListener('focus', onResume);
    }
  }
  // ---- INBOX (automation ki entries) helpers ----
  function onInbox(cb) { inboxCb = cb; }
  function inboxDone(id) {            // entry app me daal di gayi — box se hata do
    if (inboxRef) inboxRef.doc(id).delete().catch(e => console.warn('inbox del', e));
  }
  function inboxPending(id, reason) { // match nahi hua / masla — flag lagao (dobara na uthe)
    if (inboxRef) inboxRef.doc(id).set({ pending: true, reason: reason || 'review', at: new Date().toISOString() }, { merge: true }).catch(e => console.warn('inbox flag', e));
  }
  // cloud se seedha taza data khud maang lo (onSnapshot ka intezaar na karo)
  function refresh() {
    if (!docRef) return Promise.resolve(false);
    // App khulte/foreground par delta bhi foran le lo — warm-resume par listener kabhi
    // miss kar sakta hai; is se Aamir ki aakhri chhoti entry Abu ko turant mil jaye.
    if (deltaRef) { try { deltaRef.get().then(s => { if (s.exists) pullDelta(s.data()); }).catch(() => {}); } catch (e) {} }
    return docRef.get().then(s => (s.exists ? pull(s.data()) : false)).catch(() => false);
  }

  /* ---- live share links ---- */
  // SEEDHA (REST) likhna: aik hi HTTP request, na SDK ka stream na pehle padhna — sab se tez.
  // keepalive: app background me chali jaye (WhatsApp khul jaye) to bhi request poori ho.
  async function restSetShare(token, body) {
    const cfg = getActiveConfig();
    const u = firebase.auth().currentUser;
    if (!cfg || !cfg.projectId || !u) throw new Error('no-rest');
    const idt = await u.getIdToken();
    const D = 'projects/' + cfg.projectId + '/databases/(default)/documents';
    const fields = { data: { stringValue: body.data }, updatedAt: { stringValue: body.updatedAt } };
    if (body.ver != null) fields.ver = { integerValue: String(Math.round(body.ver)) };
    const payload = JSON.stringify({ writes: [{ update: { name: D + '/share/' + token, fields } }] });
    const go = async keep => {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000);
      try {
        const res = await fetch('https://firestore.googleapis.com/v1/' + D + ':commit', {
          method: 'POST', signal: ctl.signal, keepalive: keep,
          headers: { 'Authorization': 'Bearer ' + idt, 'Content-Type': 'application/json' }, body: payload });
        if (!res.ok) throw new Error('rest ' + res.status);
      } finally { clearTimeout(t); }
    };
    if (payload.length < 50000) { try { await go(true); return; } catch (e) { if (e && e.name === 'AbortError') throw e; } }
    await go(false);
  }
  const stripGen = str => String(str || '').replace(/"g":"[^"]*"/, '');
  // opts.fast = is phone par abhi tabdeeli hui (ye data taaza hai) -> bina padhe seedha likho.
  // warna VERSION GUARD: link par naya version ho to purane se overwrite na karo.
  async function publishShare(token, data, ver, opts) {
    if (!ready || !token) return false;
    const sdb = shareDb || db; if (!sdb) return false;   // shareDb: persistence-off -> seedha server
    // JSON string me store karo — Firestore nested arrays (txn payload) ko allow nahi karta.
    const body = { data: JSON.stringify(data), updatedAt: new Date().toISOString() };
    if (ver != null) body.ver = ver;
    try {
      if (opts && opts.fast) {
        try { await restSetShare(token, body); return true; }
        catch (e) { console.warn('rest share', e); }
        await sdb.collection('share').doc(token).set(body); return true;
      }
      if (ver == null) { await sdb.collection('share').doc(token).set(body); return true; }
      const ref = sdb.collection('share').doc(token);
      await sdb.runTransaction(async tx => {
        const cur = await tx.get(ref);
        if (cur.exists) {
          const cd = cur.data(); const cv = Number(cd.ver || 0);
          if (cv > ver) return;                                        // link pehle se naya hai — chhor do
          if (cv === ver && stripGen(cd.data) === stripGen(body.data)) return; // bilkul yehi data pehle se hai
        }
        tx.set(ref, body);
      });
      return true;
    } catch (e) { console.warn('publishShare', e); return false; }
  }
  async function fetchShare(token) {
    const sdb = shareDb || db; if (!sdb || !token) return null;
    try { const s = await sdb.collection('share').doc(token).get(); return s.exists ? s.data() : null; }
    catch (e) { console.warn('fetchShare', e); return null; }
  }

  /* ---- Cash Book (rozana jama: cash / easypaisa) ---- */
  function onCash(cb) { cashCb = cb; if (cashData.length) { try { cb(cashData); } catch (e) {} } }
  function getCash() { return cashData.slice(); }
  function addCash(e) {
    const c = shareDb || db; if (!c || !curSyncId) return Promise.reject(new Error('sync off'));
    return c.collection('khatas').doc(curSyncId).collection('cashbook').add({
      method: (e.method === 'easypaisa') ? 'easypaisa' : 'cash',
      dir: (e.dir === 'out') ? 'out' : 'in',
      amount: Math.round(Number(e.amount) * 100) / 100,
      customerName: (e.customerName || '').toString(), // kis customer ki payment (optional)
      noLedger: !!e.noLedger, // true = sirf Cash Book (customer ke hisab kitab me na daalein)
      note: (e.note || '').toString(), ts: new Date().toISOString(), by: (e.by || '').toString()
    });
  }
  function deleteCash(id) {
    const c = shareDb || db; if (!c || !curSyncId || !id) return Promise.reject(new Error('bad'));
    return c.collection('khatas').doc(curSyncId).collection('cashbook').doc(id).delete();
  }

  /* ---- Oghi Garri (Atif): driver payment hisab ---- */
  function onOghi(cb) { oghiCb = cb; if (oghiCustData.length || oghiPayData.length || oghiDrvData.length) { try { cb({ custs: oghiCustData, pays: oghiPayData, drivers: oghiDrvData }); } catch (e) {} } }
  function getOghi() { return { custs: oghiCustData.slice(), pays: oghiPayData.slice(), drivers: oghiDrvData.slice() }; }
  function _oc(name) { const c = shareDb || db; if (!c || !curSyncId) return null; return c.collection('khatas').doc(curSyncId).collection(name); }
  function oghiAddCust(name, amount, by) {
    const c = _oc('oghi_custs'); if (!c) return Promise.reject(new Error('sync off'));
    return c.add({ name: (name || '').toString(), amount: Math.round(Number(amount) * 100) / 100, ts: new Date().toISOString(), by: (by || 'Aamir').toString() });
  }
  function oghiUpdateCust(id, name, amount, by) {
    const c = _oc('oghi_custs'); if (!c || !id) return Promise.reject(new Error('bad'));
    return c.doc(id).set({ name: (name || '').toString(), amount: Math.round(Number(amount) * 100) / 100, by: (by || 'Aamir').toString() }, { merge: true });
  }
  function oghiDeleteCust(id) {
    const c = _oc('oghi_custs'); if (!c || !id) return Promise.reject(new Error('bad'));
    return c.doc(id).delete();
  }
  function oghiSetPay(custId, month, amount, by) {
    const c = _oc('oghi_pays'); if (!c || !custId || !month) return Promise.reject(new Error('bad'));
    return c.doc(custId + '__' + month).set({ custId, month, amount: Math.round(Number(amount) * 100) / 100, ts: new Date().toISOString(), by: (by || 'Aamir').toString() });
  }
  function oghiDeletePay(custId, month) {
    const c = _oc('oghi_pays'); if (!c || !custId || !month) return Promise.reject(new Error('bad'));
    return c.doc(custId + '__' + month).delete();
  }
  function oghiSetDriver(month, amount, by) {
    const c = _oc('oghi_driver'); if (!c || !month) return Promise.reject(new Error('bad'));
    return c.doc(month).set({ month, amount: Math.round(Number(amount) * 100) / 100, ts: new Date().toISOString(), by: (by || 'Aamir').toString() });
  }

  /* ---- one-time clean import (final Udhaar data) ----
     Sirf naye code (v19+) me chalta hai, isliye purana app is race me nahi aata.
     Incoming snapshots ko rok kar clean data local par likho, marker set karo,
     phir cloud par push karo taake doosra device (bhi v19) fullReset uthaye. */
  async function importFromGz(b64, marker) {
    let json = await gunzipB64(b64);
    const rd = JSON.parse(json);
    if (!rd || !Array.isArray(rd.customers)) throw new Error('bad import data');
    if (unsub) { try { unsub(); } catch (e) {} unsub = null; }
    try { await Store.forceSnapshot('pre-import'); } catch (e) {}
    applyReset(rd);
    setResetMarker(String(marker));
    if (docRef) {
      await push(); // gz + fullReset=marker
      unsub = docRef.onSnapshot(s => { if (s.exists) pull(s.data()); }, e => console.warn('sub', e));
    }
    if (onRemote) onRemote();
    return { customers: rd.customers.length, txns: rd.customers.reduce((n, c) => n + (c.txns || []).length, 0) };
  }

  async function testConnect(configStr, syncId) {
    try {
      const cfg = configStr ? JSON.parse(configStr) : getActiveConfig();
      if (!cfg) return { ok: false, error: 'Config nahi mila' };
      await loadSDK();
      firebase.apps.length ? firebase.app() : firebase.initializeApp(cfg);
      await firebase.auth().signInAnonymously();
      await firebase.firestore().collection('khatas').doc(String(syncId || 'test').trim()).get();
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message || String(e) }; }
  }

  // "Dono phone barabar karo" — IS phone ka poora hisaab authoritative bana kar bhej do.
  // Doosra phone (jaise Abu ka) fullReset marker dekh kar apna ledger ISI se badal lega,
  // is liye har farq (edit/duplicate/purani entry) foran khatam ho jata hai.
  async function forceResetAll() {
    if (!docRef || !syncOn) return { ok: false, error: 'Pehle Cloud Sync ON karein' };
    try {
      setResetMarker('force-' + Date.now()); // naya DURABLE marker; apne aap ko dobara reset na karo
      await push(); // poora data + fullReset marker — doosra phone isko apna lega
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message || String(e) }; }
  }

  return { init, isReady: () => ready, isSyncOn: () => syncOn, publishShare, fetchShare, testConnect, importFromGz, forceResetAll,
    getStatus: () => ({ state: status, dirty }), onStatus: cb => { onStatusCb = cb; }, retry, refresh,
    setBusy: fn => { busyFn = fn; },
    onInbox, inboxDone, inboxPending, onCash, getCash, addCash, deleteCash,
    onOghi, getOghi, oghiAddCust, oghiUpdateCust, oghiDeleteCust, oghiSetPay, oghiDeletePay, oghiSetDriver };
})();
