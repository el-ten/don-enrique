// Registro técnico chiquito: guarda en el celular los últimos avisos de la app (arranque, base local, errores) para poder ver qué pasó
// cuando algo anda raro. Se ve y se copia desde Ajustes. No sale del celular.
const KEY = 'de-diag';
const MAX = 80;
let buf = null;

function load() {
  if (buf) return buf;
  try { buf = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { buf = []; }
  if (!Array.isArray(buf)) buf = [];
  return buf;
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(buf)); } catch { /* sin lugar: no pasa nada */ } }

const texto = (d) => {
  if (d === undefined || d === null) return '';
  if (d && typeof d === 'object' && 'message' in d) return `${d.name || 'Error'}: ${d.message}`;
  return String(d);
};

export function log(tipo, detalle) {
  try {
    const b = load();
    b.push({ t: new Date().toISOString(), k: tipo, d: texto(detalle).slice(0, 300) });
    if (b.length > MAX) b.splice(0, b.length - MAX);
    save();
  } catch { /* el registro nunca debe romper la app */ }
}
export const entries = () => load().slice();
export const dump = () => load().map((e) => `${e.t.replace('T', ' ').slice(0, 19)} [${e.k}] ${e.d}`).join('\n');
export function clear() { buf = []; save(); }

export function installGlobalHandlers() {
  window.addEventListener('error', (e) => log('error', `${e.message || 'error'} (${String(e.filename || '').split('/').pop()}:${e.lineno || 0})`));
  window.addEventListener('unhandledrejection', (e) => log('promesa sin atajar', e.reason));
}
