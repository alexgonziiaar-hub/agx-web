// AGX Coach: lo que usa el indicador de ATAS con la clave personal del alumno (cabecera Authorization: Bearer agx_...).
//   GET  /api/coach/plan         -> el plan de trading del alumno (sus reglas) para vigilarlas en directo
//   POST /api/coach/operaciones  -> operaciones cerradas en ATAS; entran solas en su diario
// La clave se crea y se anula desde el área de alumnos (/api/coach/clave, con la sesión de Discord).
import { getStore } from '@netlify/blobs';
import { planNormal, planGuardado } from '../lib/plan.mjs';
import { comprobarAcceso as comprobarAccesoDiscord } from '../lib/acceso.mjs';
import { claveDeCabecera, alumnoDeClave, marcarUsoCoach, normalizarOpCoach, guardarOpsCoach, MAX_OPS_ENVIO } from '../lib/coach.mjs';

const RECOMPROBAR_MS = 6 * 3600e3; // igual que la sesión web: cada 6 horas se vuelve a mirar el acceso en Discord
const MAX_CUERPO = 300e3;

function json(cuerpo, status = 200) {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export const crearManejadorCoach = (obtenerStore, opciones = {}) => async (req) => {
  const comprobarAcceso = opciones.comprobarAcceso || comprobarAccesoDiscord;
  const ruta = new URL(req.url).pathname.replace(/\/+$/, '');
  try {
    const clave = claveDeCabecera(req);
    if (!clave) return json({ error: 'sin_clave' }, 401);
    const store = obtenerStore();
    const al = await alumnoDeClave(store, clave);
    if (!al) return json({ error: 'clave_no_valida' }, 401);

    // ¿Sigue en la comunidad? Se comprueba como mucho cada 6 horas
    let registro = al.registro;
    if (Date.now() - (registro.comprobado || 0) > RECOMPROBAR_MS) {
      try {
        const a = await comprobarAcceso(al.id);
        registro = { ...registro, comprobado: Date.now(), acceso: a.acceso };
      } catch (e) {
        console.error('Coach: no se pudo comprobar el acceso:', e.message);
      }
    }
    if (registro.acceso === false) {
      await marcarUsoCoach(store, al.id, registro, req.headers.get('x-agx-coach'));
      return json({ error: 'sin_acceso' }, 403);
    }
    await marcarUsoCoach(store, al.id, registro, req.headers.get('x-agx-coach'));

    if (ruta === '/api/coach/plan' && req.method === 'GET') {
      const [datos, perfil] = await Promise.all([store.get(`u/${al.id}/datos`, { type: 'json' }), store.get(`u/${al.id}/perfil`, { type: 'json' })]);
      const plan = planNormal(datos?.plan);
      // De la cuenta de fondeo solo lo que sirve para avisar en directo
      const c = datos?.cuenta && typeof datos.cuenta === 'object' ? datos.cuenta : null;
      const n = (v) => { const x = Number(v); return isFinite(x) && x > 0 ? x : null; };
      const cuenta = c ? { firma: String(c.firma || '').slice(0, 60), limiteDiario: n(c.limiteDiario), ddMax: n(c.ddMax) } : null;
      return json({ nombre: perfil?.nombre || 'Alumno', guardado: planGuardado(plan), plan, cuenta });
    }

    if (ruta === '/api/coach/operaciones' && req.method === 'POST') {
      const txt = await req.text();
      if (txt.length > MAX_CUERPO) return json({ error: 'demasiado_grande' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch { return json({ error: 'datos_no_validos' }, 400); }
      const lista = Array.isArray(b?.operaciones) ? b.operaciones.slice(0, MAX_OPS_ENVIO) : null;
      if (!lista) return json({ error: 'datos_no_validos' }, 400);
      const datos = await store.get(`u/${al.id}/datos`, { type: 'json' });
      const zona = planNormal(datos?.plan).zona || 'Europe/Madrid';
      const ops = lista.map((o) => normalizarOpCoach(o, zona)).filter(Boolean);
      const nuevas = await guardarOpsCoach(store, al.id, ops);
      return json({ ok: true, recibidas: lista.length, validas: ops.length, nuevas });
    }

    return json({ error: 'no_encontrado' }, 404);
  } catch (e) {
    console.error('Error en el Coach:', e.message);
    return json({ error: 'error_interno' }, 500);
  }
};

export default crearManejadorCoach(() => getStore({ name: 'alumnos-agx', consistency: 'strong' }));

export const config = { path: ['/api/coach/plan', '/api/coach/operaciones'] };
