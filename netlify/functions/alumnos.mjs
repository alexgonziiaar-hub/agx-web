// Área de alumnos AGX: entrada con Discord y datos privados de cada alumno.
//   /api/auth/login     -> manda al alumno a Discord para identificarse
//   /api/auth/callback  -> vuelve de Discord, comprueba el acceso y abre la sesión
//   /api/auth/salir     -> cierra la sesión
//   /api/yo             -> quién eres y si tienes acceso
//   /api/datos          -> GET / PUT del diario y el progreso del alumno
//   /api/captura?id=    -> GET / PUT / DELETE de las capturas de ATAS
//   /api/analisis       -> GET informes del plan / POST pedir un análisis al agente de IA
//   /api/descargas      -> indicadores AGX para ATAS (lista, o ?archivo= para bajarlo)
//   /api/admin/...      -> solo Alex: lista de alumnos, sus capturas, sus comentarios y sus informes
// Solo entra quien está en el servidor de Discord (y, si DISCORD_ROLES_ACCESO tiene IDs, quien tenga uno de esos roles).
import { getStore } from '@netlify/blobs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { idsAlumnos, leerInformes, listaInformes, generarInforme, fechaMadrid } from '../lib/analisis.mjs';
import { iaActiva } from '../lib/ia.mjs';
import { comprobarAcceso as comprobarAccesoDiscord } from '../lib/acceso.mjs';
import { crearClaveCoach, borrarClaveCoach, estadoClaveCoach, mezclarOpsCoach } from '../lib/coach.mjs';

const API = 'https://discord.com/api/v10';
const CLIENT_ID = process.env.DISCORD_CLIENT_ID || '1566860329240105080';
const COOKIE = 'agx_sesion';
const DIAS_SESION = 30;
const RECOMPROBAR_MS = 6 * 3600e3; // cada 6 horas se vuelve a mirar si sigue teniendo acceso
const MAX_DATOS = 2e6;
const MAX_CAPTURA = 4.5e6;
const ADMINS = () => String(process.env.ADMIN_IDS || '941007449681436752').split(',').map((x) => x.trim()).filter(Boolean);
const esAdmin = (id) => ADMINS().includes(id);
const idAlumno = (v) => (/^\d{5,25}$/.test(v || '') ? v : null);
const LIMITE_IA = Number(process.env.LIMITE_IA_DIA || 10); // análisis bajo demanda por alumno y día
const esFecha = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
let comprobarAcceso = comprobarAccesoDiscord; // las pruebas pueden cambiarlo (ver crearManejador)

const env = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta la variable de entorno ${k}`);
  return v;
};
const clave = () => createHmac('sha256', 'agx-sesion').update(env('DISCORD_CLIENT_SECRET')).digest();
const b64 = (s) => Buffer.from(s).toString('base64url');
const firma = (s) => createHmac('sha256', clave()).update(s).digest('base64url');

function json(cuerpo, status = 200, extra = {}) {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}
function redirigir(url, cookies = []) {
  const h = new Headers({ Location: url, 'Cache-Control': 'no-store' });
  cookies.forEach((c) => h.append('Set-Cookie', c));
  return new Response(null, { status: 302, headers: h });
}
const galleta = (nombre, valor, maxAge) =>
  `${nombre}=${valor}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

function leerCookies(req) {
  const out = {};
  (req.headers.get('cookie') || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return out;
}
function crearSesion(datos) {
  const cuerpo = b64(JSON.stringify(datos));
  return `${cuerpo}.${firma(cuerpo)}`;
}
function leerSesion(req) {
  const v = leerCookies(req)[COOKIE];
  if (!v || !v.includes('.')) return null;
  const [cuerpo, f] = v.split('.');
  const esperada = Buffer.from(firma(cuerpo));
  const dada = Buffer.from(f || '');
  if (esperada.length !== dada.length || !timingSafeEqual(esperada, dada)) return null;
  try {
    const s = JSON.parse(Buffer.from(cuerpo, 'base64url').toString());
    if (!s.id || Date.now() > s.exp) return null;
    return s;
  } catch {
    return null;
  }
}


function origen(req) {
  const u = new URL(req.url);
  return `${u.protocol}//${u.host}`;
}

async function login(req) {
  const estado = randomBytes(16).toString('hex');
  const url = new URL('https://discord.com/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    scope: 'identify',
    redirect_uri: `${origen(req)}/api/auth/callback`,
    state: estado,
    prompt: 'none',
  });
  return redirigir(url.toString(), [galleta('agx_estado', estado, 600)]);
}

async function callback(req, store) {
  const u = new URL(req.url);
  const code = u.searchParams.get('code');
  const estado = u.searchParams.get('state');
  const limpiar = galleta('agx_estado', '', 0);
  if (!code || !estado || estado !== leerCookies(req).agx_estado) return redirigir('/?error=login', [limpiar]);

  const tok = await fetch(`${API}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: env('DISCORD_CLIENT_SECRET'),
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${origen(req)}/api/auth/callback`,
    }),
  });
  if (!tok.ok) {
    console.error('Discord rechazó el código', tok.status, await tok.text());
    return redirigir('/?error=login', [limpiar]);
  }
  const { access_token } = await tok.json();
  const yo = await (await fetch(`${API}/users/@me`, { headers: { Authorization: `Bearer ${access_token}` } })).json();
  if (!yo.id) return redirigir('/?error=login', [limpiar]);

  const a = await comprobarAcceso(yo.id);
  const sesion = {
    id: yo.id,
    nombre: String(a.nick || yo.global_name || yo.username || 'Alumno').slice(0, 80),
    avatar: yo.avatar ? `https://cdn.discordapp.com/avatars/${yo.id}/${yo.avatar}.png?size=96` : null,
    acceso: a.acceso,
    motivo: a.motivo || null,
    comprobado: Date.now(),
    exp: Date.now() + DIAS_SESION * 864e5,
  };
  if (sesion.acceso) {
    try { await store.setJSON(`u/${yo.id}/perfil`, { nombre: sesion.nombre, avatar: sesion.avatar, ultimaVez: new Date().toISOString() }); } catch (e) { console.error('No se pudo guardar el perfil:', e.message); }
  }
  return redirigir('/', [limpiar, galleta(COOKIE, crearSesion(sesion), DIAS_SESION * 86400)]);
}

// Devuelve la sesión y, si hace falta, vuelve a comprobar el acceso
async function sesionActual(req) {
  const s = leerSesion(req);
  if (!s) return { s: null, cookies: [] };
  if (Date.now() - (s.comprobado || 0) < RECOMPROBAR_MS) return { s, cookies: [] };
  try {
    const a = await comprobarAcceso(s.id);
    Object.assign(s, { acceso: a.acceso, motivo: a.motivo || null, comprobado: Date.now() });
    if (a.nick) s.nombre = String(a.nick).slice(0, 80);
    return { s, cookies: [galleta(COOKIE, crearSesion(s), Math.max(60, Math.round((s.exp - Date.now()) / 1000)))] };
  } catch (e) {
    console.error('No se pudo recomprobar el acceso:', e.message);
    return { s, cookies: [] };
  }
}

// Los comentarios de Alex se guardan aparte para que el alumno no los pise al guardar su diario
async function datosConComentarios(store, id) {
  const [d, com] = await Promise.all([store.get(`u/${id}/datos`, { type: 'json' }), store.get(`u/${id}/comentarios`, { type: 'json' })]);
  if (!d) return null;
  const c = com || {};
  d.trades = (d.trades || []).map((t) => ({ ...t, comentario: c[t.id]?.texto || '' }));
  return d;
}

// Análisis del plan bajo demanda (botón "Analizar" del alumno)
async function analisis(req, store, s, extra) {
  const kUso = `u/${s.id}/uso`;
  const hoy = fechaMadrid(Date.now());
  const uso = (await store.get(kUso, { type: 'json' })) || {};
  const usados = uso.fecha === hoy ? uso.n || 0 : 0;
  const limite = esAdmin(s.id) ? 1000 : LIMITE_IA;
  if (req.method === 'GET') {
    const informes = listaInformes(await leerInformes(store, s.id)).slice(0, 40);
    return json({ informes, ia: iaActiva(), restantes: Math.max(0, limite - usados) }, 200, extra);
  }
  if (req.method !== 'POST') return json({ error: 'no_encontrado' }, 404);
  let b;
  try { b = JSON.parse(await req.text()); } catch { return json({ error: 'datos_no_validos' }, 400); }
  const tipo = b.tipo === 'semana' ? 'semana' : 'dia';
  if (!esFecha(b.fecha)) return json({ error: 'fecha_no_valida' }, 400);
  if (iaActiva() && usados >= limite) return json({ error: 'limite', restantes: 0 }, 429, extra);
  const datos = await datosConComentarios(store, s.id);
  if (!datos) return json({ error: 'sin_operaciones' }, 400, extra);
  try {
    const informe = await generarInforme({ store, id: s.id, nombre: s.nombre, datos, tipo, fecha: b.fecha, origen: 'manual', timeoutMs: 50000 });
    if (informe.ia) await store.setJSON(kUso, { fecha: hoy, n: usados + 1 });
    return json({ informe, restantes: Math.max(0, limite - usados - (informe.ia ? 1 : 0)) }, 200, extra);
  } catch (e) {
    if (e.codigo) return json({ error: e.codigo }, 400, extra);
    console.error('Fallo del agente de IA:', e.message);
    return json({ error: 'ia_error' }, 502, extra);
  }
}

async function admin(ruta, req, store, extra) {
  const u = new URL(req.url);
  if (ruta === '/api/admin/alumnos' && req.method === 'GET') {
    const ids = await idsAlumnos(store);
    const alumnos = await Promise.all(ids.map(async (id) => {
      const [perfil, datos, inf] = await Promise.all([store.get(`u/${id}/perfil`, { type: 'json' }), datosConComentarios(store, id), leerInformes(store, id)]);
      const u = listaInformes(inf).find((x) => x.ia);
      const ultimoInforme = u ? { hasta: u.hasta, tipo: u.tipo, puntuacion: u.ia.puntuacion, titular: u.ia.titular } : null;
      return { id, nombre: perfil?.nombre || 'Alumno', avatar: perfil?.avatar || null, ultimaVez: perfil?.ultimaVez || null, datos, ultimoInforme };
    }));
    return json({ alumnos }, 200, extra);
  }
  if (ruta === '/api/admin/captura' && req.method === 'GET') {
    const al = idAlumno(u.searchParams.get('alumno'));
    const id = idCaptura(u.searchParams.get('id'));
    if (!al || !id) return json({ error: 'id_no_valido' }, 400);
    const v = await store.get(`u/${al}/cap/${id}`);
    return v ? new Response(v, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'private, max-age=86400' } }) : json({ error: 'no_existe' }, 404);
  }
  if (ruta === '/api/admin/informes' && req.method === 'GET') {
    const al = idAlumno(u.searchParams.get('alumno'));
    if (!al) return json({ error: 'id_no_valido' }, 400);
    return json({ informes: listaInformes(await leerInformes(store, al)).slice(0, 40), ia: iaActiva() }, 200, extra);
  }
  if (ruta === '/api/admin/comentario' && req.method === 'PUT') {
    const b = JSON.parse(await req.text());
    const al = idAlumno(b.alumno);
    const id = idCaptura(b.trade);
    if (!al || !id) return json({ error: 'id_no_valido' }, 400);
    const texto = String(b.texto || '').trim().slice(0, 2000);
    const k = `u/${al}/comentarios`;
    const c = (await store.get(k, { type: 'json' })) || {};
    if (texto) c[id] = { texto, fecha: new Date().toISOString() };
    else delete c[id];
    await store.setJSON(k, c);
    return json({ ok: true, texto }, 200, extra);
  }
  return json({ error: 'no_encontrado' }, 404);
}

const idCaptura = (v) => (/^[\w-]{1,48}$/.test(v || '') ? v : null);

// Descargas para los alumnos (indicadores de ATAS). Alex las sube desde la web; no van en el repositorio, que es público.
const MAX_DESCARGA = 4.5e6;
const K_INDICE = 'descargas/indice';
const nombreArchivo = (v) => (/^[\w][\w .()-]{0,58}\.(dll|zip)$/i.test(v || '') ? v : null);
const leerIndice = async (store) => (await store.get(K_INDICE, { type: 'json' })) || [];

async function descargas(req, store, extra) {
  const archivo = new URL(req.url).searchParams.get('archivo');
  const indice = await leerIndice(store);
  if (!archivo) return json({ descargas: indice }, 200, extra);
  const d = indice.find((x) => x.archivo === archivo);
  const b = d && (await store.get(`descargas/f/${d.archivo}`, { type: 'arrayBuffer' }));
  if (!b) return json({ error: 'no_existe' }, 404);
  return new Response(b, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${d.archivo.replace(/[^\w .()-]/g, '_')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function adminDescarga(req, store, extra) {
  const u = new URL(req.url);
  const archivo = nombreArchivo(u.searchParams.get('archivo'));
  if (!archivo) return json({ error: 'nombre_no_valido' }, 400);
  let indice = await leerIndice(store);
  if (req.method === 'DELETE') {
    await store.delete(`descargas/f/${archivo}`);
    indice = indice.filter((x) => x.archivo !== archivo);
    await store.setJSON(K_INDICE, indice);
    return json({ descargas: indice }, 200, extra);
  }
  if (req.method !== 'PUT') return json({ error: 'no_encontrado' }, 404);
  const b = new Uint8Array(await req.arrayBuffer());
  if (!b.length || b.length > MAX_DESCARGA) return json({ error: 'tamano_no_valido' }, 413);
  const esDll = /\.dll$/i.test(archivo);
  if (esDll ? !(b[0] === 0x4d && b[1] === 0x5a) : !(b[0] === 0x50 && b[1] === 0x4b)) return json({ error: 'archivo_no_valido' }, 400);
  await store.set(`descargas/f/${archivo}`, b);
  const d = {
    archivo,
    nombre: String(u.searchParams.get('nombre') || archivo.replace(/\.(dll|zip)$/i, '')).trim().slice(0, 60),
    nota: String(u.searchParams.get('nota') || '').trim().slice(0, 200),
    tamano: b.length,
    fecha: new Date().toISOString(),
  };
  indice = [d, ...indice.filter((x) => x.archivo !== archivo)];
  await store.setJSON(K_INDICE, indice);
  return json({ descargas: indice }, 200, extra);
}

export const crearManejador = (obtenerStore, opciones = {}) => async (req) => {
  if (opciones.comprobarAcceso) comprobarAcceso = opciones.comprobarAcceso;
  const ruta = new URL(req.url).pathname.replace(/\/+$/, '');
  try {
    if (ruta === '/api/auth/login') return await login(req);
    if (ruta === '/api/auth/callback') return await callback(req, obtenerStore());
    if (ruta === '/api/auth/salir') return redirigir('/', [galleta(COOKIE, '', 0)]);

    const { s, cookies } = await sesionActual(req);
    const extra = {};
    if (cookies.length) extra['Set-Cookie'] = cookies[0];

    if (ruta === '/api/yo') {
      if (!s) return json({ sesion: false }, 401);
      return json({ sesion: true, id: s.id, nombre: s.nombre, avatar: s.avatar, acceso: !!s.acceso, motivo: s.motivo, admin: !!s.acceso && esAdmin(s.id) }, s.acceso ? 200 : 403, extra);
    }

    if (!s) return json({ error: 'sin_sesion' }, 401);
    if (!s.acceso) return json({ error: 'sin_acceso', motivo: s.motivo }, 403, extra);
    const store = obtenerStore();

    if (ruta === '/api/descargas' && req.method === 'GET') return await descargas(req, store, extra);

    if (ruta.startsWith('/api/admin/')) {
      if (!esAdmin(s.id)) return json({ error: 'solo_admin' }, 403);
      if (ruta === '/api/admin/descarga') return await adminDescarga(req, store, extra);
      return await admin(ruta, req, store, extra);
    }

    if (ruta === '/api/analisis') return await analisis(req, store, s, extra);

    // Clave personal del AGX Coach (indicador de ATAS)
    if (ruta === '/api/coach/clave') {
      if (req.method === 'GET') return json(await estadoClaveCoach(store, s.id), 200, extra);
      if (req.method === 'POST') return json({ ...(await crearClaveCoach(store, s.id)), conectado: true }, 200, extra);
      if (req.method === 'DELETE') { await borrarClaveCoach(store, s.id); return json({ conectado: false }, 200, extra); }
    }

    if (ruta === '/api/datos') {
      const k = `u/${s.id}/datos`;
      if (req.method === 'GET') {
        // Entran en el diario las operaciones que ha mandado el Coach desde la última vez
        const d = await store.get(k, { type: 'json' });
        if (d && mezclarOpsCoach(d, await store.get(`u/${s.id}/coach`, { type: 'json' }))) await store.setJSON(k, d);
        return json({ datos: await datosConComentarios(store, s.id) }, 200, extra);
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const txt = await req.text();
        if (txt.length > MAX_DATOS) return json({ error: 'demasiado_grande' }, 413);
        const d = JSON.parse(txt);
        if (!d || typeof d !== 'object' || !Array.isArray(d.trades)) return json({ error: 'datos_no_validos' }, 400);
        // Si el Coach ha mandado operaciones que este navegador aún no había visto, no se pierden al guardar
        mezclarOpsCoach(d, await store.get(`u/${s.id}/coach`, { type: 'json' }));
        await store.setJSON(k, d);
        await store.setJSON(`u/${s.id}/perfil`, { nombre: s.nombre, avatar: s.avatar, ultimaVez: new Date().toISOString() });
        return json({ ok: true, guardado: new Date().toISOString() }, 200, extra);
      }
    }

    if (ruta === '/api/captura') {
      const id = idCaptura(new URL(req.url).searchParams.get('id'));
      if (!id) return json({ error: 'id_no_valido' }, 400);
      const k = `u/${s.id}/cap/${id}`;
      if (req.method === 'GET') {
        const v = await store.get(k);
        return v ? new Response(v, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'private, max-age=86400' } }) : json({ error: 'no_existe' }, 404);
      }
      if (req.method === 'PUT') {
        const txt = await req.text();
        if (!/^data:image\/(jpeg|png|webp);base64,/.test(txt)) return json({ error: 'no_es_imagen' }, 400);
        if (txt.length > MAX_CAPTURA) return json({ error: 'demasiado_grande' }, 413);
        await store.set(k, txt);
        return json({ ok: true }, 200, extra);
      }
      if (req.method === 'DELETE') {
        await store.delete(k);
        return json({ ok: true }, 200, extra);
      }
    }
    return json({ error: 'no_encontrado' }, 404);
  } catch (e) {
    console.error('Error en el área de alumnos:', e.message);
    return json({ error: 'error_interno' }, 500);
  }
};

// Consistencia fuerte: lo que guarda el alumno se lee al momento (la eventual tarda hasta 60 s y podía devolver datos viejos)
export default crearManejador(() => getStore({ name: 'alumnos-agx', consistency: 'strong' }));

export const config = { path: ['/api/auth/*', '/api/yo', '/api/datos', '/api/captura', '/api/analisis', '/api/admin/*', '/api/coach/clave', '/api/descargas'] };
