// ¿Está el alumno en el servidor de Discord y tiene un rol válido? Usa el bot del ranking.
// Compartido por el área de alumnos (sesión con cookie) y por el AGX Coach (clave personal).
export const API_DISCORD = 'https://discord.com/api/v10';
export const GUILD = process.env.DISCORD_GUILD_ID || '1378071900546400286';

const env = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta la variable de entorno ${k}`);
  return v;
};

export async function comprobarAcceso(userId) {
  const r = await fetch(`${API_DISCORD}/guilds/${GUILD}/members/${userId}`, {
    headers: { Authorization: `Bot ${env('DISCORD_TOKEN')}` },
  });
  if (r.status === 404) return { acceso: false, motivo: 'no_miembro' };
  if (!r.ok) throw new Error(`Discord ${r.status} al comprobar el miembro`);
  const m = await r.json();
  const roles = String(process.env.DISCORD_ROLES_ACCESO || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (roles.length && !(m.roles || []).some((x) => roles.includes(x))) return { acceso: false, motivo: 'sin_rol', nick: m.nick };
  return { acceso: true, nick: m.nick };
}
