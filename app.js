// ---- THEME ----
function getSystemTheme() {
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}
function applyTheme(resolved) {
  document.documentElement.setAttribute('data-theme', resolved);
  document.querySelector('meta[name="theme-color"]').content = resolved === 'light' ? '#0b3b3e' : '#08272a';
}
function setTheme(mode) {
  localStorage.setItem('theme', mode);
  applyTheme(mode === 'auto' ? getSystemTheme() : mode);
  updateThemeToggle(mode);
}
function updateThemeToggle(mode) {
  const btns = document.querySelectorAll('#themeToggle button');
  const modes = ['light', 'auto', 'dark'];
  btns.forEach((b, i) => {
    const on = modes[i] === mode;
    b.setAttribute('aria-pressed', on);
  });
}
function initTheme() {
  const saved = localStorage.getItem('theme') || 'auto';
  applyTheme(saved === 'auto' ? getSystemTheme() : saved);
  updateThemeToggle(saved);
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if ((localStorage.getItem('theme') || 'auto') === 'auto') applyTheme(getSystemTheme());
  });
}
initTheme();

// ---- CONSTANTS ----
const CATEGORIES = ['Audio','Laptop','Wearable','Tablet','Desktop','Smartphone','Drone','Fotografia','Gaming','Altro']; // each has an icon: #i-<name>
const THRESHOLDS = [1, 0.50, 0.25];
const GOAL = 0.25; // €/day: a product at or below this is paid off

// ---- STATE ----
let items = [];
let editingId = null;
let view = 'active';   // 'active' | 'retired'
let openId = null;     // product whose details are open
let searchText = '';
let filterCategory = localStorage.getItem('filterCategory') || 'all';
const SORTS = ['cpd_asc', 'cpd_desc', 'price_desc', 'days_desc', 'progress_desc'];
let sortBy = SORTS.includes(localStorage.getItem('sortBy')) ? localStorage.getItem('sortBy') : 'cpd_asc';
let confirmResolve = null;
let dataLastModified = null;
let deleted = Object.create(null); // id -> deletion time, see normalizeDeleted
let pushTimer = null, pushPending = false;

// ---- UTILS ----
function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : 'xxxx-xxxx-xxxx'.replace(/x/g,()=>(Math.random()*16|0).toString(16));
}
function daysBetween(a, b) {
  return Math.max(1, Math.round((new Date(b) - new Date(a)) / 86400000));
}
function today() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}
function fmtDate(iso) { if (!iso) return '?'; const [y,m,d] = iso.split('-'); return `${d}-${m}-${y}`; }
// "7 gen 2030"; the prefix becomes "l'" before 1, 8 and 11
function fmtDay(iso, prefix = '') {
  const d = new Date(iso + 'T00:00:00Z');
  if (!iso || isNaN(d)) return '?';
  if (prefix && [1, 8, 11].includes(d.getUTCDate())) prefix = "l'";
  return prefix + d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
function daysUntil(iso) { return Math.max(0, Math.round((new Date(iso) - new Date(today())) / 86400000)); }
function fmt(n, d=2) {
  return n.toLocaleString('it-IT', {useGrouping:'always', minimumFractionDigits:d, maximumFractionDigits:d});
}
function fmtEur(n) {
  return '€\u00A0' + fmt(n);
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function getCPD(item) {
  const end = item.retired && item.retiredDate ? item.retiredDate : today();
  const days = daysBetween(item.date, end);
  return item.price / days;
}
function getDays(item) {
  const end = item.retired && item.retiredDate ? item.retiredDate : today();
  return daysBetween(item.date, end);
}
function getThresholdReached(item, threshold) {
  const daysNeeded = item.price / threshold;
  const daysUsed = getDays(item);
  return daysUsed >= daysNeeded;
}
function getProgressPct(item) {
  const daysNeeded = item.price / GOAL;
  const daysUsed = getDays(item);
  return Math.min(100, (daysUsed / daysNeeded) * 100);
}
// 0 = paid off ... 3 = above 1 €/day; app.css maps it to a colour
function getLevel(cpd) {
  if (cpd <= GOAL) return 0;
  if (cpd <= 0.50) return 1;
  if (cpd <= 1.00) return 2;
  return 3;
}
function getMilestoneDate(item, threshold) {
  const daysNeeded = Math.ceil(item.price / threshold);
  const t = new Date(item.date).getTime() + daysNeeded * 86400000;
  if (!isFinite(t) || Math.abs(t) > 8.64e15) return null;
  return new Date(t).toISOString().slice(0, 10);
}
// ---- PERSISTENCE ----
function nowIso() { return new Date().toISOString(); }
function touchData() { dataLastModified = nowIso(); }
const MAX_PRICE = 1e7;
const ID_RE = /^[\w-]{1,64}$/;
// A parseable timestamp, normalised and clamped (see clampTimestamp), or ''
function validIso(s) { return typeof s === 'string' && s.length <= 40 ? (clampTimestamp(s) || '') : ''; }
function normalizeItems(arr) {
  if (!Array.isArray(arr)) return [];
  const todayMs = Date.parse(today());
  const seenIds = new Set();
  return arr.map(i => {
    i = i || {};
    const price = Number(i.price);
    const dateOk = typeof i.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(i.date) && !isNaN(Date.parse(i.date));
    const rdOk = typeof i.retiredDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(i.retiredDate) && !isNaN(Date.parse(i.retiredDate));
    const retired = !!i.retired;
    // A retired item must keep a retiredDate, or its cost/day starts ageing again
    // with today(). Allow one day ahead (retired in a timezone east of this one),
    // clamp anything else into [date, today] instead of dropping it.
    let retiredDate = null;
    if (retired && dateOk) {
      retiredDate = rdOk ? i.retiredDate : today();
      if (Date.parse(retiredDate) > todayMs + 86400000) retiredDate = today();
      if (retiredDate < i.date) retiredDate = i.date;
    }
    let id = (typeof i.id === 'string' && ID_RE.test(i.id)) ? i.id : uuid();
    if (seenIds.has(id)) id = uuid();
    seenIds.add(id);
    return {
      id,
      product: i.product != null ? String(i.product) : '',
      date: dateOk ? i.date : null,
      price: (isFinite(price) && price > 0 && price <= MAX_PRICE) ? price : null,
      category: CATEGORIES.includes(i.category) ? i.category : 'Altro',
      retired,
      retiredDate,
      notes: i.notes != null ? String(i.notes) : '',
      // Last edit of this item: lets two devices' changes be merged item by item
      updatedAt: validIso(i.updatedAt)
    };
  }).filter(i => i.date && i.price != null);
}
// Deleted items ("tombstones", id -> deletion time) so a merge does not bring
// them back from another device. Kept for a year.
const DELETED_TTL = 365 * 86400000;
function normalizeDeleted(obj) {
  const out = Object.create(null);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  const cutoff = Date.now() - DELETED_TTL;
  for (const [id, t] of Object.entries(obj)) {
    const iso = ID_RE.test(id) ? validIso(t) : '';
    if (iso && Date.parse(iso) > cutoff) out[id] = iso;
  }
  return out;
}
function localPayload() { return { items, deleted, lastModified: dataLastModified }; }
function save() {
  if (!dataLastModified) dataLastModified = nowIso();
  try {
    localStorage.setItem('diluizione_data', JSON.stringify(localPayload()));
    return true;
  } catch(e) {
    notify('Salvataggio non riuscito: spazio di archiviazione esaurito o non disponibile.', 'error');
    return false;
  }
}
function load() {
  const raw = localStorage.getItem('diluizione_data');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const arr = parsed.items || parsed;
      items = normalizeItems(arr);
      deleted = normalizeDeleted(parsed.deleted);
      backupIfDropped(raw, arr, items, 'locali');
      dataLastModified = parsed.lastModified || nowIso();
      return true;
    } catch(e) {
      // Keep the unreadable data instead of silently overwriting it with defaults
      saveBackup(raw, 'illeggibile');
      notify('Dati locali illeggibili: una copia è stata salvata, recuperala con "Scarica ultimo backup".', 'error', 8000);
    }
  }
  return false;
}
function getLastModified() { return dataLastModified; }

// ---- LOCAL BACKUPS ----
// Up to MAX_BACKUPS copies, taken before anything replaces the local data
const BACKUP_PREFIX = 'diluizione_backup_';
const LEGACY_BACKUP = 'diluizione_data_backup';
const MAX_BACKUPS = 5;
function backupKeys() {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(BACKUP_PREFIX)) keys.push(k);
  }
  return keys.sort(); // ISO timestamps: oldest first
}
function saveBackup(raw, reason) {
  const content = typeof raw === 'string' ? raw : JSON.stringify(raw);
  try {
    const keys = backupKeys();
    // Same content as the newest backup: nothing new to keep
    if (!keys.length || localStorage.getItem(keys[keys.length - 1]) !== content) {
      localStorage.setItem(BACKUP_PREFIX + nowIso() + '_' + reason, content);
      backupKeys().slice(0, -MAX_BACKUPS).forEach(k => localStorage.removeItem(k));
    }
  } catch(_) { /* storage full: the notice still tells the user */ }
  updateBackupUI();
}
function latestBackup() {
  const keys = backupKeys();
  const key = keys.length ? keys[keys.length - 1] : (localStorage.getItem(LEGACY_BACKUP) != null ? LEGACY_BACKUP : null);
  return key ? { key, content: localStorage.getItem(key) } : null;
}
function updateBackupUI() {
  const btn = document.getElementById('backupBtn');
  if (btn) btn.hidden = !latestBackup();
}
function exportBackup() {
  const b = latestBackup();
  if (!b) { notify('Nessun backup disponibile', 'info'); return; }
  const stamp = b.key === LEGACY_BACKUP ? today() : b.key.slice(BACKUP_PREFIX.length, BACKUP_PREFIX.length + 10);
  const blob = new Blob([b.content], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'diluizione_backup_' + stamp + '.json';
  a.click();
  URL.revokeObjectURL(a.href);
  notify('Backup scaricato: puoi ripristinarlo con "Importa JSON".', 'success', 5000);
}
// Invalid records are filtered out by normalizeItems and would vanish for good
// at the next save/push: keep the original payload and tell the user
function backupIfDropped(raw, arr, kept, source) {
  const dropped = Array.isArray(arr) ? arr.length - kept.length : 0;
  if (dropped <= 0) return;
  saveBackup(raw, 'scartati');
  notify(dropped + (dropped === 1 ? ' record non valido scartato' : ' record non validi scartati') + ' dai dati ' + source + ': originale salvato, recuperalo con "Scarica ultimo backup".', 'error', 8000);
}
// A fresh, untouched dataset starts at the epoch so it never beats real data in a sync
const SEED_TIMESTAMP = new Date(0).toISOString();

// ---- SYNC ----
// Data lives in one file of a secret Gist. A sync reads the Gist first and then:
// - only the remote changed since the last sync  -> take the remote data
// - only the local data changed                   -> write it to the Gist
// - both changed                                  -> merge item by item, then write
// "sync_base" is the remote lastModified seen at the last successful sync.
const GIST_FILE = 'diluizione_data.json';
// Validate a remote payload: never let a malformed Gist wipe local data
function parseRemoteItems(parsed) {
  const arr = Array.isArray(parsed) ? parsed : parsed && parsed.items;
  if (!Array.isArray(arr)) throw new Error('Dati remoti non validi');
  const normalized = normalizeItems(arr);
  if (arr.length && !normalized.length) throw new Error('Nessun record valido nei dati remoti');
  backupIfDropped(parsed, arr, normalized, 'remoti');
  return normalized;
}
// All GitHub calls go through here: a timeout (a captive portal must not hang
// the sync forever) and clear messages for a bad token or a rate limit
async function ghFetch(url, cfg, opts = {}) {
  const headers = { 'Authorization': 'token ' + cfg.token, 'Accept': 'application/vnd.github+json' };
  if (opts.body) headers['Content-Type'] = 'application/json';
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined;
  let res;
  try {
    res = await fetch(url, { ...opts, headers, signal });
  } catch(_) {
    const err = new Error('Rete non disponibile');
    err.network = true;
    throw err;
  }
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
    const err = new Error('Limite di richieste GitHub raggiunto: riprova tra qualche minuto');
    err.rate = true;
    throw err;
  }
  if (res.status === 401 || res.status === 403) {
    const err = new Error('Token GitHub non valido, scaduto o senza permesso sui Gist: riconfigura la sincronizzazione');
    err.auth = true;
    throw err;
  }
  return res;
}
// Every failure gets a message, except a missing connection: the red badge is
// enough and the change is retried when the browser is back online
function reportSyncError(e, what) {
  if (e && e.network) { pushPending = true; return; }
  notify(what + ': ' + (e && e.message ? e.message : 'errore sconosciuto'), 'error', 8000);
}
// Timestamps from the future (bad clock or tampering) must not win every sync
function clampTimestamp(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return null;
  return new Date(Math.min(t, Date.now() + 600000)).toISOString();
}
const tsNum = iso => { const t = Date.parse(iso); return isNaN(t) ? -Infinity : t; };
function getSyncConfig() {
  const token = localStorage.getItem('sync_token');
  const gistId = localStorage.getItem('sync_gist_id');
  return token && gistId ? { token, gistId } : null;
}
const gistUrl = cfg => 'https://api.github.com/gists/' + encodeURIComponent(cfg.gistId);

// ---- ENCRYPTION (optional) ----
// A secret Gist can be read by anyone who has its link. With a passphrase the
// file holds only AES-GCM ciphertext; the key is derived with PBKDF2-SHA256.
const KDF_ITER = 600000;
const ENC_NAME = 'AES-GCM-PBKDF2-SHA256';
function getPassphrase() { return localStorage.getItem('sync_passphrase') || ''; }
function setPassphraseValue(pass) {
  if (pass) localStorage.setItem('sync_passphrase', pass); else localStorage.removeItem('sync_passphrase');
}
const b64 = {
  enc: bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); },
  dec: str => Uint8Array.from(atob(str), c => c.charCodeAt(0))
};
let keyCache = null; // { pass, salt, iter, key }: deriving a key is slow on purpose
async function getKey(pass, salt, iter) {
  if (keyCache && keyCache.pass === pass && keyCache.salt === salt && keyCache.iter === iter) return keyCache.key;
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64.dec(salt), iterations: iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  keyCache = { pass, salt, iter, key };
  return key;
}
async function encryptPayload(obj, pass) {
  const reuse = keyCache && keyCache.pass === pass && keyCache.iter === KDF_ITER;
  const salt = reuse ? keyCache.salt : b64.enc(crypto.getRandomValues(new Uint8Array(16)));
  const key = await getKey(pass, salt, KDF_ITER);
  const iv = crypto.getRandomValues(new Uint8Array(12)); // never reused: new for every write
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
  return { enc: ENC_NAME, v: 1, iter: KDF_ITER, salt, iv: b64.enc(iv), data: b64.enc(data) };
}
async function decryptPayload(o, pass) {
  if (!pass) {
    const err = new Error('i dati del Gist sono cifrati: inserisci la passphrase nelle impostazioni sync');
    err.needPass = true;
    throw err;
  }
  if (o.enc !== ENC_NAME || o.v !== 1 || !Number.isInteger(o.iter) || o.iter < 100000 || o.iter > 5000000 ||
      typeof o.salt !== 'string' || typeof o.iv !== 'string' || typeof o.data !== 'string') {
    throw new Error('Formato cifrato dei dati remoti non valido');
  }
  let plain;
  try {
    const key = await getKey(pass, o.salt, o.iter);
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(o.iv) }, key, b64.dec(o.data));
  } catch(_) {
    const err = new Error('passphrase errata: impossibile decifrare i dati del Gist');
    err.badPass = true;
    throw err;
  }
  return JSON.parse(new TextDecoder().decode(plain));
}

// ---- GIST I/O ----
async function readRemote(cfg) {
  const res = await ghFetch(gistUrl(cfg), cfg);
  if (res.status === 404) throw new Error('Gist non trovato: controlla il Gist ID e i permessi del token');
  if (!res.ok) throw new Error('GitHub ha risposto con errore ' + res.status);
  const data = await res.json();
  const owner = data && data.owner && data.owner.login;
  const file = data && data.files && data.files[GIST_FILE];
  if (!file) return { exists: false, owner };
  if (file.truncated) throw new Error('Dati remoti troppo grandi per essere letti');
  let parsed;
  try { parsed = JSON.parse(file.content); } catch(_) { throw new Error('Dati remoti illeggibili (JSON non valido)'); }
  const encrypted = !!(parsed && parsed.enc);
  if (encrypted) parsed = await decryptPayload(parsed, getPassphrase());
  return {
    exists: true, encrypted, owner,
    items: parseRemoteItems(parsed),
    deleted: normalizeDeleted(parsed && parsed.deleted),
    lastModified: clampTimestamp(parsed && parsed.lastModified)
  };
}
async function encodePayload() {
  const pass = getPassphrase();
  return JSON.stringify(pass ? await encryptPayload(localPayload(), pass) : localPayload());
}
async function writeRemote(cfg) {
  setSyncStatus('busy', 'Push…');
  const content = await encodePayload();
  const res = await ghFetch(gistUrl(cfg), cfg, { method: 'PATCH', body: JSON.stringify({ files: { [GIST_FILE]: { content } } }) });
  if (!res.ok) throw new Error(res.status === 404 ? 'Gist non trovato o token senza permesso di scrittura' : 'Push fallito (errore ' + res.status + ')');
  markSynced(dataLastModified);
}
function markSynced(base) {
  if (base) localStorage.setItem('sync_base', base);
  pushPending = false;
  localStorage.setItem('sync_last', nowIso());
  updateSyncUI();
}
// Replace the local data with the remote one (a backup is kept first).
// Returns false if the user chose to keep the local data instead.
async function adoptRemote(remote, { guardEmpty = true } = {}) {
  if (guardEmpty && !remote.items.length && items.length && !items.every(i => remote.deleted[i.id])) {
    const ok = await showConfirm('Il Gist non contiene prodotti, mentre qui ne hai ' + items.length + '. Svuotare anche questo dispositivo?', { ok: 'Svuota', cancel: 'Mantieni i miei e caricali', danger: true });
    if (!ok) { touchData(); save(); return false; }
  }
  if (items.length) saveBackup(localPayload(), 'prima-del-sync');
  items = remote.items;
  deleted = remote.deleted;
  dataLastModified = remote.lastModified || nowIso();
  save();
  render();
  return true;
}
// Item-level merge: the most recent edit of each item wins, a deletion wins
// over older edits of the same item
function mergeData(localItems, localDel, remoteItems, remoteDel) {
  const del = Object.create(null);
  for (const src of [remoteDel, localDel]) for (const id in src) if (!del[id] || src[id] > del[id]) del[id] = src[id];
  const ts = i => i.updatedAt || SEED_TIMESTAMP;
  const byId = new Map();
  for (const i of remoteItems) byId.set(i.id, i);
  for (const i of localItems) { const r = byId.get(i.id); if (!r || ts(i) >= ts(r)) byId.set(i.id, i); }
  const merged = [...byId.values()].filter(i => !(del[i.id] && del[i.id] >= ts(i)));
  for (const i of merged) delete del[i.id];
  return { items: merged, deleted: del };
}

// One GitHub operation at a time: a push never races a pull
let syncChain = Promise.resolve(), syncRunning = 0;
function queueSync(fn) {
  const run = async () => { syncRunning++; try { return await fn(); } finally { syncRunning--; } };
  const p = syncChain.then(run, run);
  syncChain = p.catch(() => {});
  return p;
}
async function syncCore(cfg) {
  setSyncStatus('busy', 'Sync…');
  const remote = await readRemote(cfg);
  if (!remote.exists) {
    // Gist without our file (new or emptied by hand): upload the local data
    if (dataLastModified !== SEED_TIMESTAMP) await writeRemote(cfg); else markSynced(null);
    return;
  }
  // Read after the request: an edit made while it was in flight counts as local change
  const base = localStorage.getItem('sync_base');
  let mustWrite = !!getPassphrase() && !remote.encrypted; // encryption just turned on
  if (dataLastModified === SEED_TIMESTAMP) {
    await adoptRemote(remote, { guardEmpty: false });
  } else if (!base) {
    // First sync on this device/version: the newer side wins as a whole
    const r = tsNum(remote.lastModified), l = tsNum(dataLastModified);
    if (r > l) { if (!(await adoptRemote(remote))) mustWrite = true; }
    else if (l > r) mustWrite = true;
  } else {
    const remoteChanged = remote.lastModified !== base;
    const localChanged = dataLastModified !== base;
    if (remoteChanged && localChanged) {
      const m = mergeData(items, deleted, remote.items, remote.deleted);
      saveBackup(localPayload(), 'prima-del-merge');
      items = m.items;
      deleted = m.deleted;
      touchData();
      save();
      render();
      mustWrite = true;
    } else if (remoteChanged) {
      if (!(await adoptRemote(remote))) mustWrite = true;
    } else if (localChanged) {
      mustWrite = true;
    }
  }
  if (mustWrite) await writeRemote(cfg); else markSynced(remote.lastModified);
}
function doSync() {
  return queueSync(async () => {
    const cfg = getSyncConfig();
    if (!cfg) return;
    try { await syncCore(cfg); }
    catch(e) { setSyncStatus('error', 'Errore sync'); reportSyncError(e, 'Sync non riuscito'); }
  });
}

async function configureSync() {
  const token = document.getElementById('inputToken').value.trim();
  const gistId = document.getElementById('inputGistId').value.trim();
  const pass = document.getElementById('inputPassphrase').value;
  if (!token) { notify('Inserisci il token PAT', 'error'); return; }
  if (gistId && !/^[a-f0-9]{1,64}$/i.test(gistId)) { notify('Gist ID non valido (sono ammessi solo caratteri esadecimali)', 'error'); return; }
  if (pass && pass.length < 8) { notify('La passphrase deve avere almeno 8 caratteri', 'error'); return; }
  setSyncStatus('busy', 'Configurazione…');
  const cfg = { token, gistId };
  const prevPass = getPassphrase();
  let stored = false;
  try {
    setPassphraseValue(pass); // needed to read (or write) an encrypted Gist
    let remote = null;
    if (gistId) {
      remote = await readRemote(cfg);
      // A Gist of another account can be read but never written: refuse it now
      const me = await ghFetch('https://api.github.com/user', cfg).then(r => r.ok ? r.json() : null).catch(() => null);
      if (me && me.login && remote.owner && me.login !== remote.owner) throw new Error('il Gist appartiene a un altro account GitHub');
    } else {
      const content = await encodePayload();
      const res = await ghFetch('https://api.github.com/gists', cfg, {
        method: 'POST',
        body: JSON.stringify({ description: 'Diluizione Spese Tech - Data', public: false, files: { [GIST_FILE]: { content } } })
      });
      if (!res.ok) throw new Error('impossibile creare il Gist (errore ' + res.status + '): il token ha il permesso sui Gist?');
      const data = await res.json();
      if (!data || typeof data.id !== 'string' || !/^[a-f0-9]{1,64}$/i.test(data.id)) throw new Error('risposta di GitHub non valida');
      cfg.gistId = data.id;
    }
    localStorage.setItem('sync_token', token);
    localStorage.setItem('sync_gist_id', cfg.gistId);
    localStorage.removeItem('sync_base');
    stored = true;
    document.getElementById('inputToken').value = '';
    document.getElementById('inputPassphrase').value = '';
    document.getElementById('inputGistId').value = cfg.gistId;
    if (!gistId) { markSynced(dataLastModified); return; }
    updateSyncUI();
    await queueSync(async () => {
      if (!remote.exists) {
        if (dataLastModified !== SEED_TIMESTAMP) await writeRemote(cfg); else markSynced(null);
      } else if (dataLastModified === SEED_TIMESTAMP ||
          await showConfirm('Gist collegato. Quali dati vuoi tenere? Gli altri verranno sostituiti.', { ok: 'Quelli del Gist', cancel: 'Quelli di questo dispositivo' })) {
        // Fresh, untouched data here: the Gist always wins, never ask to overwrite it
        await adoptRemote(remote, { guardEmpty: false });
        markSynced(remote.lastModified);
      } else {
        // Honour the choice now instead of leaving it to timestamps at the next sync
        touchData();
        save();
        await writeRemote(cfg);
      }
    });
  } catch(e) {
    if (!stored) setPassphraseValue(prevPass);
    setSyncStatus('error', 'Errore');
    notify('Errore configurazione: ' + e.message, 'error', 8000);
  }
}

// Explicit push: overwrite the Gist with the local data. The Gist is read first,
// so an encrypted Gist is never replaced by plaintext without its passphrase.
function pushToGist() {
  return queueSync(async () => {
    const cfg = getSyncConfig();
    if (!cfg) return;
    try {
      await readRemote(cfg);
      await writeRemote(cfg);
    } catch(e) {
      setSyncStatus('error', 'Errore push');
      reportSyncError(e, 'Push non riuscito');
    }
  });
}

async function confirmPull() {
  const ok = await showConfirm('Scaricare i dati dal Gist? I dati locali non sincronizzati verranno sostituiti (ne resta una copia: "Scarica ultimo backup").', { ok: 'Scarica' });
  if (ok) return pullFromGist();
}

function pullFromGist() {
  return queueSync(async () => {
    const cfg = getSyncConfig();
    if (!cfg) return;
    setSyncStatus('busy', 'Pull…');
    try {
      const remote = await readRemote(cfg);
      if (!remote.exists) throw new Error('il Gist non contiene ancora dati');
      await adoptRemote(remote, { guardEmpty: false });
      markSynced(remote.lastModified);
    } catch(e) {
      setSyncStatus('error', 'Errore pull');
      reportSyncError(e, 'Pull dal Gist non riuscito');
    }
  });
}

// Turn encryption on, or unlock an encrypted Gist on a new device
function setPassphrase() {
  const input = document.getElementById('inputNewPassphrase');
  const pass = input.value;
  if (pass.length < 8) { notify('La passphrase deve avere almeno 8 caratteri', 'error'); input.focus(); return; }
  return queueSync(async () => {
    const cfg = getSyncConfig();
    if (!cfg) return;
    setPassphraseValue(pass);
    try {
      await syncCore(cfg); // decrypts an encrypted Gist, or rewrites a plaintext one encrypted
      input.value = '';
      updateSyncUI();
      notify('Cifratura attiva: sul Gist ora ci sono solo dati cifrati. Le versioni precedenti restano nella cronologia del Gist: per eliminarle crea un nuovo Gist.', 'success', 10000);
    } catch(e) {
      if (e.badPass || e.needPass) setPassphraseValue('');
      updateSyncUI();
      setSyncStatus('error', 'Errore');
      reportSyncError(e, 'Cifratura non attivata');
    }
  });
}

async function removePassphrase() {
  const ok = await showConfirm('Disattivare la cifratura? I dati sul Gist torneranno leggibili da chiunque abbia il link.', { ok: 'Disattiva', danger: true });
  if (!ok) return;
  return queueSync(async () => {
    const cfg = getSyncConfig();
    if (!cfg) return;
    try {
      await syncCore(cfg); // bring in remote changes while they can still be decrypted
      setPassphraseValue('');
      await writeRemote(cfg);
      notify('Cifratura disattivata', 'info');
    } catch(e) {
      setSyncStatus('error', 'Errore');
      reportSyncError(e, 'Cifratura non disattivata');
    }
    updateSyncUI();
  });
}

async function disconnectSync() {
  const ok = await showConfirm('Disconnettere questo dispositivo? I prodotti restano qui e sul Gist; token e passphrase vengono dimenticati, quindi assicurati di averli.', { ok: 'Disconnetti', danger: true });
  if (!ok) return;
  ['sync_token', 'sync_gist_id', 'sync_last', 'sync_base', 'sync_passphrase'].forEach(k => localStorage.removeItem(k));
  keyCache = null;
  updateSyncUI();
}

function setSyncStatus(state, text) { // ok | busy | pending | error
  const badge = document.getElementById('syncBadge');
  badge.textContent = text;
  badge.dataset.state = state;
  badge.hidden = false;
}
function updateSyncUI() {
  const cfg = getSyncConfig();
  const configForm = document.getElementById('syncConfigForm');
  const statusPanel = document.getElementById('syncStatusPanel');
  if (cfg) {
    configForm.hidden = true;
    statusPanel.hidden = false;
    document.getElementById('syncStatusText').textContent = 'Connesso a GitHub';
    document.getElementById('syncGistLink').innerHTML = '<a href="https://gist.github.com/' + encodeURIComponent(cfg.gistId) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(cfg.gistId.slice(0,12)) + '…</a>';
    const lastSync = localStorage.getItem('sync_last');
    document.getElementById('syncLastTime').textContent = lastSync ? 'Ultima sincronizzazione: ' + new Date(lastSync).toLocaleString('it-IT') : '';
    const encrypted = !!getPassphrase();
    document.getElementById('syncEncState').textContent = encrypted
      ? 'Dati cifrati sul Gist'
      : 'Attenzione: dati in chiaro, chiunque abbia il link del Gist può leggerli';
    document.getElementById('encSetRow').hidden = encrypted;
    document.getElementById('encRemoveBtn').hidden = !encrypted;
    setSyncStatus('ok', 'Sincronizzato');
  } else {
    configForm.hidden = false;
    statusPanel.hidden = true;
    document.getElementById('syncBadge').hidden = true;
  }
}

function afterModification() {
  touchData();
  if (!save()) {
    // Roll back to the last state that was actually persisted
    load();
    render();
    return false;
  }
  render();
  schedulePush();
  return true;
}

function schedulePush() {
  if (!getSyncConfig()) return;
  setSyncStatus('pending', 'Non sincronizzato');
  clearTimeout(pushTimer);
  pushTimer = setTimeout(runPush, 2000);
}
// Local edits go through a full sync (read, then merge or write): never a blind
// overwrite of changes made on another device
function runPush() {
  pushTimer = null;
  return doSync();
}

// ---- TOAST ----
// action: { label, run } adds a button (e.g. "Annulla"). Hovering or focusing the
// toast stops its timer, so an undo never vanishes from under the pointer
function notify(msg, type = 'info', duration, action) {
  let wrap = document.getElementById('toastWrap');
  if (!wrap) { wrap = document.createElement('div'); wrap.id = 'toastWrap'; wrap.className = 'toast-wrap'; document.body.appendChild(wrap); }
  const t = document.createElement('div');
  t.className = 'toast toast-' + type;
  t.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const text = document.createElement('span');
  text.textContent = msg;
  t.appendChild(text);
  let timer = null;
  const close = () => { clearTimeout(timer); t.classList.add('toast-out'); setTimeout(() => t.remove(), 300); };
  const arm = () => { clearTimeout(timer); timer = setTimeout(close, duration || (type === 'error' ? 5000 : 3000)); };
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = action.label;
    btn.addEventListener('click', () => { close(); action.run(); }, { once: true });
    t.appendChild(btn);
  }
  for (const ev of ['pointerenter', 'focusin']) t.addEventListener(ev, () => clearTimeout(timer));
  for (const ev of ['pointerleave', 'focusout']) t.addEventListener(ev, arm);
  wrap.appendChild(t);
  while (wrap.children.length > 3) wrap.firstChild.remove();
  arm();
}

// ---- MOTION ----
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
// A few falling drops, for the moment a product is paid off
function splash() {
  if (reducedMotion.matches) return;
  for (let i = 0; i < 22; i++) {
    const d = document.createElement('i');
    d.className = 'splash';
    d.style.left = (8 + Math.random() * 84) + 'vw';
    d.style.top = '-20px';
    d.style.background = 'var(--h' + (i % 5 ? 0 : 1) + ')';
    document.body.appendChild(d);
    const size = 0.6 + Math.random() * 1.4;
    d.animate([
      { transform: `translateY(0) rotate(-45deg) scale(${size})`, opacity: 1 },
      { transform: `translateY(${50 + Math.random() * 45}vh) rotate(-45deg) scale(${size})`, opacity: 0 }
    ], { duration: 900 + Math.random() * 900, delay: Math.random() * 350, easing: 'cubic-bezier(.5,0,.9,.6)', fill: 'both' }).finished
      .catch(() => {}).then(() => d.remove());
  }
}
// Numbers roll to their new value; el.dataset keeps the last one shown
const shownNumbers = {};
function rollNumber(el, key, to, format) {
  const from = shownNumbers[key] ?? 0;
  shownNumbers[key] = to;
  el.textContent = format(to);
  if (reducedMotion.matches || from === to || document.hidden) return;
  const start = performance.now();
  const step = now => {
    if (!el.isConnected || shownNumbers[key] !== to) return;
    const k = Math.min(1, (now - start) / 800), eased = 1 - Math.pow(1 - k, 4);
    el.textContent = format(k === 1 ? to : from + (to - from) * eased);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
// Rows glide to their new place after a sort, a filter, an insertion or a removal
function rowPositions() {
  const map = new Map();
  if (!reducedMotion.matches) document.querySelectorAll('#productList .product').forEach(el => map.set(el.dataset.id, el.getBoundingClientRect().top));
  return map;
}
function animateRows(before) {
  if (!before.size) return;
  const moves = [];
  document.querySelectorAll('#productList .product').forEach(el => {
    const top = el.getBoundingClientRect().top;
    if (top > innerHeight + 200 || top < -400) return; // off screen: nothing to see
    moves.push([el, before.has(el.dataset.id) ? before.get(el.dataset.id) - top : null]);
  });
  const opts = { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' };
  for (const [el, dy] of moves) {
    if (dy === null) el.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], opts);
    else if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], opts);
  }
}

// ---- OVERLAYS (focus and keyboard) ----
const openers = {}; // overlay id -> element that had the focus before it opened
function openOverlay(id, focusEl) {
  const ov = document.getElementById(id);
  if (!ov.classList.contains('active')) openers[id] = document.activeElement;
  ov.classList.add('active');
  if (focusEl) focusEl.focus({ preventScroll: true });
}
function closeOverlay(id) {
  document.getElementById(id).classList.remove('active');
  const el = openers[id];
  delete openers[id];
  if (el && el.isConnected && el.focus) el.focus({ preventScroll: true });
}
function getFocusable(container) {
  return Array.from(container.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    .filter(el => el.offsetParent !== null);
}
function trapFocus(e, container) {
  if (e.key !== 'Tab') return;
  const f = getFocusable(container);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
function handleGlobalKeydown(e) {
  for (const [id, close] of [['confirmOverlay', () => closeConfirm(false)], ['modalOverlay', closeModal], ['settingsOverlay', closeSettings]]) {
    const ov = document.getElementById(id);
    if (!ov.classList.contains('active')) continue;
    if (e.key === 'Escape') close(); else trapFocus(e, ov);
    return;
  }
}

// ---- CONFIRM ----
function showConfirm(msg, { ok = 'Conferma', cancel = 'Annulla', danger = false } = {}) {
  return new Promise(resolve => {
    // A second dialog (e.g. a sync prompt during an import) cancels the first
    // instead of leaving its promise pending forever
    if (confirmResolve) confirmResolve(false);
    confirmResolve = resolve;
    document.getElementById('confirmMsg').textContent = msg;
    const okBtn = document.getElementById('confirmBtn'), cancelBtn = document.getElementById('confirmCancel');
    okBtn.textContent = ok;
    okBtn.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
    cancelBtn.textContent = cancel;
    openOverlay('confirmOverlay', cancelBtn);
  });
}
function closeConfirm(result) {
  closeOverlay('confirmOverlay');
  if (confirmResolve) { confirmResolve(result); confirmResolve = null; }
}

// ---- PRODUCT FORM ----
const field = id => document.getElementById(id);
// Accepts what people type or paste: "1.234,56", "1234.56", "€ 99"
function parsePrice(text) {
  let s = String(text).replace(/[€\s\u00A0]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return /^\d*\.?\d+$|^\d+\.$/.test(s) ? parseFloat(s) : NaN;
}
function setCategory(cat) {
  document.querySelectorAll('[name="fCategory"]').forEach(r => { r.checked = r.value === cat; });
}
function getCategory() {
  const r = document.querySelector('[name="fCategory"]:checked');
  return r ? r.value : 'Altro';
}
function fieldError(id, msg) {
  const el = field(id);
  if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
  field(id + 'Err').textContent = msg;
  if (msg) el.focus();
  return false;
}
function clearFieldErrors() { ['fProduct', 'fPrice', 'fDate', 'fRetiredDate'].forEach(id => fieldError(id, '')); }
function openModal(id) {
  const item = id ? items.find(i => i.id === id) : null;
  if (id && !item) return;
  editingId = id || null;
  field('modalTitle').textContent = item ? 'Modifica prodotto' : 'Nuovo prodotto';
  field('modalSaveBtn').textContent = item ? 'Salva' : 'Aggiungi';
  field('editFields').hidden = !item;
  field('fProduct').value = item ? item.product : '';
  setCategory(item ? item.category : filterCategory !== 'all' ? filterCategory : 'Audio');
  field('fDate').value = item ? item.date : today();
  field('fDate').max = field('fRetiredDate').max = today();
  field('fPrice').value = item ? String(item.price).replace('.', ',') : '';
  field('fNotes').value = item ? item.notes || '' : '';
  field('fStatus').value = item && item.retired ? 'retired' : 'active';
  field('fRetiredDate').value = item && item.retiredDate || '';
  clearFieldErrors();
  updateForm();
  field('productForm').scrollTop = 0;
  openOverlay('modalOverlay', field('fProduct'));
}
function closeModal() {
  editingId = null;
  closeOverlay('modalOverlay');
}
// What the numbers mean, while they are being typed
function updateForm() {
  const retired = !!editingId && field('fStatus').value === 'retired';
  field('retiredDateGroup').hidden = !retired;
  const price = parsePrice(field('fPrice').value), date = field('fDate').value;
  const box = field('preview');
  box.removeAttribute('data-level');
  if (!(price > 0 && price <= MAX_PRICE) || !date || date > today()) { box.textContent = ''; return; }
  const item = { price, date, retired, retiredDate: field('fRetiredDate').value || today() };
  if (retired && item.retiredDate < date) { box.textContent = ''; return; }
  const cpd = getCPD(item);
  box.dataset.level = getLevel(cpd);
  const strong = document.createElement('b');
  strong.textContent = fmtEur(cpd) + ' al giorno';
  const goal = getMilestoneDate(item, GOAL);
  box.replaceChildren(strong, retired ? 'costo finale' : cpd <= GOAL ? 'già ammortizzato' : goal ? 'ammortizzato ' + fmtDay(goal, 'il ') : '');
}

function saveProduct() {
  clearFieldErrors();
  const product = field('fProduct').value.trim();
  const category = getCategory();
  const date = field('fDate').value;
  const price = parsePrice(field('fPrice').value);
  const notes = field('fNotes').value.trim();
  if (!product) return fieldError('fProduct', 'Scrivi il nome del prodotto');
  if (!(price > 0)) return fieldError('fPrice', 'Scrivi un prezzo, ad esempio 199,90');
  if (price > MAX_PRICE) return fieldError('fPrice', 'Prezzo troppo alto (massimo ' + fmtEur(MAX_PRICE) + ')');
  if (!date) return fieldError('fDate', 'Scegli la data di acquisto');
  if (date > today()) return fieldError('fDate', 'La data non può essere nel futuro');
  let id = editingId;
  const isNew = !id;
  if (id) {
    const item = items.find(i => i.id === id);
    if (!item) return;
    // Validate everything before touching the item: a rejected edit must leave it intact
    const retired = field('fStatus').value === 'retired';
    let retiredDate = null;
    if (retired) {
      retiredDate = field('fRetiredDate').value || today();
      if (retiredDate < date) return fieldError('fRetiredDate', 'Non può precedere la data di acquisto');
      // An unchanged date may be a day ahead (retired in a timezone further east)
      if (retiredDate > today() && retiredDate !== item.retiredDate) return fieldError('fRetiredDate', 'La data non può essere nel futuro');
    }
    Object.assign(item, { product, category, date, price, notes, retired, retiredDate, updatedAt: nowIso() });
  } else {
    id = uuid();
    items.push({ id, product, date, price, category, retired: false, retiredDate: null, notes, updatedAt: nowIso() });
  }
  if (!afterModification()) return;
  closeModal();
  showProduct(id);
  if (isNew) notify('"' + product + '" aggiunto', 'success');
}

// Retiring and deleting act at once and can be undone: no dialog in the way
function retireProduct(id) {
  const item = items.find(i => i.id === id);
  if (!item) return;
  const before = { retired: item.retired, retiredDate: item.retiredDate };
  item.retired = !item.retired;
  item.retiredDate = item.retired ? today() : null;
  item.updatedAt = nowIso();
  if (!afterModification()) return;
  notify('"' + item.product + '" ' + (item.retired ? 'ritirato' : 'di nuovo in uso'), 'success', 8000, { label: 'Annulla', run: () => {
    const now = items.find(i => i.id === id); // a sync may have replaced the array meanwhile
    if (!now) return;
    Object.assign(now, before, { updatedAt: nowIso() });
    if (afterModification()) showProduct(id);
  } });
}

function deleteProduct(id) {
  const item = items.find(i => i.id === id);
  if (!item) return;
  items = items.filter(i => i.id !== id);
  deleted[id] = nowIso(); // so a sync does not bring it back from another device
  if (!afterModification()) return;
  notify('"' + item.product + '" eliminato', 'success', 8000, { label: 'Annulla', run: () => {
    if (items.some(i => i.id === id)) return;
    delete deleted[id];
    items.push({ ...item, updatedAt: nowIso() }); // newer than the deletion, so it wins a merge
    if (afterModification()) showProduct(id);
  } });
}

// ---- IMPORT/EXPORT ----
function exportJSON() {
  const blob = new Blob([JSON.stringify({ items, lastModified: dataLastModified || new Date().toISOString() }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'diluizione_spese_' + today() + '.json';
  a.click();
  URL.revokeObjectURL(a.href);
}
function importJSON() {
  document.getElementById('fileInput').click();
}
function handleImport(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async function(e) {
    try {
      const parsed = JSON.parse(e.target.result);
      const arr = parsed.items || parsed;
      if (!Array.isArray(arr)) throw new Error('Formato non valido');
      const normalized = normalizeItems(arr);
      if (!normalized.length) throw new Error('Nessun record valido nel file');
      const dropped = arr.length - normalized.length;
      const ok = await showConfirm('Sostituire i ' + items.length + ' prodotti attuali con i ' + normalized.length + ' del file? (Consiglio: esporta prima un backup)', { ok: 'Sostituisci', danger: true });
      if (!ok) return;
      // The file replaces everything: products missing from it count as deleted,
      // and the imported ones as just edited, so a sync keeps the import
      const now = nowIso();
      const keep = new Set(normalized.map(i => i.id));
      for (const i of items) if (!keep.has(i.id)) deleted[i.id] = now;
      for (const i of normalized) { i.updatedAt = now; delete deleted[i.id]; }
      items = normalized;
      if (!afterModification()) return;
      closeSettings();
      notify('Import completato: ' + normalized.length + ' prodotti importati' + (dropped > 0 ? ', ' + dropped + ' record non validi scartati' : '') + '.', 'success');
    } catch(err) {
      notify('Errore importazione: ' + err.message, 'error');
    }
  };
  reader.readAsText(file);
  event.target.value = '';
}
function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;                       // neutralizza formula injection
  if (/[";\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"'; // quoting RFC 4180
  return s;
}
function exportCSV() {
  const header = ['Prodotto','Categoria','Acquisto','Prezzo','Giorni','Euro/Giorno','Stato','Data Ritiro','Note'].map(csvCell).join(';') + '\n';
  const rows = items.map(i => {
    const cpd = getCPD(i);
    const days = getDays(i);
    // Decimal comma: with ';' as separator, Italian Excel reads '179.99' as text/date
    return [i.product, i.category, fmtDate(i.date), i.price.toFixed(2).replace('.', ','), days, cpd.toFixed(2).replace('.', ','), i.retired?'Ritirato':'Attivo', i.retiredDate?fmtDate(i.retiredDate):'', i.notes||''].map(csvCell).join(';');
  }).join('\n');
  const blob = new Blob(['\uFEFF' + header + rows], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'diluizione_spese_' + today() + '.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---- SETTINGS ----
function toggleSettings() {
  const open = field('settingsOverlay').classList.contains('active');
  if (open) closeSettings(); else openOverlay('settingsOverlay', document.querySelector('#settingsPanel .btn-icon'));
}
function closeSettings() { closeOverlay('settingsOverlay'); }

// ---- RENDER ----
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
// The icon of a product comes from its name: first match wins, so models that
// look different come before the generic words. No match: the category's icon
const PRODUCT_ICONS = [
  [/macbook.*\bm\d\b/, 'laptop-notch'], // Apple silicon
  [/macbook pro 1[56]|touch ?bar/, 'laptop-bar'],
  [/macbook/, 'laptop-notch'],
  [/chuwi|chromebook|lapbook/, 'laptop-bezel'],
  [/ipad mini( [1-5]\b|$)|ipad [5-9]\b/, 'tablet-home'],
  [/ipad/, 'tablet-full'],
  [/galaxy tab|\bs pen\b/, 'tablet-pen'],
  [/iphone 1[12]\b(?! pro)/, 'phone-dual'],
  [/airpods 3/, 'earbuds-case'],
  [/airpods(?! max)|earbuds|galaxy buds|auricolari/, 'earbuds'],
  [/apple watch.*\b1\d\b/, 'watch-wide'],
  [/apple watch/, 'watch-frame'],
  [/\bring\b(?! (video|door|cam|alarm))|anello/, 'ring'],
  [/\bmavic|\bdji (mini|air)\b|drone/, 'drone-camera'],
  [/tough|\btg-?\d|gopro|action cam/, 'camera-rugged'],
  [/e-?gpu/, 'gpu-dock'],
  [/geforce|\b[rg]tx\b|radeon|scheda (video|grafica)/, 'gpu'],
  [/mac mini|mac studio/, 'desktop-slab'],
  [/\bnuc\b/, 'minipc-lid'],
  [/mini ?pc|gmktec|beelink|minisforum/, 'minipc-fan'],
  [/\bomen\b|\btower\b|pc (gaming|fisso)/, 'desktop-tower'],
  [/monitor|display/, 'monitor-stand'],
  [/\bromo\b|roomba|roborock|dreame|robot (aspirapolvere|lavapavimenti)/, 'robot-vacuum'],
  [/reachy|\brobot\b/, 'robot-antennas'],
  [/tiiny|\bai (pocket|box)/, 'ai-box'],
  [/lomi\b|compost/, 'composter'],
  [/compressore|gonfiatore|pompa/, 'air-pump'],
  [/spazzola|scrubber/, 'spin-brush'],
  [/kindle|kobo|e-?reader/, 'e-reader'],
  [/speaker|homepod|soundbar|altoparlante|\becho\b/, 'speaker'],
  [/router|modem|access point/, 'router'],
  [/tastiera|keyboard/, 'keyboard'],
  [/stampante|printer/, 'printer'],
];
function productIcon(item) {
  const name = item.product.toLowerCase();
  const rule = PRODUCT_ICONS.find(([re]) => re.test(name));
  return rule ? `<svg class="icon icon-product" aria-hidden="true"><use href="#i-${rule[1]}"/></svg>` : icon(item.category);
}
const plural = (n, one, many) => n.toLocaleString('it-IT') + ' ' + (n === 1 ? one : many);
function fmtDuration(days) {
  if (days < 60) return plural(days, 'giorno', 'giorni');
  const months = Math.floor(days / 30.4375);
  if (months < 12) return plural(months, 'mese', 'mesi');
  const y = Math.floor(months / 12), m = months % 12;
  return plural(y, 'anno', 'anni') + (m ? ' e ' + plural(m, 'mese', 'mesi') : '');
}
const inView = i => i.retired === (view === 'retired');

function getFilteredItems() {
  const q = searchText.trim().toLowerCase();
  const list = items.filter(i => inView(i) && (filterCategory === 'all' || i.category === filterCategory) &&
    (!q || (i.product + ' ' + i.category + ' ' + i.notes).toLowerCase().includes(q)));
  switch (sortBy) {
    case 'cpd_asc': list.sort((a,b) => getCPD(a) - getCPD(b)); break;
    case 'cpd_desc': list.sort((a,b) => getCPD(b) - getCPD(a)); break;
    case 'price_desc': list.sort((a,b) => b.price - a.price); break;
    case 'days_desc': list.sort((a,b) => getDays(b) - getDays(a)); break;
    // Not there yet first, closest on top; the ones already paid off follow
    case 'progress_desc': list.sort((a,b) => (getProgressPct(a) >= 100) - (getProgressPct(b) >= 100) || getProgressPct(b) - getProgressPct(a)); break;
  }
  return list;
}

function renderSummary() {
  const box = field('summary');
  if (!items.length) {
    box.innerHTML = `<div class="hero-empty"><h2>Quanto ti costa, al giorno, ciò che hai comprato?</h2>
      <p>Più a lungo usi un prodotto, più la sua spesa si diluisce. Quando scende a ${fmt(GOAL)}\u00A0€ al giorno, l'hai ammortizzato.</p></div>`;
    return;
  }
  const active = items.filter(i => !i.retired);
  const total = active.reduce((s,i) => s + i.price, 0);
  const totalDays = active.reduce((s,i) => s + getDays(i), 0);
  const avg = totalDays ? total / totalDays : 0;
  const amortized = active.filter(i => getCPD(i) <= GOAL).length;
  const msTime = i => Date.parse(getMilestoneDate(i, GOAL)) || Infinity;
  const next = active.filter(i => getCPD(i) > GOAL).sort((a,b) => msTime(a) - msTime(b))[0];
  const nextDate = next && getMilestoneDate(next, GOAL);
  box.innerHTML = `<dl class="summary num">
    <div class="lead" data-level="${getLevel(avg)}"><dt>In media ogni prodotto ti costa</dt><dd id="sumAvg"></dd><dd class="sub">al giorno</dd></div>
    <div><dt>Spesa in uso</dt><dd id="sumTotal"></dd><dd class="sub">${plural(active.length, 'prodotto', 'prodotti')}</dd></div>
    <div><dt>Ammortizzati</dt><dd>${amortized} su ${active.length}</dd><dd class="sub">a ${fmt(GOAL)}\u00A0€ o meno</dd></div>
    <div><dt>Prossimo traguardo</dt><dd>${next ? escapeHtml(next.product) : '—'}</dd><dd class="sub">${next ? (nextDate ? 'tra ' + fmtDuration(daysUntil(nextDate)) : 'molto lontano') : active.length ? 'Tutti ammortizzati' : ''}</dd></div>
  </dl>`;
  rollNumber(field('sumAvg'), 'avg', avg, fmtEur);
  rollNumber(field('sumTotal'), 'total', total, n => '€\u00A0' + fmt(n, 0));
}

// The dilution scale: cost per day on a logarithmic axis, so every halving is the
// same step to the right and one expensive newcomer does not flatten the others.
// Bubble area follows the price
function renderScale() {
  const box = field('scale');
  const active = items.filter(i => !i.retired);
  box.hidden = !active.length;
  if (!active.length) { box.innerHTML = ''; return; }
  const W = box.clientWidth;
  if (!W) return;
  const cpds = active.map(getCPD);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const hi = clamp(Math.max(...cpds), 2, 6), lo = clamp(Math.min(...cpds), 0.05, 0.12);
  const crowd = active.length > 30 ? 0.75 : 1;
  const rMax = (W < 600 ? 23 : 32) * crowd, rMin = (W < 600 ? 16 : 19) * crowd;
  const X = v => rMax + (W - 2 * rMax) * Math.log(hi / clamp(v, lo, hi)) / Math.log(hi / lo);
  const maxPrice = Math.max(...active.map(i => i.price));
  const placed = [];
  const bubbles = active.map((item, n) => ({ item, cpd: cpds[n], x: X(cpds[n]), r: Math.max(rMin, rMax * Math.sqrt(item.price / maxPrice)) }))
    .sort((a, b) => b.r - a.r);
  for (const b of bubbles) {
    b.y = 0;
    for (let k = 1; k < 400 && placed.some(p => Math.hypot(p.x - b.x, p.y - b.y) < p.r + b.r + 3); k++) b.y = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 4;
    placed.push(b);
  }
  const top = Math.max(60, ...placed.map(b => b.r - b.y)), bottom = Math.max(56, ...placed.map(b => b.r + b.y));
  const H = top + bottom + 28 + 8 + 30; // labels above, captions below
  const cy = 28 + top;
  const goalX = X(GOAL);
  // Bubbles are a visual shortcut to the list below, which is the keyboard path
  box.innerHTML = `<div class="scale-pool" data-css="left:${goalX}px"></div>
    ${THRESHOLDS.map((t, n) => `<div class="scale-tick${t === GOAL ? ' goal' : ''}" data-css="left:${X(t)}px">${t !== GOAL && X(THRESHOLDS[n + 1]) - X(t) < 52 ? '' : `<span>${fmt(t)}\u00A0€</span>`}</div>`).join('')}
    ${bubbles.map(b => `<button type="button" tabindex="-1" class="bubble${filterCategory !== 'all' && b.item.category !== filterCategory ? ' dim' : ''}" data-level="${getLevel(b.cpd)}" data-action="showProduct" data-id="${escapeHtml(b.item.id)}"
      aria-label="${escapeHtml(b.item.product)}, ${fmtEur(b.cpd)} al giorno" data-css="left:${b.x}px;top:${cy + b.y}px;width:${2 * b.r}px;height:${2 * b.r}px;animation-delay:${Math.round(b.x / W * 350)}ms">${productIcon(b.item)}</button>`).join('')}
    <div class="scale-ends"><span>Spesa concentrata</span><span>Ben diluita</span></div>
    <div class="scale-tip" id="scaleTip" aria-hidden="true"></div>`;
  box.style.height = H + 'px';
  applyDataStyles(box);
}
function handleScaleHover(e) {
  const tip = field('scaleTip');
  if (!tip) return;
  const b = e.pointerType === 'mouse' && e.target.closest('.bubble');
  const item = b && items.find(i => i.id === b.dataset.id);
  tip.classList.toggle('show', !!item);
  if (!item) return;
  const name = document.createElement('b');
  name.textContent = item.product;
  tip.replaceChildren(name, fmtEur(getCPD(item)) + ' al giorno, pagato ' + fmtEur(item.price));
  const W = field('scale').clientWidth, x = b.offsetLeft, half = tip.offsetWidth / 2;
  tip.style.left = Math.min(W - 2 * half, Math.max(0, x - half)) + 'px';
  tip.style.top = (b.offsetTop - b.offsetHeight / 2 - tip.offsetHeight - 12) + 'px';
}

function renderToolbar() {
  const retired = items.filter(i => i.retired).length;
  if (view === 'retired' && !retired) view = 'active';
  field('toolbar').hidden = !items.length;
  field('viewTabs').innerHTML = [['active', 'In uso', items.length - retired], ['retired', 'Ritirati', retired]].map(([v, label, n]) =>
    `<button type="button" data-action="setView" data-arg="${v}" aria-pressed="${view === v}"${n || v === 'active' ? '' : ' disabled'}>${label} <small>${n}</small></button>`).join('');
  // Searching a handful of rows is noise
  field('searchBox').hidden = items.length < 8 && !searchText;
  field('sortSelect').value = sortBy;
}

// Spending by category; each row is also the filter
function renderCategories() {
  const box = field('categories');
  const shown = items.filter(inView);
  const totals = {};
  shown.forEach(i => { totals[i.category] = (totals[i.category] || 0) + i.price; });
  // A saved filter whose category no longer exists would hide every row
  if (filterCategory !== 'all' && !(filterCategory in totals)) {
    filterCategory = 'all';
    localStorage.setItem('filterCategory', 'all');
  }
  const total = shown.reduce((s,i) => s + i.price, 0);
  const row = (cat, label, sum) => `<button type="button" class="cat" data-action="filterCategory" data-arg="${cat}" aria-pressed="${filterCategory === cat}">
    ${icon(cat === 'all' ? 'drop' : cat)}<span>${label}</span><span class="amount num">€\u00A0${fmt(sum, 0)}</span>
    <span class="share"><i data-css="width:${total ? sum / total * 100 : 0}%"></i></span></button>`;
  const cats = Object.entries(totals).sort((a,b) => b[1] - a[1]);
  const scroll = box.scrollLeft;
  box.innerHTML = cats.length ? row('all', 'Tutte', total) + cats.map(([c, sum]) => row(c, c, sum)).join('') : '';
  box.scrollLeft = scroll;
}

// Cost per day over the life of a product: price / days, on a logarithmic height.
// x(days) and y(cost) are fractions of the chart, 0 to 1. The chart ends just past
// the last goal, and at least a year (or a quarter of its life) after today
function curveScale(item) {
  const days = getDays(item);
  const span = Math.max(item.price / GOAL * 1.06, item.retired ? days * 1.06 : days + Math.max(365, days * 0.25));
  if (!isFinite(span) || span < 4) return null;
  const start = Math.max(1, span / 150); // before this the line would be a vertical spike
  const hi = Math.max(item.price / start, 1.2), lo = Math.min(item.price / span, GOAL) * 0.8;
  return { start, span, days, now: Math.max(start, days),
    max: item.retired ? days : Math.floor(span), // how far the point can be dragged
    x: d => (Math.max(start, d) - start) / (span - start),
    y: d => 0.05 + 0.9 * Math.log(hi / (item.price / Math.max(start, d))) / Math.log(hi / lo) };
}
function curveSvg(item) {
  const c = curveScale(item);
  if (!c) return '';
  const W = 600, H = 150, end = item.retired ? c.now : c.span;
  const pts = [];
  for (let k = 0; k <= 60; k++) { const d = c.start + (end - c.start) * Math.pow(k / 60, 2); pts.push((c.x(d) * W).toFixed(1) + ' ' + (c.y(d) * H).toFixed(1)); }
  const line = 'M' + pts.join('L'), gy = c.y(item.price / GOAL) * 100, x = c.x(c.now) * 100, y = c.y(c.now) * 100;
  const cost = fmtEur(getCPD(item));
  return `<div class="curve" data-level="${getLevel(getCPD(item))}">
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <path class="curve-goal" d="M0 ${(gy / 100 * H).toFixed(1)}H${W}"/>
      <path class="curve-next" d="${line}"/>
    </svg>
    <svg class="curve-used" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true" data-css="clip-path:inset(-10px ${100 - x}% -10px -10px)">
      <path class="curve-area" d="${line}V${H}H0Z"/>
      <path class="curve-line" d="${line}"/>
    </svg>
    <span class="curve-label" data-css="top:${gy}%">${fmt(GOAL)}\u00A0€</span>
    <span class="curve-hint">Trascina il puntino per viaggiare nel tempo</span>
    <i class="today-dot" data-css="left:${x}%;top:${y}%"></i>
    <div class="marker" aria-hidden="true"><i class="marker-line"></i><div class="marker-y"><i class="marker-dot"></i></div><span class="marker-label num"></span></div>
    <div class="scrub" data-css="transform:translateX(${x}%)"><i class="scrub-line"></i><div class="scrub-y" data-css="transform:translateY(${y}%)">
      <div class="scrub-dot" role="slider" tabindex="0" aria-label="Giorno da simulare" aria-valuemin="1" aria-valuemax="${c.max}" aria-valuenow="${c.days}" aria-valuetext="${cost} al giorno, ${item.retired ? 'al ritiro' : 'oggi'}"></div></div></div>
    <div class="scrub-tip num" aria-hidden="true"><b></b><span></span></div>
  </div>`;
}

// ---- TIME TRAVEL: dragging today's point along the curve ----
// The point chases the target day, so jumps, snaps and key presses all glide
let scrub = null; // { curve, item, c, day, target, frame, drag }
function openScrub(curve) {
  if (scrub && scrub.curve === curve) return scrub;
  const item = items.find(i => i.id === curve.closest('.product').dataset.id), c = item && curveScale(item);
  if (!c) return null;
  if (scrub) cancelAnimationFrame(scrub.frame);
  return scrub = { curve, item, c, day: c.days, target: c.days, frame: 0, drag: null };
}
function scrubTexts({ item, c }, d) {
  const diff = d - c.days;
  let when;
  if (!diff) when = item.retired ? 'al ritiro' : 'oggi';
  else if (d <= 1) when = fmtDay(item.date) + ', giorno dell\'acquisto';
  else {
    const t = Date.parse(item.date) + d * 86400000;
    const date = Math.abs(t) < 8.64e15 ? fmtDay(new Date(t).toISOString().slice(0, 10)) + ', ' : '';
    when = date + (diff > 0 ? 'tra ' + fmtDuration(diff) : fmtDuration(-diff) + (item.retired ? ' prima del ritiro' : ' fa'));
  }
  return [fmtEur(item.price / d) + ' al giorno', when];
}
// Runs every frame of a drag: only what changed is written, and the readout is
// measured only when its text is new
function drawScrub(s) {
  const { curve, item, c } = s, d = Math.max(1, Math.round(s.day)), x = c.x(s.day);
  const el = s.el || (s.el = { tip: curve.querySelector('.scrub-tip'), dot: curve.querySelector('.scrub-dot'), x: curve.querySelector('.scrub'),
    y: curve.querySelector('.scrub-y'), used: curve.querySelector('.curve-used'), card: curve.closest('.product') });
  const away = d !== c.days || !!s.drag;
  if (d !== s.shown || away !== s.away) {
    const [price, when] = scrubTexts(s, d), cost = item.price / d, level = String(getLevel(cost));
    el.tip.firstChild.textContent = price;
    el.tip.lastChild.textContent = when;
    if (curve.dataset.level !== level) curve.dataset.level = level;
    curve.classList.toggle('away', away);
    el.card.classList.toggle('scrubbing', away);
    // Goals light up as the point passes them
    el.card.querySelectorAll('.step').forEach(b => b.classList.toggle('on', cost <= Number(b.dataset.goal)));
    s.shown = d;
    s.away = away;
    s.width = curve.clientWidth;
    s.tipWidth = el.tip.offsetWidth;
  }
  // Layers as large as the chart: a percentage is a position on it
  el.x.style.transform = `translateX(${x * 100}%)`;
  el.y.style.transform = `translateY(${c.y(s.day) * 100}%)`;
  el.used.style.clipPath = `inset(-10px ${100 - x * 100}% -10px -10px)`;
  el.tip.style.transform = `translateX(${Math.max(0, Math.min(s.width - s.tipWidth, x * s.width - s.tipWidth / 2))}px)`;
}
function moveScrub(s, target) {
  target = Math.max(1, Math.min(s.c.max, target));
  // Whole days only at rest: on a young product a day is many pixels wide
  s.target = s.drag ? target : Math.round(target);
  if (!s.drag) {
    const dot = s.curve.querySelector('.scrub-dot');
    dot.setAttribute('aria-valuenow', s.target);
    dot.setAttribute('aria-valuetext', scrubTexts(s, s.target).join(', '));
  }
  // One loop chases the latest target. Restarting it on every pointer event would
  // freeze the point for as long as the pointer keeps moving
  if (!s.frame) { s.last = 0; s.frame = requestAnimationFrame(now => stepScrub(s, now)); }
}
function stepScrub(s, now) {
  s.frame = 0;
  if (!s.curve.isConnected) return;
  const dt = s.last ? Math.min(100, now - s.last) : 16;
  s.last = now;
  // Close behind the pointer once it holds the point, softer on jumps
  const k = reducedMotion.matches ? 1 : 1 - Math.exp(-dt / (s.drag && s.drag.held ? 14 : 60));
  s.day += (s.target - s.day) * k;
  const left = Math.abs(s.target - s.day) / s.c.span;
  if (s.drag && left < 0.01) s.drag.held = true;
  if (left < 0.0003) s.day = s.target;
  drawScrub(s);
  if (s.day !== s.target) s.frame = requestAnimationFrame(t => stepScrub(s, t));
}
// Pointer position -> day, with a light pull towards today, the goals and the purchase
function dayAt(s, clientX) {
  const box = s.drag ? s.drag.box : s.curve.getBoundingClientRect(), { c, item } = s;
  const px = clientX - box.left - (s.drag ? s.drag.grab : 0);
  if (px <= 2) return 1;
  const near = [[c.days, 7], ...THRESHOLDS.map(t => [Math.ceil(item.price / t), 5])].find(([d, r]) => Math.abs(c.x(d) * box.width - px) <= r);
  return near ? near[0] : c.start + px / box.width * (c.span - c.start);
}
function initScrub() {
  const list = field('productList');
  list.addEventListener('pointerdown', e => {
    const curve = e.target.closest('.curve');
    if (!curve || e.button || (scrub && scrub.drag)) return;
    const s = openScrub(curve);
    if (!s) return;
    hideGoal();
    const dot = curve.querySelector('.scrub-dot'), onDot = e.target === dot;
    const r = dot.getBoundingClientRect();
    // A finger landing on the chart may be starting to scroll the page: wait and see
    s.drag = { id: e.pointerId, x: e.clientX, box: curve.getBoundingClientRect(), held: onDot, grab: onDot ? e.clientX - (r.left + r.width / 2) : 0, waiting: !onDot && e.pointerType !== 'mouse' };
    curve.setPointerCapture(e.pointerId);
    dot.focus({ preventScroll: true, focusVisible: false });
    if (s.drag.waiting) return;
    curve.classList.add('dragging');
    if (onDot) drawScrub(s); else moveScrub(s, dayAt(s, e.clientX));
  });
  list.addEventListener('pointermove', e => {
    const s = scrub;
    if (!s || !s.drag || s.drag.id !== e.pointerId) return;
    if (s.drag.waiting) {
      if (Math.abs(e.clientX - s.drag.x) < 6) return;
      s.drag.waiting = false;
      s.curve.classList.add('dragging');
    }
    moveScrub(s, dayAt(s, e.clientX));
  });
  const end = e => {
    const s = scrub;
    if (!s || !s.drag || s.drag.id !== e.pointerId) return;
    const tapped = s.drag.waiting && e.type === 'pointerup';
    const target = tapped ? dayAt(s, e.clientX) : s.target;
    s.drag = null;
    s.curve.classList.remove('dragging');
    moveScrub(s, target);
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', end);
  list.addEventListener('keydown', e => {
    if (!e.target.matches('.scrub-dot')) return;
    const s = openScrub(e.target.closest('.curve'));
    if (!s) return;
    const to = { ArrowRight: s.target + 30, ArrowUp: s.target + 30, ArrowLeft: s.target - 30, ArrowDown: s.target - 30,
      PageUp: s.target + 365, PageDown: s.target - 365, Home: 1, End: s.c.max, Escape: s.c.days }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    hideGoal();
    moveScrub(s, to);
  });
}

// Pointing at a goal sends a marker from today's point along the curve to the day
// the goal is (or was) reached. It can change its mind midway: each move starts
// from where the marker is
let shownGoal = null; // { marker, item, goal, day, frame }
function moveMarker(marker, item, to) {
  const c = curveScale(item), state = shownGoal, from = state.day, t0 = performance.now();
  const place = d => {
    state.day = d;
    // Both layers are as large as the chart, so a percentage is a position on it
    marker.style.transform = `translateX(${c.x(d) * 100}%)`;
    marker.querySelector('.marker-y').style.transform = `translateY(${c.y(d) * 100}%)`;
  };
  cancelAnimationFrame(state.frame);
  const step = now => {
    if (!marker.isConnected) return;
    const k = reducedMotion.matches ? 1 : Math.min(1, Math.max(0, now - t0) / 550);
    place(from + (to - from) * (k < 0.5 ? 4 * k ** 3 : 1 - (2 - 2 * k) ** 3 / 2));
    if (k < 1) state.frame = requestAnimationFrame(step);
  };
  step(t0);
}
function showGoal(btn) {
  const card = btn.closest('.product'), marker = card.querySelector('.marker');
  const item = items.find(i => i.id === card.dataset.id), c = item && curveScale(item), goal = Number(btn.dataset.goal);
  if (!marker || !c) return;
  if (shownGoal && shownGoal.marker !== marker) hideGoal();
  if (shownGoal && shownGoal.goal === goal) return;
  if (!shownGoal) shownGoal = { marker, item, day: c.now, frame: 0 };
  shownGoal.goal = goal;
  const day = Math.min(c.span, Math.max(c.start, item.price / goal)), date = getMilestoneDate(item, goal);
  const reached = getThresholdReached(item, goal);
  marker.dataset.level = reached ? 0 : getLevel(goal);
  marker.classList.add('show');
  // The label stays on the side with room
  marker.classList.toggle('flip', c.x(day) > 0.6);
  marker.querySelector('.marker-label').textContent = item.retired && !reached ? 'Non raggiunto' : fmtDay(date);
  card.querySelectorAll('.step').forEach(b => b.setAttribute('aria-pressed', b === btn));
  moveMarker(marker, item, day);
}
function hideGoal() {
  if (!shownGoal) return;
  const { marker, item, frame } = shownGoal;
  cancelAnimationFrame(frame);
  marker.classList.remove('show');
  const card = marker.closest('.product');
  if (card) card.querySelectorAll('.step').forEach(b => b.setAttribute('aria-pressed', 'false'));
  const c = curveScale(item);
  if (marker.isConnected && c) moveMarker(marker, item, c.now); // glides back while it fades
  shownGoal = null;
}
// Mouse: hover. Keyboard: focus. Touch: a tap shows it, a second one hides it
let lastPointer = 'mouse';
function initGoalMarker() {
  const list = field('productList');
  document.addEventListener('pointerdown', e => { lastPointer = e.pointerType; }, true);
  list.addEventListener('pointerover', e => {
    if (e.pointerType !== 'mouse') return;
    const btn = e.target.closest('.step');
    if (btn) showGoal(btn); else if (!e.target.closest('.steps')) hideGoal();
  });
  list.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') hideGoal(); });
  list.addEventListener('focusin', e => { if (e.target.matches('.step:focus-visible')) showGoal(e.target); });
  list.addEventListener('focusout', e => { if (e.target.matches('.step') && !(e.relatedTarget && e.relatedTarget.matches('.step'))) hideGoal(); });
}
function tapGoal(btn) {
  if (lastPointer !== 'mouse' && btn.getAttribute('aria-pressed') === 'true') hideGoal(); else showGoal(btn);
}

function detailHtml(item) {
  const days = getDays(item);
  const steps = THRESHOLDS.map(t => {
    const done = getThresholdReached(item, t), date = getMilestoneDate(item, t);
    const when = done ? 'raggiunto ' + fmtDay(date, 'il ') : item.retired ? 'non raggiunto' : date ? fmtDay(date) + ', tra ' + fmtDuration(daysUntil(date)) : 'molto lontano';
    return `<li><button type="button" class="step${done ? ' done' : ''}" data-action="tapGoal" data-goal="${t}" aria-pressed="false"><b>${done ? icon('check') : ''}${fmt(t)}\u00A0€</b><span>${when}</span></button></li>`;
  }).join('');
  const id = escapeHtml(item.id);
  return `<div class="product-inner">
    ${curveSvg(item)}
    <ul class="steps num" aria-label="Traguardi di costo al giorno">${steps}</ul>
    <p class="p-facts"><button type="button" class="back-today" data-action="backToday">${icon('restore')} ${item.retired ? 'Torna al ritiro' : 'Torna a oggi'}</button>Comprato ${fmtDay(item.date, 'il ')}${item.retired ? ', ritirato ' + fmtDay(item.retiredDate, 'il ') : ''}: ${plural(days, 'giorno', 'giorni')} di utilizzo.</p>
    ${item.notes ? `<p class="p-notes">${escapeHtml(item.notes)}</p>` : ''}
    <div class="p-actions">
      <button type="button" class="btn btn-secondary" data-action="edit" data-id="${id}">${icon('edit')} Modifica</button>
      <button type="button" class="btn btn-secondary" data-action="retire" data-id="${id}">${item.retired ? icon('restore') + ' Riattiva' : icon('archive') + ' Ritira'}</button>
      <button type="button" class="btn btn-danger" data-action="delete" data-id="${id}">${icon('trash')} Elimina</button>
    </div>
  </div>`;
}

function renderList() {
  const box = field('productList');
  const list = getFilteredItems();
  if (!list.length) {
    box.innerHTML = !items.length
      ? `<div class="empty">${icon('drop')}<p>Aggiungi qualcosa che usi ogni giorno e guarda la spesa diluirsi.</p><button type="button" class="btn btn-primary" data-action="openModal">${icon('plus')} Aggiungi il primo prodotto</button></div>`
      : searchText || filterCategory !== 'all'
        ? '<div class="empty"><p>Nessun prodotto corrisponde alla ricerca.</p><button type="button" class="btn btn-secondary" data-action="clearFilters">Mostra tutti</button></div>'
        : `<div class="empty"><p>Nessun prodotto in uso.</p><button type="button" class="btn btn-primary" data-action="openModal">${icon('plus')} Aggiungi un prodotto</button></div>`;
    return;
  }
  box.innerHTML = list.map(item => {
    const cpd = getCPD(item), progress = getProgressPct(item), open = item.id === openId, id = escapeHtml(item.id);
    return `<article class="product${open ? ' open' : ''}" data-id="${id}" data-level="${getLevel(cpd)}">
      <button type="button" class="product-head num" data-action="toggleProduct" data-id="${id}" aria-expanded="${open}">
        <span class="tile">${productIcon(item)}</span>
        <span><span class="p-name">${escapeHtml(item.product) || 'Senza nome'}</span><span class="p-meta">${fmtEur(item.price)}, ${item.retired ? 'usato' : 'da'} ${fmtDuration(getDays(item))}</span></span>
        <span class="p-progress"><span class="bar"><i data-css="width:${progress}%"></i></span><span class="p-pct">${progress >= 100 ? 'Ammortizzato' : fmt(Math.floor(progress), 0) + '%'}</span></span>
        <span class="p-cost"><b>${fmtEur(cpd)}</b><small>al giorno</small></span>
        ${icon('chevron')}
      </button>
      <div class="product-body"><div>${open ? detailHtml(item) : ''}</div></div>
    </article>`;
  }).join('');
}

function renderRetiredSummary() {
  const box = field('retiredSummary');
  const retired = items.filter(i => i.retired);
  box.hidden = view !== 'retired' || !retired.length;
  if (box.hidden) return;
  const spent = retired.reduce((s,i) => s + i.price, 0);
  const days = retired.reduce((s,i) => s + getDays(i), 0);
  const best = retired.reduce((a,b) => getCPD(b) < getCPD(a) ? b : a);
  box.innerHTML = `<dl class="num">
    <div><dt>Spesa totale</dt><dd>${fmtEur(spent)}</dd></div>
    <div><dt>Durata media</dt><dd>${fmtDuration(Math.round(days / retired.length))}</dd></div>
    <div><dt>Costo medio al giorno</dt><dd>${fmtEur(spent / days)}</dd></div>
    <div><dt>Il più ammortizzato</dt><dd>${escapeHtml(best.product)}</dd></div>
  </dl>`;
}

// Details are built only when a row opens: a long list stays light
function toggleProduct(id) {
  const opening = openId !== id;
  openId = opening ? id : null;
  document.querySelectorAll('#productList .product').forEach(el => {
    const on = el.dataset.id === openId;
    if (on) {
      const item = items.find(i => i.id === id);
      const body = el.querySelector('.product-body > div');
      body.innerHTML = item ? detailHtml(item) : '';
      applyDataStyles(body);
      void body.offsetHeight; // lay out the closed state first, so it can animate open
    }
    el.classList.toggle('open', on);
    el.querySelector('.product-head').setAttribute('aria-expanded', on);
  });
}
// Bring a product into view, whatever tab, filter or search is active
function showProduct(id) {
  const item = items.find(i => i.id === id);
  if (!item) return;
  view = item.retired ? 'retired' : 'active';
  if (!getFilteredItems().includes(item)) resetFilters();
  openId = id;
  render();
  const el = [...document.querySelectorAll('#productList .product')].find(e => e.dataset.id === id);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  el.classList.add('pulse');
}
function setFilterCategory(cat) { filterCategory = cat; localStorage.setItem('filterCategory', cat); }
function resetFilters() {
  setFilterCategory('all');
  searchText = field('searchInput').value = '';
}

// A product known as "not there yet" that now is: worth a small celebration.
// The list of the ones being waited for lives only on this device
function checkGoals() {
  const waiting = items.filter(i => !i.retired && getCPD(i) > GOAL).map(i => i.id);
  let before = [];
  try { before = JSON.parse(localStorage.getItem('goal_watch')) || []; } catch(_) {}
  if (!Array.isArray(before)) before = [];
  const next = JSON.stringify(waiting);
  if (next === JSON.stringify(before)) return;
  try { localStorage.setItem('goal_watch', next); } catch(_) { return; } // not stored: it would celebrate forever
  const reached = items.filter(i => !i.retired && getCPD(i) <= GOAL && before.includes(i.id));
  if (!reached.length) return;
  splash();
  notify(reached.length === 1 ? 'Traguardo! "' + reached[0].product + '" è ammortizzato: costa ' + fmt(GOAL) + ' € al giorno o meno' : 'Traguardo! ' + reached.length + ' prodotti sono ora ammortizzati',
    'success', 9000, { label: 'Vedi', run: () => showProduct(reached[0].id) });
}

// The CSP forbids inline style attributes, so rendered markup carries data-css
// and the styles are applied through the CSSOM, which the CSP allows
function applyDataStyles(root) {
  root.querySelectorAll('[data-css]').forEach(el => {
    el.style.cssText = el.getAttribute('data-css');
    el.removeAttribute('data-css');
  });
}

// Typing in the search box only touches the list
function renderSearch() {
  const before = rowPositions();
  renderList();
  applyDataStyles(field('productList'));
  animateRows(before);
}

function render() {
  document.body.classList.toggle('no-items', !items.length);
  // Rebuilding the markup must not drop the keyboard focus
  const a = document.activeElement;
  const focused = a && a.closest('main') && a.dataset.action ? { ...a.dataset } : null;
  const before = rowPositions();
  // Each section renders independently: one bad record must not blank the whole app
  let failed = false;
  for (const fn of [renderToolbar, renderSummary, renderCategories, renderScale, renderRetiredSummary, renderList, checkGoals]) {
    try { fn(); } catch(e) { failed = true; console.error(e); }
  }
  applyDataStyles(document);
  if (focused) {
    const el = [...document.querySelectorAll('main [data-action]')].find(e => e.dataset.action === focused.action && e.dataset.id === focused.id && e.dataset.arg === focused.arg);
    if (el) el.focus({ preventScroll: true });
  }
  animateRows(before);
  if (failed) notify('Errore di visualizzazione: alcuni dati potrebbero non essere mostrati.', 'error');
}

// ---- EASTER EGG: 7 tap veloci sul logo ----
let logoTaps = 0, logoTapTimer = null;
function handleLogoTap() {
  clearTimeout(logoTapTimer);
  logoTapTimer = setTimeout(() => { logoTaps = 0; }, 600);
  if (++logoTaps < 7) return;
  logoTaps = 0;
  const logo = document.querySelector('header h1 .logo');
  logo.classList.remove('spin');
  void logo.offsetWidth; // restart the animation
  logo.classList.add('spin');
  splash();
  const total = items.reduce((s,i) => s + i.price, 0);
  const coffees = Math.floor(total / 1.2);
  const best = [...items].sort((a,b) => getCPD(a) - getCPD(b))[0];
  notify('☕ Con i tuoi acquisti tech avresti comprato ' + coffees.toLocaleString('it-IT') + ' caffè al bar.' +
    (best ? ' 🏆 Campione di ammortamento: "' + best.product + '" a ' + fmt(getCPD(best),2) + ' €/g.' : ''), 'success', 7000);
}

// ---- UI EVENTS (delegation: the CSP forbids inline on* handlers) ----
const CLICK_ACTIONS = {
  setTheme: el => setTheme(el.dataset.arg),
  toggleSettings: () => toggleSettings(),
  openSync: () => toggleSettings(),
  closeSettings: () => closeSettings(),
  openModal: () => openModal(),
  configureSync: () => configureSync(),
  doSync: () => doSync(),
  confirmPull: () => confirmPull(),
  pushToGist: () => pushToGist(),
  disconnectSync: () => disconnectSync(),
  setPassphrase: () => setPassphrase(),
  removePassphrase: () => removePassphrase(),
  exportBackup: () => exportBackup(),
  exportJSON: () => exportJSON(),
  importJSON: () => importJSON(),
  exportCSV: () => exportCSV(),
  closeModal: () => closeModal(),
  closeConfirm: el => closeConfirm(el.dataset.arg === 'true'),
  setView: el => { view = el.dataset.arg; openId = null; render(); },
  filterCategory: el => { setFilterCategory(el.dataset.arg); render(); },
  clearFilters: () => { resetFilters(); render(); },
  toggleProduct: el => toggleProduct(el.dataset.id),
  tapGoal: el => tapGoal(el),
  backToday: () => { if (scrub) { scrub.curve.querySelector('.scrub-dot').focus({ preventScroll: true }); moveScrub(scrub, scrub.c.days); } },
  showProduct: el => showProduct(el.dataset.id),
  edit: el => openModal(el.dataset.id),
  retire: el => retireProduct(el.dataset.id),
  delete: el => deleteProduct(el.dataset.id),
};
const CHANGE_ACTIONS = {
  sortBy: el => { sortBy = el.value; localStorage.setItem('sortBy', el.value); render(); },
  status: () => updateForm(),
};
// Own-property lookup only: an attribute value like "constructor" must not hit
// Object.prototype, and a misspelled action is reported instead of ignored
function lookupAction(table, kind, name) {
  if (Object.hasOwn(table, name)) return table[name];
  console.warn('Unknown ' + kind + ': ' + name);
  return null;
}
function handleClickAction(e) {
  const el = e.target.closest('[data-action]');
  const fn = el && lookupAction(CLICK_ACTIONS, 'data-action', el.dataset.action);
  if (fn) fn(el, e);
}
function handleChangeAction(e) {
  const name = e.target.dataset && e.target.dataset.change;
  const fn = name !== undefined && lookupAction(CHANGE_ACTIONS, 'data-change', name);
  if (fn) fn(e.target, e);
}

// ---- UPDATE NOTIFICATION ----
function showUpdateToast(reg) {
  if (document.getElementById('updateToast')) return;
  const toast = document.createElement('div');
  toast.id = 'updateToast';
  toast.className = 'toast update-toast';
  const msg = document.createElement('span');
  msg.textContent = 'Nuova versione disponibile';
  const btn = document.createElement('button');
  btn.textContent = 'Aggiorna';
  btn.addEventListener('click', () => {
    if (reg.waiting) reg.waiting.postMessage('SKIP_WAITING');
    toast.remove();
  });
  toast.append(msg, btn);
  document.body.appendChild(toast);
}

// ---- INIT ----
async function init() {
  document.addEventListener('click', handleClickAction);
  document.addEventListener('change', handleChangeAction);
  for (const [id, close] of [['modalOverlay', closeModal], ['settingsOverlay', closeSettings]]) {
    field(id).addEventListener('click', e => { if (e.target === e.currentTarget) close(); });
  }
  field('productForm').addEventListener('submit', e => { e.preventDefault(); saveProduct(); });
  field('productForm').addEventListener('input', updateForm);
  field('searchInput').addEventListener('input', e => { searchText = e.target.value; renderSearch(); });
  initGoalMarker();
  initScrub();
  field('scale').addEventListener('pointerover', handleScaleHover);
  field('scale').addEventListener('pointerleave', handleScaleHover);
  document.getElementById('fileInput').addEventListener('change', handleImport);
  document.addEventListener('keydown', handleGlobalKeydown);
  document.querySelector('header h1 .logo').addEventListener('click', handleLogoTap);
  const loaded = load();
  if (!loaded) {
    // No local data: start empty. The epoch timestamp marks this untouched
    // state so a sync configured later never pushes it over a real Gist
    if (!getSyncConfig()) {
      items = [];
      dataLastModified = SEED_TIMESTAMP;
      save();
    }
  }
  updateSyncUI();
  updateBackupUI();
  // Entrance animations play once, not at every re-render
  document.body.classList.add('intro');
  setTimeout(() => document.body.classList.remove('intro'), 1600);
  render();
  let scaleWidth = field('scale').clientWidth;
  new ResizeObserver(() => {
    const w = field('scale').clientWidth;
    if (w && w !== scaleWidth) { scaleWidth = w; renderScale(); }
  }).observe(field('scale'));
  // The wave costs nothing when it cannot be seen
  new IntersectionObserver(([e]) => field('wave').classList.toggle('paused', !e.isIntersecting)).observe(field('wave'));

  // Reconcile with remote if sync configured (takes the newer side). Not awaited:
  // a slow or captive network must not delay the listeners and the service worker
  if (getSyncConfig()) doSync();

  // Coming back to a PWA left open: refresh day counts and pick up changes made
  // on other devices before the next local edit pushes over them
  let lastResumeSync = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    render();
    if (getSyncConfig() && !pushTimer && !syncRunning && Date.now() - lastResumeSync > 60000) {
      lastResumeSync = Date.now();
      doSync();
    }
  });
  window.addEventListener('online', () => {
    if (getSyncConfig()) doSync(); // also retries a push that failed offline
  });

  // Keep multiple tabs in sync
  window.addEventListener('storage', (e) => {
    if (e.key !== 'diluizione_data' || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue);
      if (document.getElementById('modalOverlay').classList.contains('active')) closeModal();
      items = normalizeItems(parsed.items || parsed);
      deleted = normalizeDeleted(parsed.deleted);
      dataLastModified = parsed.lastModified || dataLastModified;
      render();
    } catch(_) {}
  });

  // Register service worker + new-version notification
  if ('serviceWorker' in navigator) {
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker.register('./sw.js').then(reg => {
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            showUpdateToast(reg);
          }
        });
      });
    }).catch(() => {});
  }
}

init();
