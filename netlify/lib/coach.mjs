// AGX Coach (indicador de ATAS): claves personales y operaciones que llegan desde ATAS.
//   coach/claves/<sha256 de la clave>  -> { id, creado }            (para encontrar al alumno a partir de su clave)
//   u/<id>/coach-clave                 -> { hash, creado, ultimaVez, version }
//   u/<id>/coach                       -> [ operaciones recibidas de ATAS, cada una con 'recibido' ]
// Las operaciones del Coach se guardan aparte del diario y se mezclan al leerlo (GET /api/datos) y al guardarlo
// (PUT /api/datos). Así el navegador del alumno, que sube el diario entero, nunca borra una operación que todavía no había visto.
import { createHash, randomBytes } from 'node:crypto';
import { ERRORES } from './plan.mjs';

export const MAX_OPS_COACH = 3000;   // operaciones del Coach que se conservan por alumno
export const MAX_OPS_ENVIO = 200;    // operaciones por envío
const PREFIJO = 'agx_';

export const hashClave = (clave) => createHash('sha256').update(String(clave)).digest('hex');
export const nuevaClave = () => PREFIJO + randomBytes(24).toString('base64url');
export const pareceClave = (v) => typeof v === 'string' && v.startsWith(PREFIJO) && /^[\w-]{20,80}$/.test(v);

export function claveDeCabecera(req) {
  const h = req.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m && pareceClave(m[1]) ? m[1] : null;
}

// Crea una clave nueva para el alumno y anula la anterior. Devuelve la clave en claro (solo se enseña una vez).
export async function crearClaveCoach(store, id) {
  const previa = await store.get(`u/${id}/coach-clave`, { type: 'json' });
  if (previa?.hash) await store.delete(`coach/claves/${previa.hash}`);
  const clave = nuevaClave();
  const hash = hashClave(clave);
  const creado = new Date().toISOString();
  await store.setJSON(`coach/claves/${hash}`, { id, creado });
  await store.setJSON(`u/${id}/coach-clave`, { hash, creado, ultimaVez: null, version: null });
  return { clave, creado };
}

export async function borrarClaveCoach(store, id) {
  const previa = await store.get(`u/${id}/coach-clave`, { type: 'json' });
  if (previa?.hash) await store.delete(`coach/claves/${previa.hash}`);
  await store.delete(`u/${id}/coach-clave`);
}

export async function estadoClaveCoach(store, id) {
  const c = await store.get(`u/${id}/coach-clave`, { type: 'json' });
  return c ? { conectado: true, creado: c.creado, ultimaVez: c.ultimaVez || null, version: c.version || null } : { conectado: false };
}

// Quién es el dueño de una clave (null si no existe o se anuló)
export async function alumnoDeClave(store, clave) {
  const hash = hashClave(clave);
  const r = await store.get(`coach/claves/${hash}`, { type: 'json' });
  if (!r?.id) return null;
  const actual = await store.get(`u/${r.id}/coach-clave`, { type: 'json' });
  if (!actual || actual.hash !== hash) return null;
  return { id: r.id, registro: actual };
}

export async function marcarUsoCoach(store, id, registro, version) {
  await store.setJSON(`u/${id}/coach-clave`, { ...registro, ultimaVez: new Date().toISOString(), version: version ? String(version).slice(0, 20) : registro.version || null });
}

/* ---------- Operaciones ---------- */
const fechaEn = (ts, zona) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: zona || 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
};
// La misma regla que el import de Excel de la web (impSesion)
function sesionDe(ts) {
  let h;
  try { h = parseInt(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date(ts)), 10) % 24; }
  catch { h = new Date(ts).getUTCHours() - 5; }
  if (h >= 8 && h < 17) return 'NY';
  if (h >= 2 && h < 8) return 'Londres';
  return 'Asia';
}
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)) ? Number(v) : null);
const r2 = (v) => Math.round(v * 100) / 100;
const ts = (v) => { const n = num(v); return n != null && n > 1.5e12 && n < 4.1e12 ? Math.round(n) : null; }; // milisegundos entre 2017 y 2099

// Valida y normaliza una operación enviada por el Coach. Devuelve null si no vale.
export function normalizarOpCoach(o, zona) {
  if (!o || typeof o !== 'object') return null;
  const hEnt = ts(o.hEnt), hSal = ts(o.hSal);
  const inst = String(o.inst || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  const dir = o.dir === 'L' || o.dir === 'C' ? o.dir : null;
  const ct = num(o.ct), usd = num(o.usd);
  const clave = String(o.clave || '').slice(0, 200);
  if (!hEnt || !inst || !dir || !(ct > 0) || ct > 1000 || usd == null || Math.abs(usd) > 1e6 || !clave) return null;
  const t = {
    fecha: fechaEn(hEnt, zona), sesion: sesionDe(hEnt), inst, dir, ct, usd: r2(usd),
    hEnt, hSal: hSal && hSal >= hEnt ? hSal : null,
    pEnt: num(o.pEnt), pSal: num(o.pSal), com: num(o.com) != null ? r2(Math.abs(num(o.com))) : 0,
    setup: '', nota: '', comentario: '', ejemplo: false, origen: 'coach', clave: 'coach|' + clave,
  };
  const pts = num(o.pts); if (pts != null) t.pts = Math.round(pts * 1e4) / 1e4;
  const stop = num(o.stop); if (stop != null && stop > 0) t.stop = r2(stop);
  const riesgo = num(o.riesgo); if (riesgo != null && riesgo > 0) t.riesgo = r2(riesgo);
  if (o.cuenta) t.cuenta = String(o.cuenta).slice(0, 40);
  // Errores que el Coach vio en directo (revancha, sobreoperar, sin stop...): solo los del catálogo del diario
  if (Array.isArray(o.errores)) { const e = [...new Set(o.errores.map(String).filter((x) => ERRORES[x]))]; if (e.length) t.errores = e; }
  return t;
}

// Añade operaciones al almacén del Coach (sin duplicar por clave). Devuelve cuántas eran nuevas.
export async function guardarOpsCoach(store, id, ops) {
  const k = `u/${id}/coach`;
  const lista = (await store.get(k, { type: 'json' })) || [];
  const claves = new Set(lista.map((t) => t.clave));
  const ahora = Date.now();
  let nuevas = 0;
  ops.forEach((t, i) => {
    if (claves.has(t.clave)) return;
    claves.add(t.clave);
    lista.push({ ...t, id: 'c' + ahora.toString(36) + i.toString(36), recibido: ahora });
    nuevas++;
  });
  if (nuevas) await store.setJSON(k, lista.slice(-MAX_OPS_COACH));
  return nuevas;
}

// Mezcla en el diario las operaciones del Coach que este diario todavía no había visto (recibidas después de datos.coachHasta).
// Las que el alumno ya vio y luego borró no vuelven. Devuelve true si ha cambiado algo.
export function mezclarOpsCoach(datos, opsCoach) {
  if (!datos || !Array.isArray(datos.trades) || !Array.isArray(opsCoach) || !opsCoach.length) return false;
  const hasta = Number(datos.coachHasta) || 0;
  const claves = new Set(datos.trades.map((t) => t.clave).filter(Boolean));
  let max = hasta, cambio = false;
  for (const t of opsCoach) {
    if (!(t.recibido > hasta)) continue;
    if (t.recibido > max) max = t.recibido;
    if (claves.has(t.clave)) continue;
    // Ya la tenía (importada a mano desde ATAS): mismo instrumento, sentido y contratos, entrada con menos de 2 s de diferencia
    if (datos.trades.some((x) => x.inst === t.inst && x.dir === t.dir && Number(x.ct) === t.ct && x.hEnt && Math.abs(x.hEnt - t.hEnt) < 2000 && (!x.cuenta || !t.cuenta || x.cuenta === t.cuenta))) continue;
    const { recibido, ...op } = t;
    datos.trades.push(op);
    claves.add(t.clave);
    cambio = true;
  }
  if (max > hasta) { datos.coachHasta = max; cambio = true; }
  return cambio;
}
