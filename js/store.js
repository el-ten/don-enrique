// Base local del celular: configuración, última copia de la planilla y cola de cambios pendientes.
//
// Todo se guarda en IndexedDB, pero en el iPhone esa base a veces tarda en abrir, da error o se cierra sola cuando la app vuelve del
// segundo plano. Por eso:
//  · lo que se carga sin señal se anota PRIMERO en un respaldo instantáneo (localStorage) y recién después en la base principal;
//  · la última copia de la planilla también queda en una segunda copia (Cache Storage);
//  · si la base falla se abre una conexión nueva y se reintenta; nunca se queda esperando para siempre;
//  · al arrancar, lo de la base y lo del respaldo se juntan (sin repetir lo que ya se subió), así nada queda "escondido".
import { buildBook } from './model.js';
import { uid8 } from './util.js';
import * as diag from './diag.js';

const DB_NAME = 'de-main';
const DB_VER = 2;
const OPEN_TIMEOUTS = [3000, 4000, 6000]; // intentos de abrir la base (ms): si no responde, se vuelve a intentar con una conexión nueva
const TX_TIMEOUT = 8000;                  // una operación que no termina en este tiempo se cuenta como fallida
const DEAD_RETRY_MS = 20000;              // con la base caída, no se insiste en cada operación: se reintenta cada tanto
const K_CFG = 'de-mirror-config', K_OPS = 'de-mirror-ops', K_GONE = 'de-mirror-gone';
const SNAP_CACHE = 'de-data-v1';
const GONE_MAX = 400;

let db = null, opening = null, deadSince = 0;
const mem = { kv: new Map(), files: new Map() }; // por si la base no anda: se sigue trabajando mientras la app está abierta
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ IndexedDB con reintentos
function openOnce(ms) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('Este celular no tiene IndexedDB'));
    let done = false, r;
    const timer = setTimeout(() => { if (done) return; done = true; reject(new Error('La base local no respondió al abrir')); }, ms);
    try { r = indexedDB.open(DB_NAME, DB_VER); } catch (e) { clearTimeout(timer); return reject(e); }
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'id' });
      // archivos de las facturas (foto o PDF): se guardan en el celular hasta que suben a Drive y quedan como copia para verlos sin señal
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'key' });
    };
    r.onsuccess = () => {
      const d = r.result;
      if (done) { try { d.close(); } catch { /* ya no hace falta */ } return; } // llegó tarde: se cerró por timeout
      done = true; clearTimeout(timer);
      d.onclose = () => { if (db === d) db = null; };
      d.onversionchange = () => { try { d.close(); } catch { /* ya está cerrada */ } if (db === d) db = null; };
      resolve(d);
    };
    r.onerror = () => { if (done) return; done = true; clearTimeout(timer); reject(r.error || new Error('Error al abrir la base local')); };
    r.onblocked = () => { /* otra pestaña con la base abierta: se sigue esperando hasta el timeout */ };
  });
}

function dropDB() { const d = db; db = null; if (d) { try { d.close(); } catch { /* ya está cerrada */ } } }

async function getDB() {
  if (db) return db;
  if (opening) return opening;
  if (deadSince && Date.now() - deadSince < DEAD_RETRY_MS) throw new Error('La base local no está disponible');
  opening = (async () => {
    let last;
    for (let i = 0; i < OPEN_TIMEOUTS.length; i++) {
      const t0 = performance.now();
      try {
        const d = await openOnce(OPEN_TIMEOUTS[i]);
        db = d; deadSince = 0;
        diag.log('base', `abrió en ${Math.round(performance.now() - t0)} ms${i ? ` (intento ${i + 1})` : ''}`);
        return d;
      } catch (e) {
        last = e;
        diag.log('base', `no abrió (intento ${i + 1}): ${e && e.name}: ${e && e.message}`);
        if (i < OPEN_TIMEOUTS.length - 1) await sleep(300 * (i + 1));
      }
    }
    deadSince = Date.now();
    throw last;
  })();
  try { return await opening; } finally { opening = null; }
}

// Una operación sobre la base: si la conexión quedó mal (iPhone: "la conexión se está cerrando"), se abre otra y se vuelve a intentar.
async function run(storeName, mode, fn) {
  let last;
  for (let i = 0; i < 2; i++) {
    const d = await getDB(); // si no hay base, falla enseguida (quien llama decide qué respaldo usar)
    try {
      return await new Promise((resolve, reject) => {
        let t, out;
        try { t = d.transaction(storeName, mode); } catch (e) { return reject(e); }
        const timer = setTimeout(() => reject(new Error('La base local no respondió')), TX_TIMEOUT);
        const fin = (f, v) => { clearTimeout(timer); f(v); };
        t.oncomplete = () => fin(resolve, out && typeof out === 'object' && 'result' in out ? out.result : out);
        t.onerror = () => fin(reject, t.error || new Error('Error de la base local'));
        t.onabort = () => fin(reject, t.error || new Error('Operación cancelada'));
        try { out = fn(t.objectStore(storeName)); } catch (e) { fin(reject, e); try { t.abort(); } catch { /* ya cerró */ } }
      });
    } catch (e) {
      last = e;
      diag.log('base', `falló (${mode} en ${storeName}): ${e && e.name}: ${e && e.message}`);
      if (db === d) dropDB();
      await sleep(150);
    }
  }
  throw last;
}

// Lectura/escritura de la base. Las lecturas devuelven undefined si no hay nada y tiran error si la base falla.
const kvGet = (k) => run('kv', 'readonly', (s) => s.get(k));
const kvSet = async (k, v) => { mem.kv.set(k, v); await run('kv', 'readwrite', (s) => s.put(v, k)); };
const outboxAll = () => run('outbox', 'readonly', (s) => s.getAll());
const outboxPut = (op) => run('outbox', 'readwrite', (s) => s.put(op));
const outboxDelete = (id) => run('outbox', 'readwrite', (s) => s.delete(id));

async function fileAll() {
  try {
    const all = await run('files', 'readonly', (s) => s.getAll());
    const keys = new Set(all.map((f) => f.key));
    return [...all, ...[...mem.files.values()].filter((f) => !keys.has(f.key))];
  } catch { return [...mem.files.values()]; }
}
async function filePut(rec) {
  try { await run('files', 'readwrite', (s) => s.put(rec)); mem.files.delete(rec.key); } catch { mem.files.set(rec.key, rec); }
}
async function fileGet(key) {
  try { const v = await run('files', 'readonly', (s) => s.get(key)); return v || mem.files.get(key); } catch { return mem.files.get(key); }
}
async function fileDelete(key) {
  mem.files.delete(key);
  try { await run('files', 'readwrite', (s) => s.delete(key)); } catch { /* si no estaba o la base falla, no hay nada más para borrar */ }
}

// ------------------------------------------------------------------ respaldos
const ls = {
  get(k) { try { const s = localStorage.getItem(k); return s ? JSON.parse(s) : null; } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { diag.log('respaldo', `no se pudo guardar ${k}: ${e && e.name}`); return false; } },
};
const snapUrl = (mode) => new URL(`__datos/planilla-${mode}.json`, document.baseURI).href;
async function snapRespaldoGuardar(mode, snap) {
  try {
    if (typeof caches === 'undefined') return false;
    const c = await caches.open(SNAP_CACHE);
    await c.put(snapUrl(mode), new Response(JSON.stringify(snap), { headers: { 'Content-Type': 'application/json' } }));
    return true;
  } catch (e) { diag.log('respaldo', `no se pudo guardar la copia de la planilla: ${e && e.name}`); return false; }
}
async function snapRespaldoLeer(mode) {
  try {
    if (typeof caches === 'undefined') return null;
    const r = await (await caches.open(SNAP_CACHE)).match(snapUrl(mode));
    return r ? await r.json() : null;
  } catch { return null; }
}

let seq = 0;

export const store = {
  config: { mode: null, url: '', token: '' }, // mode: null | 'demo' | 'live'
  snapshot: null,          // { at, tables, cfg, serverTime }
  ops: [],                 // cola de cambios (de la modalidad actual)
  book: buildBook(null, []),
  online: typeof navigator === 'undefined' || navigator.onLine !== false,
  sync: { state: 'idle', lastSync: null, error: null, offline: false }, // idle | syncing | error
  listeners: new Set(),
  persistent: false,
  // Cómo está la base del celular. degraded = no se pudo guardar en la base principal (lo pendiente igual queda en el respaldo).
  health: { degraded: false, idb: 'sin abrir', snapFrom: 'ninguna', opsFromBackup: 0, recovered: false, note: '' },

  setHealth(patch) {
    const before = JSON.stringify(this.health);
    Object.assign(this.health, patch);
    this.persistent = !this.health.degraded && this.health.idb === 'ok';
    if (JSON.stringify(this.health) !== before) this.emit();
  },

  async init() {
    const t0 = performance.now();
    try { diag.log('arranque', `visible=${document.visibilityState} señal=${navigator.onLine}`); } catch { /* el registro es opcional */ }
    // 1) configuración (la base; si no responde, el respaldo)
    let cfg = null, cfgDeBase = true;
    try { cfg = await kvGet('config'); this.health.idb = 'ok'; } catch { cfgDeBase = false; this.health.idb = 'caída'; this.health.degraded = true; }
    const cfgRespaldo = ls.get(K_CFG);
    if (!cfg && cfgRespaldo) { cfg = cfgRespaldo; diag.log('arranque', 'la configuración se recuperó del respaldo'); this.health.recovered = true; }
    if (cfg) this.config = { ...this.config, ...cfg };
    // 2) copia de la planilla y cambios pendientes
    await this.loadMode();
    this.persistent = !this.health.degraded && this.health.idb === 'ok';
    diag.log('arranque', `listo en ${Math.round(performance.now() - t0)} ms · modo=${this.config.mode || '-'} · pendientes=${this.ops.length} · planilla=${this.health.snapFrom}${this.health.degraded ? ' · BASE CON PROBLEMAS' : ''}`);
    this.rebuild();
    // 3) si algo se recuperó del respaldo, se vuelve a guardar en la base principal
    if (!cfgDeBase || this.health.degraded || this.health.recovered || this.health.opsFromBackup || this.health.snapFrom === 'respaldo') this.curar();
  },

  async loadMode() {
    const m = this.config.mode;
    let snap = null, snapFrom = 'ninguna', delaBase = null;
    if (m) {
      try { snap = (await kvGet(`snap:${m}`)) || null; if (snap) snapFrom = 'base'; } catch { this.health.degraded = true; }
      if (!snap) { snap = await snapRespaldoLeer(m); if (snap) { snapFrom = 'respaldo'; diag.log('arranque', 'la copia de la planilla se recuperó del respaldo'); } }
      try { delaBase = (await outboxAll()).filter((o) => o.mode === m); } catch { delaBase = null; this.health.degraded = true; }
    }
    // cambios pendientes: los de la base más los del respaldo, sin los que ya se subieron o se descartaron
    const gone = new Set(ls.get(K_GONE) || []);
    const byId = new Map();
    for (const o of delaBase || []) if (!gone.has(o.id)) byId.set(o.id, o);
    let delRespaldo = 0;
    const resp = m ? ((ls.get(K_OPS) || {})[m] || []) : [];
    for (const o of resp) {
      if (!o || !o.id || gone.has(o.id)) continue;
      if (!byId.has(o.id)) delRespaldo++;
      byId.set(o.id, o); // el respaldo se escribe antes que la base: si hay dos versiones, la del respaldo es la más nueva
    }
    if (delRespaldo) diag.log('arranque', `${delRespaldo} cambio(s) pendiente(s) recuperado(s) del respaldo`);
    this.ops = [...byId.values()].sort((a, b) => a.seq - b.seq);
    seq = this.ops.reduce((x, o) => Math.max(x, o.seq || 0), 0);
    this.snapshot = snap;
    let meta = null;
    if (m) { try { meta = await kvGet(`meta:${m}`); } catch { /* sin fecha de última lectura */ } }
    this.sync.lastSync = meta ? meta.lastSync : (snap ? snap.at : null);
    Object.assign(this.health, { snapFrom, opsFromBackup: delRespaldo });
    if (delRespaldo) this.health.recovered = true;
    this.respaldarCambios();
  },

  // Vuelve a guardar en la base principal lo que sólo estaba en el respaldo (no frena el arranque).
  async curar() {
    try {
      const m = this.config.mode;
      await kvSet('config', this.config);
      if (m) {
        for (const o of this.ops) await outboxPut(o);
        if (this.snapshot) { await kvSet(`snap:${m}`, this.snapshot); }
      }
      this.health.degraded = false; this.health.idb = 'ok'; this.health.opsFromBackup = 0; this.health.recovered = false; this.health.note = '';
      this.persistent = true;
      diag.log('base', 'se volvió a guardar todo en la base principal');
      this.emit();
    } catch (e) { this.setHealth({ degraded: true, idb: 'caída' }); }
  },

  // Al volver de segundo plano: la conexión vieja puede estar muerta. Se cierra y se abre una nueva; si había quedado algo sin guardar, se guarda.
  async reabrir() {
    dropDB(); deadSince = 0;
    try { await getDB(); this.health.idb = 'ok'; } catch { this.setHealth({ degraded: true, idb: 'caída' }); return false; }
    if (this.health.degraded || this.health.recovered) await this.curar();
    else this.setHealth({ idb: 'ok' });
    return true;
  },

  async setConfig(patch) {
    const modeChanged = patch.mode !== undefined && patch.mode !== this.config.mode;
    this.config = { ...this.config, ...patch };
    ls.set(K_CFG, this.config);
    try { await kvSet('config', this.config); } catch { this.setHealth({ degraded: true }); }
    if (modeChanged) await this.loadMode();
    this.rebuild();
  },

  async saveSnapshot(snap) {
    this.snapshot = snap;
    this.sync.lastSync = new Date().toISOString();
    this.health.snapFrom = 'base';
    this.rebuild(); // primero se muestra; guardar en el celular no puede dejar la pantalla sin datos
    const m = this.config.mode;
    if (!m) return;
    let bien = true;
    try { await kvSet(`snap:${m}`, snap); await kvSet(`meta:${m}`, { lastSync: this.sync.lastSync }); } catch { bien = false; }
    await snapRespaldoGuardar(m, snap);
    if (!bien) this.setHealth({ degraded: true });
    else if (this.health.degraded) await this.curar(); // la base volvió a andar: se guarda también lo que había quedado solo en el respaldo
  },

  // La planilla se consultó y no cambió nada: solo se anota la hora, sin redibujar la pantalla.
  async touchSync() {
    this.sync.lastSync = new Date().toISOString();
    if (this.config.mode) { try { await kvSet(`meta:${this.config.mode}`, { lastSync: this.sync.lastSync }); } catch { /* no es importante */ } }
  },

  rebuild() {
    this.book = buildBook(this.snapshot, this.ops.filter((o) => !o.failed));
    this.emit();
  },

  // Respaldo de los cambios pendientes: instantáneo y por modalidad (demo / real).
  respaldarCambios() {
    const m = this.config.mode;
    if (!m) return true;
    const todo = ls.get(K_OPS) || {};
    todo[m] = this.ops;
    return ls.set(K_OPS, todo);
  },
  _tumbas(ids) {
    const gone = ls.get(K_GONE) || [];
    gone.push(...ids);
    ls.set(K_GONE, gone.slice(-GONE_MAX));
  },

  // Agrega cambios a la cola (con id propio para que el servidor no los duplique).
  // Orden: 1) respaldo instantáneo, 2) se ve en pantalla, 3) base principal. Si la base falla, el cambio no se pierde.
  async enqueue(specs) {
    const mode = this.config.mode;
    const nuevos = specs.map((s) => ({ id: `${Date.now().toString(36)}-${uid8()}`, seq: ++seq, mode, ts: new Date().toISOString(), ...s }));
    this.ops.push(...nuevos);
    const enRespaldo = this.respaldarCambios();
    this.rebuild();
    let enBase = true;
    for (const op of nuevos) { try { await outboxPut(op); } catch { enBase = false; } }
    if (!enBase) this.setHealth({ degraded: true, idb: 'caída', note: enRespaldo ? '' : 'sin-respaldo' });
    else if (this.health.degraded) this.curar();
    if (this.afterEnqueue) this.afterEnqueue();
  },

  async removeOps(ids) {
    const set = new Set(ids);
    this.ops = this.ops.filter((o) => !set.has(o.id));
    this._tumbas(ids); this.respaldarCambios(); // primero el respaldo, así un cambio ya subido no vuelve a aparecer
    for (const id of ids) { try { await outboxDelete(id); } catch { /* quedó en la base, pero el respaldo ya sabe que no va más */ } }
  },
  async markFailed(id, error) {
    const op = this.ops.find((o) => o.id === id);
    if (!op) return;
    op.failed = true; op.error = error;
    this.respaldarCambios();
    try { await outboxPut(op); } catch { /* queda en el respaldo */ }
  },
  async retryFailed() {
    for (const op of this.ops) if (op.failed) { op.failed = false; op.error = ''; try { await outboxPut(op); } catch { /* queda en el respaldo */ } }
    this.respaldarCambios();
    this.rebuild();
  },
  async discard(id) {
    const op = this.ops.find((o) => o.id === id);
    await this.removeOps([id]);
    // si era el alta de una factura que no llegó a subirse, su archivo tampoco hace falta
    if (op && op.tk === 'docs' && op.t === 'append' && op.rec) await this.removeFile(op.rec['ID documento']);
    this.rebuild();
  },

  // ---- archivos de las facturas ----
  // rec: { docId, name, mime, size, buf (ArrayBuffer), w?, h?, uploaded, replace? } — se guarda por modalidad (demo / real).
  async putFile(rec) { await filePut({ ...rec, key: `${this.config.mode}:${rec.docId}`, mode: this.config.mode }); },
  async getFile(docId) { return (await fileGet(`${this.config.mode}:${docId}`)) || null; },
  async removeFile(docId) { await fileDelete(`${this.config.mode}:${docId}`); },
  async pendingFiles() { return (await fileAll()).filter((f) => f.mode === this.config.mode && !f.uploaded); },
  async markFileUploaded(docId) {
    const f = await this.getFile(docId);
    if (f) await filePut({ ...f, uploaded: true, replace: false });
  },

  pending() { return this.ops.filter((o) => !o.failed).length; },
  failed() { return this.ops.filter((o) => o.failed); },

  async getKV(k) { try { const v = await kvGet(k); return v === undefined ? mem.kv.get(k) : v; } catch { return mem.kv.get(k); } },
  async setKV(k, v) { try { await kvSet(k, v); } catch { mem.kv.set(k, v); } },

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit() { for (const fn of this.listeners) { try { fn(); } catch (e) { console.error(e); diag.log('pantalla', e); } } },
};
