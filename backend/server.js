/* ============================================================
   server.js — Backend del SoloQ Challenge (Express + Postgres)
   Sirve la web estática + API REST. Auth con JWT + bcrypt.
   Requiere:  DATABASE_URL  (Postgres/Supabase)
   Uso:  DATABASE_URL=... node server.js
   ============================================================ */
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// Carga backend/.env (sin dependencias) antes de conectar a la DB
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n').forEach(line => {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
} catch {}

const { q, q1, init } = require('./db');
const { runCheck } = require('./checker');
const { runGrant } = require('./granter');

const PORT = process.env.PORT || 8123;
// Sin JWT_SECRET se usa uno al azar por arranque (las sesiones no sobreviven al reinicio). Nunca un valor fijo: el repo es público.
if (!process.env.JWT_SECRET) console.warn('⚠ Falta JWT_SECRET: las sesiones se cierran en cada reinicio');
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
const SUPER_ID = 1;   // superadmin: por id de usuario (el Riot ID lo puede cambiar cada uno, no sirve para dar permisos)

// ---- Validación de lo que manda el navegador / overlay ----
const ridNorm = r => String(r || '').toLowerCase().replace(/\s+/g, '');
const RID_RE = /^[^#<>"`\\\u0000-\u001f]{2,24}#[^#<>"`\\\u0000-\u001f]{2,8}$/;
const cleanTxt = (v, n) => String(v == null ? '' : v).replace(/[<>"`\\\u0000-\u001f]/g, '').trim().slice(0, n);   // nombres cortos: sin nada que pueda ser HTML
const okAvatar = v => typeof v === 'string' && v.length < 400000 && /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v);
const POS_OK = new Set(['Top', 'Jungla', 'Medio', 'ADC', 'Support']);
const EMAIL_RE = /^[^@\s<>"'`]+@[^@\s<>"'`]+\.[^@\s<>"'`]+$/;
// Recorre un cuerpo JSON y neutraliza < y > (y comillas si quotes) en todos los textos, salvo contraseñas, tokens y archivos.
const RAW_KEYS = new Set(['password', 'token', 'audio', 'avatar', 'secret']);
function cleanDeep(x, quotes){
  if (typeof x === 'string'){ const s = x.replace(/</g, '‹').replace(/>/g, '›'); return quotes ? s.replace(/["`]/g, '') : s; }
  if (Array.isArray(x)) return x.map(v => cleanDeep(v, quotes));
  if (x && typeof x === 'object'){ const o = {}; for (const k of Object.keys(x)) if (k !== '__proto__') o[cleanDeep(k, true)] = RAW_KEYS.has(k) ? x[k] : cleanDeep(x[k], quotes); return o; }
  return x;
}
// Rango que manda el overlay: solo valores posibles (antes se guardaba tal cual y llegaba al ranking).
const OV_TIERS = new Set(['IRON','BRONZE','SILVER','GOLD','PLATINUM','EMERALD','DIAMOND','MASTER','GRANDMASTER','CHALLENGER']);
function cleanEntry(e){
  if (!e || typeof e !== 'object' || !OV_TIERS.has(e.tier)) return null;
  const int = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  const apex = ['MASTER','GRANDMASTER','CHALLENGER'].includes(e.tier);
  if (!int(e.leaguePoints, apex ? 5000 : 100) || !int(e.wins, 10000) || !int(e.losses, 10000)) return null;
  if (!apex && !['I','II','III','IV'].includes(e.rank)) return null;
  return { tier: e.tier, rank: apex ? '' : e.rank, leaguePoints: e.leaguePoints, wins: e.wins, losses: e.losses, hotStreak: !!e.hotStreak };
}
// Secreto opcional para que el overlay (exe) reporte datos y ahorre API a la nube.
// Si no está configurado, se aceptan reportes solo de cuentas conocidas (registradas o en roster).
const REPORT_SECRET = process.env.REPORT_SECRET || null;
const ROOT = path.join(__dirname, '..');

// ---- Anti-egress (Supabase) ----
// El gran blob de ±LP/historial (fetch_cache id='matches') lo mantiene el runner EMBEBIDO
// (mismo proceso) en cache/matches.json. Leerlo del disco local en cada request evita
// bajarlo de Supabase (eran varios MB por cada apertura de ficha / cada /api/stats).
let _mcCache = { at: 0, data: null };
function localMatchesCache(){
  if (Date.now() - _mcCache.at < 15000) return _mcCache.data;   // relee del disco máx. cada 15s
  try { const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'cache', 'matches.json'), 'utf8'));
    _mcCache = { at: Date.now(), data: (d && Object.keys(d).length) ? d : null };   // vacío => null (cae al fallback de DB)
  }
  catch { _mcCache = { at: Date.now(), data: null }; }
  return _mcCache.data;
}
// Blob de historial (±LP/partidas por cuenta): primero del disco local (runner embebido);
// si no está (en Render no hay runner), cae a Supabase PERO cacheado en memoria 60s. Antes se
// bajaba el blob (varios MB) en CADA apertura de ficha/jugador → era el gran consumo de egress.
let _dbMatchesCache = { at: 0, data: null };
async function matchesBlob(){
  const local = localMatchesCache();
  if (local) return local;
  if (Date.now() - _dbMatchesCache.at >= 60000){
    const r = await q1("SELECT data FROM fetch_cache WHERE id='matches'");
    _dbMatchesCache = { at: Date.now(), data: (r && r.data) || null };
  }
  return _dbMatchesCache.data;
}
// rid (incl. nombres viejos) -> puuid, desde match_participants. Mapa GRANDE (~13k filas) y ESTABLE
// (solo cambia al entrar cuentas nuevas), pero se reconstruía en CADA rebuild de stats/encuentros/
// records y en el detector de renombres → era ~11.6M filas de egress. Cacheado 10 min en memoria.
let _ridPuuid = { at: 0, data: null };
async function ridPuuidMap(){
  if (_ridPuuid.data && Date.now() - _ridPuuid.at < 600000) return _ridPuuid.data;
  const m = {};
  // Solo las cuentas que alguien consulta (torneo, usuarios, smurfs, roster). Antes traía TODOS los rivales
  // que alguna vez aparecieron (~27 mil filas, 2,5 MB por lectura): era la mayor fuente de egress de Supabase.
  try { for (const r of await q(`SELECT lower(riotid) rid, (array_agg(puuid ORDER BY game_end DESC NULLS LAST))[1] puuid FROM match_participants
      WHERE coalesce(puuid,'')<>'' AND (is_tournament=true OR replace(lower(riotid),' ','') IN (
        SELECT replace(lower(riotid),' ','') FROM users  WHERE coalesce(riotid,'')<>'' UNION
        SELECT replace(lower(riotid),' ','') FROM smurfs WHERE coalesce(riotid,'')<>'' UNION
        SELECT replace(lower(riotid),' ','') FROM roster WHERE coalesce(riotid,'')<>''))
      GROUP BY 1`)) m[r.rid] = r.puuid; } catch {}
  _ridPuuid = { at: Date.now(), data: m };
  return m;
}
async function playerMatchCache(puuid){
  const d = await matchesBlob();
  return d && d[puuid];
}
// Blobs de partidas (JSON de Riot): INMUTABLES → se cachean en memoria (acotado) para no
// re-bajarlos de Supabase. Solo consulta la DB por los ids que aún no están en memoria.
const MATCH_BLOBS = new Map();   // match_id -> data
async function matchBlobs(ids){
  const out = {}; const missing = [];
  for (const id of ids){ if (MATCH_BLOBS.has(id)) out[id] = MATCH_BLOBS.get(id); else missing.push(id); }
  if (missing.length){
    const rows = await q('SELECT match_id, data FROM matches WHERE match_id = ANY($1)', [missing]);
    rows.forEach(r => { MATCH_BLOBS.set(r.match_id, r.data); out[r.match_id] = r.data; });
    if (MATCH_BLOBS.size > 3000){ let drop = MATCH_BLOBS.size - 3000; for (const k of MATCH_BLOBS.keys()){ if (drop-- <= 0) break; MATCH_BLOBS.delete(k); } }
  }
  return out;
}

const SHELLS = [
  { name:'Sin tus 3 campeones más jugados', w:17 }, { name:'Una partida con Yuumi', w:11 },
  { name:'Campeón aleatorio', w:11 }, { name:'Sin Flash', w:11 }, { name:'Autofill', w:11 },
  { name:'Sin botas y sin pies veloces', w:11 }, { name:'Hechizos cambiados', w:6 },
  { name:'Sin pociones ni pinks', w:6 }, { name:'Sin objetos completos hasta min 15', w:6 },
  { name:'Reverse', w:6 }, { name:'Clase de campeón aleatoria', w:4 },
];
// Clases de campeón (tags de Data Dragon). El castigo "Clase de campeón aleatoria" sortea una y
// el jugador debe jugar un campeón que la tenga. extra guarda el tag en inglés (para el
// checker); CLASS_ES es solo para mostrar.
const CLASSES = ['Fighter','Tank','Mage','Assassin','Marksman','Support'];
const CLASS_ES = { Fighter:'Luchador', Tank:'Tanque', Mage:'Mago', Assassin:'Asesino', Marksman:'Tirador', Support:'Soporte' };
const MAX_SHELLS = 3;
function rollShell(){ const t = SHELLS.reduce((a,s)=>a+s.w,0); let r = Math.random()*t; for (const s of SHELLS){ if ((r-=s.w)<=0) return s.name; } return SHELLS[0].name; }
// Rebote extra según el puesto del objetivo (además del 6% de que salga la carta Reverse): #1 1%, #2 2%… y 5% del #5 para abajo o sin puesto.
function reverseChance(pos){ return pos ? Math.min(pos, 5) : 5; }
function ladderPos(riotid){
  // sin importar mayúsculas ni espacios: el ranking puede tener "vishh#LAS" y el registro "Vishh#LAS"
  const k = String(riotid || '').toLowerCase().replace(/\s+/g, '');
  const i = (liveSnapshot().players||[]).findIndex(p => String(p.rid || '').toLowerCase().replace(/\s+/g, '') === k); return i >= 0 ? i+1 : null;
}

// Lista de campeones (Data Dragon): para validar los del registro y sortear el "Campeón aleatorio".
let CHAMP_IDS = [], CHAMP_TAGS = {}, DD_VER = '15.1.1';
async function loadChampions(){
  try {
    DD_VER = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0] || DD_VER;
    const cj = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${DD_VER}/data/en_US/champion.json`)).json();
    const real = Object.values(cj.data).filter(c => !c.id.includes('_'));
    CHAMP_IDS = real.map(c => c.id);
    CHAMP_TAGS = {}; real.forEach(c => { CHAMP_TAGS[c.id] = c.tags || []; });
    console.log(`✔ ${CHAMP_IDS.length} campeones (DDragon ${DD_VER})`);
  } catch (e) { console.error('champions:', e.message); }
}
const champIconUrl = id => `https://ddragon.leagueoflegends.com/cdn/${DD_VER}/img/champion/${id}.png`;

const app = express();
// gzip en el origen: Render cobra la banda que sale del servidor, y antes salía sin comprimir (Cloudflare
// comprimía recién hacia el visitante). JSON/HTML/JS bajan ~70-85%.
app.use(require('compression')({ threshold: 1024 }));
app.disable('x-powered-by'); app.set('env', 'production');   // production: los errores no devuelven rutas internas del servidor
app.use((_req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Strict-Transport-Security': 'max-age=31536000' }); next(); });
// Tamaño máximo según la ruta: solo las que llevan audio, imagen o partidas completas aceptan cuerpos grandes.
const jsonS = express.json({ limit: '512kb' }), jsonM = express.json({ limit: '3mb' }), jsonL = express.json({ limit: '8mb' });
app.use((req, res, next) => (/^\/api\/(ingest|overlay\/team-game)$/.test(req.path) ? jsonL
  : /^\/api\/(register|register-external|me\/update|admin\/message|blueshells\/launch)$/.test(req.path) ? jsonM : jsonS)(req, res, next));
// Los textos que llegan no pueden traer etiquetas HTML (varias páginas los insertan como HTML). Confesiones y links ya se escapan al mostrarlos.
app.use((req, _res, next) => { if (req.body && typeof req.body === 'object' && !/^\/api\/(ingest|confessions|links)$/i.test(req.path)) req.body = cleanDeep(req.body, /^\/api\/overlay\//i.test(req.path)); next(); });
app.use((req,res,next)=>{ res.header('Access-Control-Allow-Origin','*'); res.header('Access-Control-Allow-Headers','Content-Type,Authorization,X-Overlay-Token'); res.header('Access-Control-Allow-Methods','GET,POST,OPTIONS'); if(req.method==='OPTIONS') return res.sendStatus(204); next(); });

const wrap = fn => (req,res) => fn(req,res).catch(e => { console.error(e); res.status(500).json({ error:'Error del servidor' }); });
// Sesiones largas (1 año) y /api/me las renueva solas: nadie queda deslogueado mientras use la web o la app.
// Solo se invalidan al cambiar la contraseña (token_version).
const SESSION_TTL = '365d', RENEW_AFTER_S = 24 * 3600;
const sign = u => jwt.sign({ uid: u.id, tv: u.token_version || 0 }, JWT_SECRET, { expiresIn: SESSION_TTL });
const TEAMS = new Set(['Exilium', 'Tide', 'Zenith', 'Hundred Blossom']);
const ROLES = new Set(['TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT']);   // rol dentro del equipo (puede diferir del de SoloQ)
// El nombre real de los jugadores solo lo ven los admins: las rutas públicas lo omiten salvo que pida un admin.
// Sesión vigente de la org a partir del token: revisa token_version (contraseña cambiada = sesión cerrada) y que la cuenta esté
// aprobada. Caché de 30 s por usuario, que se borra al cambiar contraseña o permisos (sesDrop).
const _ses = new Map(), sesDrop = uid => _ses.delete(Number(uid));
async function tokenUser(t){
  try {
    const p = jwt.verify(String(t || ''), JWT_SECRET); if (!p.uid) return null;
    let c = _ses.get(p.uid);
    if (!c || Date.now() - c.at > 30000){ c = { at: Date.now(), u: await q1('SELECT token_version, is_admin, org_ok FROM users WHERE id=$1', [p.uid]) }; _ses.set(p.uid, c); }
    if (!c.u || c.u.org_ok === false || (p.tv || 0) !== (c.u.token_version || 0)) return null;
    return { uid: p.uid, admin: !!c.u.is_admin };
  } catch { return null; }
}
const bearer = req => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7) : null; };
async function reqIsAdmin(req){ const t = bearer(req), u = t && await tokenUser(t); return !!(u && u.admin); }
// Organización = jugadores con cuenta en users (todos los registrados hasta hoy + los que se inscriban por
// las vías permitidas). Las cuentas externas (ext_users) y los visitantes sin sesión NO son org: no ven lo sensible.
// ---- Smurfs: solo la org las ve ----
// Para visitantes y externos las cuentas smurf no existen: ni en el ranking, ni en estadísticas/récords, ni su ficha
// (aunque no dijeran de quién son, se podía deducir). SMURF_SET = Riot IDs normalizados (sin espacios, minúsculas).
const nrSmurf = r => String(r || '').toLowerCase().replace(/\s+/g, '');
let SMURF_SET = new Set();
async function loadSmurfSet(){
  const s = new Set();
  try { for (const r of await q("SELECT riotid r FROM smurfs WHERE coalesce(riotid,'')<>''")) s.add(nrSmurf(r.r)); } catch {}
  try { for (const r of await q("SELECT smurf_riotid r FROM smurf_links")) s.add(nrSmurf(r.r)); } catch {}
  if (s.size || !SMURF_SET.size) SMURF_SET = s;
  return SMURF_SET;
}
setTimeout(() => loadSmurfSet().catch(() => {}), 1000); setInterval(() => loadSmurfSet().catch(() => {}), 5 * 60 * 1000);
const isSmurf = rid => SMURF_SET.has(nrSmurf(rid));
// Saca de una respuesta (recursivamente) todo elemento de lista que nombre a una smurf en un campo de texto propio
// (Riot ID o enlace de OP.GG "nombre-tag").
function strHasSmurf(v){
  if (typeof v !== 'string' || v.length > 400 || !SMURF_SET.size) return false;
  let d = v; try { d = decodeURIComponent(v); } catch {}
  const n = nrSmurf(d);
  for (const sm of SMURF_SET) if (n.includes(sm) || n.includes(sm.replace('#', '-'))) return true;
  return false;
}
function stripSmurfs(x){
  if (Array.isArray(x)) return x.map(stripSmurfs).filter(it => !(it && typeof it === 'object' && !Array.isArray(it) && Object.values(it).some(strHasSmurf)));
  if (x && typeof x === 'object'){ const o = {}; for (const [k, v] of Object.entries(x)) o[k] = stripSmurfs(v); return o; }
  return x;
}
async function reqOrg(req){
  return !!(await optionalUid(req));
}
// Rutas solo para la org (análisis, encuentros, partidas guardadas). Nunca en la caché compartida de Cloudflare.
async function orgOnly(req, res, next){
  if (await reqOrg(req)){ res.set('CDN-Cache-Control', 'no-store'); return next(); }
  res.status(403).json({ error:'Solo para jugadores de la organización', orgOnly: true });
}
const signExt = x => jwt.sign({ xid: x.id, tv: x.token_version || 0 }, JWT_SECRET, { expiresIn: SESSION_TTL });
const publicExt = x => ({ id: 'x' + x.id, external: true, email: x.email, nickname: x.nickname, riotid: x.riotid, realname: x.realname, university: x.university, avatar: x.avatar });
const publicUser = u => ({ id:u.id, email:u.email, nickname:u.nickname, realname:u.realname, riotid:u.riotid, main:u.main, discord:u.discord, pos1:u.pos1, pos2:u.pos2, avatar:u.avatar, champ1:u.champ1, champ2:u.champ2, champ3:u.champ3, flashSlot:u.flash_slot, team:u.team || null, confirmed: !!u.confirmed, isAdmin: !!u.is_admin });
async function auth(req,res,next){
  const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error:'No autenticado' });
  try { const { uid, xid, tv } = jwt.verify(t, JWT_SECRET);
    if (xid && !uid) return res.status(403).json({ error:'Esto es solo para jugadores de la organización' });
    const u = await q1('SELECT * FROM users WHERE id=$1', [uid]);
    if (!u || (tv || 0) !== (u.token_version || 0)) return res.status(401).json({ error:'Sesión inválida' });
    if (u.org_ok === false) return res.status(403).json({ error:'Tu cuenta está esperando que un admin de la organización la apruebe' });
    req.user = u; next(); }
  catch { return res.status(401).json({ error:'Sesión inválida' }); }
}
const requireAdmin = (req,res,next) => req.user.is_admin ? next() : res.status(403).json({ error:'Solo admin' });

// ---- Inscripción a la organización (cerrada) ----
const ORG_420 = 'Los 420', ORG_420_MAX = 6;
// ¿Alguno de estos Riot ID ya estaba inscrito (rosters de equipos, roster manual, smurfs vinculadas o uLeague)?
async function orgInscribed(rids){
  const nr = r => String(r || '').toLowerCase().replace(/\s+/g, '');
  const want = new Set(rids.map(nr).filter(r => /#/.test(r))); if (!want.size) return false;
  const have = new Set();
  try { for (const r of await q('SELECT riotid FROM team_members UNION SELECT riotid FROM roster UNION SELECT smurf_riotid FROM smurf_links UNION SELECT main_riotid FROM smurf_links')) have.add(nr(r.riotid)); } catch {}
  try { const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'uleague-data.json'), 'utf8'));
    for (const t of (d.teams || [])) if (/^UCH /i.test(t.name || '')) for (const p of (t.players || [])) have.add(nr(p.rid || p.riotId)); } catch {}
  return [...want].some(r => have.has(r));
}
// Límite simple de intentos por IP (login / registro), en memoria. Detrás de Cloudflare la IP real viene en CF-Connecting-IP.
const _hits = new Map();
function tooMany(req, kind, max, windowMs){
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const k = kind + '|' + ip, now = Date.now(), arr = (_hits.get(k) || []).filter(t => now - t < windowMs);
  arr.push(now); _hits.set(k, arr);
  if (_hits.size > 5000) for (const [kk, v] of _hits) if (!v.length || now - v[v.length - 1] > windowMs) _hits.delete(kk);
  return arr.length > max;
}
// ¿Ese Riot ID ya es de otro usuario (main o smurf)? Sin importar mayúsculas ni espacios.
const RID_SQL = c => `lower(regexp_replace(${c}, '[[:space:]]', '', 'g'))`;
const ridTaken = (rid, exceptUid = 0) => q1(`SELECT 1 FROM users WHERE ${RID_SQL('riotid')}=$1 AND id<>$2 UNION SELECT 1 FROM smurfs WHERE ${RID_SQL('riotid')}=$1`, [ridNorm(rid), exceptUid]);
// ¿Esa cuenta está en el roster de un equipo o vinculada como smurf de otro jugador? Entonces solo la asigna un admin.
const ridReserved = (rid, myRid) => q1(`SELECT 1 FROM team_members WHERE ${RID_SQL('riotid')}=$1 UNION SELECT 1 FROM smurf_links WHERE ${RID_SQL('smurf_riotid')}=$1 AND ${RID_SQL('main_riotid')}<>$2`, [ridNorm(rid), ridNorm(myRid)]);
// ================= AUTH =================
app.post('/api/register', wrap(async (req,res) => {
  if (tooMany(req, 'register', 8, 60 * 60000)) return res.status(429).json({ error:'Demasiados registros desde tu conexión. Intenta más tarde.' });
  const b = req.body || {};
  for (const f of ['email','password','nickname','realname','riotid','discord','pos1','pos2','avatar','champ1','champ2','champ3'])
    if (!b[f]) return res.status(400).json({ error:`Falta el campo: ${f}` });
  b.riotid = String(b.riotid).trim(); b.email = String(b.email).trim();
  if (!RID_RE.test(b.riotid)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
  if (!EMAIL_RE.test(b.email) || b.email.length > 120) return res.status(400).json({ error:'Email inválido' });
  if (String(b.password).length < 6) return res.status(400).json({ error:'La contraseña debe tener al menos 6 caracteres' });
  if (!okAvatar(b.avatar)) return res.status(400).json({ error:'La imagen de perfil no es válida (usa PNG, JPG, WEBP o GIF)' });
  if (!POS_OK.has(b.pos1) || !POS_OK.has(b.pos2)) return res.status(400).json({ error:'Elige tus posiciones' });
  if (![b.champ1, b.champ2, b.champ3].every(c => /^[A-Za-z]{2,30}$/.test(String(c)))) return res.status(400).json({ error:'Algún campeón no existe (revisa que esté bien escrito)' });
  b.nickname = cleanTxt(b.nickname, 30); b.realname = cleanTxt(b.realname, 80); b.discord = cleanTxt(b.discord, 60); b.main = cleanTxt(b.main, 40);
  if (!b.nickname || !b.realname || !b.discord) return res.status(400).json({ error:'Revisa tu nick, nombre y Discord' });
  const flash = Number(b.flashSlot);
  if (flash !== 1 && flash !== 2) return res.status(400).json({ error:'Indica en qué slot usas el Flash (1 o 2)' });
  if (CHAMP_IDS.length && ![b.champ1,b.champ2,b.champ3].every(c => CHAMP_IDS.includes(c))) return res.status(400).json({ error:'Algún campeón no existe (revisa que esté bien escrito)' });
  if (await q1('SELECT 1 FROM users WHERE lower(email)=lower($1)', [b.email])) return res.status(409).json({ error:'Ese email ya está registrado' });
  // Evita duplicar una cuenta ya tomada (case-insensitive: "Pancho…" == "pancho…").
  if (await ridTaken(b.riotid))
    return res.status(409).json({ error:'Ese Riot ID ya está registrado por alguien' });
  if (await q1('SELECT 1 FROM ext_users WHERE lower(email)=lower($1)', [b.email])) return res.status(409).json({ error:'Ese email ya está registrado (como externo)' });
  // Inscripción a la organización: ya está cerrada. Solo entran (1) quienes se inscriben en "Los 420" hasta
  // completar 6, o (2) jugadores que ya están inscritos (rosters / roster manual / uLeague) y aún no tienen cuenta.
  const is420 = b.team === ORG_420;
  if (is420){
    const n = await q1('SELECT count(*)::int n FROM users WHERE team=$1', [ORG_420]);
    if (n && n.n >= ORG_420_MAX) return res.status(403).json({ error:`Los 420 ya completó sus ${ORG_420_MAX} cupos. Puedes registrarte como externo.` });
  } else if (!(await orgInscribed([b.riotid]))){   // la cuenta principal debe ser la inscrita (no basta con nombrarla como smurf)
    return res.status(403).json({ error:'Las inscripciones a la organización están cerradas. Si ya estabas inscrito, usa el mismo Riot ID con que te inscribieron; si no, regístrate como externo (más abajo).' });
  }
  const team = TEAMS.has(b.team) ? b.team : (is420 ? ORG_420 : null);
  // Nadie comprueba con Riot que la cuenta sea suya: entra sin permisos (org_ok=false) hasta que un admin la confirme. El admin
  // nunca se da en el registro.
  const riotid = b.riotid;   // la cuenta principal del jugador (la que se trackea)
  const hash = await bcrypt.hash(b.password, 10);
  const u = await q1(`INSERT INTO users (email,password_hash,nickname,realname,riotid,main,discord,pos1,pos2,avatar,champ1,champ2,champ3,flash_slot,team,confirmed,is_admin,org_ok)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,false,false,false) RETURNING *`,
    [b.email, hash, b.nickname, b.realname, riotid, b.main||null, b.discord, b.pos1, b.pos2, b.avatar||null, b.champ1, b.champ2, b.champ3, flash, team]);
  invalidateAvatars(); RK_USERS.at = 0;   // que su perfil (avatar, nick) aparezca enlazado al tiro en el ranking y en Ranked (antes: "Jugador N" hasta 5-10 min)
  // Equipo y smurfs: se agregan después de que un admin apruebe la cuenta (si no, bastaría registrarse para tomar las de otro).
  res.json({ token: sign(u), user: publicUser(u) });
}));

app.post('/api/login', wrap(async (req,res) => {
  const { email, password } = req.body || {};
  if (tooMany(req, 'login', 15, 10 * 60000)) return res.status(429).json({ error:'Demasiados intentos. Espera unos minutos.' });
  const u = email && await q1('SELECT * FROM users WHERE lower(email)=lower($1)', [email]);
  if (u && await bcrypt.compare(password||'', u.password_hash)) return res.json({ token: sign(u), user: publicUser(u) });
  const x = !u && email && await q1('SELECT * FROM ext_users WHERE lower(email)=lower($1)', [email]);
  if (x && await bcrypt.compare(password||'', x.password_hash)) return res.json({ token: signExt(x), user: publicExt(x) });
  res.status(401).json({ error:'Email o contraseña incorrectos' });
}));
// ---- Recuperar contraseña por correo (Resend: RESEND_API_KEY) ----
// Siempre responde lo mismo, exista o no el correo (así no se puede averiguar quién está registrado).
const RESET_TTL_MIN = 60, SITE_URL = process.env.SITE_URL || 'https://www.soloquchile.cl';
const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
async function sendMail(to, subject, html){
  if (!process.env.RESEND_API_KEY) throw new Error('Falta RESEND_API_KEY');
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.MAIL_FROM || 'SoloQ Challenge <noreply@soloquchile.cl>', to: [to], subject, html }) });
  if (!r.ok) throw new Error('Resend ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
app.post('/api/forgot', wrap(async (req, res) => {
  if (tooMany(req, 'forgot', 5, 60 * 60000)) return res.status(429).json({ error:'Demasiados intentos. Espera un rato.' });
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error:'Escribe un correo válido' });
  const ok = { ok: true, msg: 'Si ese correo está registrado, te llegará un enlace para crear una contraseña nueva. Revisa también spam.' };
  const u = await q1('SELECT id, nickname FROM users WHERE lower(email)=$1', [email]);
  const x = !u && await q1('SELECT id, nickname FROM ext_users WHERE lower(email)=$1', [email]);
  const acc = u || x; if (!acc) return res.json(ok);
  // máximo 3 enlaces por cuenta cada hora (además del límite por conexión)
  const recent = await q1(`SELECT count(*)::int n FROM password_resets WHERE kind=$1 AND account_id=$2 AND created_at > now() - interval '1 hour'`, [u ? 'u' : 'x', acc.id]);
  if (recent && recent.n >= 3) return res.json(ok);
  const token = crypto.randomBytes(32).toString('hex');
  await q(`INSERT INTO password_resets (token_hash, kind, account_id, expires_at) VALUES ($1,$2,$3, now() + interval '${RESET_TTL_MIN} minutes')`, [hashToken(token), u ? 'u' : 'x', acc.id]);
  const link = SITE_URL + '/restablecer?t=' + token;
  const nick = String(acc.nickname || '').replace(/[<>&"]/g, '');
  try {
    await sendMail(email, 'Restablece tu contraseña · SoloQ Challenge', `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;background:#0b0b0b;color:#fff;border-radius:12px">
      <h2 style="color:#e9ff1f;margin:0 0 12px">SoloQ Challenge</h2>
      <p>Hola${nick ? ' ' + nick : ''}, pediste crear una contraseña nueva.</p>
      <p style="margin:22px 0"><a href="${link}" style="background:#e9ff1f;color:#000;font-weight:bold;padding:12px 20px;border-radius:8px;text-decoration:none">Crear contraseña nueva</a></p>
      <p style="color:#aaa;font-size:13px">El enlace sirve una sola vez y vence en ${RESET_TTL_MIN} minutos. Si no fuiste tú, ignora este correo: tu contraseña no cambia.</p></div>`);
  } catch (e) { console.error('forgot:', e.message); }
  res.json(ok);
}));
app.post('/api/reset', wrap(async (req, res) => {
  if (tooMany(req, 'reset', 10, 60 * 60000)) return res.status(429).json({ error:'Demasiados intentos. Espera un rato.' });
  const b = req.body || {}, pass = String(b.password || '');
  if (pass.length < 6) return res.status(400).json({ error:'La contraseña debe tener al menos 6 caracteres' });
  const r = await q1(`UPDATE password_resets SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at > now() RETURNING kind, account_id`, [hashToken(b.token || '')]);
  if (!r) return res.status(400).json({ error:'El enlace no es válido o ya venció. Pide uno nuevo.' });
  const table = r.kind === 'u' ? 'users' : 'ext_users';
  // nueva contraseña + sube la versión de sesión (se cierran las sesiones abiertas) + se anulan otros enlaces pendientes
  const acc = await q1(`UPDATE ${table} SET password_hash=$2, token_version=coalesce(token_version,0)+1 WHERE id=$1 RETURNING *`, [r.account_id, await bcrypt.hash(pass, 10)]);
  await q(`UPDATE password_resets SET used_at=now() WHERE kind=$1 AND account_id=$2 AND used_at IS NULL`, [r.kind, r.account_id]);
  if (!acc) return res.status(400).json({ error:'La cuenta ya no existe' });
  if (r.kind === 'u') sesDrop(acc.id);
  res.json(r.kind === 'u' ? { token: sign(acc), user: publicUser(acc) } : { token: signExt(acc), user: publicExt(acc) });
}));
// Registro de EXTERNOS (fuera de la organización): Riot ID obligatorio; universidad (o "sin universidad"),
// nombre e imagen opcionales. No entran al ranking ni ven lo sensible.
app.post('/api/register-external', wrap(async (req,res) => {
  if (tooMany(req, 'register', 8, 60 * 60000)) return res.status(429).json({ error:'Demasiados registros desde tu conexión. Intenta más tarde.' });
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase(), riotid = String(b.riotid || '').trim();
  if (!EMAIL_RE.test(email) || email.length > 120) return res.status(400).json({ error:'Email inválido' });
  if (String(b.password || '').length < 6) return res.status(400).json({ error:'La contraseña debe tener al menos 6 caracteres' });
  if (!RID_RE.test(riotid)) return res.status(400).json({ error:'Tu nick de LoL debe ser Nombre#TAG' });
  const uni = cleanTxt(b.university, 80);
  if (!uni) return res.status(400).json({ error:'Indica tu universidad (o marca que no eres de universidad)' });
  const avatar = okAvatar(b.avatar) ? b.avatar : null;
  if (await q1('SELECT 1 FROM users WHERE lower(email)=$1 UNION SELECT 1 FROM ext_users WHERE lower(email)=$1', [email])) return res.status(409).json({ error:'Ese email ya está registrado' });
  const x = await q1(`INSERT INTO ext_users (email, password_hash, riotid, nickname, realname, university, avatar) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [email, await bcrypt.hash(String(b.password), 10), riotid, riotid.split('#')[0].trim(), cleanTxt(b.realname, 80) || null, uni, avatar]);
  RK_USERS.at = 0;   // su nombre aparece al tiro en Ranked
  res.json({ token: signExt(x), user: publicExt(x) });
}));

app.get('/api/me', wrap(async (req,res) => {
  const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  let p = null; try { p = t && jwt.verify(t, JWT_SECRET); } catch {}
  const renew = p && p.iat && Date.now() / 1000 - p.iat > RENEW_AFTER_S;   // token de más de 1 día → se entrega uno nuevo
  if (p && p.xid && !p.uid){ const x = await q1('SELECT * FROM ext_users WHERE id=$1', [p.xid]); return x && (p.tv || 0) === (x.token_version || 0) ? res.json({ user: publicExt(x), token: renew ? signExt(x) : undefined }) : res.status(401).json({ error:'Sesión inválida' }); }
  const u = p && p.uid && await q1('SELECT * FROM users WHERE id=$1', [p.uid]);
  if (!u || (p.tv || 0) !== (u.token_version || 0)) return res.status(401).json({ error: t ? 'Sesión inválida' : 'No autenticado' });
  res.json({ user: publicUser(u), token: renew ? sign(u) : undefined });
}));

// Editar el propio perfil (los datos del registro). password opcional (en blanco = sin cambio).
app.post('/api/me/update', auth, wrap(async (req,res) => {
  const b = req.body || {};
  if (b.riotid !== undefined){
    if (ridNorm(b.riotid) === ridNorm(req.user.riotid)) b.riotid = req.user.riotid;   // la misma cuenta: se conserva como está
    else {
      b.riotid = String(b.riotid).trim();
      if (!RID_RE.test(b.riotid)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
      if (await ridTaken(b.riotid, req.user.id)) return res.status(409).json({ error:'Ese Riot ID ya está tomado' });
      if (await ridReserved(b.riotid, req.user.riotid)) return res.status(409).json({ error:'Esa cuenta está en el roster de un equipo o es de otro jugador. Pídele a un admin que la asigne.' });
    }
  }
  for (const [f, n] of [['nickname', 30], ['realname', 80], ['discord', 60], ['main', 40]]) if (b[f] !== undefined) b[f] = cleanTxt(b[f], n);
  if (b.nickname !== undefined && !b.nickname) return res.status(400).json({ error:'Escribe tu nick' });
  if (b.avatar && b.avatar !== req.user.avatar && !okAvatar(b.avatar)) return res.status(400).json({ error:'La imagen de perfil no es válida (usa PNG, JPG, WEBP o GIF)' });
  if ([b.pos1, b.pos2].some(p => p && !POS_OK.has(p))) return res.status(400).json({ error:'Posición inválida' });
  if ([b.champ1, b.champ2, b.champ3].some(c => c && !/^[A-Za-z]{2,30}$/.test(String(c)))) return res.status(400).json({ error:'Algún campeón no existe (revisa que esté bien escrito)' });
  if (b.email){ b.email = String(b.email).trim(); if (!EMAIL_RE.test(b.email) || b.email.length > 120) return res.status(400).json({ error:'Email inválido' });
    const other = await q1('SELECT id FROM users WHERE lower(email)=lower($1) AND id<>$2', [b.email, req.user.id]); if (other) return res.status(409).json({ error:'Ese email ya está en uso' }); }
  if (CHAMP_IDS.length && [b.champ1,b.champ2,b.champ3].some(c => c !== undefined && c && !CHAMP_IDS.includes(c)))
    return res.status(400).json({ error:'Algún campeón no existe (revisa que esté bien escrito)' });
  const sets = [], vals = []; let i = 1;
  for (const f of ['nickname','realname','riotid','main','discord','pos1','pos2','avatar','email','champ1','champ2','champ3'])
    if (b[f] !== undefined){ sets.push(`${f}=$${i++}`); vals.push(b[f] || null); }
  if (b.flashSlot !== undefined){ const fl = Number(b.flashSlot); if (fl === 1 || fl === 2){ sets.push(`flash_slot=$${i++}`); vals.push(fl); } }
  if (b.team !== undefined){ sets.push(`team=$${i++}`); vals.push(TEAMS.has(b.team) ? b.team : null); }
  // Si cambian datos que el admin verifica, el perfil vuelve a quedar "por confirmar".
  const changedVerif = (b.riotid !== undefined && b.riotid !== req.user.riotid)
    || (b.champ1 !== undefined && b.champ1 !== req.user.champ1)
    || (b.champ2 !== undefined && b.champ2 !== req.user.champ2)
    || (b.champ3 !== undefined && b.champ3 !== req.user.champ3)
    || (b.flashSlot !== undefined && Number(b.flashSlot) !== req.user.flash_slot);
  if (changedVerif){ sets.push(`confirmed=$${i++}`); vals.push(false); }
  if (b.password){ if (String(b.password).length < 6) return res.status(400).json({ error:'La contraseña debe tener al menos 6 caracteres' });
    sets.push(`password_hash=$${i++}`); vals.push(await bcrypt.hash(String(b.password), 10));
    sets.push('token_version=coalesce(token_version,0)+1'); }   // cierra las demás sesiones abiertas
  if (!sets.length) return res.json({ user: publicUser(req.user) });
  vals.push(req.user.id);
  const u = await q1(`UPDATE users SET ${sets.join(',')} WHERE id=$${i} RETURNING *`, vals);
  // Nota: los equipos ahora los administra el staff (multi-equipo en team_members); no se tocan aquí.
  invalidateAvatars();   // refresca el ranking público si cambió avatar/nick/pos/champs
  sesDrop(u.id);
  res.json({ user: publicUser(u), token: b.password ? sign(u) : undefined });   // con contraseña nueva: esta sesión sigue con un token nuevo
}));

// Avatares públicos (para el ranking y los popups del sitio). Sin auth: el leaderboard es público.
// Devuelve una entrada por CUENTA: la main del usuario + sus smurfs, con etiqueta Main/Smurf N.
// Cache en MEMORIA de los avatares: el SELECT trae los avatares (base64, ~cientos de KB) de
// TODOS los usuarios; se pegaba en cada golpe al origen (la página más visitada) → era el
// mayor consumo de egress de Supabase. Ahora la DB se toca a lo más 1 vez cada 10 min; los
// avatares cambian muy poco y la caché se invalida al editar el perfil (invalidateAvatars()).
let AVATARS_CACHE = { at: 0, data: null };
function invalidateAvatars(){ AVATARS_CACHE = { at: 0, data: null }; }
const AVATARS_TTL = 10 * 60 * 1000;
app.get('/api/avatars', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=600');   // avatares cambian muy poco
  if (AVATARS_CACHE.data && Date.now() - AVATARS_CACHE.at < AVATARS_TTL) return res.json(await avatarsFor(req, AVATARS_CACHE.data));
  const users = await q('SELECT id, riotid, nickname, avatar, pos1, pos2, main, champ1, champ2, champ3, flash_slot FROM users WHERE coalesce(org_ok, true)');
  const smurfs = await q('SELECT user_id, riotid FROM smurfs ORDER BY id');
  const byUser = {}; smurfs.forEach(s => { (byUser[s.user_id] = byUser[s.user_id] || []).push(s.riotid); });
  const out = [];
  users.forEach(u => {
    const base = { nickname:u.nickname, avatar:u.avatar, pos1:u.pos1, pos2:u.pos2, main:u.main, champ1:u.champ1, champ2:u.champ2, champ3:u.champ3, flashSlot:u.flash_slot, owner:u.nickname };
    out.push({ ...base, riotid:u.riotid, label:'Main' });
    const list = byUser[u.id] || [];
    list.forEach((rid, i) => out.push({ ...base, riotid:rid, label: list.length > 1 ? `Smurf ${i+1}` : 'Smurf' }));
  });
  // smurfs vinculadas por el admin (el dueño puede no tener cuenta en la web): para agrupar "1 cuenta" en la org
  try { const known = new Set(out.map(a => String(a.riotid || '').toLowerCase().replace(/\s+/g, '')));
    const nickByRid = {}; users.forEach(u => { nickByRid[String(u.riotid || '').toLowerCase().replace(/\s+/g, '')] = u.nickname; });
    for (const l of await q('SELECT smurf_riotid, main_riotid FROM smurf_links')){ const k = String(l.smurf_riotid || '').toLowerCase().replace(/\s+/g, ''); if (!k || known.has(k)) continue;
      const nick = nickByRid[String(l.main_riotid || '').toLowerCase().replace(/\s+/g, '')] || String(l.main_riotid || '').split('#')[0];
      out.push({ nickname: nick, owner: nick, avatar: null, riotid: l.smurf_riotid, label: 'Smurf' }); known.add(k);
      // la main sin cuenta en la web también necesita su dueño: si no, "1 cuenta" la toma por otro jugador
      const mk = String(l.main_riotid || '').toLowerCase().replace(/\s+/g, '');
      if (mk && !known.has(mk)){ out.push({ nickname: nick, owner: nick, avatar: null, riotid: l.main_riotid, label: 'Main' }); known.add(mk); } } } catch {}
  AVATARS_CACHE = { at: Date.now(), data: out };
  res.json(await avatarsFor(req, out));
}));
// Los de afuera no reciben las filas de smurfs (qué cuenta es de quién); la org recibe todo, sin caché compartida.
async function avatarsFor(req, all){
  if (await reqOrg(req)){ req.res.set('Cache-Control', 'private, no-store'); return all; }
  return all.filter(a => a.label === 'Main').map(({ champ1, champ2, champ3, flashSlot, ...a }) => a);
}

// Equipo por cuenta (Exilium/Tide/Zenith) para la etiqueta del ranking. Público.
// Mezcla: cuentas de usuarios registrados con equipo (main + smurfs) + tabla team_members.
app.get('/api/teams', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=180');
  // Fuente única: team_members (multi-equipo, keyeado por la cuenta canónica). Se propaga a las smurfs.
  const tm     = await q("SELECT riotid, team FROM team_members WHERE team IS NOT NULL AND team<>''");
  const users  = await q("SELECT id, riotid FROM users");
  const smurfs = await q('SELECT user_id, riotid FROM smurfs');
  const byUser = {}; smurfs.forEach(s => { (byUser[s.user_id] = byUser[s.user_id] || []).push(s.riotid); });
  const map = {};   // ridLower -> { riotid, teams:Set }
  const add = (rid, team) => { const k = rid.toLowerCase(); (map[k] = map[k] || { riotid:rid, teams:new Set() }).teams.add(team); };
  tm.forEach(r => add(r.riotid, r.team));
  const org = await reqOrg(req); if (org) res.set('Cache-Control', 'private, no-store');
  if (org) users.forEach(u => { const m = map[u.riotid.toLowerCase()];   // propaga los equipos de la main a sus smurfs (solo org)
    if (m && m.teams.size) (byUser[u.id] || []).forEach(rid => m.teams.forEach(t => add(rid, t))); });
  res.json(Object.values(map).filter(x => org || !isSmurf(x.riotid)).map(x => ({ riotid:x.riotid, teams:[...x.teams] })));
}));

// Rosters por equipo: UNA fila por jugador (su cuenta main de team_members), mostrando el
// elo de su CUENTA MÁS ALTA (main + smurfs), su rol en el equipo y si es titular o suplente.
// El elo se toma del ranking ya trackeado (liveSnapshot), sin llamar a la Riot API. Público.
app.get('/api/rosters', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=20');
  const R = await buildRosters();
  if (await reqOrg(req)){ res.set('Cache-Control', 'private, no-store'); return res.json(R); }
  // los de afuera no ven cuál es la cuenta más alta de cada uno (suele ser una smurf)
  const out = {}; for (const [t, list] of Object.entries(R)) out[t] = list.map(p => ({ ...p, bestRiotid: p.riotid })); res.json(out);
}));
// Rosters de los equipos internos con rol de torneo y la mejor cuenta de cada jugador (también lo usa la Subasta).
async function buildRosters(){
  const players = liveSnapshot().players || [];
  const byRid = {}; players.forEach(p => { byRid[(p.rid || '').toLowerCase()] = p; });

  const tm     = await q("SELECT riotid, team, role, starter FROM team_members WHERE team IS NOT NULL AND team<>''");
  const users  = await q("SELECT id, riotid, nickname FROM users");
  const smurfs = await q('SELECT user_id, riotid FROM smurfs');
  const links  = await q('SELECT smurf_riotid, main_riotid FROM smurf_links');
  const nrk = r => String(r || '').toLowerCase().replace(/\s+/g, '');   // "k1sseshugs #xoxo" == "k1sseshugs#xoxo"
  const userByRid  = {}; users.forEach(u => { userByRid[nrk(u.riotid)] = u; });
  const userById   = {}; users.forEach(u => { userById[u.id] = u; });
  const smurfsByUser = {}; smurfs.forEach(s => { (smurfsByUser[s.user_id] = smurfsByUser[s.user_id] || []).push(s.riotid); });
  // Mapa smurf→main. Primero las smurfs REGISTRADAS (tabla smurfs, colgadas de un usuario),
  // luego los vínculos manuales de jugadores no registrados (smurf_links).
  const mainOf = {}, linkSmurfs = {};
  smurfs.forEach(s => { const m = userById[s.user_id]; if (m) mainOf[nrk(s.riotid)] = m.riotid; });
  links.forEach(l => { mainOf[nrk(l.smurf_riotid)] = l.main_riotid;
    (linkSmurfs[l.main_riotid.toLowerCase()] = linkSmurfs[l.main_riotid.toLowerCase()] || []).push(l.smurf_riotid); });
  const canon = rid => { const m = mainOf[nrk(rid)]; if (m) return m; const u = userByRid[nrk(rid)]; return u ? u.riotid : rid; };   // smurf → main; variante con espacios → la del usuario

  // Todas las cuentas de un jugador (main + smurfs registradas + smurfs vinculadas a mano).
  const accountsOf = mainRid => {
    const set = new Map(); const add = r => { if (r) set.set(r.toLowerCase(), r); };
    add(mainRid);
    const u = userByRid[nrk(mainRid)]; if (u) (smurfsByUser[u.id] || []).forEach(add);
    (linkSmurfs[mainRid.toLowerCase()] || []).forEach(add);
    return [...set.values()];
  };
  // Mejor cuenta (mayor elo absoluto) entre una lista de riotids, usando el ranking.
  const bestOf = rids => {
    let best = null, bestAbs = -1;
    rids.forEach(rid => { const p = byRid[(rid || '').toLowerCase()]; if (!p) return;
      const abs = absLPof(p.tier, p.div, p.lp); if (abs != null && abs > bestAbs){ bestAbs = abs; best = p; } });
    return best;
  };

  const out = {}; [...TEAMS].forEach(t => out[t] = new Map());   // equipo -> Map(lower(main) -> entrada)
  tm.forEach(row => {
    if (!out[row.team]) return;
    const mainRid = canon(row.riotid);           // si esta fila es una smurf vinculada, la absorbe la main
    const key = nrk(mainRid);
    const isMainRow = row.riotid.toLowerCase() === key;
    let e = out[row.team].get(key);
    if (!e){
      const u = userByRid[key];
      const best = bestOf(accountsOf(mainRid));
      e = { riotid: mainRid, nickname: u ? u.nickname : mainRid.split('#')[0],
        role: null, starter: true, _main:false,
        tier: best ? best.tier : null, div: best ? (best.div || '') : null, lp: best ? best.lp : null,
        bestRiotid: best ? best.rid : mainRid };
      out[row.team].set(key, e);
    }
    // Rol/titularidad: manda la fila de la main; una fila smurf solo aporta si aún no vimos la main.
    if (isMainRow || !e._main){ e.role = ROLES.has(row.role) ? row.role : null; e.starter = row.starter !== false; if (isMainRow) e._main = true; }
  });
  const result = {};
  Object.keys(out).forEach(t => result[t] = [...out[t].values()].map(({ _main, ...e }) => e));
  return result;
}

// Resultados de la fase de grupos del torneo. Público (los lee la pestaña Fixture).
app.get('/api/tourney-results', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=15');
  const rows = await q('SELECT match_id, winner FROM tourney_results');
  const out = {}; rows.forEach(r => { out[r.match_id] = r.winner; });
  res.json(out);
}));
// El admin pone (o borra) el ganador de un partido. winner vacío/null = borra el resultado.
app.post('/api/admin/tourney-result', auth, requireAdmin, wrap(async (req,res) => {
  const matchId = ((req.body && req.body.matchId) || '').trim();
  if (!matchId) return res.status(400).json({ error:'Falta matchId' });
  const winner = ((req.body && req.body.winner) || '').trim();
  if (!winner) { await q('DELETE FROM tourney_results WHERE match_id=$1', [matchId]); return res.json({ ok:true, cleared:true }); }
  await q(`INSERT INTO tourney_results (match_id, winner, updated_at) VALUES ($1,$2,now())
           ON CONFLICT (match_id) DO UPDATE SET winner=EXCLUDED.winner, updated_at=now()`, [matchId, winner]);
  res.json({ ok:true, matchId, winner });
}));

// Resultados de la FASE SUIZA de uLeague (puestos por el admin desde el fixture). Público (los lee uleague.html).
const ulMatchId = (round, a, b) => 'r' + (round|0) + ':' + [String(a||'').trim(), String(b||'').trim()].sort().join('__');
app.get('/api/uleague-results', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=10');
  const rows = await q('SELECT round, team_a, team_b, winner, loser_maps FROM uleague_results');
  res.json(rows.map(r => ({ round: r.round, a: r.team_a, b: r.team_b, winner: r.winner, loserMaps: r.loser_maps|0 })));
}));
// El admin fija (o borra) el resultado de un partido del suizo. winner vacío/null = borra el resultado.
// loserMaps = mapas que ganó el perdedor (BO3: 0 -> 2-0, 1 -> 2-1).
app.post('/api/admin/uleague-result', auth, requireAdmin, wrap(async (req,res) => {
  const b = req.body || {};
  const round = parseInt(b.round, 10);
  const teamA = String(b.a || '').trim(), teamB = String(b.b || '').trim();
  const winner = String(b.winner || '').trim();
  const loserMaps = Math.max(0, Math.min(2, parseInt(b.loserMaps, 10) || 0));
  if (!round || !teamA || !teamB) return res.status(400).json({ error:'Faltan datos (round, a, b)' });
  const matchId = ulMatchId(round, teamA, teamB);
  if (!winner) { await q('DELETE FROM uleague_results WHERE match_id=$1', [matchId]); return res.json({ ok:true, cleared:true }); }
  if (winner !== teamA && winner !== teamB) return res.status(400).json({ error:'El ganador debe ser uno de los dos equipos' });
  await q(`INSERT INTO uleague_results (match_id, round, team_a, team_b, winner, loser_maps, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())
           ON CONFLICT (match_id) DO UPDATE SET winner=EXCLUDED.winner, loser_maps=EXCLUDED.loser_maps, round=EXCLUDED.round, team_a=EXCLUDED.team_a, team_b=EXCLUDED.team_b, updated_at=now()`,
          [matchId, round, teamA, teamB, winner, loserMaps]);
  res.json({ ok:true, round, a:teamA, b:teamB, winner, loserMaps });
}));

// Resultados de las CLASIFICATORIAS INTERNAS (round-robin Bo3 de nuestros 4 equipos). Público.
app.get('/api/qualifier-results', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=15');
  const rows = await q('SELECT match_id, winner, loser_maps FROM qualifier_results');
  const out = {}; rows.forEach(r => { out[r.match_id] = { winner: r.winner || '', loserMaps: r.loser_maps|0 }; });
  res.json(out);
}));
// El admin fija (o borra) el resultado de una serie. winner vacío = serie sin resultado (se conserva
// la fila como "vacía" para que gane a un posible default del front). loserMaps = 0 (2-0) o 1 (2-1).
app.post('/api/admin/qualifier-result', auth, requireAdmin, wrap(async (req,res) => {
  const matchId = ((req.body && req.body.matchId) || '').trim();
  if (!matchId) return res.status(400).json({ error:'Falta matchId' });
  const winner = ((req.body && req.body.winner) || '').trim();
  const loserMaps = Math.max(0, Math.min(1, parseInt(req.body && req.body.loserMaps, 10) || 0));
  await q(`INSERT INTO qualifier_results (match_id, winner, loser_maps, updated_at) VALUES ($1,$2,$3,now())
           ON CONFLICT (match_id) DO UPDATE SET winner=EXCLUDED.winner, loser_maps=EXCLUDED.loser_maps, updated_at=now()`,
          [matchId, winner, loserMaps]);
  res.json({ ok:true, matchId, winner, loserMaps });
}));
// Mapa Riot ID -> equipo del torneo (nombre + abreviatura). Lo usa el overlay para avisar
// si juegas con/contra alguien inscrito en un torneo, aunque NO esté en el SoloQ Challenge.
// Se lee de torneo-data.js (cache por mtime del archivo). Público.
let _tourneyPlayers = { at: 0, map: {} };
// Normaliza un Riot ID para cruzarlo con lo que reporta el juego: minúsculas y SIN espacios
// alrededor del '#'. Muchos rids del Excel vienen como "Nombre #tag" (con espacio) y en partida
// el riotId es "Nombre#tag", así que sin esto no se detectan (ni en el overlay ni en Live Games).
function normRid(s){ return (s || '').trim().toLowerCase().replace(/\s*#\s*/g, '#'); }
async function buildTourneyMap(){
  const map = {};
  // 1) uLeague PRINCIPAL: rosters del torneo en curso (uleague-data.json).
  try {
    const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'uleague-data.json'), 'utf8'));
    (d.teams || []).forEach(t => (t.players || []).forEach(p => {
      const rid = normRid(typeof p === 'string' ? p : p.rid); if (rid) map[rid] = { tag: t.name || '', team: t.name || '' };
    }));
  } catch {}
  // 2) UDPORROS de RESPALDO: solo cuentas/equipos que NO estén ya en uLeague (uLeague manda).
  try {
    const m = fs.readFileSync(path.join(ROOT, 'torneo-data.js'), 'utf8').match(/window\.TDATA\s*=\s*([\s\S]*);\s*$/);
    const data = m ? JSON.parse(m[1]) : { teams: [] };
    (data.teams || []).forEach(t => (t.players || []).forEach(p => {
      const rid = normRid(p.rid); if (rid && !map[rid]) map[rid] = { tag: t.tag || '', team: t.team || '' };
    }));
  } catch {}
  // Propaga el equipo del torneo a TODAS las cuentas de un jugador (registradas o vinculadas a mano),
  // así una smurf como "pancho pistolas2#LAS" o "BEST JG LAS#LAS" también muestra el tag. Es SIMÉTRICO:
  // si CUALQUIER cuenta del usuario (su main O una smurf) figura en el torneo, se etiquetan todas —
  // no solo si la que está en el torneo es la main.
  try {
    const users  = await q('SELECT id, riotid FROM users');
    const smurfs = await q('SELECT user_id, riotid FROM smurfs');
    const links  = await q('SELECT smurf_riotid, main_riotid FROM smurf_links');
    // Agrupa todas las cuentas por usuario (main + smurfs).
    const acctsByUser = {};
    users.forEach(u => { (acctsByUser[u.id] = acctsByUser[u.id] || []).push(u.riotid); });
    smurfs.forEach(s => { (acctsByUser[s.user_id] = acctsByUser[s.user_id] || []).push(s.riotid); });
    Object.values(acctsByUser).forEach(accts => {
      let m = null; for (const rid of accts){ const f = map[normRid(rid)]; if (f){ m = f; break; } }   // ¿alguna en el torneo?
      if (m) accts.forEach(rid => { const k = normRid(rid); if (!map[k]) map[k] = m; });                // etiqueta todas
    });
    // Vínculos manuales (jugadores no registrados): propaga en ambos sentidos.
    links.forEach(l => {
      const km = normRid(l.main_riotid), ks = normRid(l.smurf_riotid);
      if (map[km] && !map[ks]) map[ks] = map[km];
      if (map[ks] && !map[km]) map[km] = map[ks];
    });
  } catch {}
  return map;
}
app.get('/api/tourney-players', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=300');
  if (_tourneyPlayers.map && Object.keys(_tourneyPlayers.map).length && Date.now() - _tourneyPlayers.at < 300000)
    return res.json(_tourneyPlayers.map);
  _tourneyPlayers = { at: Date.now(), map: await buildTourneyMap() };
  res.json(_tourneyPlayers.map);
}));
// Etiquetas de jugador (PRO / Streamer / Competitivo / GOD). Público (ranking + live games).
const PLAYER_TAGS = new Set(['PRO', 'STREAMER', 'COMPETITIVO', 'GOD']);
// Etiquetas por defecto (jugadores fijados en código). El admin puede sobreescribirlas desde el panel.
const DEFAULT_TAGS = { 'el financiero#las': 'GOD' };
let _tagsCache = { at: 0, data: null };
function invalidateTags(){ _tagsCache = { at: 0, data: null }; }
app.get('/api/player-tags', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=120');
  if (_tagsCache.data && Date.now() - _tagsCache.at < 120000) return res.json(_tagsCache.data);
  const rows = await q('SELECT riotid, tag FROM player_tags');
  const out = { ...DEFAULT_TAGS }; rows.forEach(r => { out[r.riotid.toLowerCase()] = r.tag; });   // la DB pisa el default
  _tagsCache = { at: Date.now(), data: out };
  res.json(out);
}));
// Canales de los jugadores etiquetados (Riot ID en minúsculas → [URL, URL]): hasta 2 (Kick y/o Twitch), en cualquier etiqueta.
app.get('/api/streamer-links', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=120');
  const out = {}; try { for (const r of await q("SELECT riotid, stream_url, stream_url2 FROM player_tags WHERE coalesce(stream_url,'')<>'' OR coalesce(stream_url2,'')<>''")){
    const l = [r.stream_url, r.stream_url2].filter(Boolean); if (l.length) out[r.riotid.toLowerCase()] = l; } } catch {}
  res.json(out);
}));
app.post('/api/admin/player-tag', auth, requireAdmin, wrap(async (req,res) => {
  const riotid = ((req.body && req.body.riotid) || '').trim();
  if (!/^.+#.+$/.test(riotid)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
  const tag = ((req.body && req.body.tag) || '').trim().toUpperCase();
  if (!tag){ await q('DELETE FROM player_tags WHERE lower(riotid)=lower($1)', [riotid]); invalidateTags(); return res.json({ ok:true, cleared:true }); }
  if (!PLAYER_TAGS.has(tag)) return res.status(400).json({ error:'Etiqueta inválida' });
  // canales (opcionales, hasta 2): sin el campo se conserva; vacío lo borra
  const chan = k => req.body && req.body[k] !== undefined ? String(req.body[k] || '').trim() : undefined;
  const stream = chan('stream'), stream2 = chan('stream2');
  for (const s of [stream, stream2]) if (s && !/^https?:\/\/(www\.)?(twitch\.tv|kick\.com)\/[A-Za-z0-9_]+\/?$/i.test(s)) return res.status(400).json({ error:'Canal inválido: usa https://twitch.tv/canal o https://kick.com/canal' });
  await q(`INSERT INTO player_tags (riotid, tag, stream_url, stream_url2, updated_at) VALUES ($1,$2,$3,$5,now())
           ON CONFLICT (riotid) DO UPDATE SET tag=EXCLUDED.tag, stream_url=CASE WHEN $4 THEN EXCLUDED.stream_url ELSE player_tags.stream_url END,
             stream_url2=CASE WHEN $6 THEN EXCLUDED.stream_url2 ELSE player_tags.stream_url2 END, updated_at=now()`,
    [riotid, tag, stream || null, stream !== undefined, stream2 || null, stream2 !== undefined]);
  invalidateTags(); STREAM_LIVE.at = 0;
  res.json({ ok:true, riotid, tag });
}));
app.get('/api/admin/player-tags', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q('SELECT riotid, tag, stream_url, stream_url2, updated_at FROM player_tags ORDER BY updated_at DESC'))));
// Streamers etiquetados que están EN VIVO ahora (Twitch vía decapi.me, Kick vía su API pública). Cache 2 min.
// El inicio rota entre ellos cuando el admin no puso ningún stream.
const STREAM_LIVE = { at: 0, data: [] };
const PRIORITY_STREAM = { nick: 'Caedrel', url: 'https://www.twitch.tv/caedrel' };
async function streamIsLive(url){
  const m = String(url).match(/(twitch\.tv|kick\.com)\/([A-Za-z0-9_]+)/i); if (!m) return null;
  const host = m[1].toLowerCase(), ch = m[2];
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 6000);
  try {
    if (host === 'twitch.tv'){
      const txt = (await (await fetch('https://decapi.me/twitch/uptime/' + encodeURIComponent(ch), { signal: ctl.signal })).text()).trim();
      if (/offline|error|not found|no user/i.test(txt) || !txt) return null;
      return { platform: 'twitch', channel: ch, uptime: txt };
    }
    const r = await fetch('https://kick.com/api/v2/channels/' + encodeURIComponent(ch), { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (!r.ok) return null; const j = await r.json(); if (!j || !j.livestream) return null;
    return { platform: 'kick', channel: ch, viewers: j.livestream.viewer_count || null, title: j.livestream.session_title || null };
  } catch { return null; } finally { clearTimeout(t); }
}
// ================= SOLOBOOM =================
// Mapa público: Riot ID (minúsculas, sin espacios) → { n: nombre, s: slug, k: kick, t: twitch }.
const SB = { at: 0, map: {} }, SB_LIVE_CH = new Map();   // canal → { at, live }
const sbKey = r => String(r || '').toLowerCase().replace(/\s+/g, '');
async function sbMap(){
  if (Date.now() - SB.at < 10 * 60 * 1000) return SB.map;
  const m = {}; try { for (const r of await q('SELECT rid_key, name, slug, kick, twitch FROM soloboom_players')) m[r.rid_key] = { n: r.name, s: r.slug, k: r.kick || null, t: r.twitch || null }; } catch {}
  SB.map = m; SB.at = Date.now(); return m;
}
app.get('/api/soloboom', wrap(async (req, res) => { res.set('Cache-Control', 'public, max-age=300'); res.json(await sbMap()); }));
// ¿Está transmitiendo? (Kick primero, luego Twitch). Caché de 2 min por canal.
async function sbLiveOf(p){
  for (const [plat, ch] of [['kick', p.k], ['twitch', p.t]]){ if (!ch) continue;
    const url = plat === 'kick' ? 'https://kick.com/' + ch : 'https://www.twitch.tv/' + ch, key = plat + ':' + ch.toLowerCase();
    let c = SB_LIVE_CH.get(key);
    if (!c || Date.now() - c.at > 120000){ c = { at: Date.now(), live: !!(await streamIsLive(url)) }; SB_LIVE_CH.set(key, c); }
    if (c.live) return { platform: plat, url };
  }
  return null;
}
// Streams en vivo de jugadores SoloBoom, SOLO de los que están ahora en una partida con alguien de la org.
// Sin ?rids: los de Live Games. Con ?rids=a#x,b#y (overlay, máx. 10): esos, si son de SoloBoom.
let SB_LIVE_GAMES = { at: 0, data: {} };
app.get('/api/soloboom/live', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const map = await sbMap();
  if (req.query.rids){
    const ks = String(req.query.rids).split(',').map(sbKey).filter(k => map[k]).slice(0, 10), out = {};
    await Promise.all(ks.map(async k => { const l = await sbLiveOf(map[k]); if (l) out[k] = l; }));
    return res.json(out);
  }
  if (Date.now() - SB_LIVE_GAMES.at < 60000) return res.json(SB_LIVE_GAMES.data);
  const ks = new Set();
  for (const g of ((liveData && liveData.liveGames) || [])) for (const p of [...(g.blue || []), ...(g.red || [])]){
    const k = sbKey(p.rid || ((p.name || '') + '#' + (p.tag || ''))); if (map[k]) ks.add(k); }
  const out = {}; await Promise.all([...ks].map(async k => { const l = await sbLiveOf(map[k]); if (l) out[k] = l; }));
  SB_LIVE_GAMES = { at: Date.now(), data: out }; res.json(out);
}));
// Importar jugadores de SoloBoom (solo admin). Solo se guarda la cuenta creada para el torneo (p.sb, #SB6), no sus cuentas personales. aurea.gg bloquea las consultas que no vienen de un navegador, así que la
// lista se arma en el navegador (en aurea.gg/soloboom) y se manda aquí como texto: { token, server, rows:[{ name, slug, sb,
// riot:[...], kick, twitch }] }. Reemplaza a los jugadores de ese servidor.
app.post('/api/admin/soloboom/import', express.text({ type: '*/*', limit: '2mb' }), wrap(async (req, res) => {
  res.set('Access-Control-Allow-Origin', 'https://aurea.gg');
  let b; try { b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; } catch { return res.status(400).json({ error: 'JSON inválido' }); }
  const u = await tokenUser(b && b.token); if (!u || !u.admin) return res.status(403).json({ error: 'Solo admin' });
  const server = String(b.server || 'LAS').toUpperCase().slice(0, 5), rows = Array.isArray(b.rows) ? b.rows.slice(0, 1000) : [];
  if (!rows.length) return res.status(400).json({ error: 'Sin filas' });
  const key = r => String(r || '').toLowerCase().replace(/\s+/g, ''), cl = v => v ? String(v).trim().slice(0, 60) : null;
  let n = 0; const keep = [];   // se actualiza encima (sin borrar antes): un canal puesto a mano no se pierde si aurea no lo trae
  for (const p of rows){ const rids = [...new Set([p.sb].filter(r => /^.+#.+$/.test(String(r || '').trim())))];
    for (const rid of rids){
      await q(`INSERT INTO soloboom_players (rid_key, riotid, name, slug, kick, twitch, server, sb_account, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
               ON CONFLICT (rid_key) DO UPDATE SET riotid=$2, name=$3, slug=$4, kick=coalesce($5, soloboom_players.kick), twitch=coalesce($6, soloboom_players.twitch), server=$7, sb_account=$8, updated_at=now()`,
        [key(rid), String(rid).trim().slice(0, 60), cl(p.name) || String(rid).split('#')[0], cl(p.slug), cl(p.kick), cl(p.twitch), server, key(rid) === key(p.sb)]); n++; keep.push(key(rid)); } }
  await q('DELETE FROM soloboom_players WHERE server=$1 AND NOT (rid_key = ANY($2))', [server, keep]);   // los que ya no están en el torneo
  SB.at = 0; SB_STATS.at = 0;
  res.json({ ok: true, players: rows.length, accounts: n });
}));
// Estadísticas de la org con y contra jugadores de SoloBoom (pestaña de Estadísticas). Solo org. Caché 5 min.
const SB_STATS = { at: 0, data: null };
app.get('/api/soloboom/stats', orgOnly, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (SB_STATS.data && Date.now() - SB_STATS.at < 300000) return res.json(SB_STATS.data);
  const nr = v => String(v || '').toLowerCase().replace(/\s+/g, ''), nick = {};
  for (const u of await q("SELECT nickname, riotid FROM users")) nick[nr(u.riotid)] = u.nickname;
  for (const x of await q("SELECT s.riotid, u.nickname FROM smurfs s JOIN users u ON u.id = s.user_id")) nick[nr(x.riotid)] = x.nickname;
  try { for (const l of await q("SELECT l.smurf_riotid, coalesce(u.nickname, split_part(l.main_riotid, '#', 1)) nk FROM smurf_links l LEFT JOIN users u ON lower(u.riotid) = lower(l.main_riotid)")) if (!nick[nr(l.smurf_riotid)]) nick[nr(l.smurf_riotid)] = l.nk; } catch {}
  const sbName = {}; for (const r of await q('SELECT rid_key, name, slug FROM soloboom_players')) sbName[r.rid_key] = { n: r.name, s: r.slug };
  const rows = await q(`SELECT o.match_id, o.game_end, o.duration, o.riotid o_rid, o.champion o_champ, o.kills o_k, o.deaths o_d, o.assists o_a, o.team_id o_team, o.win o_win, coalesce(o.no_lp, false) o_nolp,
                               s.riotid s_rid, s.champion s_champ, s.kills s_k, s.deaths s_d, s.assists s_a, s.team_id s_team
                          FROM match_participants o
                          JOIN match_participants s ON s.match_id = o.match_id AND NOT s.is_tournament
                          JOIN soloboom_players sb ON sb.rid_key = lower(regexp_replace(s.riotid, '[[:space:]]', '', 'g'))
                         WHERE o.is_tournament AND NOT coalesce(o.voided, false) AND coalesce(o.duration, 0) >= 300
                         ORDER BY o.game_end DESC`);
  // una partida: jugadores de la org (por lado) y de SoloBoom; resultado desde la org
  const games = new Map();
  for (const x of rows){
    let g = games.get(x.match_id);
    if (!g){ g = { id: x.match_id, end: +x.game_end, dur: x.duration, org: new Map(), sb: new Map(), mitig: new Set() }; games.set(x.match_id, g); }
    if (x.o_nolp && !x.o_win) g.mitig.add(x.o_team);   // derrota mitigada (0 LP): se muestra, pero no cuenta
    g.org.set(nr(x.o_rid), { nick: nick[nr(x.o_rid)] || String(x.o_rid || '').split('#')[0], champ: x.o_champ, k: x.o_k, d: x.o_d, a: x.o_a, team: x.o_team, win: x.o_win });
    const sk = nr(x.s_rid); g.sb.set(sk, { name: (sbName[sk] || {}).n || String(x.s_rid || '').split('#')[0], slug: (sbName[sk] || {}).s || null, rid: x.s_rid, champ: x.s_champ, k: x.s_k, d: x.s_d, a: x.s_a, team: x.s_team });
  }
  const vs = { w: 0, l: 0 }, with_ = { w: 0, l: 0 }, byOrg = {}, bySb = {}, list = [];
  // Si hay gente de la org en los DOS equipos, la partida sale una vez por lado: cada quien con su resultado y sus aliados/rivales reales.
  for (const g of games.values()) for (const orgTeam of new Set([...g.org.values()].map(p => p.team))){
    const all = [...g.org.values()], org = all.filter(p => p.team === orgTeam), rivals = all.filter(p => p.team !== orgTeam);
    const sb = [...g.sb.values()], orgWin = !!org[0].win;
    const enemies = sb.filter(p => p.team !== orgTeam), allies = sb.filter(p => p.team === orgTeam);
    if (g.mitig.has(orgTeam)){ list.push({ id: g.id, end: g.end, dur: g.dur, orgWin: false, mitig: true, org, rivals, enemies, allies }); continue; }
    if (enemies.length){ orgWin ? vs.w++ : vs.l++; }
    if (allies.length){ orgWin ? with_.w++ : with_.l++; }
    new Set(org.map(p => p.nick)).forEach(n => { const b = byOrg[n] = byOrg[n] || { nick: n, vw: 0, vl: 0, ww: 0, wl: 0 };
      if (enemies.length){ orgWin ? b.vw++ : b.vl++; } if (allies.length){ orgWin ? b.ww++ : b.wl++; } });
    sb.forEach(p => { const b = bySb[p.rid] = bySb[p.rid] || { name: p.name, slug: p.slug, rid: p.rid, vs: 0, orgW: 0, with: 0, withW: 0 };
      if (p.team !== orgTeam){ b.vs++; if (orgWin) b.orgW++; } else { b.with++; if (orgWin) b.withW++; } });
    list.push({ id: g.id, end: g.end, dur: g.dur, orgWin, org, rivals, enemies, allies });
  }
  SB_STATS.data = { players: new Set(Object.values(sbName).map(x => x.s || x.n)).size, games: games.size, vs, with: with_,
    byOrg: Object.values(byOrg).sort((a, b) => (b.vw + b.vl + b.ww + b.wl) - (a.vw + a.vl + a.ww + a.wl)),
    bySb: Object.values(bySb).sort((a, b) => (b.vs + b.with) - (a.vs + a.with)).slice(0, 40),
    list: list.slice(0, 300) };
  SB_STATS.at = Date.now(); res.json(SB_STATS.data);
}));
app.get('/api/streams/live', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  if (Date.now() - STREAM_LIVE.at > 120000){
    STREAM_LIVE.at = Date.now();
    let rows = []; try { rows = await q("SELECT riotid, stream_url, stream_url2 FROM player_tags WHERE coalesce(stream_url,'')<>'' OR coalesce(stream_url2,'')<>''"); } catch {}
    const out = [];
    await Promise.all(rows.map(async r => { for (const url of [r.stream_url, r.stream_url2].filter(Boolean)){ const live = await streamIsLive(url);
      if (live){ out.push({ riotid: r.riotid, nick: r.riotid.split('#')[0].replace(/^(kick|twitch)\s+/i, ''), url, ...live }); break; } } }));
    STREAM_LIVE.data = out.sort((a, b) => (b.viewers || 0) - (a.viewers || 0));
    // Caedrel: si está transmitiendo, va primero y el inicio lo muestra antes que cualquier otro stream.
    const cae = await streamIsLive(PRIORITY_STREAM.url);
    if (cae) STREAM_LIVE.data.unshift({ riotid: null, nick: PRIORITY_STREAM.nick, url: PRIORITY_STREAM.url, priority: true, ...cae });
  }
  res.json(STREAM_LIVE.data);
}));

// ---- APUESTA: ¿quién llega antes a Challenger, Krok o Petu? (vota cualquier jugador logueado) ----
const BET_ID = 'dia_krok_petu';   // carrera a Diamante (id nuevo => votos reiniciados)
const BET_CHOICES = new Set(['krok', 'petu']);
// Lee el uid del token si viene (sin obligar a estar logueado), para devolver el voto propio.
async function optionalUid(req){
  const t = bearer(req), u = t && await tokenUser(t); return u ? u.uid : null;
}
async function betTally(uid){
  const rows = await q('SELECT choice, count(*)::int c FROM bet_votes WHERE bet_id=$1 GROUP BY choice', [BET_ID]);
  const out = { krok:0, petu:0, mine:null };
  rows.forEach(r => { if (r.choice === 'krok' || r.choice === 'petu') out[r.choice] = r.c; });
  if (uid){ const m = await q1('SELECT choice FROM bet_votes WHERE bet_id=$1 AND user_id=$2', [BET_ID, uid]); out.mine = m ? m.choice : null; }
  return out;
}
app.get('/api/bet-votes', wrap(async (req,res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await betTally(await optionalUid(req)));
}));
app.post('/api/bet-vote', auth, wrap(async (req,res) => {
  const choice = ((req.body && req.body.choice) || '').trim().toLowerCase();
  if (!BET_CHOICES.has(choice)) return res.status(400).json({ error:'Voto inválido' });
  await q(`INSERT INTO bet_votes (bet_id, user_id, choice, updated_at) VALUES ($1,$2,$3,now())
           ON CONFLICT (bet_id, user_id) DO UPDATE SET choice=EXCLUDED.choice, updated_at=now()`, [BET_ID, req.user.id, choice]);
  res.json(await betTally(req.user.id));
}));

// Palmaditas de apoyo (contador compartido). El cooldown de 10 min es por navegador (cliente);
// acá solo un throttle ligero por IP anti-spam.
const PAT_ID = 'retirate_maio';   // contador propio de cada campaña (quedan guardados 'respects_hb', 'acaricia_tide', 'acaricia_matotomato' y 'apoyin_hb')
const _patLastIp = new Map();
// Ruleta navideña: registra quién la abre y quién la gira. La lista es solo del superadmin.
app.post('/api/xmas', auth, wrap(async (req, res) => {
  if (tooMany(req, 'xmas', 30, 10 * 60000)) return res.status(429).json({ error: 'Demasiados intentos' });
  const spin = (req.body || {}).spin === true;
  await q(`INSERT INTO xmas_spins (user_id, spun_at, spins) VALUES ($1, CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN 1 ELSE 0 END)
           ON CONFLICT (user_id) DO UPDATE SET spun_at = coalesce(xmas_spins.spun_at, EXCLUDED.spun_at), spins = xmas_spins.spins + EXCLUDED.spins`, [req.user.id, spin]);
  res.json({ ok: true });
}));
app.get('/api/admin/xmas', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.user.id !== SUPER_ID) return res.status(403).json({ error: 'Solo superadmin' });
  res.json(await q('SELECT u.nickname, u.riotid, x.opened_at, x.spun_at, x.spins FROM xmas_spins x JOIN users u ON u.id = x.user_id ORDER BY coalesce(x.spun_at, x.opened_at) DESC'));
}));
app.get('/api/palmadita', wrap(async (req,res) => {
  res.set('Cache-Control', 'no-store');
  const r = await q1('SELECT n FROM counters WHERE name=$1', [PAT_ID]);
  res.json({ count: r ? Number(r.n) : 0 });
}));
app.post('/api/palmadita', wrap(async (req,res) => {
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const now = Date.now();
  if (ip && (now - (_patLastIp.get(ip) || 0)) < 3000){   // 1 cada 3s por IP
    const r = await q1('SELECT n FROM counters WHERE name=$1', [PAT_ID]);
    return res.json({ count: r ? Number(r.n) : 0 });
  }
  if (ip) _patLastIp.set(ip, now);
  const r = await q1(`INSERT INTO counters (name, n, updated_at) VALUES ($1, 1, now())
                      ON CONFLICT (name) DO UPDATE SET n = counters.n + 1, updated_at = now() RETURNING n`, [PAT_ID]);
  res.json({ count: r ? Number(r.n) : 1 });
}));

// Cuentas smurf del jugador (asociadas a su cuenta). Aparecen en el ranking con su nick + etiqueta.
app.get('/api/me/smurfs', auth, wrap(async (req,res) =>
  res.json(await q('SELECT id, riotid FROM smurfs WHERE user_id=$1 ORDER BY id', [req.user.id]))));
app.post('/api/me/smurfs', auth, wrap(async (req,res) => {
  const riotid = ((req.body && req.body.riotid) || '').trim();
  if (!RID_RE.test(riotid)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
  if (ridNorm(riotid) === ridNorm(req.user.riotid)) return res.status(400).json({ error:'Esa ya es tu cuenta principal' });
  if (await ridTaken(riotid)) return res.status(400).json({ error:'Esa cuenta ya está registrada' });
  if (!req.user.is_admin && await ridReserved(riotid, req.user.riotid)) return res.status(409).json({ error:'Esa cuenta está en el roster de un equipo o es de otro jugador. Pídele a un admin que la asigne.' });
  const c = await q1('SELECT COUNT(*)::int c FROM smurfs WHERE user_id=$1', [req.user.id]);
  if (c.c >= 8) return res.status(400).json({ error:'Máximo 8 cuentas smurf' });
  await q('INSERT INTO smurfs (user_id,riotid) VALUES ($1,$2)', [req.user.id, riotid]);
  // Mueve el equipo sembrado de la smurf a la cuenta canónica (la main) y limpia el de la smurf.
  await q('INSERT INTO team_members (riotid, team) SELECT $1, team FROM team_members WHERE lower(riotid)=lower($2) ON CONFLICT (riotid, team) DO NOTHING', [req.user.riotid, riotid]);
  await q('DELETE FROM team_members WHERE lower(riotid)=lower($1)', [riotid]);
  invalidateAvatars();   // para que la nueva smurf salga etiquetada en el ranking sin esperar la caché
  loadSmurfSet().catch(() => {}); res.json({ ok:true });
}));
app.post('/api/me/smurfs/remove', auth, wrap(async (req,res) => {
  await q('DELETE FROM smurfs WHERE id=$1 AND user_id=$2', [Number(req.body && req.body.id), req.user.id]);
  invalidateAvatars();
  loadSmurfSet().catch(() => {}); res.json({ ok:true });
}));

// Ficha de un jugador (para el despliegue del ranking). Todo sale de la DB, sin Riot API.
const ksOf  = p => (p && p.perks && p.perks.styles && p.perks.styles[0] && p.perks.styles[0].selections && p.perks.styles[0].selections[0] && p.perks.styles[0].selections[0].perk) || null;
const secOf = p => (p && p.perks && p.perks.styles && p.perks.styles[1] && p.perks.styles[1].style) || null;
// Derrota SIN pérdida de LP: partida terminada por comportamiento disruptivo de un compañero
// ("IGNB surrender"). El equipo que rinde no pierde LP, salvo el causante.
// Derrota sin LP SEGURA: Riot terminó la partida por conducta disruptiva de un compañero. (Con un compañero AFK
// Riot a veces mitiga y a veces no — no se puede saber por la API —, así que eso solo se marca como "compañero AFK".)
// Remake provocado por la propia cuenta (quedó AFK): Riot le resta LP y es una derrota; para el resto es un remake sin efecto.
const isAfkLoss = (p, dur) => !p.win && !!p.wasAfk && (dur > 0 && dur < 300 || !!p.gameEndedInEarlySurrender);
// Quien quedó AFK, causó el término de la partida o iba de premade con el causante no tiene protección de LP: su derrota cuenta.
const atFault = p => !!(p.wasAfk || p.causedGameEndFromIGNBSurrender || p.wasPremadeWithIGNBGameEndCauser);
const noLpLoss = p => !p.win && !!p.teamIGNBSurrendered && !atFault(p);
function buildHistoryRow(m, puuid){
  if (!m || !m.info) return null;
  const P = m.info.participants || [];
  const me = P.find(p => p.puuid === puuid); if (!me) return null;
  const teamKills = P.filter(p => p.teamId === me.teamId).reduce((s,p)=>s+(p.kills||0),0);
  const opp = P.find(p => p.teamId !== me.teamId && (p.teamPosition||'') === (me.teamPosition||'') && me.teamPosition);
  const cs = (me.totalMinionsKilled||0) + (me.neutralMinionsKilled||0);
  const dur = m.info.gameDuration || 0;
  return {
    matchId: m.metadata && m.metadata.matchId, queueId: m.info.queueId,
    afk: !me.win && !!me.wasAfk,
    remake: !isAfkLoss(me, m.info.gameDuration || 0) && (!!me.gameEndedInEarlySurrender || ((m.info.gameDuration || 0) > 0 && (m.info.gameDuration || 0) < 300)),   // remake: no cuenta ni resta LP
    win: !!me.win, noLp: noLpLoss(me), afkMate: !me.win && !me.wasAfk && P.some(x => x.teamId === me.teamId && x.puuid !== me.puuid && x.wasAfk), voided: !!me.gameEndedInIGNBSurrender && !me.win && !atFault(me), champion: me.championName, position: me.teamPosition || '',
    k: me.kills||0, d: me.deaths||0, a: me.assists||0,
    kda: ((me.kills||0)+(me.assists||0)) / Math.max(1, me.deaths||0),
    kp: teamKills ? Math.round(((me.kills||0)+(me.assists||0))/teamKills*100) : 0,
    cs, csMin: dur ? +(cs/(dur/60)).toFixed(1) : 0,
    spells: [me.summoner1Id, me.summoner2Id], keystone: ksOf(me), secStyle: secOf(me),
    items: [me.item0,me.item1,me.item2,me.item3,me.item4,me.item5].map(x=>x||0), trinket: me.item6||0,
    duration: dur, end: m.info.gameEndTimestamp || 0,
    oppChampion: opp ? opp.championName : null, oppSpells: opp ? [opp.summoner1Id, opp.summoner2Id] : null,
    oppKeystone: opp ? ksOf(opp) : null, oppSecStyle: opp ? secOf(opp) : null,
    doubleK: me.doubleKills||0, tripleK: me.tripleKills||0, quadraK: me.quadraKills||0, pentaK: me.pentaKills||0,
  };
}
app.get('/api/player/:riotid', wrap(async (req,res) => {
  const riotid = (req.params.riotid || '').trim();   // Express ya decodifica el parámetro
  if (!riotid) return res.status(400).json({ error:'Falta riotid' });
  if (isSmurf(riotid) && !(await reqOrg(req))) return res.status(404).json({ error:'Jugador no encontrado' });
  const admin = await reqIsAdmin(req);
  res.set('Cache-Control', admin ? 'private, no-store' : 'public, max-age=300');   // ficha: Cloudflare la sirve del borde ~90s (la de admin trae el nombre real: no se cachea)

  // Perfil desde la caché del ranking (players.json) + usuario registrado
  const lp = liveData && Array.isArray(liveData.players) ? liveData.players.find(p => p.rid === riotid) : null;
  const rankPos = lp && liveData ? liveData.players.indexOf(lp) + 1 : null;
  // Normaliza el Riot ID (colapsa espacios pegados al '#') para tolerar cuentas con nombres
  // que traen un espacio raro (ej. "SHR UZI #LAS1" vs "SHR UZI#LAS1" como se registró).
  const NORMR = "replace(replace(lower(riotid),' #','#'),'# ','#')";
  const nr = riotid.toLowerCase().replace(/\s*#\s*/, '#');
  let u = await q1(`SELECT * FROM users WHERE ${NORMR}=$1`, [nr]);
  let accLabel = u ? 'Main' : null;
  if (!u){ // ¿es una cuenta smurf? -> resuelve el dueño (para nick/blueshells)
    const s = await q1(`SELECT user_id FROM smurfs WHERE ${NORMR}=$1`, [nr]);
    if (s){ u = await q1('SELECT * FROM users WHERE id=$1', [s.user_id]); accLabel = 'Smurf'; }
  }

  // puuid: del ranking o de los datos crudos guardados
  let puuid = lp && lp.puuid;
  if (!puuid){ const r = await q1('SELECT puuid FROM match_participants WHERE lower(riotid)=lower($1) AND puuid<>\'\' ORDER BY game_end DESC LIMIT 1', [riotid]); puuid = r && r.puuid; }

  // Historial detallado (últimas 15) desde las partidas completas guardadas
  let history = [];
  if (puuid){
    const parts = await q('SELECT match_id FROM match_participants WHERE puuid=$1 ORDER BY game_end DESC NULLS LAST LIMIT 15', [puuid]);
    const ids = parts.map(p => p.match_id);
    if (ids.length){
      const byId = await matchBlobs(ids);   // blobs inmutables: caché en memoria (no re-baja de Supabase)
      history = ids.map(id => buildHistoryRow(byId[id], puuid)).filter(Boolean);
    }
    // ±LP y aegis por partida (desde lpGames del caché local del runner), casando por 'end'.
    try {
      const s = await playerMatchCache(puuid);
      if (s && Array.isArray(s.lpGames)){
        const byEnd = {}; s.lpGames.forEach(g => { if (g.end) byEnd[g.end] = g; });
        const wd = s.lpGames.filter(g => g.delta > 0).slice(0, 15).map(g => g.delta).sort((a,b)=>a-b);
        const med = wd.length ? wd[Math.floor(wd.length/2)] : 0;
        // Guarda de signo: una victoria SIEMPRE da +LP y una derrota −LP. Si el delta casado por
        // 'end' contradice el resultado (por un desfase del runner al juntarse 2 partidas o un
        // remake), no lo mostramos en vez de mostrar un ±LP incoherente (victoria −23, derrota +17).
        history.forEach(h => {
          const g = byEnd[h.end];
          if (g && g.refunded && !h.win){ h.refunded = g.refunded; h.noLp = true; h.lp = 0; return; }   // LP devuelto por Riot
          if (h.noLp || h.remake){ h.lp = 0; return; }   // derrota sin LP o remake: 0 exacto, lo dice Riot
          if (g && ((h.win && g.delta >= 0) || (!h.win && g.delta <= 0))){
            h.lp = g.delta; if (g.floor) h.floor = true; h.aegis = g.delta > 0 && med > 0 && g.delta >= 1.8*med;
          }
        });
      }
    } catch {}
  }

  // Stats agregadas sobre TODO el historial guardado
  let stats = null;
  if (puuid){
    const s = await q1(`SELECT count(*)::int n, coalesce(sum(kills),0)::int k, coalesce(sum(deaths),0)::int d,
      coalesce(sum(assists),0)::int a, coalesce(sum(cs),0)::bigint cs, coalesce(sum(duration),0)::bigint dur,
      coalesce(sum(damage),0)::bigint dmg, coalesce(avg(vision),0)::float vis, coalesce(sum(penta),0)::int penta,
      count(*) FILTER (WHERE first_blood)::int fb, coalesce(max(kills),0)::int rec,
      coalesce(avg(duration),0)::float avgdur, coalesce(max(duration),0)::int maxdur,
      count(*) FILTER (WHERE win)::int wins FROM mp_stats WHERE puuid=$1`, [puuid]);
    if (s && s.n){
      const durMin = Number(s.dur)/60 || 1;
      stats = { registradas:s.n, k:s.k, d:s.d, a:s.a, kda:+(((s.k+s.a)/Math.max(1,s.d)).toFixed(2)),
        csMin:+(Number(s.cs)/durMin).toFixed(1), dmgMin:Math.round(Number(s.dmg)/durMin), vision:+s.vis.toFixed(1),
        penta:s.penta, firstBloods:s.fb, recordKills:s.rec, avgDurMin:Math.round(s.avgdur/60), maxDurMin:Math.round(s.maxdur/60),
        wins:s.wins, losses:s.n - s.wins };
    }
  }

  // Duelos: V/D del jugador contra OTROS participantes del torneo (en el equipo contrario).
  let duels = null;
  if (puuid){
    const dr = await q(`SELECT mp1.win, count(*)::int n
      FROM mp_stats mp1
      JOIN mp_stats mp2 ON mp2.match_id = mp1.match_id AND mp2.is_tournament = true
        AND mp2.puuid <> mp1.puuid AND mp2.team_id <> mp1.team_id AND coalesce(mp2.puuid,'') <> ''
      WHERE mp1.puuid = $1 AND mp1.is_tournament = true AND coalesce(mp1.duration,0) >= 300
      GROUP BY mp1.win`, [puuid]);
    let w = 0, l = 0; dr.forEach(r => { if (r.win) w = r.n; else l = r.n; });
    if (w + l > 0) duels = { w, l };
  }

  // Blue Shells (si es un usuario registrado)
  let blueshells = null;
  if (u){
    const inv = await q1('SELECT count(*)::int c FROM shells WHERE owner_id=$1', [u.id]);
    const con = await q1('SELECT count(*)::int c FROM shell_log WHERE user_id=$1', [u.id]);
    const rob = await q1("SELECT count(*)::int c FROM shell_log WHERE user_id=$1 AND motivo ILIKE 'Robada%'", [u.id]);
    const lan = await q1("SELECT count(*)::int c FROM events WHERE user_id=$1 AND kind='sent'", [u.id]);
    const rec = await q1("SELECT count(*)::int c FROM events WHERE user_id=$1 AND kind='received'", [u.id]);
    const listCon = await q('SELECT motivo, created_at FROM shell_log WHERE user_id=$1 ORDER BY id DESC LIMIT 40', [u.id]);
    const listLan = await q("SELECT castigo, other, estado, created_at FROM events WHERE user_id=$1 AND kind='sent' ORDER BY id DESC LIMIT 40", [u.id]);
    const listRec = await q(`SELECT castigo, other AS "from", estado, extra, bounce, created_at FROM events WHERE user_id=$1 AND kind='received' ORDER BY id DESC LIMIT 40`, [u.id]);
    blueshells = { inventory:inv.c, max:MAX_SHELLS, conseguidas:con.c, robadas:rob.c, lanzadas:lan.c, recibidas:rec.c, castigos:rec.c,
      listConseguidas:listCon, listLanzadas:listLan, listRecibidas:listRec };
  }

  const profile = {
    riotid, nickname: (u && u.nickname) || (lp && lp.nm) || riotid.split('#')[0],
    realname: admin && u ? u.realname : undefined, avatar: u && u.avatar, pos1: u && u.pos1, pos2: u && u.pos2,
    champs: u ? [u.champ1,u.champ2,u.champ3].filter(Boolean) : [], flashSlot: u && u.flash_slot,
    isRegistered: !!u, isAdmin: !!(u && u.is_admin), label: accLabel,
    tier: lp && lp.tier, div: lp && lp.div, lp: lp && lp.lp, rankPos,
    w: lp ? lp.w : (stats?stats.wins:0), l: lp ? lp.l : (stats?stats.losses:0),
    form: (lp && lp.form) || [], formLp: (lp && lp.formLp) || null, up: lp && lp.up, down: lp && lp.down, aegis: lp && lp.aegis,
  };
  if (!(await reqOrg(req))){ if (profile.label && /smurf/i.test(profile.label)) profile.label = null; profile.champs = []; profile.flashSlot = null;
    return res.json({ profile, history: [], stats: null, duels: null, blueshells: null, orgOnly: true, ddragonVersion: liveData && liveData.ddragonVersion }); }
  res.set('Cache-Control', 'private, no-store');
  res.json({ profile, history, stats, duels, blueshells, ddragonVersion: liveData && liveData.ddragonVersion });
}));

// Scoreboard completo de una partida guardada (para el desglose "tipo live games").
app.get('/api/match/:matchId', orgOnly, wrap(async (req,res) => {
  const id = (req.params.matchId || '').trim();
  const blob = (await matchBlobs([id]))[id];   // caché en memoria (partida inmutable)
  if (!blob || !blob.info) return res.status(404).json({ error:'Partida no guardada' });
  res.set('Cache-Control', 'public, max-age=120');   // el JSON es inmutable pero las asignaciones no
  const info = blob.info;
  const trackedRids = new Set(((liveData && liveData.players) || []).map(p => (p.rid||'').toLowerCase()));
  const parts = (info.participants || []).map(p => {
    const gn = p.riotIdGameName || p.summonerName || '', tg = p.riotIdTagline || '';
    const rid = gn ? (tg ? `${gn}#${tg}` : gn) : '';
    return {
      name: gn, tag: tg, puuid: p.puuid || '', champion: p.championName, teamId: p.teamId, win: !!p.win, position: p.teamPosition || '',
      spells: [p.summoner1Id, p.summoner2Id], keystone: ksOf(p), secStyle: secOf(p),
      k: p.kills||0, d: p.deaths||0, a: p.assists||0, cs: (p.totalMinionsKilled||0)+(p.neutralMinionsKilled||0),
      items: [p.item0,p.item1,p.item2,p.item3,p.item4,p.item5].map(x=>x||0), trinket: p.item6||0,
      tracked: rid ? trackedRids.has(rid.toLowerCase()) : false,
    };
  });
  // Asignaciones manuales de esta partida (account sharing): puuid -> nick del jugador asignado.
  const assigned = {};
  try {
    const rows = await q('SELECT puuid, user_id FROM game_assignments WHERE match_id=$1', [id]);
    if (rows.length){ const us = await q('SELECT id, nickname FROM users WHERE id = ANY($1)', [rows.map(r=>r.user_id)]);
      const nick = {}; us.forEach(u => nick[u.id] = u.nickname);
      rows.forEach(r => { assigned[r.puuid] = nick[r.user_id] || null; }); }
  } catch {}
  res.json({ duration: info.gameDuration||0, queueId: info.queueId, assigned,
    blue: parts.filter(p=>p.teamId===100), red: parts.filter(p=>p.teamId===200) });
}));

// El admin asigna una partida a un jugador (account sharing): en esta partida, la cuenta (puuid o
// riotid) la jugaba `userId`. userId vacío = quita la asignación. Afecta stats/dúos/encuentros.
app.post('/api/admin/game-assign', auth, requireAdmin, wrap(async (req,res) => {
  const matchId = ((req.body && req.body.matchId) || '').trim();
  let puuid = ((req.body && req.body.puuid) || '').trim();
  const riotid = ((req.body && req.body.riotid) || '').trim();
  const userId = (req.body && req.body.userId) ? Number(req.body.userId) : 0;
  if (!matchId) return res.status(400).json({ error:'Falta matchId' });
  if (!puuid && riotid){ const r = await q1("SELECT puuid FROM match_participants WHERE match_id=$1 AND lower(riotid)=lower($2) AND coalesce(puuid,'')<>'' LIMIT 1", [matchId, riotid]); puuid = r && r.puuid; }
  if (!puuid) return res.status(400).json({ error:'No pude identificar la cuenta en esa partida' });
  if (!userId){ await q('DELETE FROM game_assignments WHERE match_id=$1 AND puuid=$2', [matchId, puuid]); }
  else {
    const u = await q1('SELECT id, nickname FROM users WHERE id=$1', [userId]); if (!u) return res.status(400).json({ error:'Jugador inválido' });
    await q(`INSERT INTO game_assignments (match_id, puuid, user_id, updated_at) VALUES ($1,$2,$3,now())
             ON CONFLICT (match_id, puuid) DO UPDATE SET user_id=EXCLUDED.user_id, updated_at=now()`, [matchId, puuid, userId]);
  }
  STATS_CACHE.at = 0; ENC_CACHE.at = 0;   // que el cambio se vea sin esperar el cache
  res.json({ ok:true });
}));

// ---- Ficha COMPLETA: evolución de elo + Premios (ranking entre jugadores) + récords ----
const TIERV = { IRON:0,BRONZE:1,SILVER:2,GOLD:3,PLATINUM:4,EMERALD:5,DIAMOND:6,MASTER:7,GRANDMASTER:7,CHALLENGER:7 };
const DIVV  = { I:3, II:2, III:1, IV:0, '':0 };
function absLPof(tier, div, lp){
  if (!tier || tier==='UNRANKED') return null;
  if (tier==='MASTER'||tier==='GRANDMASTER'||tier==='CHALLENGER') return 2800 + (lp||0);
  return (TIERV[tier]||0)*400 + (DIVV[div]||0)*100 + (lp||0);
}
// Premios: cada uno mide algo por jugador y se rankea. get(p) null = "sin registro".
const AWARDS = [
  { key:'grindeador',  title:'El Grindeador',            prize:'2.500 €', unit:'',                   get:p=>p.games },
  { key:'onetrick',    title:'One Trick King',           prize:'2.500 €', unit:'',                   get:p=>p.oneTrick||null },
  { key:'main',        title:'Main Character',           prize:'2.500 €', unit:'%',  min:20,         get:p=>p.games>=20?+p.winrate.toFixed(1):null },
  { key:'sinfrenos',   title:'Sin Frenos',               prize:'1.500 €', unit:'',                   get:p=>p.maxDeaths||null },
  { key:'penta',       title:'Pentakill Hunter',         prize:'1.500 €', unit:'',                   get:p=>p.pentas||null },
  { key:'caos',        title:'Agente del Caos',          prize:'1.500 €', unit:' derrotas seguidas', get:p=>p.lossStreak||null },
  { key:'pool',        title:'Maestro del Champion Pool', prize:'1.000 €', unit:'',                   get:p=>p.distinctChamps||null },
  { key:'consistency', title:'Consistency King',         prize:'1.000 €', unit:'',                   get:p=>p.winStreak||null },
  { key:'kda',         title:'KDA Player',               prize:'1.000 €', unit:'',                   get:p=>p.games?+p.bestKda.toFixed(2):null },
  { key:'criminal',    title:'Criminal de Guerra',       prize:'1.000 €', unit:'',                   get:p=>p.maxKills||null },
];
// Récords por partida (mejor marca de una sola partida).
const RECORDS = [
  { key:'kills',   title:'Más kills',             unit:'',    get:p=>p.maxKills },
  { key:'assists', title:'Más asistencias',       unit:'',    get:p=>p.maxAssists },
  { key:'damage',  title:'Más daño a campeones',  unit:'',    get:p=>p.maxDamage,  fmt:v=>v.toLocaleString('es-CL') },
  { key:'vision',  title:'Más visión',            unit:'',    get:p=>p.maxVision },
  { key:'longest', title:'Victoria más larga',    unit:'',    get:p=>p.longestWin, fmt:v=>Math.floor(v/60)+':'+String(Math.floor(v%60)).padStart(2,'0') },
  { key:'kda',     title:'Mejor KDA',             unit:'',    get:p=>+p.bestKda.toFixed(2) },
  { key:'gold',    title:'Más oro',               unit:'',    get:p=>p.maxGold,    fmt:v=>v.toLocaleString('es-CL') },
  { key:'csmin',   title:'Mejor CS/min',          unit:'',    get:p=>+p.bestCsMin.toFixed(1) },
];
// Agregados por jugador del torneo (cache 60s: es global, igual para todos).
let LB_CACHE = { at:0, players:[] };
async function leaderboardPlayers(){
  if (Date.now() - LB_CACHE.at < 300000) return LB_CACHE.players;
  const rows = await q(`SELECT puuid, riotid, name, champion, win, kills, deaths, assists, cs, gold, damage, vision, penta, duration, game_end
    FROM mp_stats WHERE is_tournament=true`);
  const byP = {};
  for (const r of rows){
    const p = byP[r.puuid] || (byP[r.puuid] = { puuid:r.puuid, riotid:r.riotid, name:(r.name || (r.riotid||'').split('#')[0] || '—'),
      games:0, wins:0, maxKills:0, maxDeaths:0, maxAssists:0, maxDamage:0, maxVision:0, maxGold:0, pentas:0,
      bestKda:0, bestCsMin:0, longestWin:0, champs:{}, seq:[] });
    p.games++; if (r.win) p.wins++;
    p.maxKills=Math.max(p.maxKills,r.kills||0); p.maxDeaths=Math.max(p.maxDeaths,r.deaths||0); p.maxAssists=Math.max(p.maxAssists,r.assists||0);
    p.maxDamage=Math.max(p.maxDamage,r.damage||0); p.maxVision=Math.max(p.maxVision,r.vision||0); p.maxGold=Math.max(p.maxGold,r.gold||0);
    p.pentas+=r.penta||0;
    const kda=((r.kills||0)+(r.assists||0))/Math.max(1,r.deaths||0); if (kda>p.bestKda) p.bestKda=kda;
    if (r.duration>0){ const cm=(r.cs||0)/(r.duration/60); if (cm>p.bestCsMin) p.bestCsMin=cm; }
    if (r.win) p.longestWin=Math.max(p.longestWin,r.duration||0);
    p.champs[r.champion]=(p.champs[r.champion]||0)+1;
    p.seq.push({ end:r.game_end||0, win:!!r.win });
  }
  const players = Object.values(byP).map(p => {
    const cc=Object.values(p.champs); p.distinctChamps=Object.keys(p.champs).length; p.oneTrick=cc.length?Math.max(...cc):0;
    p.winrate=p.games?p.wins/p.games*100:0;
    p.seq.sort((a,b)=>a.end-b.end);
    let ws=0,ls=0,mw=0,ml=0; for (const g of p.seq){ if (g.win){ ws++; ls=0; mw=Math.max(mw,ws);} else { ls++; ws=0; ml=Math.max(ml,ls);} }
    p.winStreak=mw; p.lossStreak=ml; delete p.seq; delete p.champs; return p;
  });
  LB_CACHE = { at:Date.now(), players };
  return players;
}
// Rankea a los jugadores por una métrica y devuelve el puesto/líder del jugador puuid.
function rankBy(players, getFn, puuid){
  const scored = players.map(p => ({ p, v:getFn(p) })).filter(x => x.v != null && x.v > 0).sort((a,b) => b.v - a.v);
  const total = scored.length;
  const leader = scored[0] ? { name:scored[0].p.name, value:scored[0].v } : null;
  const idx = scored.findIndex(x => x.p.puuid === puuid);
  const mine = idx >= 0 ? scored[idx].v : null;
  return { value:mine, rank: idx>=0 ? idx+1 : null, total, leader };
}
// Cuentas a EXCLUIR de las stats por jugador: de cada jugador REGISTRADO con varias
// cuentas (main + smurfs), se cuenta solo la MÁS ALTA; las demás se excluyen. Las cuentas
// inscritas SIN dueño registrado no se excluyen (cuentan como su propia "cuenta más alta").
async function excludedSmurfRids(){
  const absByRid = {};
  (liveSnapshot().players || []).forEach(p => { absByRid[(p.rid || '').toLowerCase()] = absLPof(p.tier, p.div, p.lp) || 0; });
  const owner = {};
  try {
    for (const u of await q("SELECT id, lower(riotid) rid FROM users WHERE coalesce(riotid,'')<>''"))
      (owner['u' + u.id] = owner['u' + u.id] || []).push(u.rid);
    for (const s of await q("SELECT user_id, lower(riotid) rid FROM smurfs WHERE coalesce(riotid,'')<>''"))
      (owner['u' + s.user_id] = owner['u' + s.user_id] || []).push(s.rid);
  } catch {}
  const exclude = new Set();
  for (const o in owner){
    const rids = [...new Set(owner[o])];
    if (rids.length < 2) continue;
    rids.sort((a, b) => (absByRid[b] || 0) - (absByRid[a] || 0));   // más alta primero
    rids.slice(1).forEach(r => exclude.add(r));                      // todas menos la más alta
  }
  return exclude;
}

app.get('/api/ficha/:riotid', wrap(async (req,res) => {
  const riotid = (req.params.riotid || '').trim();
  if (isSmurf(riotid) && !(await reqOrg(req))) return res.status(404).json({ error:'Jugador no encontrado' });
  const admin = await reqIsAdmin(req);
  res.set('Cache-Control', admin ? 'private, no-store' : 'public, max-age=300');   // ficha completa: Cloudflare la sirve del borde ~90s
  const lp = liveData && Array.isArray(liveData.players) ? liveData.players.find(p => p.rid === riotid) : null;
  const rankPos = lp && liveData ? liveData.players.indexOf(lp) + 1 : null;
  const u = await q1('SELECT nickname, realname, avatar, pos1 FROM users WHERE riotid=$1', [riotid]);
  let puuid = lp && lp.puuid;
  if (!puuid){ const r = await q1('SELECT puuid FROM match_participants WHERE lower(riotid)=lower($1) AND puuid<>\'\' ORDER BY game_end DESC LIMIT 1', [riotid]); puuid = r && r.puuid; }

  // Evolución de elo: reconstruida de los ±LP absolutos guardados
  let eloSeries = [];
  const curAbs = lp ? absLPof(lp.tier, lp.div, lp.lp) : null;
  if (puuid && curAbs != null){
    try {
      const s = await playerMatchCache(puuid);
      if (s && Array.isArray(s.lpGames)){
        // lpGames viene en orden ASCENDENTE (más viejo primero). Para reconstruir el elo hacia
        // atrás desde el LP actual hay que recorrerlo del más NUEVO al más viejo; si no, los
        // tiempos quedan desordenados y la línea zigzaguea/se cruza. Cada punto = LP tras ese game.
        const lg = s.lpGames.filter(g => g.end).sort((a,b) => (b.end||0) - (a.end||0));
        let abs = curAbs; const pts = [{ t:Date.now(), lp:abs }];
        for (const g of lg){ pts.push({ t:g.end, lp:abs }); abs -= (g.delta||0); }
        eloSeries = pts.sort((a,b) => a.t - b.t);
      }
    } catch {}
  }

  // Premios + récords (ranking entre todos los jugadores del torneo)
  const players = await leaderboardPlayers();
  const premios = AWARDS.map(a => { const r = rankBy(players, a.get, puuid); return { key:a.key, title:a.title, prize:a.prize, unit:a.unit, ...r }; });
  const records = RECORDS.map(a => {
    const r = rankBy(players, a.get, puuid);
    const f = a.fmt || (v=>v);
    return { key:a.key, title:a.title, value:r.value!=null?f(r.value):null, rank:r.rank, total:r.total };
  });

  // Estadísticas agregadas del jugador — TODO desde match_participants (datos ya extraídos
  // de las partidas), sin gastar ni una llamada a la Riot API.
  let stats = null;
  if (puuid){
    const NS = "upper(coalesce(position,'')) NOT IN ('UTILITY','SUPPORT')";
    const a = await q1(`
      SELECT count(*) games, count(*) FILTER (WHERE win) wins,
             avg(kills) kk, avg(deaths) dd, avg(assists) aa,
             sum(kills) k, sum(deaths) d, sum(assists) asi,
             sum(coalesce(damage,0)) dmg_sum, sum(coalesce(gold,0)) gold_sum, sum(coalesce(vision,0)) vis_sum,
             sum(coalesce(duration,0)) dur_all, avg(cs) cs_all,
             sum(coalesce(penta,0)) pentas, count(*) FILTER (WHERE first_blood) fb,
             sum(cs) FILTER (WHERE ${NS}) cs_ns, sum(duration) FILTER (WHERE ${NS}) dur_ns,
             max(kills) maxk, max(cs) maxcs, max(damage) maxdmg
      FROM mp_stats WHERE puuid=$1`, [puuid]);
    const champs = await q(`
      SELECT champion, count(*) games, count(*) FILTER (WHERE win) wins,
             avg(kills) k, avg(deaths) d, avg(assists) a
      FROM mp_stats WHERE puuid=$1 AND coalesce(champion,'')<>''
      GROUP BY champion ORDER BY games DESC, wins DESC LIMIT 8`, [puuid]);
    const roles = await q(`
      SELECT coalesce(nullif(position,''),'—') pos, count(*) games, count(*) FILTER (WHERE win) wins
      FROM mp_stats WHERE puuid=$1 GROUP BY 1 ORDER BY games DESC`, [puuid]);
    if (a && +a.games > 0){
      const g = +a.games, durAll = +a.dur_all || 0, perMin = s => durAll > 0 ? s / (durAll / 60) : 0;
      stats = {
        games: g, wins: +a.wins, winrate: Math.round(+a.wins / g * 100),
        kills: +a.kk || 0, deaths: +a.dd || 0, assists: +a.aa || 0,
        kda: (+a.k + +a.asi) / Math.max(1, +a.d),
        csmin: +a.dur_ns > 0 ? +a.cs_ns / (+a.dur_ns / 60) : 0, avgCs: +a.cs_all || 0,
        damage: perMin(+a.dmg_sum), gold: perMin(+a.gold_sum), vision: perMin(+a.vis_sum),
        pentas: +a.pentas || 0, firstBloods: +a.fb || 0,
        maxKills: +a.maxk || 0, maxCs: +a.maxcs || 0, maxDamage: +a.maxdmg || 0,
        champions: champs.map(c => ({ champion: c.champion, games: +c.games, wins: +c.wins,
          winrate: Math.round(+c.wins / +c.games * 100), kda: (+c.k + +c.a) / Math.max(1, +c.d) })),
        roles: roles.map(r => ({ pos: r.pos, games: +r.games, wins: +r.wins, winrate: Math.round(+r.wins / +r.games * 100) })),
      };
    }
  }

  // Puesto en CADA estadística respecto a TODOS los jugadores del torneo (por puuid).
  if (stats && puuid){
    const NS = "upper(coalesce(position,'')) NOT IN ('UTILITY','SUPPORT')";
    const exclude = await excludedSmurfRids();   // rankea por jugador (cuenta más alta), no por cuenta
    const all = await q(`
      SELECT puuid, lower((array_agg(riotid ORDER BY game_end DESC NULLS LAST))[1]) rid,
             sum(kills) k, sum(deaths) d, sum(assists) asi, count(*) games,
             avg(kills) kk, avg(deaths) dd, avg(assists) aa,
             sum(coalesce(damage,0)) dmg_sum, sum(coalesce(gold,0)) gold_sum, sum(coalesce(vision,0)) vis_sum, sum(coalesce(duration,0)) dur_all,
             sum(coalesce(penta,0)) pentas, count(*) FILTER (WHERE first_blood) fb,
             sum(cs) FILTER (WHERE ${NS}) cs_ns, sum(duration) FILTER (WHERE ${NS}) dur_ns,
             max(kills) maxk, max(cs) maxcs, max(damage) maxdmg
      FROM mp_stats WHERE is_tournament=true AND coalesce(puuid,'')<>'' GROUP BY puuid`);
    // Si abres una cuenta ALTA → te rankea solo entre las cuentas altas (una por jugador).
    // Si abres una cuenta BAJA (smurf excluida) → te rankea entre el TOTAL de cuentas.
    const meExcluded = exclude.has(riotid.toLowerCase());
    const rows2 = all
      .filter(r => meExcluded || !exclude.has(r.rid))
      .map(r => { const dur = +r.dur_all || 0, pm = s => dur > 0 ? s / (dur / 60) : 0; return { puuid: r.puuid,
      kda: (+r.k + +r.asi) / Math.max(1, +r.d), kills: +r.kk || 0, deaths: +r.dd || 0, assists: +r.aa || 0,
      csmin: +r.dur_ns > 0 ? +r.cs_ns / (+r.dur_ns / 60) : null,
      damage: pm(+r.dmg_sum), gold: pm(+r.gold_sum), vision: pm(+r.vis_sum), pentas: +r.pentas || 0, firstBloods: +r.fb || 0,
      maxKills: +r.maxk || 0, maxCs: +r.maxcs || 0, maxDamage: +r.maxdmg || 0 }; });
    const rankOf = key => {
      const vals = rows2.filter(x => x[key] != null).sort((a, b) => b[key] - a[key]);
      const idx = vals.findIndex(x => x.puuid === puuid);
      return idx >= 0 ? { rank: idx + 1, total: vals.length } : null;
    };
    stats.ranks = {};
    ['kda','kills','deaths','assists','csmin','damage','gold','vision','pentas','firstBloods','maxKills','maxCs','maxDamage']
      .forEach(k => { stats.ranks[k] = rankOf(k); });
  }

  const w = lp ? lp.w : 0, l = lp ? lp.l : 0, tot = w+l;
  // peak elo de la cuenta (el máximo LP absoluto que registró el ranking)
  let peak = null; try { const pr = await q1("SELECT peak_abs FROM peak_lp WHERE lower(regexp_replace(rid, '[[:space:]]', '', 'g')) = $1", [riotid.toLowerCase().replace(/\s+/g, '')]); if (pr) peak = +pr.peak_abs; } catch {}
  res.json({
    profile: { riotid, peak, nickname:(u&&u.nickname)||(lp&&lp.nm)||riotid.split('#')[0], realname:admin&&u?u.realname:undefined, avatar:u&&u.avatar,
      tier:lp&&lp.tier, div:lp&&lp.div, lp:lp&&lp.lp, rankPos, role:(u&&u.pos1)||(lp&&lp.role),
      elo: lp && ['MASTER','GRANDMASTER','CHALLENGER'].includes(lp.tier) ? 'High Elo' : 'Low Elo',
      w, l, winrate: tot?Math.round(w/tot*100):0 },
    eloSeries, premios, records, stats: (await reqOrg(req)) ? stats : null, orgOnly: !(await reqOrg(req)),
  });
}));

// El overlay (exe) reporta el rango/estado del jugador (obtenido GRATIS del cliente vía LCU)
// para que el runner de la nube NO tenga que gastar llamadas a la Riot API por ese jugador.
// Ranking del panel del overlay (Alt+X): como "1 cuenta" de la web, la MEJOR cuenta de cada jugador (main o smurf),
// con el nick del dueño. De las smurfs NO se manda el Riot ID (no se delata qué cuenta es de quién). Caché 60 s.
const OV_RANK = { at: 0, data: null };
app.get('/api/overlay/ranking', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  if (OV_RANK.data && Date.now() - OV_RANK.at < 60000) return res.json(OV_RANK.data);
  const nr = v => String(v || '').toLowerCase().replace(/\s+/g, ''), owner = {}, nick = {};
  for (const u of await q("SELECT id, nickname, riotid FROM users WHERE coalesce(riotid,'') <> ''")){ owner[nr(u.riotid)] = 'u' + u.id; nick['u' + u.id] = u.nickname; }
  for (const x of await q("SELECT user_id, riotid FROM smurfs")) owner[nr(x.riotid)] = 'u' + x.user_id;
  try { for (const l of await q('SELECT smurf_riotid, main_riotid FROM smurf_links')){ const o = owner[nr(l.main_riotid)] || 'r:' + nr(l.main_riotid); owner[nr(l.smurf_riotid)] = o; if (!nick[o]) nick[o] = String(l.main_riotid).split('#')[0]; } } catch {}
  const snap = liveSnapshot(), best = new Map();
  for (const p of (snap.players || [])){ const o = owner[nr(p.rid)] || 'r:' + nr(p.rid), b = best.get(o);
    if (!b || (absLPof(p.tier, p.div, p.lp) || 0) > (absLPof(b.tier, b.div, b.lp) || 0)) best.set(o, { ...p, _o: o }); }
  const players = [...best.values()].sort((a, b) => (absLPof(b.tier, b.div, b.lp) || 0) - (absLPof(a.tier, a.div, a.lp) || 0))
    .map(p => ({ nm: nick[p._o] || p.nm, rid: isSmurf(p.rid) ? null : p.rid, tier: p.tier, div: p.div, lp: p.lp, w: p.w, l: p.l, form: p.form || [] }));
  OV_RANK.data = { players, updatedAt: snap.updatedAt || null }; OV_RANK.at = Date.now();
  res.json(OV_RANK.data);
}));
// ---- Identificación del overlay ----
// El overlay se vincula a una cuenta de la web: muestra un código, el jugador lo confirma con su sesión en /vincular y
// el overlay recibe su propio token (header X-Overlay-Token). Desde ahí, los reportes y mensajes de ESA cuenta solo se
// aceptan de un overlay vinculado: ya no basta con saber su Riot ID. Quien no ha vinculado sigue como antes (versiones
// viejas); con OVERLAY_REQUIRE_LINK=1 se exige a todos.
const OV_REQUIRE = process.env.OVERLAY_REQUIRE_LINK === '1';
const ovHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const OV_CODES = new Map();   // código -> { secret (hash), rid, at, uid, nick }   (10 min, en memoria)
const OV_DEV = new Map();     // hash del token -> { at, dev }
const OV_LINKED = new Map();  // uid -> { at, on }
const ovDrop = uid => { uid = Number(uid); OV_LINKED.delete(uid); for (const [k, c] of OV_DEV) if (!c.dev || c.dev.uid === uid) OV_DEV.delete(k); };
async function ovDevice(req){
  const t = String(req.headers['x-overlay-token'] || ''); if (!/^ovt_[a-f0-9]{64}$/.test(t)) return null;
  const h = ovHash(t), c = OV_DEV.get(h); if (c && Date.now() - c.at < 60000) return c.dev;
  const r = await q1(`SELECT d.id, d.user_id AS uid, u.nickname AS nick FROM overlay_devices d JOIN users u ON u.id = d.user_id
                      WHERE d.token_hash=$1 AND d.tv = coalesce(u.token_version,0) AND u.org_ok IS NOT FALSE`, [h]);
  if (OV_DEV.size > 2000) OV_DEV.clear();
  OV_DEV.set(h, { at: Date.now(), dev: r || null });
  if (r) q("UPDATE overlay_devices SET last_seen=now() WHERE id=$1 AND last_seen < now() - interval '1 hour'", [r.id]).catch(() => {});
  return r || null;
}
// ¿La cuenta tiene algún overlay vinculado en uso? (sin señales por 30 días deja de exigirse, para no dejar a nadie fuera)
async function ovLinked(uid){
  const c = OV_LINKED.get(uid); if (c && Date.now() - c.at < 60000) return c.on;
  const on = !!(await q1(`SELECT 1 FROM overlay_devices d JOIN users u ON u.id = d.user_id
                          WHERE d.user_id=$1 AND d.tv = coalesce(u.token_version,0) AND d.last_seen > now() - interval '30 days' LIMIT 1`, [uid]));
  OV_LINKED.set(uid, { at: Date.now(), on }); return on;
}
// own=true: datos privados (mensajes), solo el overlay del dueño. own=false: reportes, sirve el overlay vinculado de
// cualquier jugador de la org (hay cuentas que juega otra persona), pero nunca uno anónimo.
async function ovAllowed(req, riotid, own){
  const uid = await ownerIdCached(String(riotid || '').trim()); if (!uid && !OV_REQUIRE) return true;
  const dev = await ovDevice(req);
  if (dev) return !own || dev.uid === uid;
  return !OV_REQUIRE && !(await ovLinked(uid));
}
const OV_DENY = { error: 'Esta cuenta tiene su overlay vinculado: vincula este overlay desde el panel (Alt+X)', needLink: true };
const ovCodeOf = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const ovCodeGet = v => { const k = ovCodeOf(v), c = OV_CODES.get(k); if (c && Date.now() - c.at > 600000){ OV_CODES.delete(k); return null; } return c || null; };
app.post('/api/overlay/link/start', wrap(async (req, res) => {
  if (tooMany(req, 'ovlink', 10, 10 * 60000)) return res.status(429).json({ error: 'Demasiados intentos: espera unos minutos' });
  for (const [k, c] of OV_CODES) if (Date.now() - c.at > 600000) OV_CODES.delete(k);
  if (OV_CODES.size > 500) return res.status(503).json({ error: 'Intenta en unos minutos' });
  const AB = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let code;
  do { code = Array.from({ length: 8 }, () => AB[crypto.randomInt(AB.length)]).join(''); } while (OV_CODES.has(code));
  const secret = crypto.randomBytes(24).toString('hex');
  OV_CODES.set(code, { secret: ovHash(secret), rid: cleanTxt(String((req.body || {}).riotid || '').slice(0, 40)), at: Date.now(), uid: null });
  res.json({ code, secret });
}));
app.post('/api/overlay/link/poll', wrap(async (req, res) => {
  const b = req.body || {}, c = ovCodeGet(b.code);
  if (!c || ovHash(b.secret || '') !== c.secret) return res.status(404).json({ error: 'El código venció' });
  if (!c.uid) return res.json({ status: 'pending' });
  OV_CODES.delete(ovCodeOf(b.code));
  const u = await q1('SELECT id, nickname, token_version FROM users WHERE id=$1', [c.uid]); if (!u) return res.status(404).json({ error: 'Cuenta no encontrada' });
  const token = 'ovt_' + crypto.randomBytes(32).toString('hex');
  await q('INSERT INTO overlay_devices (user_id, token_hash, tv) VALUES ($1,$2,$3)', [u.id, ovHash(token), u.token_version || 0]);
  await q('DELETE FROM overlay_devices WHERE user_id=$1 AND id NOT IN (SELECT id FROM overlay_devices WHERE user_id=$1 ORDER BY id DESC LIMIT 6)', [u.id]);
  ovDrop(u.id);
  res.json({ status: 'ok', token, nickname: u.nickname });
}));
app.get('/api/overlay/link/code', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (tooMany(req, 'ovcode', 30, 10 * 60000)) return res.status(429).json({ error: 'Demasiados intentos: espera unos minutos' });
  const c = ovCodeGet(req.query.code); if (!c || c.uid) return res.status(404).json({ error: 'Código vencido o inválido. Genera otro desde el overlay.' });
  res.json({ code: ovCodeOf(req.query.code), rid: c.rid });
}));
app.post('/api/overlay/link/confirm', auth, wrap(async (req, res) => {
  if (tooMany(req, 'ovcode', 30, 10 * 60000)) return res.status(429).json({ error: 'Demasiados intentos: espera unos minutos' });
  const c = ovCodeGet((req.body || {}).code); if (!c || c.uid) return res.status(404).json({ error: 'Código vencido o inválido. Genera otro desde el overlay.' });
  c.uid = req.user.id; res.json({ ok: true });
}));
app.get('/api/overlay/link/status', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store'); const d = await ovDevice(req);
  res.json(d ? { linked: true, nickname: d.nick } : { linked: false });
}));
app.post('/api/overlay/link/remove', wrap(async (req, res) => {   // desvincular desde el propio overlay
  const d = await ovDevice(req); if (d){ await q('DELETE FROM overlay_devices WHERE id=$1', [d.id]); ovDrop(d.uid); }
  res.json({ ok: true });
}));
app.get('/api/overlay/devices', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await q('SELECT id, created_at, last_seen FROM overlay_devices WHERE user_id=$1 AND tv=$2 ORDER BY id DESC', [req.user.id, req.user.token_version || 0]));
}));
app.post('/api/overlay/devices/:id/delete', auth, wrap(async (req, res) => {
  await q('DELETE FROM overlay_devices WHERE id=$1 AND user_id=$2', [parseInt(req.params.id, 10) || 0, req.user.id]); ovDrop(req.user.id);
  res.json({ ok: true });
}));

app.post('/api/overlay/report', wrap(async (req,res) => {
  if (tooMany(req, 'ovrep', 200, 10 * 60000)) return res.status(429).json({ error:'Demasiados reportes' });
  const b = req.body || {};
  const riotid = (b.riotid || '').trim();
  if (!/^.+#.+$/.test(riotid)) return res.status(400).json({ error:'riotid inválido' });
  let allowed;
  if (REPORT_SECRET) allowed = b.secret === REPORT_SECRET;
  else allowed = !!(await q1('SELECT 1 FROM users WHERE riotid=$1 UNION SELECT 1 FROM roster WHERE riotid=$1 UNION SELECT 1 FROM smurfs WHERE riotid=$1', [riotid]));
  if (!allowed) return res.status(403).json({ error:'no autorizado' });
  if (!(await ovAllowed(req, riotid, false))) return res.status(403).json(OV_DENY);
  const entry = cleanEntry(b.entry);
  await q(`INSERT INTO overlay_reports (riotid,entry,in_game,updated_at) VALUES ($1,$2::jsonb,$3,now())
           ON CONFLICT (riotid) DO UPDATE SET entry=$2::jsonb, in_game=$3, updated_at=now()`,
    [riotid, JSON.stringify(entry), !!b.inGame]);
  res.json({ ok:true });
}));

// ---- Resultado de Ranked enviado por el overlay ----
// Al terminar una partida PERSONALIZADA, el overlay lee del cliente del LoL (historial local) el ganador y las
// estadísticas de los 10, y las manda aquí. Si quien reporta está en una sala de Ranked en juego y los jugadores de
// la partida coinciden con los de la sala, el resultado se aplica al tiro (se cancela la votación) y quedan
// guardadas las estadísticas. La API de Riot no entrega partidas personalizadas, por eso se hace desde el overlay.
let RK_CHAMP_KEYS = { at: 0, map: null };
async function rkChampKeys(){   // id numérico de campeón → id de Data Dragon ("103" → "Ahri")
  if (RK_CHAMP_KEYS.map && Date.now() - RK_CHAMP_KEYS.at < 12 * 3600 * 1000) return RK_CHAMP_KEYS.map;
  try { const ver = (liveSnapshot().ddragonVersion) || '16.15.1';
    const r = await fetch(`https://ddragon.leagueoflegends.com/cdn/${ver}/data/en_US/champion.json`);
    if (r.ok){ const j = await r.json(), map = {}; Object.values(j.data).forEach(c => { map[String(c.key)] = c.id; }); RK_CHAMP_KEYS = { at: Date.now(), map }; } } catch {}
  return RK_CHAMP_KEYS.map || {};
}
const ovNrk = r => String(r || '').toLowerCase().replace(/\s+/g, '');
// Cruza los jugadores de una partida (del historial del cliente) con los cupos de la sala de Ranked.
// Cada cupo se reconoce por la cuenta principal del jugador Y por sus smurfs vinculadas (quien juega con una smurf cuenta igual).
async function rkMapGamePlayers(teams, g){
  const slotByRid = {}; teams.forEach(t => t.players.forEach(p => { slotByRid[ovNrk(p.rid)] = { uid: p.uid, side: t.side, nick: p.nick }; }));
  try {
    const uids = teams.flatMap(t => t.players.map(p => p.uid)).filter(u => u > 0), bySlot = {};
    teams.forEach(t => t.players.forEach(p => { bySlot[p.uid] = { uid: p.uid, side: t.side, nick: p.nick }; }));
    for (const r of await q('SELECT user_id, riotid FROM smurfs WHERE user_id = ANY($1)', [uids])){ const k = ovNrk(r.riotid); if (k && !slotByRid[k]) slotByRid[k] = bySlot[r.user_id]; }
    for (const r of await q('SELECT u.id, l.smurf_riotid FROM smurf_links l JOIN users u ON lower(u.riotid) = lower(l.main_riotid) WHERE u.id = ANY($1)', [uids])){ const k = ovNrk(r.smurf_riotid); if (k && !slotByRid[k]) slotByRid[k] = bySlot[r.id]; }
  } catch (e) { console.error('rkMapGamePlayers smurfs:', e.message); }
  const rep = g.players.map(p => ({ p, s: slotByRid[ovNrk(p.rid)] })).filter(x => x.s);
  const sideTeam = {};
  for (const side of ['blue', 'red']){
    const cnt = {}; rep.filter(x => x.s.side === side).forEach(x => { cnt[x.p.teamId] = (cnt[x.p.teamId] || 0) + 1; });
    const best = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]; sideTeam[side] = best ? Number(best[0]) : null;
  }
  return { rep, sideTeam };
}
// Fin de una SoloQ avisado por el overlay (solo el ID de la partida): el servidor la pide a Riot al tiro, en vez de
// esperar al próximo ciclo. Los DATOS siguen saliendo de la API de Riot (el overlay no puede inventar una partida).
let RUNNER_WAKE = null;   // lo define el runner embebido: despierta el próximo ciclo antes de tiempo
app.post('/api/overlay/game-ended', wrap(async (req, res) => {
  if (tooMany(req, 'ovend', 40, 10 * 60000)) return res.status(429).json({ error: 'Demasiados avisos' });
  const b = req.body || {}, riotid = String(b.riotid || '').trim(), gameId = String(b.gameId || '').replace(/\D/g, '').slice(0, 20);
  if (!/^.+#.+$/.test(riotid) || !/^\d{8,13}$/.test(gameId)) return res.status(400).json({ error: 'datos inválidos' });
  if (Number(b.queueId) !== 420) return res.json({ ok: true, ignored: 'no es SoloQ' });
  if (REPORT_SECRET && b.secret !== REPORT_SECRET) return res.status(403).json({ error: 'no autorizado' });
  const k = ovNrk(riotid);
  const known = await q1("SELECT 1 FROM users WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1 UNION SELECT 1 FROM smurfs WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1 UNION SELECT 1 FROM roster WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1", [k]);
  if (!known) return res.status(403).json({ error: 'cuenta no registrada' });
  if (!(await ovAllowed(req, riotid, false))) return res.status(403).json(OV_DENY);
  await q('INSERT INTO overlay_game_end (riotid, game_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [riotid, gameId]);
  // Riot tarda ~1 min en publicar la partida: se despierta el ciclo del ranking en 60 s (y se reintenta solo si aún no está)
  setTimeout(() => { try { RUNNER_WAKE && RUNNER_WAKE(); } catch {} }, 60000);
  res.json({ ok: true });
}));
app.post('/api/overlay/ranked-result', wrap(async (req, res) => {
  if (tooMany(req, 'ovres', 60, 10 * 60000)) return res.status(429).json({ error: 'Demasiados envíos' });
  const b = req.body || {}, g = b.game || {}, riotid = String(b.riotid || '').trim();
  if (!/^.+#.+$/.test(riotid) || !Array.isArray(g.players) || !g.players.length || g.players.length > 12) return res.status(400).json({ error: 'datos inválidos' });
  g.players = g.players.filter(p => p && typeof p === 'object').map(p => ({ ...p, rid: String(p.rid || '').slice(0, 40), teamId: Number(p.teamId) === 200 ? 200 : 100 }));
  if (REPORT_SECRET && b.secret !== REPORT_SECRET) return res.status(403).json({ error: 'no autorizado' });
  if (!(await ovAllowed(req, riotid, false))) return res.status(403).json(OV_DENY);
  await rkInit();
  const gameId = String(g.gameId || '').replace(/\D/g, '').slice(0, 20);
  if (!gameId) return res.status(400).json({ error: 'falta gameId' });
  const num = v => Number.isFinite(+v) ? Math.round(+v) : null;
  // partida ya usada: si otro overlay manda un ganador distinto, queda marcada para que la revise un admin
  const won = side => g.players.filter(p => p.win === true && p.teamId === side).length > 0 || (g.teams || []).some(t => t.teamId === side && t.win === true);
  const u0 = await q1("SELECT id, nickname FROM users WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1", [ovNrk(riotid)]);
  try { const used = await q1("SELECT id, data FROM ranked_matches WHERE data->'game'->>'gameId' = $1", [gameId]);
    if (used){ const d = used.data, mine = (d.game.players || []).find(p => ovNrk(p.rid) === ovNrk(riotid));
      if (mine && won(mine.teamId) !== (d.winner === mine.side) && !d.conflict){
        d.conflict = { by: (u0 && u0.nickname) || riotid, at: Date.now(), claims: won(mine.teamId) ? mine.side : (mine.side === 'blue' ? 'red' : 'blue') };
        await q('UPDATE ranked_matches SET data=$2::jsonb WHERE id=$1', [used.id, JSON.stringify(d)]); }
      // ¿a la partida guardada le faltan jugadores (alguno jugó con otra cuenta)? se completa con este reporte
      if ((d.game.players || []).length < 10){
        const { rep: rp } = await rkMapGamePlayers(d.teams, g), have = new Set((d.game.players || []).map(x => x.uid)), keys = await rkChampKeys(), picks = (d.draft && d.draft.picks) || {};
        const add = rp.filter(x => !have.has(x.s.uid)).map(({ p, s: sl }) => ({ uid: sl.uid, nick: sl.nick, rid: p.rid, side: sl.side, teamId: p.teamId,
          champ: keys[String(p.championId)] || (p.championName ? String(p.championName).replace(/[^A-Za-z]/g, '') : null), picked: picks[sl.uid] || null,
          k: num(p.kills), d: num(p.deaths), a: num(p.assists), cs: num(p.cs), gold: num(p.gold), dmg: num(p.damage), vision: num(p.vision), level: num(p.level),
          items: Array.isArray(p.items) ? p.items.map(num).filter(x => x).slice(0, 7) : [] }));
        if (add.length){ d.game.players = (d.game.players || []).concat(add);
          if (d.champFix) add.forEach(x => { delete d.champFix[x.uid]; });   // ya hay datos reales
          await q('UPDATE ranked_matches SET data=$2::jsonb WHERE id=$1', [used.id, JSON.stringify(d)]); RK_HIST.at = 0;
          return res.json({ ok: true, completed: add.map(x => x.nick), matchId: used.id }); }
      }
      return res.json({ ok: true, ignored: 'ya registrada', matchId: used.id }); } } catch {}
  let u = await q1("SELECT id, nickname FROM users WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1", [ovNrk(riotid)]);
  if (!u){ const x = await q1("SELECT id, nickname FROM ext_users WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1", [ovNrk(riotid)]); if (x) u = { id: RK_EXT + x.id, nickname: x.nickname }; }   // externo con overlay
  const mid = u ? RK.byUser.get(u.id) : null, m = mid != null ? RK.matches.get(mid) : null;
  if (!m || (m.status !== 'playing' && m.status !== 'dispute')){ const t = await tgIngest(g, riotid).catch(e => { console.error('tgIngest:', e.message); return null; });
    return res.json({ ok: true, ignored: 'sin sala de Ranked en juego', teamInbox: t }); }
  if ((num(g.duration) || 0) < 180) return res.json({ ok: true, ignored: 'partida demasiado corta' });
  if (g.creation && +g.creation < (m.playingAt || m.createdAt) - 5 * 60000) return res.json({ ok: true, ignored: 'la partida es anterior a la sala' });
  // cruzar los jugadores de la partida con los de la sala
  const { rep, sideTeam } = await rkMapGamePlayers(m.teams, g);   // cuenta principal o smurf vinculada
  for (const side of ['blue', 'red']){
    const n = rep.filter(x => x.s.side === side).length;
    if (!m.sim && (sideTeam[side] == null || n < 4)) return res.status(400).json({ error: 'los jugadores de la partida no coinciden con los de la sala' });
  }
  if (m.sim){ const me = rep.find(x => ovNrk(x.p.rid) === ovNrk(riotid)); if (!me) return res.status(400).json({ error: 'no estás en la partida reportada' });
    sideTeam[me.s.side] = me.p.teamId; sideTeam[me.s.side === 'blue' ? 'red' : 'blue'] = me.p.teamId === 100 ? 200 : 100; }
  if (sideTeam.blue === sideTeam.red) return res.status(400).json({ error: 'los equipos de la partida no coinciden con los de la sala' });
  const bw = won(sideTeam.blue), rw = won(sideTeam.red);
  if (bw === rw) return res.status(400).json({ error: 'no se pudo saber quién ganó' });
  const winner = bw ? 'blue' : 'red', keys = await rkChampKeys(), picks = m.draft.picks || {};
  const players = rep.map(({ p, s: sl }) => { const champ = keys[String(p.championId)] || (p.championName ? String(p.championName).replace(/[^A-Za-z]/g, '') : null);
    return { uid: sl.uid, nick: sl.nick, rid: p.rid, side: sl.side, teamId: p.teamId, champ, picked: picks[sl.uid] || null,
      k: num(p.kills), d: num(p.deaths), a: num(p.assists), cs: num(p.cs), gold: num(p.gold), dmg: num(p.damage), vision: num(p.vision), level: num(p.level),
      items: Array.isArray(p.items) ? p.items.map(num).filter(x => x).slice(0, 7) : [] }; });
  m.game = { gameId, duration: num(g.duration), creation: num(g.creation), src: String(g.src || '').slice(0, 20), reportedBy: (u && u.nickname) || riotid, players,
    offPick: players.filter(x => x.picked && x.champ && x.picked !== x.champ).map(x => x.nick) };   // jugaron otro campeón que el del draft
  await rkResolve(m, winner, 'overlay');
  res.json({ ok: true, applied: true, winner, matchId: m.id });
}));

// ================= HISTORIAL PRIVADO DE EQUIPOS (scrims / torneos) =================
// 1) El overlay manda un resumen de cada personalizada (mismo envío que Ranked). Si 3+ jugadores de un equipo de la org
//    estaban en el mismo lado, cae en la BANDEJA de ese equipo ('pending'), con el rival adivinado, y los overlays de esa
//    partida suben de inmediato la partida completa + línea de tiempo. Las pendientes se borran a las 3 semanas.
// 2) El capitán (o un admin) la autoriza y cataloga (scrim/torneo, rival, game, comentario) → 'filed' directo, o la descarta.
// 3) El overlay de cualquier jugador de esa partida ve el pedido, saca del cliente la partida completa + línea de tiempo y
//    la sube → 'filed' (historial del equipo con tablero, resumen, estadísticas, gráficos y runas).
const TG_TOURNAMENTS = ['uLeague Clausura 2026'];   // torneos activos para catalogar (más "Otro")
let TG_MEM = { at: 0, map: null };
async function tgMembership(){   // Riot ID normalizado -> Set(equipos), extendido a todas las cuentas del mismo usuario
  if (TG_MEM.map && Date.now() - TG_MEM.at < 300000) return TG_MEM.map;
  const map = new Map(), add = (rid, t) => { const k = nrSmurf(rid); if (!k) return; if (!map.has(k)) map.set(k, new Set()); map.get(k).add(t); };
  for (const r of await q("SELECT riotid, team FROM team_members WHERE team IS NOT NULL AND team<>''")) if (TEAMS.has(r.team)) add(r.riotid, r.team);
  const users = await q('SELECT id, riotid, team FROM users'), smurfs = await q('SELECT user_id, riotid FROM smurfs');
  const accs = {}; users.forEach(u => { accs[u.id] = [u.riotid]; }); smurfs.forEach(s => { (accs[s.user_id] = accs[s.user_id] || []).push(s.riotid); });
  for (const u of users){ const ts = new Set(); if (u.team && TEAMS.has(u.team)) ts.add(u.team);
    (accs[u.id] || []).forEach(r => (map.get(nrSmurf(r)) || []).forEach(t => ts.add(t)));
    (accs[u.id] || []).forEach(r => ts.forEach(t => add(r, t))); }
  TG_MEM = { at: Date.now(), map }; return map;
}
async function tgUserTeams(uid){   // equipos de un usuario (por cualquiera de sus cuentas)
  const mem = await tgMembership(), ts = new Set();
  const u = await q1('SELECT riotid FROM users WHERE id=$1', [uid]); if (!u) return ts;
  const rids = [u.riotid, ...(await q('SELECT riotid FROM smurfs WHERE user_id=$1', [uid])).map(r => r.riotid)];
  rids.forEach(r => (mem.get(nrSmurf(r)) || []).forEach(t => ts.add(t))); return ts;
}
async function tgIsCaptain(uid, team){ return !!(await q1('SELECT 1 FROM team_captains WHERE team=$1 AND user_id=$2', [team, uid])); }
async function tgGuessRival(team, rids){
  const them = new Set(rids.map(nrSmurf)), score = {};
  for (const r of await q("SELECT rival, side, summary FROM team_games WHERE team=$1 AND coalesce(rival,'')<>'' ORDER BY game_at DESC LIMIT 200", [team])){
    const k = ((r.summary && r.summary.players) || []).filter(p => p.teamId !== r.side && them.has(nrSmurf(p.rid))).length;
    if (k > (score[r.rival] || 0)) score[r.rival] = k; }
  const best = Object.keys(score).sort((a, b) => score[b] - score[a])[0];
  return best && score[best] >= 2 ? best : null;
}
async function tgIngest(g, reporter){
  const players = (g.players || []).filter(p => p && p.rid).slice(0, 10);
  if (players.length < 6 || (Number(g.duration) || 0) < 180) return null;
  const gameId = String(g.gameId || '').replace(/\D/g, '').slice(0, 20); if (!gameId) return null;
  if (await q1("SELECT 1 FROM ranked_matches WHERE data->'game'->>'gameId' = $1", [gameId])) return null;   // era de Ranked
  const mem = await tgMembership(), num = v => Number.isFinite(+v) ? Math.round(+v) : null, keys = await rkChampKeys();
  const won = side => players.some(p => p.teamId === side && p.win === true) || (g.teams || []).some(t => t.teamId === side && t.win === true);
  const summary = { players: players.map(p => ({ rid: String(p.rid).slice(0, 40), teamId: p.teamId, champ: keys[String(p.championId)] || null, k: num(p.kills), d: num(p.deaths), a: num(p.assists), cs: num(p.cs), gold: num(p.gold) })) };
  const out = [];
  for (const team of TEAMS){
    for (const side of [100, 200]){
      const n = players.filter(p => p.teamId === side && (mem.get(nrSmurf(p.rid)) || new Set()).has(team)).length;
      if (n < 3) continue;
      // Cae en la bandeja ('pending'); los overlays suben la partida completa de inmediato, así al autorizarla pasa
      // directo al historial. El rival se adivina si 2+ de sus jugadores ya aparecen en una partida contra ese equipo.
      const rival = await tgGuessRival(team, players.filter(p => p.teamId !== side).map(p => p.rid));
      await q(`INSERT INTO team_games (team, game_id, side, won, duration, game_at, summary, reported_by, rival) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)
               ON CONFLICT (team, game_id) DO NOTHING`, [team, gameId, side, won(side), num(g.duration), g.creation ? new Date(+g.creation) : new Date(), JSON.stringify(summary), String(reporter || '').slice(0, 60), rival]);
      out.push(team);
    }
  }
  return out;
}
// Normaliza la partida del cliente (historial del LCU) a un formato compacto para el detalle.
function tgNormGame(h){
  const ids = {}; (h.participantIdentities || []).forEach(pi => { ids[pi.participantId] = pi.player || {}; });
  const KEEP = ['kills','deaths','assists','champLevel','totalMinionsKilled','neutralMinionsKilled','neutralMinionsKilledTeamJungle','neutralMinionsKilledEnemyJungle','goldEarned','goldSpent',
    'totalDamageDealt','totalDamageDealtToChampions','physicalDamageDealtToChampions','magicDamageDealtToChampions','trueDamageDealtToChampions','totalDamageTaken','damageSelfMitigated',
    'totalHeal','damageDealtToObjectives','damageDealtToTurrets','visionScore','wardsPlaced','wardsKilled','visionWardsBoughtInGame','timeCCingOthers','totalTimeCrowdControlDealt',
    'turretKills','inhibitorKills','largestKillingSpree','largestMultiKill','doubleKills','tripleKills','quadraKills','pentaKills','firstBloodKill','firstTowerKill','killingSprees','win',
    'perk0','perk1','perk2','perk3','perk4','perk5','perkPrimaryStyle','perkSubStyle','statPerk0','statPerk1','statPerk2','item0','item1','item2','item3','item4','item5','item6'];
  return { gameId: String(h.gameId), creation: h.gameCreation, duration: h.gameDuration, mode: h.gameMode, version: h.gameVersion,
    teams: (h.teams || []).map(t => ({ teamId: t.teamId, win: t.win === 'Win' || t.win === true, towers: t.towerKills, inhibs: t.inhibitorKills, dragons: t.dragonKills, barons: t.baronKills, heralds: t.riftHeraldKills, bans: (t.bans || []).map(b => b.championId) })),
    players: (h.participants || []).map(p => { const pl = ids[p.participantId] || {}, st = {}; KEEP.forEach(k => { const v = p.stats && p.stats[k]; if (typeof v === 'number' || typeof v === 'boolean') st[k] = v; });
      return { pid: p.participantId, teamId: p.teamId, rid: pl.gameName ? pl.gameName + '#' + pl.tagLine : (pl.summonerName || ''), championId: p.championId, spells: [p.spell1Id, p.spell2Id], st }; }) };
}
// Overlay: partidas pedidas por un capitán en las que este jugador estuvo (para que suba la partida completa).
app.get('/api/overlay/team-requests', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const k = nrSmurf(req.query.riotid || ''); if (!k.includes('#')) return res.json([]);
  const rows = await q("SELECT DISTINCT game_id, summary FROM team_games WHERE (status='requested' OR (status='pending' AND data IS NULL)) AND created_at > now() - interval '60 days'");
  res.json(rows.filter(r => ((r.summary && r.summary.players) || []).some(p => nrSmurf(p.rid) === k)).map(r => r.game_id).slice(0, 5));
}));
app.post('/api/overlay/team-game', wrap(async (req, res) => {
  if (tooMany(req, 'ovteam', 40, 10 * 60000)) return res.status(429).json({ error: 'Demasiados envíos' });
  const b = req.body || {}, k = nrSmurf(b.riotid || ''), gameId = String(b.gameId || '').replace(/\D/g, '').slice(0, 20);
  if (!k.includes('#') || !gameId || !b.game || typeof b.game !== 'object') return res.status(400).json({ error: 'datos inválidos' });
  if (!(await ovAllowed(req, b.riotid, false))) return res.status(403).json(OV_DENY);
  const rows = await q("SELECT id, summary FROM team_games WHERE game_id=$1 AND (status='requested' OR (status='pending' AND data IS NULL))", [gameId]);
  if (!rows.length) return res.json({ ok: true, ignored: 'no pedida' });
  const norm = tgNormGame(b.game);
  if (norm.gameId !== gameId || norm.players.length < 6) return res.status(400).json({ error: 'la partida no coincide' });
  const want = new Set(((rows[0].summary && rows[0].summary.players) || []).map(p => nrSmurf(p.rid)));
  if (!want.has(k) || norm.players.filter(p => want.has(nrSmurf(p.rid))).length < Math.min(want.size, 6)) return res.status(400).json({ error: 'los jugadores no coinciden' });
  const tl = b.timeline && typeof b.timeline === 'object' && Array.isArray(b.timeline.frames) ? b.timeline : null;
  const tlStr = tl ? JSON.stringify(tl) : null; if (tlStr && tlStr.length > 600000) return res.status(400).json({ error: 'línea de tiempo demasiado grande' });
  // pedida por el capitán → queda en el historial; en la bandeja → sigue pendiente, pero ya con todos los datos
  await q(`UPDATE team_games SET data=$2::jsonb, timeline=$3::jsonb, status=CASE WHEN status='requested' THEN 'filed' ELSE status END,
           filed_at=CASE WHEN status='requested' THEN coalesce(filed_at, now()) ELSE filed_at END
           WHERE game_id=$1 AND (status='requested' OR (status='pending' AND data IS NULL))`, [gameId, JSON.stringify(norm), tlStr]);
  res.json({ ok: true, filed: rows.length });
}));
// Equipos donde el usuario es integrante: solo por el roster (team_members) con su cuenta principal.
// (No cuenta el equipo elegido al registrarse ni las smurfs que uno mismo declara.)
async function tgRosterTeams(uid){
  const rows = await q(`SELECT DISTINCT tm.team FROM team_members tm JOIN users u ON lower(replace(u.riotid,' ','')) = lower(replace(tm.riotid,' ',''))
                        WHERE u.id=$1 AND tm.team IS NOT NULL`, [uid]);
  return new Set(rows.map(r => r.team).filter(t => TEAMS.has(t)));
}
// Rol de cada jugador en el roster de este equipo (para deducir roles en el análisis); se extiende a todas sus cuentas
async function tgRosterRoles(team){
  const ROLE_MAP = { TOP: 'TOP', JUNGLE: 'JUNGLE', JUNGLA: 'JUNGLE', MID: 'MIDDLE', MIDDLE: 'MIDDLE', ADC: 'BOTTOM', BOTTOM: 'BOTTOM', SUPPORT: 'UTILITY', SUP: 'UTILITY', UTILITY: 'UTILITY' };
  const rosterRoles = {};
  try { const tm = await q("SELECT riotid, role, starter FROM team_members WHERE team=$1 AND role IS NOT NULL AND role<>''", [team]);
    const users = await q('SELECT id, riotid FROM users'), smurfs = await q('SELECT user_id, riotid FROM smurfs');
    const accs = {}; users.forEach(u => { accs[u.id] = [u.riotid]; }); smurfs.forEach(s => { (accs[s.user_id] = accs[s.user_id] || []).push(s.riotid); });
    const owner = {}; Object.entries(accs).forEach(([id, list]) => list.forEach(rid => { owner[nrSmurf(rid)] = id; }));
    tm.sort((x, y) => (y.starter ? 1 : 0) - (x.starter ? 1 : 0)).forEach(m => { const role = ROLE_MAP[String(m.role).toUpperCase()]; if (!role) return;
      const k = nrSmurf(m.riotid), uid = owner[k], rids = uid ? accs[uid] : [m.riotid];
      rids.forEach(rid => { const kk = nrSmurf(rid); if (!rosterRoles[kk]) rosterRoles[kk] = role; }); }); } catch {}
  return rosterRoles;
}
// Dueño de cada cuenta (para juntar smurfs con su cuenta principal): Riot ID normalizado → { key, nick }
async function tgOwners(){
  const users = await q('SELECT id, riotid, nickname FROM users'), smurfs = await q('SELECT user_id, riotid FROM smurfs');
  const out = {}, byId = {}; users.forEach(u => { byId[u.id] = u; out[nrSmurf(u.riotid)] = { key: 'u' + u.id, nick: (u.nickname || '').trim() || String(u.riotid).split('#')[0] }; });
  smurfs.forEach(sm => { const u = byId[sm.user_id]; if (u) out[nrSmurf(sm.riotid)] = { key: 'u' + u.id, nick: (u.nickname || '').trim() || String(u.riotid).split('#')[0] }; });
  return out;
}
// Web: el historial lo ven los integrantes del equipo; catalogar/editar solo su capitán y los admins.
async function tgAccess(req, team){
  const uid = await optionalUid(req); if (!uid) return null;
  const admin = await reqIsAdmin(req);
  if (team){ if (!TEAMS.has(team)) return null;
    const captain = admin || await tgIsCaptain(uid, team);
    if (!captain && !(await tgRosterTeams(uid)).has(team)) return null;
    return { uid, admin, captain }; }
  return { uid, admin };
}
app.get('/api/team/me', wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const a = await tgAccess(req); if (!a) return res.status(401).json({ error: 'Inicia sesión' });
  const caps = new Set((await q('SELECT team FROM team_captains WHERE user_id=$1', [a.uid])).map(r => r.team)), roster = await tgRosterTeams(a.uid);
  const mine = a.admin ? [...TEAMS] : [...TEAMS].filter(t => caps.has(t) || roster.has(t));
  if (!mine.length) return res.status(403).json({ error: 'Solo para integrantes de un equipo' });
  res.json({ admin: a.admin, tournaments: TG_TOURNAMENTS, teams: mine.map(t => ({ team: t, captain: a.admin || caps.has(t) })) });
}));
app.get('/api/team/:team/games', wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const team = req.params.team, a = await tgAccess(req, team); if (!a) return res.status(403).json({ error: 'No tienes acceso a este equipo' });
  await q("DELETE FROM team_games WHERE status='pending' AND created_at < now() - interval '21 days'").catch(() => {});
  const box = req.query.box === 'inbox' ? 'inbox' : 'history';
  const rows = await q(`SELECT id, game_id, status, kind, tournament, rival, comment, game_no, side, won, duration, game_at, summary, filed_at, (data IS NOT NULL) AS has_data FROM team_games WHERE team=$1 AND ${box === 'inbox' ? "status='pending'" : "status IN ('requested','filed')"} ORDER BY game_at DESC LIMIT 100`, [team]);
  res.json({ captain: a.captain, games: rows });
}));
// Análisis del equipo: todas las scrims con datos completos (jugadores, roles fijados y el minuto 15 de la línea de tiempo).
app.get('/api/team/:team/scrim-stats', wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const team = req.params.team, a = await tgAccess(req, team); if (!a) return res.status(403).json({ error: 'No tienes acceso a este equipo' });
  const rows = await q("SELECT id, side, won, duration, game_at, rival, game_no, roles, data, timeline FROM team_games WHERE team=$1 AND status='filed' AND kind='scrim' AND data IS NOT NULL ORDER BY game_at DESC LIMIT 300", [team]);
  const owners = await tgOwners();
  const games = rows.map(r => { const fr = r.timeline && Array.isArray(r.timeline.frames) ? r.timeline.frames : [];
    let f15 = null; for (const f of fr) if (f.t <= 15 * 60 + 30) f15 = f;
    return { id: r.id, side: r.side, won: r.won, duration: r.duration, game_at: r.game_at, rival: r.rival, game_no: r.game_no, roles: r.roles,
      players: (r.data.players || []).map(p => ({ ...p, owner: owners[nrSmurf(p.rid)] || null })), f15: f15 && f15.t >= 14 * 60 ? f15.p : null }; });
  res.json({ games, rosterRoles: await tgRosterRoles(team) });
}));
app.get('/api/team/:team/game/:id', wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const team = req.params.team, a = await tgAccess(req, team); if (!a) return res.status(403).json({ error: 'No tienes acceso a este equipo' });
  const r = await q1('SELECT * FROM team_games WHERE team=$1 AND id=$2', [team, Number(req.params.id)]);
  if (!r || r.status === 'discarded') return res.status(404).json({ error: 'Partida no encontrada' });
  const rosterRoles = await tgRosterRoles(team);
  res.json({ ...r, rosterRoles });
}));
app.post('/api/team/:team/game/:id', auth, wrap(async (req, res) => {
  const team = req.params.team, a = await tgAccess(req, team); if (!a) return res.status(403).json({ error: 'Solo los integrantes del equipo' });
  const r = await q1('SELECT id, status, (data IS NOT NULL) AS has_data FROM team_games WHERE team=$1 AND id=$2', [team, Number(req.params.id)]); if (!r) return res.status(404).json({ error: 'Partida no encontrada' });
  // cualquier integrante autoriza (o descarta) lo de la bandeja; editar lo ya guardado y los roles: capitán o admin
  if (!a.captain && (r.status !== 'pending' || (req.body || {}).action === 'roles')) return res.status(403).json({ error: 'Solo el capitán del equipo y los admins pueden editar partidas ya guardadas' });
  const b = req.body || {}, clip = (v, n) => String(v || '').trim().slice(0, n) || null;
  // descartar: queda marcada (sin datos) para que otro overlay no la vuelva a subir
  if (b.action === 'discard'){ await q("UPDATE team_games SET status='discarded', data=NULL, timeline=NULL WHERE id=$1", [r.id]); return res.json({ ok: true }); }
  if (b.action === 'roles'){   // el capitán fija los roles a mano {pid: ROL}
    const OK = new Set(['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']), roles = {};
    for (const [pid, role] of Object.entries(b.roles || {})) if (/^\d{1,2}$/.test(pid) && OK.has(role)) roles[pid] = role;
    await q('UPDATE team_games SET roles=$2::jsonb WHERE id=$1', [r.id, Object.keys(roles).length ? JSON.stringify(roles) : null]);
    return res.json({ ok: true }); }
  const kind = b.kind === 'torneo' ? 'torneo' : b.kind === 'scrim' ? 'scrim' : null;
  if (!kind) return res.status(400).json({ error: 'Elige si fue scrim o torneo' });
  const tournament = kind === 'torneo' ? clip(b.tournament, 80) : null;
  if (kind === 'torneo' && !tournament) return res.status(400).json({ error: 'Elige el torneo' });
  // catalogar desde la bandeja → se pide la partida completa al overlay; editar una ya guardada solo cambia los datos
  // (si ya tiene los datos completos —p.ej. corregidos a mano— se guarda directo, sin pedirla de nuevo)
  const status = r.status === 'pending' ? (r.has_data ? 'filed' : 'requested') : r.status;
  const gameNo = /^[1-5]$/.test(String(b.gameNo)) ? +b.gameNo : null;
  await q(`UPDATE team_games SET kind=$2, tournament=$3, rival=$4, comment=$5, status=$6, filed_by=$7, filed_at=CASE WHEN $6='filed' THEN coalesce(filed_at, now()) ELSE filed_at END, game_no=$8 WHERE id=$1`, [r.id, kind, tournament, clip(b.rival, 60), clip(b.comment, 1000), status, a.uid, gameNo]);
  res.json({ ok: true, status });
}));
// ================= HERRAMIENTAS · LINKS (generales y por campeón) =================
// Los ve y los agrega la org; cada link lo borra quien lo agregó o un admin.
app.get('/api/links', wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!(await reqOrg(req))) return res.status(403).json({ error: 'Solo para jugadores de la organización' });
  const uid = await optionalUid(req), admin = await reqIsAdmin(req);
  const rows = await q('SELECT l.id, l.kind, l.champ, l.title, l.url, l.note, l.user_id, l.created_at, u.nickname FROM links l LEFT JOIN users u ON u.id = l.user_id ORDER BY l.created_at DESC LIMIT 1000');
  res.json(rows.map(r => ({ ...r, canDelete: admin || (uid && r.user_id === uid) })));
}));
app.post('/api/links', auth, wrap(async (req, res) => {
  const b = req.body || {}, clip = (v, n) => String(v || '').trim().slice(0, n);
  const kind = b.kind === 'champ' ? 'champ' : 'general', title = clip(b.title, 120), url = clip(b.url, 600), note = clip(b.note, 400) || null;
  const champ = kind === 'champ' ? clip(b.champ, 40).replace(/[^A-Za-z]/g, '') : null;
  if (!title) return res.status(400).json({ error: 'Ponle un título' });
  if (!/^https?:\/\/[^\s]+\.[^\s]+/i.test(url)) return res.status(400).json({ error: 'El link debe empezar con http:// o https://' });
  if (kind === 'champ' && !(await rkChamps()).some(c => c.id === champ)) return res.status(400).json({ error: 'Elige un campeón de la lista' });
  if (await tooManyLinks(req.user.id)) return res.status(429).json({ error: 'Agregaste muchos links seguidos, espera un poco' });
  const r = await q1('INSERT INTO links (kind, champ, title, url, note, user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [kind, champ, title, url, note, req.user.id]);
  res.json({ ok: true, id: r.id });
}));
const _linkHits = new Map();
async function tooManyLinks(uid){ const now = Date.now(), a = (_linkHits.get(uid) || []).filter(t => now - t < 600000); a.push(now); _linkHits.set(uid, a); return a.length > 20; }
app.post('/api/links/:id/delete', auth, wrap(async (req, res) => {
  const r = await q1('SELECT id, user_id FROM links WHERE id=$1', [Number(req.params.id)]); if (!r) return res.status(404).json({ error: 'Link no encontrado' });
  if (r.user_id !== req.user.id && !(await reqIsAdmin(req))) return res.status(403).json({ error: 'Solo quien lo agregó o un admin puede borrarlo' });
  await q('DELETE FROM links WHERE id=$1', [r.id]); res.json({ ok: true });
}));

// Admin: capitanes de cada equipo.
app.get('/api/admin/team-captains', auth, requireAdmin, wrap(async (req, res) => {
  res.json({ teams: [...TEAMS], captains: await q('SELECT c.team, c.user_id, u.nickname, u.riotid FROM team_captains c JOIN users u ON u.id = c.user_id ORDER BY c.team') });
}));
app.post('/api/admin/team-captains', auth, requireAdmin, wrap(async (req, res) => {
  const team = String((req.body && req.body.team) || ''), uid = Number(req.body && req.body.userId), on = !(req.body && req.body.on === false);
  if (!TEAMS.has(team) || !uid) return res.status(400).json({ error: 'Datos inválidos' });
  if (on) await q('INSERT INTO team_captains (team, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [team, uid]);
  else await q('DELETE FROM team_captains WHERE team=$1 AND user_id=$2', [team, uid]);
  res.json({ ok: true });
}));

// Mensajes (texto y/o voz) que el admin manda al overlay de un jugador.
app.post('/api/admin/message', auth, requireAdmin, wrap(async (req,res) => {
  const uid = Number(req.body && req.body.userId);
  if (!uid) return res.status(400).json({ error:'Falta el jugador' });
  const text  = ((req.body && req.body.text) || '').trim() || null;
  const audio = (req.body && typeof req.body.audio === 'string' && req.body.audio.startsWith('data:audio')) ? req.body.audio : null;
  if (!text && !audio) return res.status(400).json({ error:'Escribe un mensaje o graba un audio' });
  if (audio && audio.length > 2000000) return res.status(400).json({ error:'El audio es muy largo (grábalo más corto)' });
  const target = await q1('SELECT id FROM users WHERE id=$1', [uid]);
  if (!target) return res.status(400).json({ error:'Jugador inválido' });
  await q('INSERT INTO admin_messages (user_id,text,audio) VALUES ($1,$2,$3)', [uid, text, audio]);
  ovlInvalidate(uid);   // el overlay del destinatario lo recibe en su próximo poll (sin esperar el TTL)
  res.json({ ok:true });
}));
// El overlay sondea sus mensajes recientes (últimos 5 min) por Riot ID. Sin auth (solo lectura de lo propio).
// Resuelve un Riot ID (cuenta MAIN o SMURF) al id del jugador dueño. Así el overlay recibe
// shells/mensajes del jugador estés logueado en la main o en cualquiera de tus smurfs.
async function ownerIdByRiotid(riotid){
  const u = await q1('SELECT id FROM users WHERE lower(riotid)=lower($1)', [riotid]);
  if (u) return u.id;
  const s = await q1('SELECT user_id AS id FROM smurfs WHERE lower(riotid)=lower($1)', [riotid]);
  return s ? s.id : null;
}
// EGRESS: el overlay sondea shells (12s) y mensajes (8s). Sin caché, CADA poll pega a Supabase.
// Cacheamos por usuario en memoria (Render): el poll se sirve sin tocar la DB. TTL corto +
// invalidación al enviar → la entrega sigue siendo instantánea (el envío borra el caché del destino).
const RID_UID = new Map();     // ridLower -> { at, uid }  (resolución rid→usuario; casi nunca cambia)
const OVL_SHELLS = new Map();  // uid -> { at, data }
const OVL_MSGS   = new Map();  // uid -> { at, data }
const OVL_TTL = 45000;
async function ownerIdCached(riotid){
  const k = riotid.toLowerCase(), c = RID_UID.get(k);
  if (c && Date.now() - c.at < 300000) return c.uid;
  const uid = await ownerIdByRiotid(riotid);
  RID_UID.set(k, { at: Date.now(), uid });
  return uid;
}
function ovlInvalidate(uid){ uid = Number(uid); OVL_SHELLS.delete(uid); OVL_MSGS.delete(uid); }

app.get('/api/overlay/messages', wrap(async (req,res) => {
  const riotid = (req.query.riotid || '').trim();
  if (!riotid) return res.json([]);
  const uid = await ownerIdCached(riotid);
  if (!uid) return res.json([]);
  res.set('Cache-Control', 'no-store');
  if (!(await ovAllowed(req, riotid, true))) return res.status(403).json(OV_DENY);
  const c = OVL_MSGS.get(uid);
  if (c && Date.now() - c.at < OVL_TTL) return res.json(c.data);
  const data = await q(`SELECT id, text, audio, created_at FROM admin_messages
    WHERE user_id=$1 AND created_at > now() - interval '5 minutes' ORDER BY id ASC LIMIT 10`, [uid]);
  OVL_MSGS.set(uid, { at: Date.now(), data });
  res.json(data);
}));

// Blue Shells recibidas por un jugador (para el overlay). Sin auth: solo lectura por Riot ID.
// Puesto real del jugador en el ranking (contando todas las cuentas, como lo ve la org). El overlay no tiene sesión y
// el ranking público viene sin smurfs, así que sin esto mostraba un puesto de menos. Solo cuentas de jugadores registrados.
app.get('/api/overlay/standing', wrap(async (req,res) => {
  res.set('Cache-Control', 'no-store');
  const rid = String(req.query.riotid || '').trim(), k = nrSmurf(rid);
  if (!/^.+#.+$/.test(rid)) return res.status(400).json({ error:'riotid inválido' });
  const known = await q1("SELECT 1 FROM users WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1 UNION SELECT 1 FROM smurfs WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1", [k]);
  if (!known) return res.status(404).json({ error:'Cuenta no registrada' });
  const all = liveSnapshot().players || [], i = all.findIndex(p => nrSmurf(p.rid) === k);
  // objetivo = la cuenta justo arriba (aunque sea una smurf), con el nick de su dueño como lo ve la org en el ranking
  const TV = { IRON:0, BRONZE:1, SILVER:2, GOLD:3, PLATINUM:4, EMERALD:5, DIAMOND:6 }, DV = { IV:0, III:1, II:2, I:3 };
  const abs = p => !p || !p.tier || p.tier === 'UNRANKED' ? 0 : ['MASTER','GRANDMASTER','CHALLENGER'].includes(p.tier) ? 2800 + (p.lp || 0) : (TV[p.tier] || 0) * 400 + (DV[p.div] || 0) * 100 + (p.lp || 0);
  let target = null;
  // objetivo = la primera cuenta de arriba con MÁS LP (si están empatados a 0 LP de diferencia, se salta: ya lo alcanzaste)
  let j = i - 1; while (j >= 0 && abs(all[j]) <= abs(all[i])) j--;
  if (i > 0 && j >= 0){ const up = all[j], k2 = nrSmurf(up.rid);
    const o = await q1("SELECT u.nickname FROM users u WHERE lower(regexp_replace(u.riotid, '[[:space:]]', '', 'g')) = $1 UNION ALL SELECT u.nickname FROM smurfs s JOIN users u ON u.id = s.user_id WHERE lower(regexp_replace(s.riotid, '[[:space:]]', '', 'g')) = $1 LIMIT 1", [k2]);
    target = { name: (o && o.nickname) || up.nm || String(up.rid).split('#')[0], lp: Math.max(0, abs(up) - abs(all[i])) }; }
  // datos de la cuenta para la tarjeta del overlay (el players.json público no trae las smurfs)
  const me = i >= 0 ? (({ tier, div, lp, w, l, session, recent, form, streak }) => ({ tier, div, lp, w, l, session, recent, form, streak }))(all[i]) : null;
  res.json({ pos: i >= 0 ? i + 1 : null, total: all.length, target, me });
}));
app.get('/api/overlay/shells', wrap(async (req,res) => {
  const riotid = (req.query.riotid || '').trim();
  if (!riotid) return res.json([]);
  const uid = await ownerIdCached(riotid);
  if (!uid) return res.json([]);
  const cached = OVL_SHELLS.get(uid);
  if (cached && Date.now() - cached.at < OVL_TTL) return res.json(cached.data);
  // EGRESS: el audio (base64, hasta ~1.5 MB) solo se manda en shells RECIENTES. El overlay solo
  // reproduce las nuevas (created_at > su arranque), así que las viejas no necesitan re-bajar el
  // audio en cada poll (cada 12 s por overlay abierto) — antes ESO era el gran consumo de egress.
  const data = await q(`SELECT id, castigo, other AS "from", estado, extra,
      CASE WHEN created_at > now() - interval '15 minutes' THEN audio ELSE NULL END AS audio,
      created_at FROM events
    WHERE user_id=$1 AND kind='received' ORDER BY id DESC LIMIT 20`, [uid]);
  OVL_SHELLS.set(uid, { at: Date.now(), data });
  res.json(data);
}));

// ================= PARTICIPANTES =================
app.get('/api/participants', auth, wrap(async (req,res) => {
  const rows = await q('SELECT id,nickname,riotid FROM users ORDER BY nickname');
  res.json(rows.map(r => ({ id:r.id, nickname:r.nickname, riotid:r.riotid, pos: ladderPos(r.riotid) })));
}));

// ================= BLUE SHELLS =================
app.get('/api/blueshells', auth, wrap(async (req,res) => {
  const inventory = await q('SELECT id,motivo,created_at FROM shells WHERE owner_id=$1 ORDER BY id', [req.user.id]);
  const received = await q("SELECT * FROM events WHERE user_id=$1 AND kind='received' ORDER BY id DESC", [req.user.id]);
  const sent     = await q("SELECT * FROM events WHERE user_id=$1 AND kind='sent' ORDER BY id DESC", [req.user.id]);
  res.json({ inventory, received, sent, max: MAX_SHELLS });
}));

app.post('/api/blueshells/launch', auth, wrap(async (req,res) => {
  const targetId = Number(req.body && req.body.targetId);
  const target = targetId && await q1('SELECT * FROM users WHERE id=$1', [targetId]);
  if (!target) return res.status(400).json({ error:'Objetivo inválido' });
  if (target.id === req.user.id) return res.status(400).json({ error:'No puedes lanzarte a ti mismo' });
  const shell = await q1('SELECT id FROM shells WHERE owner_id=$1 ORDER BY id LIMIT 1', [req.user.id]);
  if (!shell) return res.status(400).json({ error:'No tienes Blue Shells' });
  // Audio opcional (voz) que sonará en el overlay del objetivo. Máx ~8s.
  const audio = (req.body && typeof req.body.audio === 'string' && req.body.audio.startsWith('data:audio')) ? req.body.audio : null;
  if (audio && audio.length > 1600000) return res.status(400).json({ error:'El audio es muy largo (máx 8s)' });

  await q('DELETE FROM shells WHERE id=$1', [shell.id]);
  let castigo = rollShell(), bounce = false;
  if (castigo === 'Reverse'){ bounce = true; do { castigo = rollShell(); } while (castigo === 'Reverse'); }
  if (Math.random()*100 < reverseChance(ladderPos(target.riotid))) bounce = true;

  // Sorteos del momento (se guardan en events.extra):
  //  - "Campeón aleatorio": un campeón concreto (extra = id DDragon, con icono).
  //  - "Clase de campeón aleatoria":  una clase/tag (extra = tag en inglés; se muestra en español).
  let extra = null, champIcon = null, display = null;
  if (castigo === 'Campeón aleatorio' && CHAMP_IDS.length){
    extra = CHAMP_IDS[Math.floor(Math.random()*CHAMP_IDS.length)];
    champIcon = champIconUrl(extra); display = extra;
  } else if (castigo === 'Clase de campeón aleatoria'){
    extra = CLASSES[Math.floor(Math.random()*CLASSES.length)];
    display = CLASS_ES[extra] || extra;
  }

  if (bounce){
    await q("INSERT INTO events (kind,user_id,other,castigo,extra,bounce,audio) VALUES ('received',$1,$2,$3,$4,true,$5)", [req.user.id, '↩️ rebote (' + target.nickname + ')', castigo, extra, audio]);
    ovlInvalidate(req.user.id);
    return res.json({ bounce:true, castigo, champ: display, champIcon, msg:`¡Rebotó! El castigo te toca a TI: ${castigo}` });
  }
  await q("INSERT INTO events (kind,user_id,other,castigo,extra) VALUES ('sent',$1,$2,$3,$4)", [req.user.id, target.nickname, castigo, extra]);
  await q("INSERT INTO events (kind,user_id,other,castigo,extra,audio) VALUES ('received',$1,$2,$3,$4,$5)", [target.id, req.user.nickname, castigo, extra, audio]);
  ovlInvalidate(target.id);   // el destinatario recibe la shell en su próximo poll
  res.json({ bounce:false, castigo, target: target.nickname, champ: display, champIcon, msg:`Le lanzaste una Blue Shell a ${target.nickname}. Le tocó: ${castigo}` });
}));

app.post('/api/blueshells/:id/cumplido', auth, wrap(async (req,res) => {
  const rows = await q("UPDATE events SET estado='cumplido' WHERE id=$1 AND user_id=$2 AND kind='received' RETURNING id", [Number(req.params.id), req.user.id]);
  if (!rows.length) return res.status(404).json({ error:'No encontrado' });
  ovlInvalidate(req.user.id);
  res.json({ ok:true });
}));

// ================= TICKETS =================
app.post('/api/tickets', auth, wrap(async (req,res) => {
  const { asunto, mensaje } = req.body || {};
  if (!asunto || !mensaje) return res.status(400).json({ error:'Falta asunto o mensaje' });
  await q('INSERT INTO tickets (user_id,asunto,mensaje) VALUES ($1,$2,$3)', [req.user.id, String(asunto).slice(0, 150), String(mensaje).slice(0, 4000)]);
  res.json({ ok:true });
}));
app.get('/api/tickets/mine', auth, wrap(async (req,res) => res.json(await q('SELECT * FROM tickets WHERE user_id=$1 ORDER BY id DESC', [req.user.id]))));

// ================= VERIFICACIONES =================
app.post('/api/verifications', auth, wrap(async (req,res) => {
  const { castigo } = req.body || {};
  if (!SHELLS.some(s => s.name === castigo)) return res.status(400).json({ error:'Falta castigo' });
  await q('INSERT INTO verifications (user_id,castigo) VALUES ($1,$2)', [req.user.id, castigo]);
  res.json({ ok:true });
}));

// ================= ADMIN =================
app.get('/api/admin/tickets', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q(`SELECT t.*, u.nickname AS player FROM tickets t JOIN users u ON u.id=t.user_id WHERE t.estado='abierto' ORDER BY t.id DESC`))));
app.post('/api/admin/tickets/:id/resolve', auth, requireAdmin, wrap(async (req,res) => {
  await q("UPDATE tickets SET estado='resuelto' WHERE id=$1", [Number(req.params.id)]); res.json({ ok:true }); }));

app.get('/api/admin/verifications', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q(`SELECT v.*, u.nickname AS player FROM verifications v JOIN users u ON u.id=v.user_id WHERE v.estado='pendiente' ORDER BY v.id DESC`))));
app.post('/api/admin/verifications/:id/:action', auth, requireAdmin, wrap(async (req,res) => {
  const estado = req.params.action === 'approve' ? 'aprobado' : 'rechazado';
  const v = await q1('SELECT * FROM verifications WHERE id=$1', [Number(req.params.id)]);
  if (!v) return res.status(404).json({ error:'No encontrado' });
  await q('UPDATE verifications SET estado=$1 WHERE id=$2', [estado, v.id]);
  if (estado === 'aprobado')
    await q("UPDATE events SET estado='cumplido' WHERE user_id=$1 AND castigo=$2 AND kind='received' AND estado='pendiente'", [v.user_id, v.castigo]);
    ovlInvalidate(v.user_id);
  res.json({ ok:true });
}));

app.get('/api/admin/participants', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q(`SELECT u.id,u.nickname,u.riotid,(SELECT COUNT(*) FROM shells WHERE owner_id=u.id)::int AS shells FROM users u ORDER BY u.nickname`))));
app.post('/api/admin/grant', auth, requireAdmin, wrap(async (req,res) => {
  const { userId, motivo } = req.body || {};
  const target = userId && await q1('SELECT * FROM users WHERE id=$1', [Number(userId)]);
  if (!target) return res.status(400).json({ error:'Usuario inválido' });
  const c = await q1('SELECT COUNT(*)::int AS c FROM shells WHERE owner_id=$1', [target.id]);
  if (c.c >= MAX_SHELLS) return res.status(400).json({ error:`${target.nickname} ya tiene el inventario lleno (${MAX_SHELLS})` });
  await q('INSERT INTO shells (owner_id,motivo) VALUES ($1,$2)', [target.id, motivo || 'Otorgada por la organización']);
  res.json({ ok:true });
}));
app.post('/api/admin/revoke', auth, requireAdmin, wrap(async (req,res) => {
  const target = req.body && req.body.userId && await q1('SELECT * FROM users WHERE id=$1', [Number(req.body.userId)]);
  if (!target) return res.status(400).json({ error:'Usuario inválido' });
  const shell = await q1('SELECT id FROM shells WHERE owner_id=$1 ORDER BY id DESC LIMIT 1', [target.id]);
  if (!shell) return res.status(400).json({ error:`${target.nickname} no tiene Blue Shells` });
  await q('DELETE FROM shells WHERE id=$1', [shell.id]);
  res.json({ ok:true });
}));

// ---- Penalizaciones (castigos): dar directamente y quitar pendientes ----
app.get('/api/admin/penalties', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q(`SELECT e.id, e.castigo, e.other, e.created_at, u.nickname AS player
    FROM events e JOIN users u ON u.id=e.user_id
    WHERE e.kind='received' AND e.estado='pendiente' ORDER BY e.id DESC`))));
app.post('/api/admin/penalty', auth, requireAdmin, wrap(async (req,res) => {
  const { userId, castigo } = req.body || {};
  const target = userId && await q1('SELECT * FROM users WHERE id=$1', [Number(userId)]);
  if (!target) return res.status(400).json({ error:'Usuario inválido' });
  if (!castigo) return res.status(400).json({ error:'Falta el castigo' });
  await q("INSERT INTO events (kind,user_id,other,castigo) VALUES ('received',$1,'Organización',$2)", [target.id, castigo]);
  ovlInvalidate(target.id);
  res.json({ ok:true });
}));
app.post('/api/admin/penalty/remove', auth, requireAdmin, wrap(async (req,res) => {
  const del = await q("DELETE FROM events WHERE id=$1 AND kind='received' RETURNING user_id", [Number(req.body && req.body.id)]);
  if (del.length) ovlInvalidate(del[0].user_id);
  res.json({ ok:true });
}));

// ---- Confirmación de perfiles (el registro queda "por confirmar" hasta que el admin lo apruebe) ----
app.get('/api/admin/unconfirmed', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q(`SELECT id, nickname, riotid, pos1, pos2, champ1, champ2, champ3, flash_slot AS "flashSlot", main, discord, created_at, (org_ok IS FALSE) AS pending
    FROM users WHERE confirmed = false ORDER BY created_at`))));
app.post('/api/admin/confirm', auth, requireAdmin, wrap(async (req,res) => {
  const id = Number(req.body && req.body.userId);
  const u = id && await q1('SELECT id FROM users WHERE id=$1', [id]);
  if (!u) return res.status(400).json({ error:'Usuario inválido' });
  await q('UPDATE users SET confirmed = true, org_ok = true WHERE id=$1', [id]);   // confirmar también da acceso a la org
  sesDrop(id); invalidateAvatars(); RK_USERS.at = 0;
  res.json({ ok:true });
}));

// ================= INGESTA DEL RANKING =================
// El runner local (con la Riot key) empuja aquí players.json para mantener
// vivo el ranking del sitio online. Protegido por INGEST_SECRET.
let liveData = null;   // último snapshot en memoria (sobrevive a discos efímeros)
// Snapshot del ranking: SIEMPRE de memoria (liveData). Cae al disco solo si aún no hay memoria
// (evita leer un players.json de disco vacío/viejo cuando el runner no lo escribió este arranque).
function liveSnapshot(){
  if (liveData && Array.isArray(liveData.players)) return liveData;
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'players.json'), 'utf8')); } catch { return { players: [], encounters: [] }; }
}
app.post('/api/ingest', wrap(async (req,res) => {
  if (!process.env.INGEST_SECRET) return res.status(503).json({ error:'Ingesta deshabilitada (falta INGEST_SECRET)' });
  if ((req.headers['x-ingest-secret'] || '') !== process.env.INGEST_SECRET) return res.status(401).json({ error:'Secreto inválido' });
  const data = req.body;
  if (!data || !Array.isArray(data.players)) return res.status(400).json({ error:'Payload inválido' });
  liveData = data;
  try {
    fs.writeFileSync(path.join(ROOT, 'players.json'), JSON.stringify(data), 'utf8');
    fs.writeFileSync(path.join(ROOT, 'players.js'), 'window.SQC_DATA = ' + JSON.stringify(data) + ';\n', 'utf8');
  } catch { /* disco de solo-memoria: seguimos sirviendo desde liveData */ }
  res.json({ ok:true, players: data.players.length });
}));
// Servir el snapshot en memoria si existe (más fresco que el archivo en disco)
// Datos mínimos para los badges de la navbar (evita bajar players.json entero en cada página).
app.get('/api/nav-counts', wrap(async (req,res) => {
  const org = await reqOrg(req);
  const live = (org && liveData && Array.isArray(liveData.liveGames)) ? liveData.liveGames.length : 0;
  const encEnds = (org && liveData && Array.isArray(liveData.encounters)) ? liveData.encounters.map(e => e.end || 0) : [];
  res.json({ live, encEnds, recSig: _recSig, recEnd: _recEnd });   // recSig: firma de récords (para el badge de Estadísticas)
}));
// players.json (el que se consulta cada 30s por polling): cacheable ~20s → Cloudflare lo
// sirve del borde y baja la banda. players.js es la carga INICIAL de cada página (script tag):
// SIN caché, así el primer render nunca sale con un snapshot viejo (evita cronómetros de live
// games inflados al abrir). Cargar players.js fresco 1 vez por página es despreciable.
// Snapshot público SIN live games ni encuentros (dicen quién juega ahora, con qué y con quién): eso va en /api/live, solo org.
// Peak elo por cuenta (tabla peak_lp, LP absoluto), en memoria: se refresca cada 2 min y va en el ranking (filtro "Peak").
let PEAK = {};
const peakKey = r => String(r || '').toLowerCase().replace(/\s+/g, '');
let PEAK_TIER = {};
async function loadPeaks(){ try { const m = {}, t = {}; for (const r of await q('SELECT rid, peak_abs, peak_tier FROM peak_lp')){ m[peakKey(r.rid)] = +r.peak_abs; if (r.peak_tier) t[peakKey(r.rid)] = r.peak_tier; } PEAK = m; PEAK_TIER = t; } catch {} }
loadPeaks(); setInterval(loadPeaks, 120000);
const withPeak = p => ({ ...p, peak: PEAK[peakKey(p.rid)] != null ? PEAK[peakKey(p.rid)] : null, peakTier: PEAK_TIER[peakKey(p.rid)] || null });
const publicSnap = () => {
  let d = liveData; if (!d){ try { d = JSON.parse(fs.readFileSync(path.join(ROOT, 'players.json'), 'utf8')); } catch { d = { players: [] }; } }
  return { ...d, liveGames: [], encounters: [], orgOnly: true,
    players: (d.players || []).filter(p => !isSmurf(p.rid)).map(p => withPeak({ ...p, inGame: false, game: null })) };
};
app.get('/players.json', (req,res) => { res.setHeader('Cache-Control', 'public, max-age=20'); res.json(publicSnap()); });
app.get('/api/live', wrap(async (req,res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!(await reqOrg(req))) return res.status(403).json({ error:'Solo para jugadores de la organización' });
  // Si el snapshot tiene más de 10 min (el tracker se atrasó), sus partidas "en vivo" probablemente ya terminaron:
  // no se muestran, para no dejar tarjetas fantasma con cronómetros de 80+ minutos.
  const age = liveData && liveData.updatedAt ? Date.now() - new Date(liveData.updatedAt).getTime() : Infinity, stale = age > 10 * 60 * 1000;
  res.json({ liveGames: stale ? [] : ((liveData && liveData.liveGames) || []), encounters: (liveData && liveData.encounters) || [], updatedAt: liveData && liveData.updatedAt, stale,
    inGame: stale ? [] : ((liveData && liveData.players) || []).filter(p => p.inGame).map(p => ({ rid: p.rid, game: p.game || null })),
    smurfs: (liveSnapshot().players || []).filter(p => isSmurf(p.rid)).map(p => withPeak({ ...p, inGame: stale ? false : !!p.inGame, game: stale ? null : (p.game || null) })),
    order: (liveSnapshot().players || []).map(p => p.rid) });
}));
app.get('/players.js',   (req,res) => { res.setHeader('Cache-Control', 'no-store'); res.type('application/javascript').send('window.SQC_DATA = ' + JSON.stringify(publicSnap()) + ';\n'); });

// ================= DROP DIARIO =================
// Reto que lanza la organización; el primero que lo cumpla se lleva la Blue Shell.
app.get('/api/drop', wrap(async (req,res) =>
  res.json(await q1("SELECT reto, created_at FROM drops WHERE estado='activo' ORDER BY id DESC LIMIT 1"))));
app.get('/api/admin/drop', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q1("SELECT * FROM drops WHERE estado='activo' ORDER BY id DESC LIMIT 1"))));
app.post('/api/admin/drop', auth, requireAdmin, wrap(async (req,res) => {
  const reto = ((req.body && req.body.reto) || '').trim();
  if (!reto) return res.status(400).json({ error:'Falta el reto' });
  await q("UPDATE drops SET estado='cerrado' WHERE estado='activo'");
  await q('INSERT INTO drops (reto) VALUES ($1)', [reto]);
  res.json({ ok:true });
}));
app.post('/api/admin/drop/close', auth, requireAdmin, wrap(async (req,res) => {
  await q("UPDATE drops SET estado='cerrado' WHERE estado='activo'");
  res.json({ ok:true });
}));

// ================= STREAMS (transmisiones agregadas a mano por el admin) =================
app.get('/api/streams', wrap(async (req,res) => {
  res.set('Cache-Control', 'public, max-age=15');
  res.json(await q('SELECT id, url, label FROM streams ORDER BY id DESC'));
}));
app.post('/api/admin/streams', auth, requireAdmin, wrap(async (req,res) => {
  const url = ((req.body && req.body.url) || '').trim();
  const label = ((req.body && req.body.label) || '').trim() || null;
  if (!/^https?:\/\/.+/i.test(url)) return res.status(400).json({ error:'URL inválida (debe empezar con http)' });
  await q('INSERT INTO streams (url, label) VALUES ($1, $2)', [url, label]);
  res.json({ ok:true });
}));
app.post('/api/admin/streams/remove', auth, requireAdmin, wrap(async (req,res) => {
  await q('DELETE FROM streams WHERE id=$1', [Number(req.body && req.body.id)]);
  res.json({ ok:true });
}));

// ================= ROSTER (cuentas agregadas a mano) =================
app.get('/api/admin/roster', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q('SELECT riotid, created_at FROM roster ORDER BY created_at DESC'))));
app.post('/api/admin/roster', auth, requireAdmin, wrap(async (req,res) => {
  const riotid = ((req.body && req.body.riotid) || '').trim();
  if (!/^.+#.+$/.test(riotid)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
  await q('INSERT INTO roster (riotid) VALUES ($1) ON CONFLICT (riotid) DO NOTHING', [riotid]);
  res.json({ ok:true });
}));
app.post('/api/admin/roster/remove', auth, requireAdmin, wrap(async (req,res) => {
  await q('DELETE FROM roster WHERE riotid=$1', [((req.body && req.body.riotid) || '').trim()]);
  res.json({ ok:true });
}));

// ---- Equipos (solo admin): un jugador puede estar en VARIOS equipos (checkboxes) ----
// Resuelve la cuenta clickeada a su "cuenta canónica": la main del jugador registrado (para que
// los equipos apliquen a todas sus cuentas) o el propio Riot ID si no está registrado.
async function canonicalRid(riotid){
  const asUser = await q1('SELECT riotid FROM users WHERE lower(riotid)=lower($1)', [riotid]);
  if (asUser) return asUser.riotid;
  const asSmurf = await q1('SELECT u.riotid FROM smurfs s JOIN users u ON u.id=s.user_id WHERE lower(s.riotid)=lower($1)', [riotid]);
  if (asSmurf) return asSmurf.riotid;
  return riotid;
}
// Equipos actualmente marcados para una cuenta (+ catálogo de equipos disponibles + rol/titularidad por equipo).
app.get('/api/admin/teams/:riotid', auth, requireAdmin, wrap(async (req,res) => {
  const rid = await canonicalRid((req.params.riotid || '').trim());
  const rows = await q("SELECT team, role, starter FROM team_members WHERE lower(riotid)=lower($1) AND team<>''", [rid]);
  const meta = {}; rows.forEach(r => { meta[r.team] = { role: r.role || null, starter: r.starter !== false }; });
  res.json({ riotid: rid, teams: [...TEAMS], roles: [...ROLES], selected: rows.map(r => r.team), meta });
}));
// Reemplaza el conjunto de equipos de una cuenta (array vacío = sin equipo). meta[team] = { role, starter }.
app.post('/api/admin/teams/:riotid', auth, requireAdmin, wrap(async (req,res) => {
  const rid = await canonicalRid((req.params.riotid || '').trim());
  if (!/^.+#.+$/.test(rid)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
  const want = [...new Set((Array.isArray(req.body && req.body.teams) ? req.body.teams : []).filter(t => TEAMS.has(t)))];
  const meta = (req.body && req.body.meta && typeof req.body.meta === 'object') ? req.body.meta : {};
  await q('DELETE FROM team_members WHERE lower(riotid)=lower($1)', [rid]);
  for (const t of want){
    const m = meta[t] || {};
    const role = ROLES.has(m.role) ? m.role : null;
    const starter = m.starter === false ? false : true;
    await q(`INSERT INTO team_members (riotid, team, role, starter) VALUES ($1,$2,$3,$4)
             ON CONFLICT (riotid, team) DO UPDATE SET role=EXCLUDED.role, starter=EXCLUDED.starter`, [rid, t, role, starter]);
  }
  await q('UPDATE users SET team=NULL WHERE lower(riotid)=lower($1)', [rid]);   // el multi-equipo vive en team_members
  res.json({ ok:true, riotid: rid, selected: want });
}));
// Alta o edición de UN jugador en UN equipo (rol + titular/suplente), sin tocar sus otros equipos.
app.post('/api/admin/team-meta/:riotid', auth, requireAdmin, wrap(async (req,res) => {
  const rid = await canonicalRid((req.params.riotid || '').trim());
  if (!/^.+#.+$/.test(rid)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
  const team = (req.body && TEAMS.has(req.body.team)) ? req.body.team : null;
  if (!team) return res.status(400).json({ error:'Equipo inválido' });
  const role = ROLES.has(req.body && req.body.role) ? req.body.role : null;
  const starter = (req.body && req.body.starter === false) ? false : true;
  await q(`INSERT INTO team_members (riotid, team, role, starter) VALUES ($1,$2,$3,$4)
           ON CONFLICT (riotid, team) DO UPDATE SET role=EXCLUDED.role, starter=EXCLUDED.starter`, [rid, team, role, starter]);
  res.json({ ok:true, riotid: rid, team });
}));
// Quita a un jugador de UN equipo concreto.
app.post('/api/admin/team-remove/:riotid', auth, requireAdmin, wrap(async (req,res) => {
  const rid = await canonicalRid((req.params.riotid || '').trim());
  const team = (req.body && TEAMS.has(req.body.team)) ? req.body.team : null;
  if (!team) return res.status(400).json({ error:'Equipo inválido' });
  await q('DELETE FROM team_members WHERE lower(riotid)=lower($1) AND team=$2', [rid, team]);
  res.json({ ok:true });
}));
// Vínculos smurf→main de jugadores NO registrados (para agrupar cuentas en los rosters).
app.get('/api/admin/smurf-links', auth, requireAdmin, wrap(async (req,res) =>
  res.json(await q('SELECT smurf_riotid, main_riotid, created_at FROM smurf_links ORDER BY main_riotid, created_at'))));
app.post('/api/admin/smurf-link', auth, requireAdmin, wrap(async (req,res) => {
  const smurf = ((req.body && req.body.smurf) || '').trim();
  const main  = ((req.body && req.body.main)  || '').trim();
  if (!/^.+#.+$/.test(smurf) || !/^.+#.+$/.test(main)) return res.status(400).json({ error:'Riot ID debe ser Nombre#TAG' });
  if (smurf.toLowerCase() === main.toLowerCase()) return res.status(400).json({ error:'La smurf y la main no pueden ser la misma cuenta' });
  await q(`INSERT INTO smurf_links (smurf_riotid, main_riotid) VALUES ($1,$2)
           ON CONFLICT (smurf_riotid) DO UPDATE SET main_riotid=EXCLUDED.main_riotid`, [smurf, main]);
  loadSmurfSet().catch(() => {}); res.json({ ok:true, smurf, main });
}));
app.post('/api/admin/smurf-unlink', auth, requireAdmin, wrap(async (req,res) => {
  const smurf = ((req.body && req.body.smurf) || '').trim();
  await q('DELETE FROM smurf_links WHERE lower(smurf_riotid)=lower($1)', [smurf]);
  loadSmurfSet().catch(() => {}); res.json({ ok:true });
}));

// Dueño de una cuenta: su main o cualquiera de sus smurfs, sin importar mayúsculas ni espacios.
async function userByAnyRid(riotid, cols){
  const k = "lower(regexp_replace(%s, '[[:space:]]', '', 'g')) = lower(regexp_replace($1, '[[:space:]]', '', 'g'))";
  return await q1(`SELECT ${cols} FROM users u WHERE ${k.replace('%s', 'u.riotid')}`, [riotid])
      || await q1(`SELECT ${cols} FROM smurfs s JOIN users u ON u.id = s.user_id WHERE ${k.replace('%s', 's.riotid')}`, [riotid]);
}
// Promover o quitar admin a un jugador registrado (solo admin).
app.post('/api/admin/set-admin', auth, requireAdmin, wrap(async (req,res) => {
  const riotid = ((req.body && req.body.riotid) || '').trim();
  const makeAdmin = !!(req.body && req.body.admin);
  if (!riotid) return res.status(400).json({ error:'Falta riotid' });
  const u = await userByAnyRid(riotid, 'u.id, u.is_admin');
  if (!u) return res.status(400).json({ error:'Ese jugador no tiene cuenta registrada' });
  if (!makeAdmin && u.id === req.user.id) return res.status(400).json({ error:'No puedes quitarte el admin a ti mismo' });
  await q('UPDATE users SET is_admin=$1 WHERE id=$2', [makeAdmin, u.id]);
  sesDrop(u.id); RK_USERS.at = 0;
  res.json({ ok:true, isAdmin: makeAdmin });
}));

// Resetear la contraseña de un jugador a una temporal (solo admin). No usa correo:
// devuelve la contraseña generada para que el admin se la pase al jugador, que luego
// puede cambiarla desde su perfil.
app.post('/api/admin/reset-password', auth, requireAdmin, wrap(async (req,res) => {
  const riotid = ((req.body && req.body.riotid) || '').trim();
  if (!riotid) return res.status(400).json({ error:'Falta riotid' });
  // sin importar mayúsculas ni espacios ("Henry Miller #379" == "henrymiller#379"), y también desde una smurf
  const u = await userByAnyRid(riotid, 'u.id, u.email, u.nickname');
  if (!u) return res.status(400).json({ error:'Ese jugador no tiene cuenta registrada' });
  const temp = crypto.randomBytes(5).toString('hex');
  await q('UPDATE users SET password_hash=$1, token_version=coalesce(token_version,0)+1 WHERE id=$2', [await bcrypt.hash(temp, 10), u.id]);   // y cierra sus sesiones abiertas
  sesDrop(u.id);
  for (const k of [..._hits.keys()]) if (k.startsWith('login|')) _hits.delete(k);   // y que pueda entrar al tiro
  res.json({ ok:true, email: u.email, nickname: u.nickname, password: temp });
}));
// Liberar los bloqueos por intentos fallidos de inicio de sesión (son por conexión/IP, no por cuenta).
app.post('/api/admin/login-unlock', auth, requireAdmin, wrap(async (req,res) => {
  let n = 0; for (const k of [..._hits.keys()]) if (k.startsWith('login|')){ _hits.delete(k); n++; }
  res.json({ ok:true, cleared: n });
}));

// Eliminar un jugador del ranking POR COMPLETO: borra su perfil registrado (y datos
// asociados), lo saca del roster manual y lo agrega a roster_hidden para que el runner
// lo excluya aunque esté en la lista fija de RIOT_IDS.
app.post('/api/admin/player/remove', auth, requireAdmin, wrap(async (req,res) => {
  const riotid = ((req.body && req.body.riotid) || '').trim();
  if (!riotid) return res.status(400).json({ error:'Falta riotid' });
  const u = await q1('SELECT id, is_admin, org_ok FROM users WHERE riotid=$1', [riotid]);
  if (u && u.is_admin) return res.status(400).json({ error:'No se puede eliminar a un administrador' });
  if (u) sesDrop(u.id);
  // registro que nunca se aprobó: se borra solo esa cuenta web (el jugador real de ese Riot ID sigue en el ranking)
  if (u && u.org_ok === false){ await q('DELETE FROM users WHERE id=$1', [u.id]); return res.json({ ok:true, pending:true }); }
  if (u){
    await q('DELETE FROM events        WHERE user_id=$1', [u.id]);
    await q('DELETE FROM shells        WHERE owner_id=$1', [u.id]);
    await q('DELETE FROM tickets       WHERE user_id=$1', [u.id]);
    await q('DELETE FROM verifications WHERE user_id=$1', [u.id]);
    await q('DELETE FROM users         WHERE id=$1', [u.id]);
  }
  await q('DELETE FROM roster WHERE riotid=$1', [riotid]);
  await q('INSERT INTO roster_hidden (riotid) VALUES ($1) ON CONFLICT (riotid) DO NOTHING', [riotid]);
  res.json({ ok:true });
}));

// ---- Estadísticas globales del torneo (TOPS / ELO / COINCIDENCIAS) ----
// Todo se calcula desde match_participants (datos crudos de cada partida de cada
// jugador del torneo) + los ±LP guardados en fetch_cache. Cache 60s.
const STATS_CACHE = { at: 0, data: null };
async function statsFor(req, data){
  if (await reqOrg(req)){ req.res.set('Cache-Control', 'private, no-store'); return data; }
  return stripSmurfs({ ...data, coincidencias: null, contrincantes: null, orgOnly: true });
}
app.get('/api/stats', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');   // Cloudflare lo sirve del borde (menos hits al origen)
  if (STATS_CACHE.data && Date.now() - STATS_CACHE.at < 300000) return res.json(await statsFor(req, STATS_CACHE.data));

  // ---- Identidad de CUENTA por PUUID (consolida renombres) + JUGADOR (dueño) ----
  // El puuid no cambia aunque cambie el Riot ID, así una cuenta renombrada cuenta como una sola.
  const snapPlayers = liveSnapshot().players || [];
  // rid (incluye nombres VIEJOS) -> acct(puuid), desde el historial crudo.
  // Resolución rid -> puuid robusta (snapshot + historial, normalizando espacios del '#'),
  // para que la cuenta de un jugador calce con sus agregaciones (keyeadas por puuid) y se
  // consolide bien aunque el rid del smurf tenga espacios raros ("shr uzi #las1").
  const acctByRid = await ridPuuidMap();   // historial: lower(rid) -> puuid
  const nrid = r => (r || '').toLowerCase().replace(/\s*#\s*/, '#').trim();
  const rid2puuid = {};
  snapPlayers.forEach(p => { if (p.rid && p.puuid) rid2puuid[nrid(p.rid)] = p.puuid; });
  for (const [r, pu] of Object.entries(acctByRid)){ const k = nrid(r); if (!rid2puuid[k]) rid2puuid[k] = pu; }
  const acctOf = rid => rid2puuid[nrid(rid)] || nrid(rid);
  const metaByAcct = {};   // acct(puuid) -> { nm, tier, high, pos, abs, rid }
  snapPlayers.forEach((p, i) => {
    const rid = (p.rid || '').toLowerCase(); const acct = p.puuid || acctOf(rid);   // mismo acct (puuid) que las agregaciones
    const high = ['MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(p.tier);
    if (!metaByAcct[acct]) metaByAcct[acct] = { nm: p.nm || rid.split('#')[0], tier: p.tier || 'UNRANKED', high, pos: i + 1, abs: absLPof(p.tier, p.div, p.lp) || 0, rid };
  });
  // Jugador (dueño) por cuenta: main + smurfs registrados → user id; + nick del jugador.
  const puuidOwner = {}, ownerNick = {}, mainAcct = {};
  try {
    for (const u of await q("SELECT id, nickname, riotid FROM users WHERE coalesce(riotid,'')<>''")){ puuidOwner[acctOf(u.riotid)] = 'u' + u.id; ownerNick['u' + u.id] = (u.nickname || '').trim(); mainAcct['u' + u.id] = acctOf(u.riotid); }
    for (const s of await q("SELECT user_id, riotid FROM smurfs WHERE coalesce(riotid,'')<>''")) puuidOwner[acctOf(s.riotid)] = 'u' + s.user_id;
  } catch {}
  const playerOf = acct => puuidOwner[acct] || acct;   // jugador (dueño) del acct
  // Excluir de TOPS las cuentas secundarias de un jugador (solo cuenta la más alta).
  const ownerAccts = {};
  for (const acct in puuidOwner) (ownerAccts[puuidOwner[acct]] = ownerAccts[puuidOwner[acct]] || []).push(acct);
  const excludeAcct = new Set();
  for (const o in ownerAccts){ const accts = [...new Set(ownerAccts[o])]; if (accts.length < 2) continue;
    accts.sort((a, b) => ((metaByAcct[b] && metaByAcct[b].abs) || 0) - ((metaByAcct[a] && metaByAcct[a].abs) || 0));
    accts.slice(1).forEach(a => excludeAcct.add(a)); }
  // Mejor cuenta de cada dueño (mayor LP absoluto presente en el ranking): para mostrar SU elo real
  // (Master/GM/Chall) y no el de un smurf de menor elo que casualmente apareció primero en una coincidencia.
  const ownerBest = {};
  for (const o in ownerAccts){
    const best = [...new Set(ownerAccts[o])].filter(a => metaByAcct[a])
      .sort((a, b) => (metaByAcct[b].abs || 0) - (metaByAcct[a].abs || 0))[0];
    if (best) ownerBest[o] = best;
  }

  // ---- TOPS: agregado por CUENTA (consolidada por puuid) ----
  // CS/min excluye el rol support (UTILITY). Kills/muertes/asistencias van PROMEDIADAS por partida.
  const NS = "upper(coalesce(position,'')) NOT IN ('UTILITY','SUPPORT')";  // "no support"
  const ACCT = "COALESCE(NULLIF(puuid,''), lower(riotid))";
  const agg = await q(`
    SELECT ${ACCT} acct,
           (array_agg(lower(riotid) ORDER BY game_end DESC NULLS LAST))[1] rid,
           (array_agg(name       ORDER BY game_end DESC NULLS LAST))[1] nm,
           sum(coalesce(kills,0)) k, sum(coalesce(deaths,0)) d, sum(coalesce(assists,0)) a, count(*) games,
           sum(coalesce(gold,0)) gold_sum, sum(coalesce(duration,0)) dur_all,
           sum(coalesce(cs,0))       FILTER (WHERE ${NS}) cs_ns,
           sum(coalesce(duration,0)) FILTER (WHERE ${NS}) dur_ns,
           count(*)                  FILTER (WHERE ${NS}) games_ns
    FROM mp_stats
    WHERE is_tournament=true AND riotid IS NOT NULL
    GROUP BY ${ACCT}`);
  const rowsA = agg.filter(r => !excludeAcct.has(r.acct)).map(r => {
    const m = metaByAcct[r.acct] || {};
    const k = +r.k, d = +r.d, a = +r.a, games = +r.games;
    const csNs = +r.cs_ns || 0, durNs = +r.dur_ns || 0, gamesNs = +r.games_ns || 0, durAll = +r.dur_all || 0;
    return { rid: m.rid || r.rid, nm: m.nm || r.nm, tier: m.tier || 'UNRANKED', high: !!m.high, pos: m.pos || null, games, gamesNs,
      kavg: games ? k / games : 0, davg: games ? d / games : 0, aavg: games ? a / games : 0,
      csmin: durNs > 0 ? csNs / (durNs / 60) : 0, goldmin: durAll > 0 ? (+r.gold_sum) / (durAll / 60) : 0,
      kda: (k + a) / Math.max(1, d) };
  });
  const topN = (key, n = 5, minGames = 0, gf = 'games') => rowsA.filter(x => x[gf] >= minGames)
    .sort((x, y) => y[key] - x[key]).slice(0, n)
    .map(x => ({ rid: x.rid, nm: x.nm, tier: x.tier, high: x.high, pos: x.pos, games: x[gf], value: x[key] }));
  // Winrate de la SEASON (del ranking, no de las partidas trackeadas): 1 cuenta por jugador
  // (la mejor, misma exclusión que los demás tops), mín. 30 partidas rankeadas.
  const winrate = snapPlayers
    .map((p, i) => ({ p, pos: i + 1, acct: acctByRid[(p.rid || '').toLowerCase()] || p.puuid || (p.rid || '').toLowerCase() }))
    .filter(x => !excludeAcct.has(x.acct) && ((x.p.w || 0) + (x.p.l || 0)) >= 30)
    .map(x => { const p = x.p, g = (p.w || 0) + (p.l || 0);
      return { rid: p.rid, nm: p.nm, tier: p.tier || 'UNRANKED', high: ['MASTER','GRANDMASTER','CHALLENGER'].includes(p.tier),
               pos: x.pos, games: g, wins: p.w || 0, value: g ? (p.w || 0) / g * 100 : 0 }; })
    .sort((a, b) => b.value - a.value || b.games - a.games)
    .slice(0, 5);
  const tops = { kills: topN('kavg', 5, 10), deaths: topN('davg', 5, 10), assists: topN('aavg', 5, 10),
    csmin: topN('csmin', 5, 10, 'gamesNs'), goldmin: topN('goldmin', 5, 10), kda: topN('kda', 5, 10), winrate };

  // ---- COINCIDENCIAS: verdugos + duelos (solo en equipos contrarios) ----
  // Identidad por CUENTA = puuid (consolida renombres) y por JUGADOR = dueño (main+smurfs).
  const encRows = await q(`
    SELECT match_id, ${ACCT} acct,
           (array_agg(lower(riotid) ORDER BY game_end DESC NULLS LAST))[1] rid,
           (array_agg(name       ORDER BY game_end DESC NULLS LAST))[1] nm,
           bool_or(win) win, max(team_id) team
    FROM mp_stats
    WHERE is_tournament=true AND riotid IS NOT NULL AND coalesce(duration,0) >= 300   -- excluye remakes (<5min)
      AND match_id IN (SELECT match_id FROM mp_stats WHERE is_tournament=true AND coalesce(duration,0) >= 300
                       GROUP BY match_id HAVING count(distinct ${ACCT}) >= 2)
    GROUP BY match_id, ${ACCT}`);
  const byMatch = {};
  for (const r of encRows) (byMatch[r.match_id] = byMatch[r.match_id] || []).push(r);
  const repRid = {}, repAcct = {};   // clave de jugador -> rid/acct representativo (para nick/tier/OP.GG)
  const verd = {}, duel = {};
  let coincCount = 0;
  // CUENTAS PRESTADAS: en las partidas donde coincide `partnerRid`, la participación del dueño de
  // `ownerRid` la jugaba en realidad `realRid` → se reasigna esa participación (solo esas partidas).
  const LENTS = [
    { ownerRid:'voidpages#111', partnerRid:'matotomatoxd#las', realRid:'sionantisionista#sas' },   // Sion jugó la cuenta de Kriideastoraa con matotomatoxd
  ].map(o => ({ owner: playerOf(acctOf(o.ownerRid.toLowerCase())), partner: playerOf(acctOf(o.partnerRid.toLowerCase())),
                real: playerOf(acctOf(o.realRid.toLowerCase())), realRid: o.realRid, realAcct: acctOf(o.realRid.toLowerCase()) }))
   .filter(o => o.owner && o.partner && o.real && o.owner !== o.real);
  LENTS.forEach(o => { if (!repRid[o.real]){ repRid[o.real] = o.realRid; repAcct[o.real] = o.realAcct; } });   // nick/OP.GG correctos para el dueño real
  // Asignaciones manuales por partida (account sharing, las pone el admin): match_id|puuid -> 'u'+user_id.
  const gameAssign = {};
  try { for (const r of await q('SELECT match_id, puuid, user_id FROM game_assignments')) gameAssign[r.match_id + '|' + r.puuid] = 'u' + r.user_id; } catch {}
  for (const mid in byMatch) {
    const ps = byMatch[mid]; if (ps.length < 2) continue; coincCount++;
    // Dueño EFECTIVO por partida: 1) asignación manual del admin, 2) cuenta prestada (partner presente).
    const ownersHere = new Set(ps.map(p => playerOf(p.acct)));
    const effOwner = acct => {
      const a = gameAssign[mid + '|' + acct]; if (a) return a;
      const base = playerOf(acct);
      for (const o of LENTS){ if (base === o.owner && ownersHere.has(o.partner)) return o.real; }
      return base;
    };
    for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
      const A = ps[i], B = ps[j];
      const pa = effOwner(A.acct), pb = effOwner(B.acct);
      if (pa === pb) continue;   // dos cuentas de la misma persona: no es dúo ni duelo
      if (!repRid[pa]){ repRid[pa] = A.rid; repAcct[pa] = A.acct; }
      if (!repRid[pb]){ repRid[pb] = B.rid; repAcct[pb] = B.acct; }
      const key = [pa, pb].sort(); const kk = key.join('|');
      const dd = duel[kk] || (duel[kk] = { a: key[0], b: key[1], aw: 0, bw: 0, together: 0, tw: 0 });
      if (A.team === B.team) { dd.together++; if (A.win) dd.tw++; continue; }   // aliados (dúo): guarda V/D juntos
      const dec = A.win !== B.win; if (!dec) continue;         // debe haber ganador/perdedor
      const winner = A.win ? A : B; const wKey = effOwner(winner.acct);
      verd[pa] = verd[pa] || { wins: 0, duels: 0 }; verd[pb] = verd[pb] || { wins: 0, duels: 0 };
      verd[pa].duels++; verd[pb].duels++; verd[wKey].wins++;
      if (wKey === dd.a) dd.aw++; else dd.bw++;
    }
  }
  // Meta de un JUGADOR: nick del registrado (o nombre de la cuenta si no está registrada) + tier/high.
  const pmeta = pkey => { const rid = repRid[pkey] || pkey;
    const m = metaByAcct[ownerBest[pkey]] || metaByAcct[repAcct[pkey]] || {};   // elo del MAIN del jugador, no del smurf
    return { rid, nm: ownerNick[pkey] || m.nm || rid.split('#')[0], high: !!m.high }; };
  const verdugos = Object.entries(verd).map(([pkey, s]) => ({ ...pmeta(pkey), wins: s.wins, duels: s.duels,
      wr: s.duels ? Math.round(s.wins / s.duels * 100) : 0 }))
    .sort((a, b) => b.wins - a.wins || b.wr - a.wr).slice(0, 12);
  // Antónimo de VERDUGOS: más DERROTAS contra otros participantes (wins=derrotas aquí, wr=% de derrota).
  const victimas = Object.entries(verd).map(([pkey, s]) => ({ ...pmeta(pkey), wins: s.duels - s.wins, duels: s.duels,
      wr: s.duels ? Math.round((s.duels - s.wins) / s.duels * 100) : 0 }))
    .sort((a, b) => b.wins - a.wins || b.wr - a.wr).slice(0, 12);
  const duelos = Object.values(duel).filter(d => d.aw + d.bw > 0)
    .map(d => ({ a: pmeta(d.a), b: pmeta(d.b), aw: d.aw, bw: d.bw, together: d.together }))
    .sort((x, y) => (y.aw + y.bw) - (x.aw + x.bw)).slice(0, 30);

  // Mejores / peores dúos: parejas que jugaron en el MISMO equipo (mín. 2 partidas).
  // No se ordena por winrate crudo (un 2-0 = 100% no vale más que un 11-4 = 73%), sino por el
  // INTERVALO DE WILSON, que castiga las muestras chicas: los mejores por su cota INFERIOR (desc)
  // y los peores por su cota SUPERIOR (asc). z alto => el nº de partidas pesa más que el % crudo.
  const MINDUO = 2, WZ = 2.5;
  const wilson = (w, n, upper) => {
    if (!n) return upper ? 1 : 0;
    const p = w / n, z2 = WZ * WZ;
    const centre = p + z2 / (2 * n);
    const margin = WZ * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
    return (centre + (upper ? margin : -margin)) / (1 + z2 / n);
  };
  const duosAll = Object.values(duel).filter(d => d.together >= MINDUO)
    .map(d => ({ a: pmeta(d.a), b: pmeta(d.b), games: d.together, wins: d.tw, wr: Math.round(d.tw / d.together * 100),
      lo: wilson(d.tw, d.together, false), hi: wilson(d.tw, d.together, true) }));
  const duosBest = duosAll.slice().sort((x, y) => y.lo - x.lo || y.games - x.games).slice(0, 8);
  // Un dúo con winrate POSITIVo (>50%) no puede figurar entre los "peores".
  const duosWorst = duosAll.filter(d => d.wr <= 50).sort((x, y) => x.hi - y.hi || y.games - x.games).slice(0, 8);

  // ---- CONTRINCANTES externos: rivales AJENOS al torneo, por victorias/derrotas nuestras ----
  // Cada partida guardada trae los 10 jugadores; los que NO son del torneo son "contrincantes".
  // Si su equipo perdió, nosotros les ganamos (w++); si ganó, nos ganaron (l++).
  // El conteo se hace en la base y vuelven solo los 15 mejores y 15 peores rivales enfrentados ≥2 veces (antes se traían las ~78 mil
  // filas de participantes, ~10 MB por lectura, para contarlas aquí: la segunda mayor fuente de egress).
  const oppArr = await q(`
    WITH g AS (SELECT match_id, team_id, puuid, max(name) nm, max(lower(riotid)) rid, bool_or(win) win, bool_or(is_tournament) is_t
               FROM mp_stats WHERE coalesce(puuid,'')<>'' GROUP BY match_id, team_id, puuid),
         tp AS (SELECT DISTINCT puuid FROM g WHERE is_t),
         tt AS (SELECT DISTINCT match_id, team_id FROM g WHERE is_t),
         o AS (SELECT max(g.nm) nm, max(g.rid) rid, (count(*) FILTER (WHERE NOT g.win))::int w, (count(*) FILTER (WHERE g.win))::int l
               FROM g JOIN tt ON tt.match_id = g.match_id AND tt.team_id = CASE WHEN g.team_id = 100 THEN 200 ELSE 100 END
               WHERE NOT EXISTS (SELECT 1 FROM tp WHERE tp.puuid = g.puuid)
               GROUP BY g.puuid HAVING count(*) >= 2)   -- w = le ganamos (su equipo perdió) · l = nos ganó
    SELECT nm, rid, w, l FROM (SELECT o.*, row_number() OVER (ORDER BY w DESC, l ASC) rb, row_number() OVER (ORDER BY l DESC, w ASC) rw FROM o) x
    WHERE rb <= 15 OR rw <= 15`);              // solo hacen falta los 15 mejores y los 15 peores
  // Mejores: más victorias; en empate, primero al que MENOS le hemos perdido.
  const rivalesBest  = oppArr.slice().sort((a, b) => b.w - a.w || a.l - b.l).slice(0, 15);
  // Peores: más derrotas; en empate, primero al que MENOS le hemos ganado.
  const rivalesWorst = oppArr.slice().sort((a, b) => b.l - a.l || a.w - b.w).slice(0, 15);

  // Historial de coincidencias: el snapshot en vivo ya trae las últimas 60. Mostramos el nick del
  // JUGADOR REGISTRADO por participante (no el nombre del smurf).
  // Si en la MISMA partida hay 2+ cuentas del mismo dueño (main + smurf a la vez = account sharing),
  // la main lleva el nick del dueño y las demás su propio nombre de cuenta.
  const historial = (liveSnapshot().encounters || []).map(e => {
    const cnt = {}; (e.players || []).forEach(pl => { const o = playerOf(acctByRid[(pl.rid || '').toLowerCase()] || (pl.rid || '').toLowerCase()); cnt[o] = (cnt[o] || 0) + 1; });
    return { ...e, players: (e.players || []).map(pl => {
      const acct = acctByRid[(pl.rid || '').toLowerCase()] || (pl.rid || '').toLowerCase();
      const o = playerOf(acct);
      let nm = pl.nm;
      if (ownerNick[o]) nm = ((cnt[o] || 0) <= 1 || (mainAcct[o] && acct === mainAcct[o])) ? ownerNick[o] : pl.nm;
      return { ...pl, nm };
    }) };
  });

  // ---- ELO: subidones/bajones por día + serie de evolución (desde ±LP guardados) ----
  // El caché de ±LP ya está keyeado por puuid (consolidado por cuenta); la meta también.
  let store = (await matchesBlob()) || {};   // disco local del runner o Supabase cacheado 60s (anti-egress)
  // Partidas guardadas por cuenta (win/loss). Riot NO da el LP histórico, así que la curva se
  // reconstruye desde aquí: LP exacto donde el runner lo capturó (lpGames), estimado por V/D si no.
  const gamesByPuuid = {};
  for (const g of await q("SELECT puuid, game_end, win, coalesce(no_lp,false) no_lp, coalesce(voided,false) voided, coalesce(afk_loss,false) afk, coalesce(duration,0) dur FROM match_participants WHERE is_tournament=true AND coalesce(puuid,'')<>'' AND game_end IS NOT NULL ORDER BY game_end ASC"))
    // remakes (< 5 min) y derrotas anuladas no mueven LP
    (gamesByPuuid[g.puuid] = gamesByPuuid[g.puuid] || []).push({ t: Number(g.game_end), win: !!g.win, noLp: !!g.no_lp || !!g.voided || (!g.afk && +g.dur > 0 && +g.dur < 300) });
  const dayAcc = {}, series = [];
  const peakByRid = {}; try { for (const r of await q('SELECT lower(rid) rid, peak_abs FROM peak_lp')) peakByRid[r.rid] = +r.peak_abs; } catch {}   // tope de la curva
  const dayKey = t => new Date((t || 0) - 4 * 3600 * 1000).toISOString().slice(0, 10);  // día en Chile (UTC-4 aprox)
  for (const puuid in store) {
    if (excludeAcct.has(puuid)) continue;   // solo la cuenta más alta de cada jugador (excluye smurfs)
    const m = metaByAcct[puuid]; if (!m) continue;
    const rid = m.rid || puuid;
    const s = store[puuid]; const lg = (s && Array.isArray(s.lpGames) ? s.lpGames : []).filter(g => g.end);
    const deltaByEnd = {}; lg.forEach(g => { deltaByEnd[g.end] = g.delta || 0; });
    // paso estimado: mediana de |Δ| de partidas CONFIRMADAS (sin estimadas ni saltos raros), acotada a 10–30 LP. Antes podía
    // salir 40+ y, sumado en cientos de partidas, la curva terminaba muy por sobre el peak real (p. ej. vishh en 400+).
    const known = lg.filter(g => !g.est && !g.remake).map(g => Math.abs(g.delta || 0)).filter(x => x > 0 && x <= 60).sort((a, b) => a - b);
    const STEP = Math.max(10, Math.min(30, known.length ? known[Math.floor(known.length / 2)] : 20));
    const gs = gamesByPuuid[puuid] || [];
    // Δ por partida: exacto si lo capturamos, si no estimado por victoria/derrota.
    const perGame = gs.map(g => ({ t: g.t, delta: g.noLp ? 0 : (g.t in deltaByEnd) ? deltaByEnd[g.t] : (g.win ? STEP : -STEP), est: !g.noLp && !(g.t in deltaByEnd) }));
    // Siempre de la más vieja a la más nueva: lpGames no siempre viene ordenado (con RIOCLARO857NACHO venía al revés
    // y la línea del gráfico avanzaba y se devolvía).
    const useGames = (perGame.length ? perGame : lg.map(g => ({ t: g.end, delta: g.delta || 0 }))).sort((x, y) => x.t - y.t);
    // Serie: reconstruye absLP hacia atrás desde el actual. Cada punto = LP DESPUÉS de esa partida (igual que la ficha).
    if (m.abs != null && useGames.length) {
      // f escala SOLO los Δ estimados. Si con f=1 la curva pasa del peak real, se achican (búsqueda binaria) hasta que su
      // punto más alto calce con el peak: así no quedan valores imposibles y la forma se mantiene (en vez de cortarla plana).
      const build = f => { let abs = m.abs; const pts = [{ t: Date.now(), lp: abs }];
        for (let k = useGames.length - 1; k >= 0; k--) { pts.push({ t: useGames[k].t, lp: abs }); abs -= useGames[k].est ? useGames[k].delta * f : useGames[k].delta; }
        return pts; };
      const cap = peakByRid[(rid || '').toLowerCase()] || null;
      let pts = build(1);
      if (cap && Math.max(...pts.map(x => x.lp)) > cap){ let lo = 0, hi = 1; for (let it = 0; it < 18; it++){ const mid = (lo + hi) / 2; if (Math.max(...build(mid).map(x => x.lp)) > cap) hi = mid; else lo = mid; } pts = build(lo); }
      pts = pts.map(x => ({ t: x.t, lp: Math.max(0, Math.round(cap ? Math.min(cap, x.lp) : x.lp)) }));
      series.push({ rid, nm: m.nm, high: !!m.high, points: pts.reverse() });
    }
    // Subidones/bajones: neto por día.
    for (const g of useGames) { const dk = dayKey(g.t); const key = rid + '|' + dk;
      (dayAcc[key] = dayAcc[key] || { rid, nm: m.nm, high: !!m.high, day: dk, net: 0 }).net += (g.delta || 0); }
  }
  const days = Object.values(dayAcc);
  const subidones = days.filter(d => d.net > 0).sort((a, b) => b.net - a.net).slice(0, 8);
  const bajones = days.filter(d => d.net < 0).sort((a, b) => a.net - b.net).slice(0, 8);

  // Elo PROMEDIO de todo el ranking en el tiempo: en cada día se toma el elo (absLP) de
  // cada jugador vigente ese día (último punto conocido ≤ día) y se promedian.
  let avgSeries = [];
  if (series.length){
    const sers = series.map(s => s.points.slice().sort((a, b) => a.t - b.t));
    let tMin = Infinity, tMax = -Infinity;
    sers.forEach(pts => pts.forEach(p => { if (p.t < tMin) tMin = p.t; if (p.t > tMax) tMax = p.t; }));
    const DAY = 86400000, start = Math.floor(tMin / DAY) * DAY;
    for (let t = start; t <= tMax + DAY; t += DAY){
      let sum = 0, n = 0;
      for (const pts of sers){ let val = null; for (const p of pts){ if (p.t <= t) val = p.lp; else break; } if (val != null){ sum += val; n++; } }
      if (n) avgSeries.push({ t, lp: Math.round(sum / n), n });
    }
  }

  STATS_CACHE.data = { tops, elo: { subidones, bajones, series, avgSeries }, coincidencias: { count: coincCount, verdugos, victimas, duelos, duosBest, duosWorst, historial }, contrincantes: { best: rivalesBest, worst: rivalesWorst } };
  STATS_CACHE.at = Date.now();
  res.json(await statsFor(req, STATS_CACHE.data));
}));

// ---- Encuentros (aliados Y rivales) desde match_participants ----
// Se reconstruye del historial COMPLETO guardado (no de la ventana de 20 partidas en
// memoria), así se detectan también los cruces como rivales, no solo los dúos. SoloQ.
const ENC_CACHE = { at: 0, data: null };
app.get('/api/encounters', orgOnly, wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');   // Cloudflare lo sirve del borde
  if (ENC_CACHE.data && Date.now() - ENC_CACHE.at < 300000) return res.json(ENC_CACHE.data);
  // Nickname del torneo por cuenta (para mostrar el nick, no el summoner name).
  const meta = {};
  (liveSnapshot().players || []).forEach(p => { meta[(p.rid || '').toLowerCase()] = p.nm || (p.rid || '').split('#')[0]; });
  // Nick del JUGADOR REGISTRADO por puuid: si la cuenta (main o smurf) es de un usuario, mostramos SU
  // nick, no el de la cuenta (p.ej. un smurf aparece con el nombre del dueño).
  const rid2puuid = await ridPuuidMap();
  const uNick = {}, puuidOwner = {}, mainPuuid = {};
  try {
    for (const u of await q("SELECT id, nickname, lower(riotid) rid FROM users")){ uNick['u'+u.id] = (u.nickname||'').trim();
      const pu = u.rid && rid2puuid[u.rid]; if (pu){ puuidOwner[pu] = 'u'+u.id; mainPuuid['u'+u.id] = pu; } }
    for (const s of await q("SELECT user_id, lower(riotid) rid FROM smurfs WHERE coalesce(riotid,'')<>''")){
      const pu = rid2puuid[s.rid]; if (pu) puuidOwner[pu] = 'u'+s.user_id; }
  } catch {}
  const ownerOf = rid => puuidOwner[rid2puuid[rid]] || rid;   // id del dueño ('u'+id) o el rid si no está registrado
  // Nombre a mostrar por participante DENTRO de una partida: normalmente el nick del dueño; pero si en
  // la MISMA partida hay 2+ cuentas del mismo dueño (main + smurf a la vez), no puede ser una sola
  // persona (account sharing) → la MAIN lleva el nick del dueño y las demás su propio nombre de cuenta.
  const dispName = (rid, ownerCountInMatch) => {
    const acct = meta[rid] || null;
    const o = ownerOf(rid), pu = rid2puuid[rid];
    if (!uNick[o]) return acct;                                   // cuenta no registrada
    if ((ownerCountInMatch[o] || 0) <= 1) return uNick[o];        // única cuenta del dueño en la partida
    return (mainPuuid[o] && pu === mainPuuid[o]) ? uNick[o] : acct;  // main -> dueño; smurf -> cuenta
  };
  const rows = await q(`
    SELECT match_id, lower(riotid) rid, max(name) nm, bool_or(win) win, bool_or(coalesce(no_lp,false)) nolp, bool_or(coalesce(voided,false)) voided,
           max(team_id) team, max(champion) champ, max(game_end) gend
    FROM match_participants
    WHERE is_tournament=true AND riotid IS NOT NULL AND coalesce(duration,0) >= 300   -- excluye remakes (<5min)
      AND match_id IN (SELECT match_id FROM match_participants WHERE is_tournament=true AND coalesce(duration,0) >= 300
                       GROUP BY match_id HAVING count(distinct lower(riotid)) >= 2)
    GROUP BY match_id, lower(riotid)`);
  const byMatch = {};
  for (const r of rows) (byMatch[r.match_id] = byMatch[r.match_id] || []).push(r);
  // derrotas con 0 LP registrado (compañero AFK, etc.): también son 'Derrota mitigada', igual que en el historial
  const zeroLp = new Set(); try { const blob = await matchesBlob(); for (const pu in (blob || {})) for (const g of (blob[pu].lpGames || [])) if (g.end && g.delta === 0 && !g.floor && !g.pending && !g.est && !g.remake) zeroLp.add(pu + '|' + g.end); } catch {}
  const encounters = Object.entries(byMatch).map(([id, ps]) => {
    const ownerCount = {}; ps.forEach(p => { const o = ownerOf(p.rid); ownerCount[o] = (ownerCount[o] || 0) + 1; });
    return { id, end: Math.max(...ps.map(p => Number(p.gend) || 0)), voided: ps.some(p => p.voided),
      players: ps.map(p => ({ nm: dispName(p.rid, ownerCount) || p.nm, rid: p.rid, win: !!p.win, noLp: !!p.nolp || (!p.win && zeroLp.has(rid2puuid[p.rid] + '|' + Number(p.gend))), champ: p.champ || null })) };
  }).filter(e => e.players.length >= 2)
    .sort((a, b) => (b.end || 0) - (a.end || 0)).slice(0, 400);   // historial completo (antes se cortaba en 100)
  ENC_CACHE.data = { encounters };
  ENC_CACHE.at = Date.now();
  res.json(ENC_CACHE.data);
}));

// ---- EQUIPOS: métricas de sinergia (jugando JUNTOS), no promedios que ya se ven en el leaderboard ----
const TEAMSTATS_CACHE = { at: 0, data: null };
async function teamStatsFor(req, data){
  if (await reqOrg(req)){ req.res.set('Cache-Control', 'private, no-store'); return data; }
  return { ...data, teams: (data.teams || []).map(t => ({ ...t, bestDuo: null })) };
}
app.get('/api/team-stats', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  if (TEAMSTATS_CACHE.data && Date.now() - TEAMSTATS_CACHE.at < 300000) return res.json(await teamStatsFor(req, TEAMSTATS_CACHE.data));
  const rid2puuid = await ridPuuidMap();
  const acctOf = rid => rid2puuid[rid] || rid;
  // Dueño por cuenta (main + smurfs) + nick.
  const uNick = {}, puuidOwner = {};
  for (const u of await q("SELECT id, nickname, lower(riotid) rid FROM users WHERE coalesce(riotid,'')<>''")){ uNick['u'+u.id] = (u.nickname||'').trim(); puuidOwner[acctOf(u.rid)] = 'u'+u.id; }
  for (const s of await q("SELECT user_id, lower(riotid) rid FROM smurfs WHERE coalesce(riotid,'')<>''")) puuidOwner[acctOf(s.rid)] = 'u'+s.user_id;
  const ownerOf = rid => puuidOwner[acctOf((rid||'').toLowerCase())] || (rid||'').toLowerCase();
  const nmByOwner = {};   // nombre legible para cuentas NO registradas (desde el ranking)
  (liveSnapshot().players || []).forEach(p => { const o = ownerOf((p.rid||'').toLowerCase()); if (!nmByOwner[o]) nmByOwner[o] = p.nm; });
  const nickOf = owner => uNick[owner] || nmByOwner[owner] || (String(owner).includes('#') ? String(owner).split('#')[0] : owner);
  // Membresía de equipo: por DUEÑO (consolida main+smurfs).
  const teamOfOwner = {}, teamOwners = {};
  for (const r of await q("SELECT lower(riotid) rid, team FROM team_members WHERE coalesce(team,'')<>''")){
    const o = ownerOf(r.rid); teamOfOwner[o] = r.team; (teamOwners[r.team] = teamOwners[r.team] || new Set()).add(o);
  }
  // Winrate individual (season): mejor cuenta por dueño (más partidas) desde el ranking.
  const bestWR = {};
  (liveSnapshot().players || []).forEach(p => { const o = ownerOf((p.rid||'').toLowerCase()); if (!teamOfOwner[o]) return;
    const g = (p.w||0)+(p.l||0); const cur = bestWR[o]; if (g && (!cur || g > cur.g)) bestWR[o] = { g, w:p.w||0 }; });
  // Partidas JUNTOS (2+ del mismo equipo aliados) + parejas internas.
  const rows = await q(`SELECT match_id, lower(riotid) rid, max(team_id) side, bool_or(win) win
    FROM mp_stats WHERE is_tournament=true AND riotid IS NOT NULL AND coalesce(duration,0) >= 300 GROUP BY match_id, lower(riotid)`);
  const byMatch = {}; for (const r of rows) (byMatch[r.match_id] = byMatch[r.match_id] || []).push(r);
  const teamAgg = {}, pairAgg = {};
  for (const mid in byMatch){
    const bySideTeam = {};   // team -> side -> Map(owner->win)
    for (const p of byMatch[mid]){ const o = ownerOf(p.rid), t = teamOfOwner[o]; if (!t) continue;
      (((bySideTeam[t] = bySideTeam[t]||{})[p.side]) = bySideTeam[t][p.side] || new Map()).set(o, !!p.win); }
    for (const t in bySideTeam) for (const side in bySideTeam[t]){
      const arr = [...bySideTeam[t][side].entries()]; if (arr.length < 2) continue;   // 2+ aliados del equipo
      const won = arr[0][1];
      const ta = teamAgg[t] = teamAgg[t] || { games:0, wins:0 }; ta.games++; if (won) ta.wins++;
      const os = arr.map(x=>x[0]).sort();
      for (let i=0;i<os.length;i++) for (let j=i+1;j<os.length;j++){ const k = t+'|'+os[i]+'|'+os[j];
        const pa = pairAgg[k] = pairAgg[k] || { a:os[i], b:os[j], w:0, l:0 }; if (won) pa.w++; else pa.l++; }
    }
  }
  const teams = Object.keys(teamOwners).map(t => {
    const owners = [...teamOwners[t]];
    const wrs = owners.map(o => bestWR[o]).filter(Boolean);
    const indAvg = wrs.length ? wrs.reduce((s,x)=>s + x.w/x.g, 0)/wrs.length*100 : 0;
    const ta = teamAgg[t] || { games:0, wins:0 };
    const juntosWR = ta.games ? ta.wins/ta.games*100 : 0;
    let best = null;
    for (const k in pairAgg){ const pa = pairAgg[k]; if (!k.startsWith(t+'|')) continue; const g = pa.w+pa.l; if (g < 2) continue;
      const wr = pa.w/g*100; if (!best || wr > best.wr || (wr===best.wr && g > best.games))
        best = { a: nickOf(pa.a), b: nickOf(pa.b), w:pa.w, l:pa.l, games:g, wr: Math.round(wr) }; }
    return { team:t, members: owners.length,
      juntosWR: Math.round(juntosWR), juntosGames: ta.games, juntosW: ta.wins, juntosL: ta.games - ta.wins,
      indAvg: Math.round(indAvg), sinergia: Math.round(juntosWR - indAvg), bestDuo: best };
  }).sort((a,b) => (b.juntosGames?b.juntosWR:-1) - (a.juntosGames?a.juntosWR:-1) || b.juntosGames - a.juntosGames);
  TEAMSTATS_CACHE.data = { teams };
  TEAMSTATS_CACHE.at = Date.now();
  res.json(await teamStatsFor(req, TEAMSTATS_CACHE.data));
}));

// ---- MENCIONES: premios graciosos (roasts + vicio + pool + dúos) ----
const MENC_CACHE = { at: 0, data: null };
async function mencFor(req, data){
  if (await reqOrg(req)){ req.res.set('Cache-Control', 'private, no-store'); return data; }
  return { ...data, menciones: (data.menciones || []).filter(m => !/d[uú]o|pareja/i.test(m.title || '')) };   // premios de dúos: solo org
}
const CL_FMT = new Intl.DateTimeFormat('en-CA', { timeZone:'America/Santiago', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', hour12:false });
function chileHD(ts){ const o = {}; for (const x of CL_FMT.formatToParts(new Date(Number(ts)||0))) o[x.type] = x.value; return { d: `${o.year}-${o.month}-${o.day}`, h: (+o.hour) % 24 }; }
app.get('/api/menciones', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  if (MENC_CACHE.data && Date.now() - MENC_CACHE.at < 300000) return res.json(await mencFor(req, MENC_CACHE.data));
  const rid2puuid = await ridPuuidMap();
  const acctOf = rid => rid2puuid[rid] || rid;
  const uNick = {}, puuidOwner = {};
  for (const u of await q("SELECT id, nickname, lower(riotid) rid FROM users WHERE coalesce(riotid,'')<>''")){ uNick['u'+u.id] = (u.nickname||'').trim(); puuidOwner[acctOf(u.rid)] = 'u'+u.id; }
  for (const s of await q("SELECT user_id, lower(riotid) rid FROM smurfs WHERE coalesce(riotid,'')<>''")) puuidOwner[acctOf(s.rid)] = 'u'+s.user_id;
  const ownerOf = rid => puuidOwner[acctOf((rid||'').toLowerCase())] || (rid||'').toLowerCase();
  const peakByRid = {}; try { for (const r of await q('SELECT lower(rid) rid, peak_abs FROM peak_lp')) peakByRid[r.rid] = +r.peak_abs; } catch {}
  const nmByOwner = {}, aegisByOwner = {}, bestWR = {}, dropByOwner = {};
  const bestAcctAbs = {};   // dueño -> { acct, abs } de su cuenta MÁS ALTA (mayor elo) — para el Sommelier
  (liveSnapshot().players || []).forEach(p => { const o = ownerOf((p.rid||'').toLowerCase());
    if (!nmByOwner[o]) nmByOwner[o] = uNick[o] || p.nm;
    aegisByOwner[o] = Math.max(aegisByOwner[o]||0, p.aegis||0);   // Aegis King: la cuenta con más aegis (no la suma de main + smurfs)
    const g = (p.w||0)+(p.l||0); const c = bestWR[o]; if (g && (!c || g > c.g)) bestWR[o] = { g, w:p.w||0 };
    const abs = absLPof(p.tier, p.div, p.lp);
    if (abs != null){ const ba = bestAcctAbs[o]; if (!ba || abs > ba.abs) bestAcctAbs[o] = { acct: acctOf((p.rid||'').toLowerCase()), abs };
      const pk = peakByRid[(p.rid||'').toLowerCase()];   // caída desde el pico (El Antiprime)
      if (pk != null){ const drop = pk - abs; const cd = dropByOwner[o]; if (drop > 0 && (!cd || drop > cd.drop)) dropByOwner[o] = { drop, peak:pk, cur:abs }; } } });
  const nick = o => uNick[o] || nmByOwner[o] || (String(o).includes('#') ? String(o).split('#')[0] : o);
  const absLabel = abs => { if (abs >= 2800) return (abs-2800)+' LP'; const TN=['Hierro','Bronce','Plata','Oro','Platino','Esmeralda','Diamante'], DN=['IV','III','II','I']; const ti=Math.min(6,Math.floor(abs/400)), rem=abs-ti*400, di=Math.min(3,Math.floor(rem/100)), lp=rem-di*100; return `${TN[ti]} ${DN[di]} ${lp}LP`; };
  // Scan del historial: agregados por dueño + extremos de una partida.
  const agg = {}; const distinctByAcct = {}, gamesByAcct = {}, carreadoBy = {}, griefeadoBy = {};
  const NS = pos => !['UTILITY','SUPPORT'].includes((pos||'').toUpperCase());
  for (const r of await q(`SELECT match_id, lower(riotid) rid, champion champ, coalesce(kills,0) k, coalesce(deaths,0) d, coalesce(assists,0) a, coalesce(cs,0) cs, coalesce(duration,0) dur, win, position pos, game_end gend FROM mp_stats WHERE is_tournament=true AND riotid IS NOT NULL`)){
    const o = ownerOf(r.rid), acct = acctOf(r.rid);
    const A = agg[o] || (agg[o] = { games:0, deaths:0, csNs:0, durNs:0, gamesNs:0, durAll:0, champs:{}, days:{}, night:0, morning:0 });
    A.games++; A.deaths += +r.d; A.durAll += +r.dur;
    gamesByAcct[acct] = (gamesByAcct[acct]||0) + 1;
    if (NS(r.pos)){ A.csNs += +r.cs; A.durNs += +r.dur; A.gamesNs++; }
    if (r.champ){ A.champs[r.champ] = (A.champs[r.champ]||0)+1; (distinctByAcct[acct] = distinctByAcct[acct] || new Set()).add(r.champ); }
    if (r.gend){ const t = chileHD(r.gend); A.days[t.d] = (A.days[t.d]||0)+1; if (t.h>=2 && t.h<6) A.night++; if (t.h>=6 && t.h<11) A.morning++; }
    if (+r.dur >= 900){   // solo partidas reales (≥15 min); descarta remakes/rendiciones tempranas
      const kda = (+r.k + +r.a)/Math.max(1,+r.d);
      // Carreado: KDA suavizado (K+A+1)/(D+1) para que pesen las muertes (0/13/2 es peor que 0/3/0 o 0/1/0)
      const sc = (+r.k + +r.a + 1)/(+r.d + 1);
      if (r.win){ const c = carreadoBy[o]; if (!c || sc < c.sc) carreadoBy[o] = { champ:r.champ, k:+r.k, d:+r.d, a:+r.a, kda, sc, mid:r.match_id }; }
      else { const c = griefeadoBy[o]; if (!c || kda > c.kda) griefeadoBy[o] = { champ:r.champ, k:+r.k, d:+r.d, a:+r.a, kda, mid:r.match_id }; }
    }
  }
  // Dúos (aliados) para "Dúo Tóxico" y "Pareja Inseparable".
  const byMatch = {};
  for (const r of await q(`SELECT match_id, lower(riotid) rid, max(team_id) side, bool_or(win) win FROM mp_stats WHERE is_tournament=true AND riotid IS NOT NULL AND coalesce(duration,0) >= 300 GROUP BY match_id, lower(riotid)`)) (byMatch[r.match_id] = byMatch[r.match_id] || []).push(r);
  const pairAgg = {}, duoByOwner = {};   // duoByOwner: W/L de cada jugador cuando juega EN DÚO (aliado con otro del torneo)
  for (const mid in byMatch){ const sides = {};
    for (const p of byMatch[mid]){ const o = ownerOf(p.rid); (sides[p.side] = sides[p.side] || new Map()).set(o, !!p.win); }
    for (const side in sides){ const arr = [...sides[side].entries()]; if (arr.length < 2) continue; const won = arr[0][1]; const os = arr.map(x=>x[0]).sort();
      os.forEach(o => { const d = duoByOwner[o] = duoByOwner[o] || { w:0, l:0 }; if (won) d.w++; else d.l++; });
      for (let i=0;i<os.length;i++) for (let j=i+1;j<os.length;j++){ if (os[i]===os[j]) continue; const k = os[i]+'|'+os[j];
        const pa = pairAgg[k] = pairAgg[k] || { a:os[i], b:os[j], w:0, l:0 }; if (won) pa.w++; else pa.l++; } }
  }
  const owners = Object.keys(agg);
  const r1 = n => Math.round(n*10)/10;
  const M = [];
  // rank: ordena la lista y devuelve el top-N ya formateado. dir<0 = menor gana; dir>0 = mayor gana.
  const rank = (list, keyfn, fmt, dir, n=8) => list.slice().sort((a,b)=> dir < 0 ? keyfn(a)-keyfn(b) : keyfn(b)-keyfn(a)).slice(0, n).map(fmt);
  const push = (emoji, title, sub, top) => { if (top && top.length) M.push({ emoji, title, sub, top }); };
  const pairs = Object.values(pairAgg);
  const sommDistinct = o => { const ba = bestAcctAbs[o]; return (ba && distinctByAcct[ba.acct]) ? distinctByAcct[ba.acct].size : 0; };
  // Roasts
  push('📦','El Paquete','Peor winrate de la season (mín. 30)',
    rank(owners.filter(o=>bestWR[o] && bestWR[o].g>=30), o=>bestWR[o].w/bestWR[o].g,
      o=>({ nm:nick(o), value:Math.round(bestWR[o].w/bestWR[o].g*100)+'%', detail:`${bestWR[o].w}V·${bestWR[o].g-bestWR[o].w}D` }), -1));
  push('📉','El Antiprime','Más LP caídos desde su pico',
    rank(Object.keys(dropByOwner).filter(o=>dropByOwner[o].drop>=50), o=>dropByOwner[o].drop,
      o=>{ const d=dropByOwner[o]; return { nm:nick(o), value:`−${d.drop} LP`, detail:`de ${absLabel(d.peak)} a ${absLabel(d.cur)}` }; }, 1));
  push('🍼','Carreado','Peor KDA en una partida GANADA',
    rank(Object.keys(carreadoBy), o=>carreadoBy[o].sc,
      o=>{ const c=carreadoBy[o]; return { nm:nick(o), value:`${c.k}/${c.d}/${c.a}`, detail:`KDA ${c.kda.toFixed(2)} · ${c.champ} · W`, matchId:c.mid }; }, -1));
  push('😭','Griefeado','Mejor KDA en una partida PERDIDA',
    rank(Object.keys(griefeadoBy), o=>griefeadoBy[o].kda,
      o=>{ const c=griefeadoBy[o]; return { nm:nick(o), value:`${c.k}/${c.d}/${c.a}`, detail:`KDA ${c.kda.toFixed(2)} · ${c.champ} · L`, matchId:c.mid }; }, 1));
  push('⚰️','El Inter','Más muertes por partida (mín. 20)',
    rank(owners.filter(o=>agg[o].games>=20), o=>agg[o].deaths/agg[o].games,
      o=>({ nm:nick(o), value:r1(agg[o].deaths/agg[o].games)+' muertes', detail:`en ${agg[o].games} partidas` }), 1));
  push('🪨','Manos de Piedra','Peor CS/min (mín. 20 partidas fuera de support)',
    rank(owners.filter(o=>agg[o].gamesNs>=20 && agg[o].durNs>0), o=>agg[o].csNs/(agg[o].durNs/60),
      o=>({ nm:nick(o), value:r1(agg[o].csNs/(agg[o].durNs/60))+' cs/min', detail:`en ${agg[o].gamesNs} partidas de carril/jungla` }), -1));
  // Vicio
  push('🦇','Noctámbulo','Más partidas entre 2 y 6 AM',
    rank(owners.filter(o=>agg[o].night>0), o=>agg[o].night, o=>({ nm:nick(o), value:agg[o].night+' partidas', detail:'de madrugada' }), 1));
  push('🐓','Madrugador','Más partidas entre 6 y 11 AM',
    rank(owners.filter(o=>agg[o].morning>0), o=>agg[o].morning, o=>({ nm:nick(o), value:agg[o].morning+' partidas', detail:'temprano' }), 1));
  push('⏳','Horas en la Grieta','Más tiempo total jugado',
    rank(owners, o=>agg[o].durAll, o=>({ nm:nick(o), value:Math.round(agg[o].durAll/3600)+' h', detail:`≈ ${(agg[o].durAll/86400).toFixed(1)} días` }), 1));
  push('🏃','Maratón','Más partidas en un solo día',
    rank(owners.map(o=>{ let mx=0,day=''; for (const d in agg[o].days) if (agg[o].days[d]>mx){ mx=agg[o].days[d]; day=d; } return { o, mx, day }; }).filter(x=>x.mx), x=>x.mx,
      x=>({ nm:nick(x.o), value:x.mx+' partidas', detail:`el ${x.day}` }), 1));
  // Pool
  push('🐴','One-Trick','% con un solo campeón (mín. 20)',
    rank(owners.filter(o=>agg[o].games>=20).map(o=>{ let mc=null,mn=0; for (const c in agg[o].champs) if (agg[o].champs[c]>mn){ mn=agg[o].champs[c]; mc=c; } return { o, pct:mn/agg[o].games, champ:mc }; }), x=>x.pct,
      x=>({ nm:nick(x.o), value:Math.round(x.pct*100)+'%', detail:`con ${x.champ}` }), 1));
  push('🍷','Sommelier','Más campeones distintos en su cuenta principal (mín. 20)',
    rank(owners.filter(o=>{ const ba=bestAcctAbs[o]; return ba && (gamesByAcct[ba.acct]||0)>=20; }), sommDistinct,
      o=>({ nm:nick(o), value:sommDistinct(o)+' campeones', detail:'' }), 1));
  // Dúos
  push('☢️','Dúo Tóxico','Peor winrate jugando juntos (mín. 4)',
    rank(pairs.filter(p=>p.w+p.l>=4), p=>p.w/(p.w+p.l),
      p=>({ nm:`${nick(p.a)} + ${nick(p.b)}`, value:Math.round(p.w/(p.w+p.l)*100)+'%', detail:`${p.w}V·${p.l}D juntos` }), -1));
  push('💞','Pareja Inseparable','Los que más juegan juntos',
    rank(pairs, p=>p.w+p.l, p=>({ nm:`${nick(p.a)} + ${nick(p.b)}`, value:(p.w+p.l)+' partidas', detail:`${p.w}V·${p.l}D` }), 1));
  push('🃏','El Troll del Dúo','Peor winrate jugando en dúo (mín. 5)',
    rank(Object.keys(duoByOwner).filter(o=>(duoByOwner[o].w+duoByOwner[o].l)>=5), o=>duoByOwner[o].w/(duoByOwner[o].w+duoByOwner[o].l),
      o=>{ const d=duoByOwner[o]; return { nm:nick(o), value:Math.round(d.w/(d.w+d.l)*100)+'%', detail:`${d.w}V·${d.l}D en dúo` }; }, -1));
  push('🛡️','Aegis King','Más victorias de doble LP',
    rank(owners.filter(o=>(aegisByOwner[o]||0)>0), o=>aegisByOwner[o]||0, o=>({ nm:nick(o), value:(aegisByOwner[o])+' aegis', detail:'' }), 1));
  MENC_CACHE.data = { menciones: M };
  MENC_CACHE.at = Date.now();
  res.json(await mencFor(req, MENC_CACHE.data));
}));

// ---- SOLOQDLE: adivina el jugador del torneo por sus últimas partidas (diario, compartible) ----
const DLE_CACHE = { date: null, data: null };
const DLE_MAX = 8;   // intentos máximos por día (debe coincidir con MAX del frontend)
const DLE_EPOCH = Date.UTC(2026, 8, 29);   // 2026-09-29 => SoloQdle #1
const DLE_POS = { TOP:'TOP', JUNGLE:'JNG', MIDDLE:'MID', BOTTOM:'ADC', UTILITY:'SUP' };   // normaliza posiciones a 5 roles
// Ambos modos consideran SOLO la cuenta más alta (mejor elo) de cada jugador y sus partidas en esa cuenta.
async function buildDle(today){
  // Todo se agrupa por PUUID (columna directa en historial y snapshot): así renames y espacios
  // raros en el Riot ID ("shr uzi #las1" vs "shr uzi#las1") no separan la misma cuenta.
  const rid2puuidHist = await ridPuuidMap();
  const nrid = r => (r||'').toLowerCase().replace(/\s*#\s*/, '#').trim();   // normaliza espacios alrededor del #
  const rid2puuid = {};   // rid normalizado -> puuid (snapshot primero, luego historial)
  (liveSnapshot().players || []).forEach(p => { if (p.rid && p.puuid) rid2puuid[nrid(p.rid)] = p.puuid; });
  for (const [r, pu] of Object.entries(rid2puuidHist)){ const k = nrid(r); if (!rid2puuid[k]) rid2puuid[k] = pu; }
  const puuidOf = rid => rid2puuid[nrid(rid)] || null;

  const uNick = {}, puuidOwner = {}, avByOwner = {};
  for (const u of await q("SELECT id, nickname, avatar, riotid FROM users WHERE coalesce(riotid,'')<>''")){ uNick['u'+u.id] = (u.nickname||'').trim(); avByOwner['u'+u.id] = u.avatar || null; const pu = puuidOf(u.riotid); if (pu) puuidOwner[pu] = 'u'+u.id; }
  for (const s of await q("SELECT user_id, riotid FROM smurfs WHERE coalesce(riotid,'')<>''")){ const pu = puuidOf(s.riotid); if (pu) puuidOwner[pu] = 'u'+s.user_id; }
  const ownerOf = puuid => puuidOwner[puuid] || puuid;
  const teamOf = {};
  try { for (const r of await q("SELECT riotid, team FROM team_members WHERE coalesce(team,'')<>''")){ const pu = puuidOf(r.riotid); if (pu) teamOf[ownerOf(pu)] = r.team; } } catch {}
  // elo actual y winrate ranked POR CUENTA (puuid) desde el snapshot en vivo
  const absByAcct = {}, nmByAcct = {}, wlByAcct = {};
  (liveSnapshot().players || []).forEach(p => { const acct = p.puuid; if (!acct) return;
    if (!nmByAcct[acct]) nmByAcct[acct] = p.nm;
    const abs = absLPof(p.tier, p.div, p.lp); if (abs != null && abs > (absByAcct[acct] ?? -1)) absByAcct[acct] = abs;
    if (p.w != null && p.l != null && !wlByAcct[acct]) wlByAcct[acct] = { w: +p.w, l: +p.l }; });   // W/L ranked oficial (igual que el resto del sitio)
  // peak POR CUENTA
  const peakByAcct = {};
  try { for (const r of await q('SELECT rid, peak_abs FROM peak_lp')){ const acct = puuidOf(r.rid); if (acct && +r.peak_abs > (peakByAcct[acct]||0)) peakByAcct[acct] = +r.peak_abs; } } catch {}
  // partidas, roles, winrate y KDA POR CUENTA (puuid)
  const gamesByAcct = {}, posByAcct = {}, winByAcct = {}, kdaByAcct = {};
  for (const r of await q("SELECT puuid acct, coalesce(kills,0) k, coalesce(deaths,0) d, coalesce(assists,0) a, win, position pos, coalesce(duration,0) dur FROM mp_stats WHERE is_tournament=true AND coalesce(puuid,'')<>'' AND coalesce(duration,0) >= 300 ORDER BY game_end DESC NULLS LAST")){
    const acct = r.acct; (gamesByAcct[acct] = gamesByAcct[acct] || []).push(r);
    const pos = DLE_POS[(r.pos||'').toUpperCase()]; if (pos){ (posByAcct[acct] = posByAcct[acct] || {})[pos] = (posByAcct[acct][pos]||0) + 1; }
    const w = winByAcct[acct] = winByAcct[acct] || { w:0, n:0 }; w.n++; if (r.win) w.w++;
    const kd = kdaByAcct[acct] = kdaByAcct[acct] || { k:0, d:0, a:0 }; kd.k += +r.k; kd.d += +r.d; kd.a += +r.a;
  }
  // Cuentas por JUGADOR (dueño) desde el snapshot (registradas o no), como el filtro "1 CUENTA" del ranking.
  const accsByOwner = {};   // owner -> [{ acct, abs, nm }]
  (liveSnapshot().players || []).forEach(p => { const acct = p.puuid; if (!acct) return;
    const owner = ownerOf(acct), abs = absLPof(p.tier, p.div, p.lp);
    (accsByOwner[owner] = accsByOwner[owner] || []).push({ acct, abs: abs ?? null, nm: uNick[owner] || p.nm }); });
  // Mejor cuenta = la de mayor elo ENTRE las que tienen suficientes partidas trackeadas (para armar el puzzle).
  // Así un smurf altísimo pero sin historial no deja al jugador fuera (p.ej. Gonza: su GM tiene 0 games, se usa su main).
  const MIN_GAMES = 15;
  const bestOf = o => (accsByOwner[o] || []).filter(x => (gamesByAcct[x.acct]||[]).length >= MIN_GAMES)
    .sort((a,b) => (b.abs ?? -1) - (a.abs ?? -1))[0];
  const roleMost  = c => c ? Object.keys(c).sort((a,b)=> c[b]-c[a] || a.localeCompare(b))[0] : null;
  const roleLeast = c => c ? Object.keys(c).sort((a,b)=> c[a]-c[b] || a.localeCompare(b))[0] : null;

  const players = [];
  for (const o of Object.keys(accsByOwner)){
    if (!teamOf[o]) continue;   // los sin equipo quedan fuera del pool (p.ej. nemesis, omidal)
    const best = bestOf(o); if (!best) continue;
    const a = best.acct;
    const gs = gamesByAcct[a] || [];
    const w = winByAcct[a], kd = kdaByAcct[a];
    const alt = [...new Set((accsByOwner[o]||[]).map(x => nmByAcct[x.acct]).filter(Boolean))];   // nombres de TODAS sus cuentas (para el autocompletar)
    players.push({ key:o, nm: uNick[o] || best.nm || nmByAcct[a], alt, avatar: avByOwner[o] || null, team: teamOf[o] || null,
      eloAbs: absByAcct[a] ?? null, peakAbs: peakByAcct[a] ?? null, games: gs.length,
      roleMost: roleMost(posByAcct[a]), roleLeast: roleLeast(posByAcct[a]),
      wr: (wlByAcct[a] && (wlByAcct[a].w + wlByAcct[a].l)) ? Math.round(wlByAcct[a].w * 100 / (wlByAcct[a].w + wlByAcct[a].l))
          : ((w && w.n) ? Math.round(w.w*100/w.n) : null),   // winrate ranked oficial; fallback al historial capturado
      kda: kd ? Math.round(((kd.k + kd.a) / Math.max(1, kd.d)) * 100) / 100 : null,
      _games: gs.map(g => ({ k:+g.k, d:+g.d, a:+g.a, win: !!g.win, durMin: Math.round(+g.dur/60) })) });
  }
  players.sort((a,b) => a.nm.localeCompare(b.nm));
  const hash = salt => [...(today+salt)].reduce((h,c) => (h*31 + c.charCodeAt(0)) >>> 0, 7);
  const answer  = players[hash('') % players.length];        // modo "por partidas"
  const answer2 = players[hash('|classic') % players.length]; // modo "clásico" (otro jugador el mismo día)
  // 5 partidas CONSECUTIVAS con inicio aleatorio (determinista por día): no siempre las últimas, para dificultar hacer trampa.
  const all = (answer && answer._games) || [];
  const off = all.length > 5 ? (hash('|clue') % (all.length - 5 + 1)) : 0;
  const clueGames = all.slice(off, off + 5);
  const number = Math.floor((Date.parse(today+'T12:00:00Z') - DLE_EPOCH) / 86400000) + 1;
  const attrs = {}; players.forEach(p => { const { _games, ...rest } = p; attrs[p.key] = rest; });
  return { date: today, number, clueGames, players: players.map(p => ({ key:p.key, nm:p.nm, alt:p.alt })),
           answerKey: answer.key, answer2Key: answer2.key, attrs };
}
async function getDle(){ const today = chileHD(Date.now()).d; if (DLE_CACHE.date === today && DLE_CACHE.data) return DLE_CACHE.data; const d = await buildDle(today); DLE_CACHE.date = today; DLE_CACHE.data = d; return d; }
app.get('/api/soloqdle', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  const d = await getDle();
  res.json({ date: d.date, number: d.number, clueGames: d.clueGames, players: d.players });
}));
app.post('/api/soloqdle/guess', auth, wrap(async (req, res) => {
  const key = ((req.body && req.body.key) || '').toString();
  const d = await getDle();
  const g = d.attrs[key]; if (!g) return res.status(400).json({ error: 'jugador inválido' });
  const ans = d.attrs[d.answerKey], correct = key === d.answerKey;
  const dir = (a, b) => (a == null || b == null) ? 'na' : a > b ? 'up' : a < b ? 'down' : 'eq';   // ¿el CORRECTO tiene más que el guess?
  res.json({ correct,
    guess: { nm: g.nm, team: g.team, eloAbs: g.eloAbs, peakAbs: g.peakAbs, games: g.games },
    cmp: { team: (g.team && ans.team) ? (g.team === ans.team ? 'match' : 'no') : 'na', elo: dir(ans.eloAbs, g.eloAbs), peak: dir(ans.peakAbs, g.peakAbs), games: dir(ans.games, g.games) },
    answer: correct ? { nm: ans.nm } : undefined });
}));
app.get('/api/soloqdle/reveal', auth, wrap(async (req, res) => { const d = await getDle(); res.json({ nm: d.attrs[d.answerKey].nm }); }));

// ---- SOLOQDLE modo "clásico": adivina el jugador por sus atributos (grilla estilo LoLdle) ----
app.get('/api/soloqdle2', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  const d = await getDle();
  res.json({ date: d.date, number: d.number, players: d.players });
}));
function dleGuess2(g, ans){
  const dir = (a, b) => (a == null || b == null) ? 'na' : a > b ? 'up' : a < b ? 'down' : 'eq';   // ¿el CORRECTO tiene más que el guess?
  const same = (a, b) => (a == null || b == null) ? 'na' : (a === b ? 'match' : 'no');
  return {
    guess: { nm: g.nm, avatar: g.avatar, team: g.team, roleMost: g.roleMost, roleLeast: g.roleLeast, eloAbs: g.eloAbs, peakAbs: g.peakAbs, wr: g.wr, kda: g.kda, games: g.games },
    cmp: { team: same(g.team, ans.team), roleMost: same(g.roleMost, ans.roleMost), roleLeast: same(g.roleLeast, ans.roleLeast),
           elo: dir(ans.eloAbs, g.eloAbs), peak: dir(ans.peakAbs, g.peakAbs), wr: dir(ans.wr, g.wr), kda: dir(ans.kda, g.kda), games: dir(ans.games, g.games) },
  };
}
app.post('/api/soloqdle2/guess', auth, wrap(async (req, res) => {
  const key = ((req.body && req.body.key) || '').toString();
  const d = await getDle();
  const g = d.attrs[key]; if (!g) return res.status(400).json({ error: 'jugador inválido' });
  const ans = d.attrs[d.answer2Key], correct = key === d.answer2Key;
  res.json({ correct, ...dleGuess2(g, ans), answer: correct ? { nm: ans.nm } : undefined });
}));
app.get('/api/soloqdle2/reveal', auth, wrap(async (req, res) => { const d = await getDle(); res.json({ nm: d.attrs[d.answer2Key].nm }); }));

// Registra el resultado del día por modo (idempotente: no pisa un día ya resuelto con uno peor). Alimenta el scoreboard.
app.post('/api/soloqdle/result', auth, wrap(async (req, res) => {
  const d = await getDle();
  const b = req.body || {};
  const mode = b.mode === 'classic' ? 'classic' : 'games';
  const solved = !!b.solved, gaveUp = !!b.gaveUp;
  const guesses = Math.max(1, Math.min(DLE_MAX, Number(b.guesses) || DLE_MAX));
  await q(`INSERT INTO soloqdle_results (user_id, day, mode, solved, guesses, gave_up, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6, now())
           ON CONFLICT (user_id, day, mode) DO UPDATE SET
             solved   = soloqdle_results.solved OR EXCLUDED.solved,
             guesses  = CASE WHEN EXCLUDED.solved AND (NOT soloqdle_results.solved OR EXCLUDED.guesses < soloqdle_results.guesses)
                             THEN EXCLUDED.guesses ELSE soloqdle_results.guesses END,
             gave_up  = soloqdle_results.gave_up OR EXCLUDED.gave_up,
             updated_at = now()`,
    [req.user.id, d.date, mode, solved, guesses, gaveUp]);
  res.json({ ok: true });
}));
// Scoreboard: mejores jugadores del SoloQdle (racha actual, mejor racha, total resueltos, promedio de intentos).
app.get('/api/soloqdle/leaderboard', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=120');
  const today = chileHD(Date.now()).d;
  const yday = chileHD(Date.now() - 86400000).d;
  const rows = await q(`SELECT r.user_id, r.day, r.solved, r.guesses, u.nickname, u.avatar
                        FROM soloqdle_results r JOIN users u ON u.id = r.user_id
                        ORDER BY r.user_id, r.day`);
  const byUser = {};
  for (const r of rows){ (byUser[r.user_id] = byUser[r.user_id] || { nm: (r.nickname||'').trim(), avatar: r.avatar || null, days: [] }).days.push(r); }
  const dayBefore = ds => { const t = Date.parse(ds + 'T12:00:00Z') - 86400000; return chileHD(t).d; };
  const board = Object.values(byUser).map(u => {
    const solvedDays = u.days.filter(d => d.solved).map(d => d.day);
    const set = new Set(solvedDays);
    const total = solvedDays.length;
    const sumG = u.days.filter(d => d.solved).reduce((s,d) => s + (+d.guesses||0), 0);
    const avg = total ? sumG / total : 0;
    // Mejor racha (días consecutivos resueltos, en cualquier momento)
    let best = 0; for (const day of set){ if (!set.has(dayBefore(day))){ let n = 0, cur = day; while (set.has(cur)){ n++; cur = /*día siguiente*/ chileHD(Date.parse(cur+'T12:00:00Z') + 86400000).d; } best = Math.max(best, n); } }
    // Racha actual (consecutiva terminando hoy o ayer)
    let curStreak = 0; let anchor = set.has(today) ? today : (set.has(yday) ? yday : null);
    while (anchor && set.has(anchor)){ curStreak++; anchor = dayBefore(anchor); }
    return { nm: u.nm, avatar: u.avatar, total, streak: curStreak, best, avg: Math.round(avg*100)/100 };
  }).filter(u => u.total > 0)
    .sort((a,b) => b.streak - a.streak || b.total - a.total || a.avg - b.avg || a.nm.localeCompare(b.nm))
    .slice(0, 50);
  res.json({ board });
}));

// ---- ANÁLISIS: promedios por jugador sobre sus últimas N partidas (polígono comparativo) ----
// Todo sale de la DB (sin llamadas a Riot). Las filas de los jugadores del challenge se cargan una vez
// y se cachean 5 min; de ahí se arma cualquier ventana (N) y modo de cuentas:
//   top   = solo la cuenta más alta de cada jugador      all = todas las cuentas (smurfs aparte)
//   merge = main + smurfs combinadas en un solo jugador
// Las partidas anuladas y los remakes no entran en los promedios (las anuladas sí se listan, marcadas).
let AN_ROWS = { at: 0, byPuuid: null };
async function analysisRows(){
  if (AN_ROWS.byPuuid && Date.now() - AN_ROWS.at < 300000) return AN_ROWS.byPuuid;
  const rows = await q(`
    SELECT m.puuid, m.match_id id, m.champion champ, m.position pos, m.win, coalesce(m.kills,0) k, coalesce(m.deaths,0) d, coalesce(m.assists,0) a,
           coalesce(m.cs,0) cs, coalesce(m.gold,0) gold, coalesce(m.damage,0) dmg, coalesce(m.vision,0) vis, coalesce(m.champ_level,0) lvl,
           coalesce(m.duration,0) dur, m.game_end, coalesce(m.voided,false) voided, coalesce(m.no_lp,false) no_lp,
           m.cs10, m.cs_adv, m.lvl_lead, m.solo_kills, tk.tk
    FROM match_participants m
    JOIN (SELECT match_id, team_id, sum(coalesce(kills,0))::int tk FROM match_participants GROUP BY 1,2) tk
      ON tk.match_id = m.match_id AND tk.team_id = m.team_id
    WHERE m.is_tournament=true AND coalesce(m.puuid,'')<>'' AND coalesce(m.duration,0) >= 300
    ORDER BY m.game_end DESC NULLS LAST`);
  const by = {};
  for (const r of rows){
    (by[r.puuid] = by[r.puuid] || []).push({ id: r.id, champ: r.champ || '', pos: (r.pos || '').toUpperCase(), win: !!r.win, k: +r.k, d: +r.d, a: +r.a,
      cs: +r.cs, gold: +r.gold, dmg: +r.dmg, vis: +r.vis, lvl: +r.lvl, dur: +r.dur, end: Number(r.game_end) || 0, voided: !!r.voided, noLp: !!r.no_lp,
      cs10: r.cs10 == null ? null : +r.cs10, csadv: r.cs_adv == null ? null : +r.cs_adv, lvllead: r.lvl_lead == null ? null : +r.lvl_lead,
      solok: r.solo_kills == null ? null : +r.solo_kills, tk: +r.tk || 0 });
  }
  AN_ROWS = { at: Date.now(), byPuuid: by };
  return by;
}
// Jugadores (dueños) y sus cuentas presentes en el ranking, según el modo pedido.
async function analysisEntities(mode){
  const snap = (liveSnapshot().players || []).filter(p => p.puuid);
  const rid2puuid = await ridPuuidMap();
  const owner = {}, nick = {};
  try {
    for (const u of await q("SELECT id, nickname, lower(riotid) rid FROM users WHERE coalesce(riotid,'')<>''")){
      nick['u' + u.id] = (u.nickname || '').trim(); const pu = rid2puuid[u.rid]; if (pu) owner[pu] = 'u' + u.id; }
    for (const s of await q("SELECT user_id, lower(riotid) rid FROM smurfs WHERE coalesce(riotid,'')<>''")){ const pu = rid2puuid[s.rid]; if (pu) owner[pu] = 'u' + s.user_id; }
  } catch {}
  const linkMain = {};
  try { for (const l of await q('SELECT smurf_riotid, main_riotid FROM smurf_links')) linkMain[normRid(l.smurf_riotid)] = normRid(l.main_riotid); } catch {}
  const ownerOf = p => owner[p.puuid] || ('r:' + (linkMain[normRid(p.rid)] || normRid(p.rid)));
  const groups = {};
  snap.forEach((p, i) => { const o = ownerOf(p); (groups[o] = groups[o] || []).push({ p, pos: i + 1, abs: absLPof(p.tier, p.div, p.lp) || 0 }); });
  const out = [];
  for (const o in groups){
    const accts = groups[o].slice().sort((a, b) => b.abs - a.abs || a.pos - b.pos), best = accts[0];
    const name = nick[o] || best.p.nm || (best.p.rid || '').split('#')[0];
    const ent = (a, puuids, key, smurf) => ({ key, nm: name, rid: a.p.rid, accts: accts.map(x => x.p.rid), smurf, pos: a.pos,
      tier: a.p.tier || 'UNRANKED', div: a.p.div || '', lp: a.p.lp || 0, abs: a.abs || null, puuids });
    if (mode === 'all') accts.forEach((a, i) => out.push(ent(a, [a.p.puuid], normRid(a.p.rid), i > 0)));
    else if (mode === 'merge') out.push(ent(best, accts.map(a => a.p.puuid), 'o:' + o, false));
    else out.push(ent(best, [best.p.puuid], normRid(best.p.rid), false));
  }
  return out.sort((a, b) => a.pos - b.pos);
}
const anMode = v => (v === 'all' || v === 'merge') ? v : 'top';
// Rol principal (el más jugado) y partidas que CUENTAN para las estadísticas: a quien no es support
// no se le cuentan las partidas que jugó de support (suelen ser autofill y distorsionan CS, daño, etc.).
// Rol del jugador: el más jugado en sus ÚLTIMAS 50 partidas (como el ranking; antes era todo el historial y una cuenta que
// pasó de top a support quedaba como top). Support → se comparan SOLO sus partidas de support; los demás roles → sin las
// partidas que jugaron de support (otro rol, otras estadísticas).
function anCounted(valid){
  const recent = valid.slice().sort((a, b) => (b.end || 0) - (a.end || 0)).filter(g => g.pos).slice(0, 50);
  const roles = {}; recent.forEach(g => { roles[g.pos] = (roles[g.pos] || 0) + 1; });
  const role = Object.keys(roles).sort((a, b) => roles[b] - roles[a])[0] || null;
  const skipSup = !!role && role !== 'UTILITY';
  const counted = role === 'UTILITY' ? valid.filter(g => g.pos === 'UTILITY') : skipSup ? valid.filter(g => g.pos !== 'UTILITY') : valid;
  return { role, skipSup, onlySup: role === 'UTILITY', counted };
}
const anGamesOf = (by, puuids) => puuids.length === 1 ? (by[puuids[0]] || [])
  : [].concat(...puuids.map(pu => by[pu] || [])).sort((a, b) => b.end - a.end);
const AN_CACHE = {};
// ================= CONFESIONES ANÓNIMAS (solo org) =================
// Nadie ve quién escribió qué: el id del autor queda guardado solo para el límite de envíos y por si hay que moderar.
const CONF_HITS = new Map();   // uid -> [timestamps]
// ---- LeagueUch Awards 2026: votación de la org (cada jugador vota 1 por categoría; no a sí mismo). Resultados solo admin. ----
const LU_AWARDS = [
  { id:'leagueuch',  name:'LeagueUch del año',        icon:'🏆', desc:'No es el mejor jugador: es quien mejor representa el espíritu de la organización.' },
  { id:'mochila',    name:'La mochila más pesada',    icon:'🎒', desc:'Al que más hubo que cargar en la espalda.' },
  { id:'victima',    name:'Mayor víctima',            icon:'🎯', desc:'El blanco favorito de todas las bromas.' },
  { id:'coach',      name:'Mejor coach',              icon:'🧠', desc:'Explica, enseña y te hace mejor jugador.' },
  { id:'staff',      name:'Mejor staff',              icon:'🛠️', desc:'Quien más se la juega para que la org funcione.', only:[15, 12, 4, 16] },   // Sunless, vijseia, Lacosabuena y Elba (users.id)
  { id:'companero',  name:'Mejor teammate',           icon:'🤝', desc:'En la Grieta: el que siempre quieres en tu equipo.' },
  { id:'amigo',      name:'Mejor amigo',              icon:'💙', desc:'Quien te cae mejor, dentro y fuera del juego.' },
  { id:'duo',        name:'Dúo inseparable',          icon:'👯', desc:'Dos que nunca hacen cola por separado.', duo:true },
  { id:'gracioso',   name:'Más gracioso',             icon:'😂', desc:'El que más risas sacó en el Discord.' },
  { id:'mental',     name:'Mental inquebrantable',    icon:'🧘', desc:'Nada lo tiltea. Ni un 0/10 en lane.' },
  { id:'cristal',    name:'Mental de cristal',        icon:'💔', desc:'Se rompe con el primer first blood.' },
  { id:'troll',      name:'Troll de las SoloQ',       icon:'🤡', desc:'Picks, builds y jugadas que nadie entiende.' },
  { id:'toxico',     name:'Más tóxico',               icon:'☢️', desc:'Chat de todos, siempre encendido.' },
  { id:'mentalista', name:'Más mentalista',           icon:'🔮', desc:'Siempre tiene una teoría sobre el mental.' },
  { id:'pala',       name:'Más alérgico a la pala',   icon:'🪏', desc:'Le hace el quite a la pala como nadie.' },
];
// Candidatos de la org sin cuenta en la página: id negativo fijo (queda guardado en los votos, no cambiarlo).
const LU_GUESTS = [{ id: -1, nickname: 'Yutsero', avatar: 'https://ddragon.leagueoflegends.com/cdn/16.24.1/img/champion/Blitzcrank.png' }, { id: -2, nickname: 'Dekai' }, { id: -3, nickname: 'Pumajuego' }];
const LU_NO_NOMINEE = new Set([30]);   // Watonachana: puede votar, pero no se puede votar por esta cuenta
const LU_AWARDS_BY_ID = Object.fromEntries(LU_AWARDS.map(a => [a.id, a]));
// Vista previa: por ahora solo la ven estos usuarios (1 = SionAntisionista, 13 = Maio, 8 = matotomatoxd). Al resto se le abre con la gala.
const LU_AWARDS_PREVIEW = new Set([1, 13, 8]);
// La gala (video → Wrapped → votación → mejor clip) se abre sola a la hora guardada en tool_state 'awards:gala'
// (tools/awards-gala.js). Antes de esa hora solo la ven las vistas previas.
const LU_WRAPPED_PREVIEW = new Set([1]);   // recorrido completo antes de abrir: solo SionAntisionista
async function luGala(uid){
  const r = await q1("SELECT data FROM tool_state WHERE id='awards:gala'"), d = (r && r.data) || {};
  const open = !!d.opensAt && Date.now() >= Date.parse(d.opensAt);
  // Al abrir, los votos de prueba (anteriores a la hora de apertura) dejan de contar: todos parten de cero
  const closed = open && !!d.closesAt && Date.now() >= Date.parse(d.closesAt);   // cerrada: no se reciben más votos; video, Wrapped y clips se siguen viendo
  return { open, closed, closesAt: d.closesAt || null, since: open ? new Date(d.opensAt) : new Date(0), video: d.video || null, clips: Array.isArray(d.clips) ? d.clips : [], full: !!uid && (open || LU_WRAPPED_PREVIEW.has(uid)), vote: !!uid && (open || LU_AWARDS_PREVIEW.has(uid)) };
}
// Las listas con fotos pesan ~700 KB: se leen de la base una vez por minuto y no una vez por persona (todos entran a la misma hora)
const LU_MEMO = {};
function luMemo(k, sql){ const m = LU_MEMO[k]; if (m && Date.now() - m.at < 60000) return m.p;
  const p = q(sql); LU_MEMO[k] = { at: Date.now(), p }; p.catch(() => { if (LU_MEMO[k] && LU_MEMO[k].p === p) delete LU_MEMO[k]; }); return p; }
async function awardsGate(req, res, next){
  try { req.gala = await luGala(await optionalUid(req)); } catch (e) { return next(e); }
  if (req.gala.vote) return next();
  res.status(403).json({ error:'Todavía no está disponible', orgOnly: true });
}
const luOpenVote = (req, res, next) => req.gala.closed ? res.status(403).json({ error:'La votación ya cerró' }) : next();
// Papeleta completa: un voto solo cuenta si tiene TODAS las categorías (se envía de una vez con /api/awards/submit).
const luComplete = rows => LU_AWARDS.every(a => rows.some(r => r.category === a.id));
app.get('/api/awards', orgOnly, awardsGate, wrap(async (req, res) => {   // solo la org (ni siquiera las categorías son públicas)
  res.set('Cache-Control', 'private, no-store'); res.set('CDN-Cache-Control', 'no-store');
  const users = await luMemo('users', "SELECT id, nickname, avatar FROM users WHERE coalesce(nickname,'')<>'' ORDER BY lower(nickname)");
  const me = await optionalUid(req), votes = {};
  const g = req.gala, mine = await q('SELECT category, picks FROM awards_votes WHERE user_id=$1 AND updated_at >= $2', [me, g.since]);
  mine.forEach(r => { votes[r.category] = r.picks; });
  const all = await q('SELECT user_id, category FROM awards_votes WHERE updated_at >= $1', [g.since]);
  const byU = {}; all.forEach(r => (byU[r.user_id] = byU[r.user_id] || []).push(r));
  const voters = Object.values(byU).filter(luComplete).length;
  let gala = null;
  if (g.full){ const cv = await q1('SELECT ranking FROM awards_clips WHERE user_id=$1 AND updated_at >= $2', [me, g.since]), ids = g.clips.map(c => c.id);
    const media = new Set((await luMemo('media', 'SELECT id FROM awards_media')).map(r => r.id));   // clips guardados en la base: se ven sin la interfaz de YouTube encima
    gala = { preview: !g.open, closed: g.closed, closesAt: g.closesAt, video: g.video, wrapped: !!(await q1('SELECT 1 ok FROM wrapped WHERE user_id=$1', [me])), clips: g.clips.map(c => ({ id: c.id, url: c.url, title: c.title, by: c.by || null, own: media.has(c.id) })),
      clipVote: cv && cv.ranking.length === ids.length && cv.ranking.every(i => ids.includes(i)) ? cv.ranking : null }; }
  res.json({ categories: LU_AWARDS, candidates: [...users.filter(u => !LU_NO_NOMINEE.has(u.id)), ...LU_GUESTS].sort((a, b) => a.nickname.localeCompare(b.nickname, 'es', { sensitivity: 'base' })).map(u => ({ id: u.id, nick: u.nickname, avatar: u.avatar || null })), me, votes, submitted: luComplete(mine), voters, gala });
}));
const LU_CLIPS = new Map();
app.get('/api/awards/clip/:id', orgOnly, awardsGate, wrap(async (req, res) => {
  const id = String(req.params.id); if (!req.gala.full || !req.gala.clips.some(c => c.id === id)) return res.status(404).json({ error:'No existe' });
  if (!LU_CLIPS.has(id)) LU_CLIPS.set(id, q1('SELECT data FROM awards_media WHERE id=$1', [id]));
  let clip = null; try { clip = await LU_CLIPS.get(id); } catch (e) { LU_CLIPS.delete(id); throw e; }
  if (!clip){ LU_CLIPS.delete(id); return res.status(404).json({ error:'No existe' }); }
  res.set({ 'Cache-Control': 'private, max-age=86400', 'Vary': 'Authorization', 'Content-Type': 'video/mp4' }); res.send(clip.data);
}));
// Mejor clip: cada persona ordena TODOS los clips (después de enviar su votación).
app.post('/api/awards/clips', auth, orgOnly, awardsGate, luOpenVote, wrap(async (req, res) => {
  const ids = req.gala.full ? req.gala.clips.map(c => c.id) : [], rank = Array.isArray(req.body && req.body.ranking) ? req.body.ranking.map(String) : [];
  if (!ids.length) return res.status(400).json({ error:'Los clips todavía no están disponibles' });
  if (rank.length !== ids.length || new Set(rank).size !== ids.length || !rank.every(i => ids.includes(i))) return res.status(400).json({ error:'Ordena todos los clips' });
  if (!luComplete(await q('SELECT category FROM awards_votes WHERE user_id=$1 AND updated_at >= $2', [req.user.id, req.gala.since]))) return res.status(400).json({ error:'Primero envía tu votación' });
  await q('INSERT INTO awards_clips (user_id, ranking) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET ranking=EXCLUDED.ranking, updated_at=now()', [req.user.id, rank]);
  res.json({ ok:true });
}));
// Envía la papeleta COMPLETA (todas las categorías). Reemplaza la anterior si ya había votado.
app.post('/api/awards/submit', auth, orgOnly, awardsGate, luOpenVote, wrap(async (req, res) => {
  const body = (req.body && req.body.votes) || {};
  const elba = await q1("SELECT id FROM users WHERE lower(nickname)='elba'");
  const valid = new Set([...(await q('SELECT id FROM users')), ...LU_GUESTS].map(u => u.id).filter(i => !LU_NO_NOMINEE.has(i)));
  const rows = [];
  for (const cat of LU_AWARDS){
    const picks = [...new Set((Array.isArray(body[cat.id]) ? body[cat.id] : []).map(Number).filter(Number.isInteger))];
    if (!picks.length) return res.status(400).json({ error: 'Te falta votar en: ' + cat.name });
    if (picks.length !== (cat.duo ? 2 : 1)) return res.status(400).json({ error: cat.name + ': ' + (cat.duo ? 'elige a 2 jugadores' : 'elige a 1 jugador') });
    if (!cat.duo && picks.includes(req.user.id) && !(cat.id === 'mentalista' && elba)) return res.status(400).json({ error: cat.name + ': no puedes votarte a ti mismo' });
    if (cat.id === 'mentalista' && elba && picks[0] !== elba.id) return res.status(400).json({ error:'En Más mentalista solo se puede votar por Elba' });
    if (cat.only && !picks.every(i => cat.only.includes(i))) return res.status(400).json({ error: cat.name + ': solo se puede votar por el staff' });
    if (!picks.every(i => valid.has(i))) return res.status(400).json({ error: cat.name + ': jugador inválido' });
    rows.push({ cat: cat.id, picks });
  }
  // una sola sentencia (atómica): todas las categorías o ninguna
  await q(`INSERT INTO awards_votes (user_id, category, picks, updated_at)
           SELECT $1, x.cat, x.picks, now() FROM jsonb_to_recordset($2::jsonb) AS x(cat text, picks int[])
           ON CONFLICT (user_id, category) DO UPDATE SET picks=EXCLUDED.picks, updated_at=now()`, [req.user.id, JSON.stringify(rows)]);
  await q('DELETE FROM awards_votes WHERE user_id=$1 AND NOT (category = ANY($2::text[]))', [req.user.id, LU_AWARDS.map(a => a.id)]);
  res.json({ ok:true });
}));
// ---- LeagueUch Wrapped 2026: el año de cada jugador. Solo la org; se calcula con tools/wrapped-build.js. ----
app.get('/api/wrapped', orgOnly, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const me = await optionalUid(req);
  const g = await luGala(me); if (!g.full) return res.status(403).json({ error:'Todavía no está disponible', orgOnly: true });
  const people = await luMemo('wrapped', 'SELECT w.name, w.user_id, u.avatar FROM wrapped w LEFT JOIN users u ON u.id = w.user_id ORDER BY lower(w.name)');
  const mine = people.find(p => p.user_id === me), want = String(req.query.de || '').slice(0, 60), name = want || (mine && mine.name);
  const w = name && await q1('SELECT name, user_id, data, built_at FROM wrapped WHERE name=$1', [name]);
  if (want && !w) return res.status(404).json({ error:'Ese jugador no tiene Wrapped' });
  res.json({ me: mine ? mine.name : null, uid: me, preview: !g.open, people: people.map(p => ({ name: p.name, avatar: p.avatar || null })), wrapped: w ? { name: w.name, ...w.data, builtAt: w.built_at } : null, awards: true, closed: g.closed });
}));
// Música del Wrapped: solo para quien ya puede verlo. Se lee una vez de la base y queda en memoria.
const LU_MUSIC = new Map();
app.get('/api/wrapped/musica/:n', orgOnly, wrap(async (req, res) => {
  if (!(await luGala(await optionalUid(req))).full) return res.status(403).json({ error:'Todavía no está disponible' });
  const n = parseInt(req.params.n, 10) || 0;
  if (!(n > 0 && n < 10)) return res.status(404).json({ error:'No existe' });
  if (!LU_MUSIC.has(n)) LU_MUSIC.set(n, q1('SELECT data FROM wrapped_music WHERE n=$1', [n]));   // la promesa: si piden varios a la vez, se lee una sola vez
  let song = null; try { song = await LU_MUSIC.get(n); } catch (e) { LU_MUSIC.delete(n); throw e; }
  if (!song){ LU_MUSIC.delete(n); return res.status(404).json({ error:'No existe' }); }
  res.set({ 'Cache-Control': 'private, max-age=604800', 'Vary': 'Authorization', 'Content-Type': 'audio/mp4' }); res.send(song.data);
}));
// Quién ha votado en los Awards (solo superadmin). Dice quién y cuándo, nunca por quién votó.
app.get('/api/admin/awards/quien', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.user.id !== SUPER_ID) return res.status(403).json({ error: 'Solo superadmin' });
  const g = await luGala(null);
  const votes = await q('SELECT user_id, category, updated_at FROM awards_votes WHERE updated_at >= $1', [g.since]), byU = {};
  votes.forEach(r => (byU[r.user_id] = byU[r.user_id] || []).push(r));
  const clips = new Set((await q('SELECT user_id FROM awards_clips WHERE updated_at >= $1', [g.since])).map(r => r.user_id));
  const people = (await q('SELECT id, nickname FROM users WHERE org_ok IS NOT FALSE ORDER BY lower(nickname)')).map(u => {
    const v = byU[u.id] || [];
    return { nick: u.nickname, at: luComplete(v) ? new Date(Math.max(...v.map(r => +new Date(r.updated_at)))) : null, clips: clips.has(u.id) }; });
  res.json({ closesAt: g.closesAt, closed: g.closed, people });
}));
app.get('/api/admin/awards', auth, requireAdmin, wrap(async (req, res) => {
  const nick = {}; for (const u of [...(await q('SELECT id, nickname FROM users')), ...LU_GUESTS]) nick[u.id] = u.nickname;
  const g = await luGala(null), all = await q('SELECT user_id, category, picks FROM awards_votes WHERE updated_at >= $1', [g.since]);
  const byU = {}; all.forEach(r => (byU[r.user_id] = byU[r.user_id] || []).push(r));
  const done = new Set(Object.keys(byU).filter(u => luComplete(byU[u])).map(Number));
  const rows = all.filter(r => done.has(r.user_id));   // solo papeletas completas
  const out = LU_AWARDS.map(a => { const t = {};
    rows.filter(r => r.category === a.id).forEach(r => { const k = (a.duo ? [...r.picks].sort((x, y) => x - y) : r.picks).map(i => nick[i] || '?').join(' + '); t[k] = (t[k] || 0) + 1; });
    return { id: a.id, name: a.name, results: Object.entries(t).map(([who, n]) => ({ who, n })).sort((x, y) => y.n - x.n) }; });
  // clips: 5 puntos al primero, 4 al segundo… (con 5 clips)
  const gc = g.clips, cr = (await q('SELECT ranking FROM awards_clips WHERE updated_at >= $1', [g.since])).filter(r => r.ranking.length === gc.length && gc.every(c => r.ranking.includes(c.id)));
  const clips = gc.map(c => ({ id: c.id, title: c.title, by: c.by || null, points: cr.reduce((a, r) => a + gc.length - r.ranking.indexOf(c.id), 0), firsts: cr.filter(r => r.ranking[0] === c.id).length })).sort((a, b) => b.points - a.points || b.firsts - a.firsts);
  res.json({ voters: done.size, incomplete: Object.keys(byU).length - done.size, categories: out, clipVoters: cr.length, clips });
}));
app.get('/api/confessions', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const rows = await q('SELECT id, text, created_at, user_id FROM confessions ORDER BY id DESC LIMIT 200');
  res.json({ admin: !!req.user.is_admin, list: rows.map(r => ({ id: r.id, text: r.text, at: r.created_at, mine: r.user_id === req.user.id })) });
}));
app.post('/api/confessions', auth, wrap(async (req, res) => {
  const text = String((req.body && req.body.text) || '').replace(/\r/g, '').trim().slice(0, 600);
  if (text.length < 3) return res.status(400).json({ error: 'Escribe tu confesión' });
  const now = Date.now(), hits = (CONF_HITS.get(req.user.id) || []).filter(t => now - t < 30 * 60 * 1000);
  if (hits.length >= 3) return res.status(429).json({ error: 'Máximo 3 confesiones cada 30 minutos' });
  hits.push(now); CONF_HITS.set(req.user.id, hits);
  await q('INSERT INTO confessions (user_id, text) VALUES ($1, $2)', [req.user.id, text]);
  res.json({ ok: true });
}));
// borrar: el admin cualquiera; el autor la suya
app.post('/api/confessions/:id/delete', auth, wrap(async (req, res) => {
  const id = Number(req.params.id), r = await q1('SELECT user_id FROM confessions WHERE id=$1', [id]);
  if (!r) return res.status(404).json({ error: 'No existe' });
  if (!req.user.is_admin && r.user_id !== req.user.id) return res.status(403).json({ error: 'No puedes borrar esta' });
  await q('DELETE FROM confessions WHERE id=$1', [id]); res.json({ ok: true });
}));

// ================= TIER LIST DE LA ORG (solo org) =================
const TIERS = ['S', 'A', 'B', 'C', 'D'];
// integrantes: los jugadores registrados (nick + avatar) y los del ranking que aún no tienen cuenta en la web
app.get('/api/tierlist/players', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const out = [], seen = new Set(), k = r => String(r || '').toLowerCase().replace(/\s+/g, '');
  for (const u of await q("SELECT nickname, riotid, avatar FROM users WHERE coalesce(riotid, '') <> '' ORDER BY lower(nickname)")){
    if (seen.has(k(u.riotid))) continue; seen.add(k(u.riotid)); out.push({ key: k(u.riotid), nick: u.nickname || u.riotid.split('#')[0], avatar: u.avatar || null }); }
  for (const p of (liveSnapshot().players || [])){ if (isSmurf(p.rid) || seen.has(k(p.rid))) continue; seen.add(k(p.rid)); out.push({ key: k(p.rid), nick: p.nm || String(p.rid).split('#')[0], avatar: null }); }
  res.json(out);
}));
app.get('/api/tierlist', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const mine = await q1('SELECT data FROM tierlists WHERE user_id=$1', [req.user.id]);
  res.json({ mine: mine ? mine.data : null });
}));
app.post('/api/tierlist', auth, wrap(async (req, res) => {
  const { data } = tlClean(req.body && req.body.tiers, req.body && req.body.labels);
  await q('INSERT INTO tierlists (user_id, data, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (user_id) DO UPDATE SET data=$2::jsonb, updated_at=now()', [req.user.id, JSON.stringify(data)]);
  res.json({ ok: true });
}));

// Galería de tier lists publicadas (solo org)
const TLPUB_HITS = new Map();
const tlClean = (b, labels) => { const data = {}, used = new Set(); for (const t of TIERS) data[t] = (Array.isArray((b || {})[t]) ? b[t] : []).map(x => String(x).toLowerCase().slice(0, 60)).filter(x => /#/.test(x) && !used.has(x) && used.add(x)).slice(0, 200);
  // nombres de las filas (si se cambiaron "S, A, B…" por texto)
  const lb = {}; for (const t of TIERS){ const v = String(((labels || {})[t]) || '').replace(/\s+/g, ' ').trim().slice(0, 30); if (v && v !== t) lb[t] = v; }
  if (Object.keys(lb).length) data.labels = lb;
  return { data, n: used.size }; };
app.get('/api/tierlist/published', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const rows = await q('SELECT p.id, p.title, p.data, p.anonymous, p.created_at, p.user_id, u.nickname FROM tierlists_pub p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 100');
  res.json({ admin: !!req.user.is_admin, list: rows.map(r => ({ id: r.id, title: r.title, data: r.data, at: r.created_at, author: r.anonymous ? null : (r.nickname || null), mine: r.user_id === req.user.id })) });
}));
app.post('/api/tierlist/publish', auth, wrap(async (req, res) => {
  const title = String((req.body && req.body.title) || '').trim().slice(0, 80) || 'Tier list';
  const { data, n } = tlClean(req.body && req.body.tiers, req.body && req.body.labels); if (n < 2) return res.status(400).json({ error: 'Pon al menos 2 jugadores en los tiers antes de publicar' });
  const now = Date.now(), hits = (TLPUB_HITS.get(req.user.id) || []).filter(t => now - t < 30 * 60 * 1000);
  if (hits.length >= 3) return res.status(429).json({ error: 'Máximo 3 tier lists publicadas cada 30 minutos' });
  hits.push(now); TLPUB_HITS.set(req.user.id, hits);
  const r = await q1('INSERT INTO tierlists_pub (user_id, title, data, anonymous) VALUES ($1,$2,$3::jsonb,$4) RETURNING id', [req.user.id, title, JSON.stringify(data), !!(req.body && req.body.anonymous)]);
  res.json({ ok: true, id: r.id });
}));
app.post('/api/tierlist/published/:id/delete', auth, wrap(async (req, res) => {
  const id = Number(req.params.id), r = await q1('SELECT user_id FROM tierlists_pub WHERE id=$1', [id]);
  if (!r) return res.status(404).json({ error: 'No existe' });
  if (!req.user.is_admin && r.user_id !== req.user.id) return res.status(403).json({ error: 'No puedes borrar esta' });
  await q('DELETE FROM tierlists_pub WHERE id=$1', [id]); res.json({ ok: true });
}));

// ================= BUSCADOR DE RIVALES =================
// Cualquier jugador que se haya cruzado con la org: partidas en contra (y como aliado), winrate de la org contra él,
// sus campeones y quién de la org le gana más. Solo org (muestra cuentas y partidas de la org, incluidas smurfs).
const RIVAL_IDX = { at: 0, list: [] };
async function rivalIndex(){
  if (Date.now() - RIVAL_IDX.at < 10 * 60 * 1000 && RIVAL_IDX.list.length) return RIVAL_IDX.list;
  const rows = await q(`SELECT lower(regexp_replace(r.riotid, '[[:space:]]', '', 'g')) k, max(r.riotid) rid,
                               count(DISTINCT r.match_id) FILTER (WHERE o.team_id <> r.team_id)::int vs,
                               count(DISTINCT r.match_id) FILTER (WHERE o.team_id = r.team_id)::int ally
                          FROM match_participants r
                          JOIN match_participants o ON o.match_id = r.match_id AND o.is_tournament AND o.puuid <> r.puuid
                         WHERE NOT r.is_tournament AND coalesce(r.riotid, '') LIKE '%#%' AND coalesce(r.duration, 0) >= 300
                         GROUP BY 1`);
  RIVAL_IDX.list = rows.map(r => ({ k: r.k, rid: r.rid, vs: r.vs, ally: r.ally })).sort((a, b) => (b.vs + b.ally) - (a.vs + a.ally));
  RIVAL_IDX.at = Date.now(); return RIVAL_IDX.list;
}
// sugerencias mientras se escribe (por nombre o tag)
app.get('/api/rival/suggest', orgOnly, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const t = String(req.query.q || '').toLowerCase().replace(/\s+/g, '').slice(0, 40); if (t.length < 2) return res.json([]);
  const list = await rivalIndex();
  const starts = [], has = [];
  for (const r of list){ const name = r.k.split('#')[0]; if (name.startsWith(t) || r.k.startsWith(t)) starts.push(r); else if (r.k.includes(t)) has.push(r); if (starts.length >= 10) break; }
  res.json(starts.concat(has).slice(0, 10).map(r => ({ rid: r.rid, vs: r.vs, ally: r.ally })));
}));
app.get('/api/rival', orgOnly, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const k = String(req.query.rid || '').toLowerCase().replace(/\s+/g, ''); if (!/^.+#.+$/.test(k)) return res.status(400).json({ error: 'Escribe Nombre#TAG' });
  // nick del dueño de cada cuenta de la org (main, smurf o smurf vinculada)
  const nick = {}, nr = v => String(v || '').toLowerCase().replace(/\s+/g, '');
  for (const u of await q("SELECT id, nickname, riotid FROM users")) nick[nr(u.riotid)] = u.nickname;
  for (const s2 of await q("SELECT s.riotid, u.nickname FROM smurfs s JOIN users u ON u.id = s.user_id")) nick[nr(s2.riotid)] = s2.nickname;
  try { for (const l of await q("SELECT l.smurf_riotid, coalesce(u.nickname, split_part(l.main_riotid, '#', 1)) nk FROM smurf_links l LEFT JOIN users u ON lower(u.riotid) = lower(l.main_riotid)")) if (!nick[nr(l.smurf_riotid)]) nick[nr(l.smurf_riotid)] = l.nk; } catch {}
  const rows = await q(`SELECT r.match_id, r.game_end, r.duration, r.riotid r_rid, r.champion r_champ, r.position r_pos, r.win r_win, r.kills r_k, r.deaths r_d, r.assists r_a, r.team_id r_team,
                               o.riotid o_rid, o.champion o_champ, o.position o_pos, o.kills o_k, o.deaths o_d, o.assists o_a, o.team_id o_team, coalesce(o.voided, false) o_void
                          FROM match_participants r
                          JOIN match_participants o ON o.match_id = r.match_id AND o.is_tournament AND o.puuid <> r.puuid
                         WHERE NOT r.is_tournament AND lower(regexp_replace(r.riotid, '[[:space:]]', '', 'g')) = $1 AND coalesce(r.duration, 0) >= 300
                         ORDER BY r.game_end DESC`, [k]);
  if (!rows.length) return res.status(404).json({ error: 'Ese jugador no se ha cruzado con nadie de la org' });
  const games = new Map();
  for (const x of rows){
    let g = games.get(x.match_id);
    if (!g){ g = { id: x.match_id, end: +x.game_end, dur: x.duration, rival: { champ: x.r_champ, pos: x.r_pos, win: x.r_win, k: x.r_k, d: x.r_d, a: x.r_a }, vs: [], ally: [] }; games.set(x.match_id, g); }
    (x.o_team === x.r_team ? g.ally : g.vs).push({ nick: nick[nr(x.o_rid)] || String(x.o_rid || '').split('#')[0], rid: x.o_rid, champ: x.o_champ, pos: x.o_pos, k: x.o_k, d: x.o_d, a: x.o_a, voided: x.o_void });
  }
  const list = [...games.values()];
  const vsGames = list.filter(g => g.vs.length), allyGames = list.filter(g => g.ally.length && !g.vs.length);
  // org contra él: gana la org si él pierde
  const orgW = vsGames.filter(g => !g.rival.win).length;
  const champs = {}; vsGames.forEach(g => { const c = champs[g.rival.champ] = champs[g.rival.champ] || { champ: g.rival.champ, n: 0, w: 0 }; c.n++; if (g.rival.win) c.w++; });
  const byOrg = {}; vsGames.forEach(g => new Set(g.vs.map(p => p.nick)).forEach(n => { const b = byOrg[n] = byOrg[n] || { nick: n, n: 0, w: 0 }; b.n++; if (!g.rival.win) b.w++; }));
  const kda = vsGames.reduce((a, g) => ({ k: a.k + (g.rival.k || 0), d: a.d + (g.rival.d || 0), a: a.a + (g.rival.a || 0) }), { k: 0, d: 0, a: 0 });
  const posCnt = {}; list.forEach(g => { if (g.rival.pos) posCnt[g.rival.pos] = (posCnt[g.rival.pos] || 0) + 1; });
  res.json({ rid: rows[0].r_rid, total: list.length,
    vs: { games: vsGames.length, orgWins: orgW, orgLosses: vsGames.length - orgW },
    ally: { games: allyGames.length, wins: allyGames.filter(g => g.rival.win).length },
    kda: vsGames.length ? { k: +(kda.k / vsGames.length).toFixed(1), d: +(kda.d / vsGames.length).toFixed(1), a: +(kda.a / vsGames.length).toFixed(1) } : null,
    mainPos: Object.entries(posCnt).sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || null,
    champs: Object.values(champs).sort((a, b) => b.n - a.n).slice(0, 8),
    byOrg: Object.values(byOrg).sort((a, b) => b.n - a.n),
    games: list.slice(0, 200) });
}));
app.get('/api/analysis', orgOnly, wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=120');
  const raw = String(req.query.n || 'all').toLowerCase(), mode = anMode(req.query.mode);
  const n = raw === 'all' ? 0 : Math.max(5, Math.min(200, parseInt(raw, 10) || 10));
  const ck = mode + '|' + n, hit = AN_CACHE[ck];
  if (hit && Date.now() - hit.at < 300000) return res.json(hit.data);
  const by = await analysisRows(), ents = await analysisEntities(mode);
  const avg = (arr, f) => { const v = arr.map(f).filter(x => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
  const players = [];
  for (const e of ents){
    const { role, counted: all } = anCounted(anGamesOf(by, e.puuids).filter(g => !g.voided && !(g.noLp && !g.win))); if (!all.length) continue;   // sin anuladas ni derrotas mitigadas
    const gs = n ? all.slice(0, n) : all, G = gs.length, sum = f => gs.reduce((s, g) => s + f(g), 0);
    const min = sum(g => g.dur) / 60 || 1, K = sum(g => g.k), D = sum(g => g.d), A = sum(g => g.a), TK = sum(g => g.tk);
    const r1 = v => v == null ? null : Math.round(v * 10) / 10;
    players.push({ key: e.key, nm: e.nm, rid: e.rid, accts: e.accts, smurf: e.smurf, pos: e.pos, tier: e.tier, div: e.div, lp: e.lp, abs: e.abs, role,
      games: G, wr: Math.round(sum(g => g.win ? 1 : 0) / G * 1000) / 10, k: r1(K / G), d: r1(D / G), a: r1(A / G),
      kda: +((K + A) / Math.max(1, D)).toFixed(2), csmin: +(sum(g => g.cs) / min).toFixed(2), goldmin: Math.round(sum(g => g.gold) / min),
      dmgmin: Math.round(sum(g => g.dmg) / min), vismin: +(sum(g => g.vis) / min).toFixed(2), lvlmin: +(sum(g => g.lvl) / min).toFixed(3),
      kp: TK ? Math.round((K + A) / TK * 1000) / 10 : null,
      cs10: r1(avg(gs, g => g.cs10)), csadv: r1(avg(gs, g => g.csadv)), lvllead: (v => v == null ? null : +v.toFixed(2))(avg(gs, g => g.lvllead)),
      solok: (v => v == null ? null : +v.toFixed(2))(avg(gs, g => g.solok)) });
  }
  const data = { n: n || 'all', mode, players };
  AN_CACHE[ck] = { at: Date.now(), data };
  res.json(data);
}));
// Detalle de un jugador: últimas 60 partidas (con ±PL y participación) y su pool de campeones completo.
app.get('/api/analysis/detail', orgOnly, wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=120');
  const mode = anMode(req.query.mode), key = String(req.query.key || '');
  const e = (await analysisEntities(mode)).find(x => x.key === key);
  if (!e) return res.json({ games: [], champs: [] });
  const by = await analysisRows(), all = anGamesOf(by, e.puuids);
  const { skipSup, onlySup, counted } = anCounted(all.filter(g => !g.voided && !(g.noLp && !g.win)));
  const lpByEnd = {};
  try { const blob = await matchesBlob(); e.puuids.forEach(pu => ((blob && blob[pu] && blob[pu].lpGames) || []).forEach(g => { if (g.end && !g.pending) lpByEnd[g.end] = g.delta; })); } catch {}
  const games = all.slice(0, 60).map(g => {
    const dl = lpByEnd[g.end]; let lp = null;
    if (g.noLp) lp = 0; else if (dl != null && ((g.win && dl >= 0) || (!g.win && dl <= 0))) lp = dl;
    return { id: g.id, champ: g.champ, pos: g.pos, win: g.win, k: g.k, d: g.d, a: g.a, cs: g.cs, gold: g.gold, dmg: g.dmg, vis: g.vis, lvl: g.lvl,
      dur: g.dur, end: g.end, voided: g.voided, off: !g.voided && ((skipSup && g.pos === 'UTILITY') || (onlySup && g.pos !== 'UTILITY')), lp, kp: g.tk ? Math.round((g.k + g.a) / g.tk * 100) : null };
  });
  const cm = {};
  counted.filter(g => g.champ).forEach(g => { const c = cm[g.champ] || (cm[g.champ] = { champ: g.champ, games: 0, wins: 0, k: 0, d: 0, a: 0 });
    c.games++; if (g.win) c.wins++; c.k += g.k; c.d += g.d; c.a += g.a; });
  const champs = Object.values(cm).sort((a, b) => b.games - a.games || b.wins - a.wins).slice(0, 25)
    .map(c => ({ champ: c.champ, games: c.games, wr: Math.round(c.wins / c.games * 100), kda: +((c.k + c.a) / Math.max(1, c.d)).toFixed(2) }));
  res.json({ games, champs, total: counted.length });
}));

// ================= HERRAMIENTAS · ORGANIZADOR DE 5v5 =================
// Salas: quien crea una recibe un enlace para invitar; los jugadores se unen y el anfitrión (el
// creador, o un admin) sortea dos equipos de elo parecido, con roles al azar o todos fuera de su rol,
// y opcionalmente un campeón al azar jugable en ese rol. Cada jugador puede cambiar su campeón un
// número limitado de veces. Las salas EXPIRAN tras 3 h sin actividad.
// El estado vive en memoria (una sola instancia) y se respalda en la DB para sobrevivir reinicios.
const FV_ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];
const FV_SIZE = 10;
const FV_TTL = 3 * 3600 * 1000;      // una sala vive 3 h desde su última actividad
const FV_MAX_ROOMS = 40;
const fvRand = n => crypto.randomInt(n);
const fvShuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--){ const j = fvRand(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const fvCode = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 6; i++) s += A[fvRand(A.length)]; return s; };   // sin 0/O/1/I
let FV_ROOMS = null;   // code -> sala
async function fvRooms(){
  if (!FV_ROOMS){
    FV_ROOMS = {};
    try { for (const r of await q("SELECT data FROM tool_state WHERE id LIKE '5v5:%'")) if (r.data && r.data.code) FV_ROOMS[r.data.code] = r.data; } catch {}
  }
  // limpia las expiradas (memoria y DB)
  const now = Date.now();
  for (const c of Object.keys(FV_ROOMS)) if ((FV_ROOMS[c].expiresAt || 0) <= now){ delete FV_ROOMS[c]; q("DELETE FROM tool_state WHERE id=$1", ['5v5:' + c]).catch(() => {}); }
  return FV_ROOMS;
}
// Guarda la sala y RENUEVA su vencimiento (cada acción cuenta como actividad).
async function fvSave(st){
  st.v = (st.v || 0) + 1; st.expiresAt = Date.now() + FV_TTL;
  try { await q("INSERT INTO tool_state (id, data, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data=$2::jsonb, updated_at=now()", ['5v5:' + st.code, JSON.stringify(st)]); } catch {}
}
// Sala pedida en la solicitud (?room= o body.room). Responde 404 si no existe o ya expiró.
async function fvRoom(req, res){
  const code = String((req.query && req.query.room) || (req.body && req.body.room) || '').trim().toUpperCase();
  const st = code ? (await fvRooms())[code] : null;
  if (!st){ res.status(404).json({ error: 'La sala no existe o ya expiró' }); return null; }
  return st;
}
// Campeones jugables por rol, sacados de las partidas guardadas: cuenta todo campeón con al menos 25
// partidas en esa posición (así entran picks poco comunes pero jugables, como Tahm Kench top). Cache 6 h.
const FV_EXTRA = { TOP: ['Janna'] };   // id de Data Dragon del campeón, por rol
let FV_POOL = { at: 0, data: null };
async function fvChampPool(){
  if (FV_POOL.data && Date.now() - FV_POOL.at < 6 * 3600 * 1000) return FV_POOL.data;
  const pool = {}; FV_ROLES.forEach(r => { pool[r] = []; });
  for (const r of await q(`SELECT upper(position) pos, champion, count(*)::int n FROM match_participants
      WHERE coalesce(position,'')<>'' AND coalesce(champion,'')<>'' AND coalesce(duration,0) >= 300 GROUP BY 1,2 HAVING count(*) >= 25`))
    if (pool[r.pos]) pool[r.pos].push(r.champion);
  // picks agregados a mano: jugables en ese rol aunque casi nadie los juegue en las partidas guardadas
  for (const role in FV_EXTRA) FV_EXTRA[role].forEach(c => { if (pool[role] && !pool[role].includes(c)) pool[role].push(c); });
  FV_POOL = { at: Date.now(), data: pool };
  return pool;
}
// Datos de un jugador a partir de su entidad del ranking (cuenta más alta + rol habitual).
async function fvFromEntity(e, uid){
  const by = await analysisRows(), valid = anGamesOf(by, e.puuids).filter(g => !g.voided && !(g.noLp && !g.win) && g.pos);
  const cnt = {}; valid.forEach(g => { cnt[g.pos] = (cnt[g.pos] || 0) + 1; });
  const main = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || null;
  const roles = {}; Object.keys(cnt).forEach(r => { roles[r] = Math.round(cnt[r] / valid.length * 100) / 100; });
  return { id: e.key, uid: uid || null, nick: e.nm, rid: e.rid, tier: e.tier, div: e.div, lp: e.lp, abs: e.abs, main, roles };
}
async function fvPlayerForUser(u){
  const rids = new Set([normRid(u.riotid)]);
  for (const s of await q('SELECT riotid FROM smurfs WHERE user_id=$1', [u.id])) rids.add(normRid(s.riotid));
  const e = (await analysisEntities('top')).find(x => x.accts.some(a => rids.has(normRid(a))));
  if (e){ const p = await fvFromEntity(e, u.id); p.nick = (u.nickname || '').trim() || p.nick; return p; }
  return { id: 'u' + u.id, uid: u.id, nick: (u.nickname || '').trim() || (u.riotid || '').split('#')[0], rid: u.riotid || '', tier: 'UNRANKED', div: '', lp: 0, abs: null, main: null };
}
const fvIsHost = (st, u) => !!u && (u.is_admin || (st.host != null && st.host === u.id));
// ¿es admin? Se consulta cada 5 min por usuario: la sala se refresca cada pocos segundos y no vale
// una consulta a la DB por cada refresco.
const FV_ADMIN = {};
async function fvAdmin(uid){
  const c = FV_ADMIN[uid]; if (c && Date.now() - c.at < 300000) return c.v;
  let v = false; try { const u = await q1('SELECT is_admin FROM users WHERE id=$1', [uid]); v = !!(u && u.is_admin); } catch {}
  FV_ADMIN[uid] = { at: Date.now(), v }; return v;
}
async function fvView(st, uid){
  let me = null;
  if (uid){ const p = st.players.find(x => x.uid === uid);
    me = { uid, id: p ? p.id : null, host: fvIsHost(st, { id: uid, is_admin: await fvAdmin(uid) }) }; }
  // Selección oculta: los campeones del otro equipo NO se envían al navegador (no basta con no
  // dibujarlos). Quien no está en ningún equipo —espectador, o un admin mirando— no ve ninguno.
  let draw = st.draw;
  if (draw && draw.champs && draw.hidden){
    const myTeam = me && me.id ? draw.teams.findIndex(t => t.players.some(p => p.id === me.id)) : -1;
    draw = { ...draw, teams: draw.teams.map((t, i) => i === myTeam ? t : { ...t, players: t.players.map(p => ({ ...p, champ: null, used: [], secret: true })) }) };
  }
  return { ...st, draw, size: FV_SIZE, remakeVotes: FV_REMAKE_VOTES, me };
}
// Crear sala: el creador queda como anfitrión y dentro de ella. Si ya tiene una sala viva, se le devuelve esa.
app.post('/api/5v5/create', auth, wrap(async (req, res) => {
  const rooms = await fvRooms();
  let st = Object.values(rooms).find(r => r.owner === req.user.id);
  if (!st){
    if (Object.keys(rooms).length >= FV_MAX_ROOMS) return res.status(400).json({ error: 'Hay demasiadas salas abiertas; intenta más tarde' });
    let code; do { code = fvCode(); } while (rooms[code]);
    st = { code, v: 0, owner: req.user.id, host: req.user.id, createdAt: Date.now(), players: [], settings: { teamMode: 'elo', roleMode: 'random', champs: false, rerolls: 1, hidden: false }, draw: null };
    st.players.push(await fvPlayerForUser(req.user));
    rooms[code] = st;
  }
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
app.get('/api/5v5', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const st = await fvRoom(req, res); if (!st) return;
  res.json(await fvView(st, await optionalUid(req)));
}));
app.post('/api/5v5/join', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  const p = await fvPlayerForUser(req.user);
  const ex = st.players.find(x => x.id === p.id || x.uid === req.user.id);
  if (st.queue && !ex) return res.status(403).json({ error: 'Esta sala salió de la cola: solo entran los 10 que aceptaron' });
  if (ex){ ex.uid = req.user.id; }
  else { if (st.players.length >= FV_SIZE) return res.status(400).json({ error: 'La sala está llena' }); st.players.push(p); }
  // el anfitrión pasa a quien entra solo si no hay ninguno presente (y no es el creador de la sala)
  if (!st.queue && (st.host == null || (st.host !== st.owner && !st.players.some(x => x.uid === st.host)))) st.host = req.user.id;
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
// Sacar a un jugador (uno mismo, o cualquiera si eres anfitrión). Al cambiar la sala se anula el sorteo.
app.post('/api/5v5/leave', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  const id = String((req.body && req.body.id) || '');
  const target = id ? st.players.find(x => x.id === id) : st.players.find(x => x.uid === req.user.id);
  if (!target) return res.json(await fvView(st, req.user.id));
  if (target.uid !== req.user.id && !fvIsHost(st, req.user)) return res.status(403).json({ error: 'Solo el anfitrión puede sacar a otros' });
  st.players = st.players.filter(x => x !== target); if (!st.queue) st.draw = null;
  if (!st.queue && st.host === target.uid){ const nx = st.players.find(x => x.uid); st.host = nx ? nx.uid : null; }
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
// El anfitrión agrega a mano a alguien del ranking (para quienes no han iniciado sesión).
app.post('/api/5v5/add', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  if (!fvIsHost(st, req.user) && (st.host != null || st.queue)) return res.status(403).json({ error: 'Solo el anfitrión puede agregar jugadores' });
  if (st.players.length >= FV_SIZE) return res.status(400).json({ error: 'La sala está llena' });
  const key = String((req.body && req.body.key) || '');
  const e = (await analysisEntities('top')).find(x => x.key === key);
  if (!e) return res.status(400).json({ error: 'Jugador no encontrado' });
  if (st.players.some(x => x.id === e.key)) return res.status(400).json({ error: 'Ese jugador ya está en la sala' });
  st.players.push(await fvFromEntity(e, null)); st.draw = null;
  if (st.host == null) st.host = req.user.id;
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
app.post('/api/5v5/settings', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  const b = req.body || {};
  if (!fvIsHost(st, req.user)) return res.status(403).json({ error: 'Solo el anfitrión cambia las opciones' });
  if (b.teamMode === 'elo' || b.teamMode === 'random') st.settings.teamMode = b.teamMode;
  if (b.roleMode === 'random' || b.roleMode === 'off' || b.roleMode === 'main') st.settings.roleMode = b.roleMode;
  if (typeof b.champs === 'boolean') st.settings.champs = b.champs;
  if (typeof b.hidden === 'boolean') st.settings.hidden = b.hidden;
  if (b.rerolls != null) st.settings.rerolls = Math.max(0, Math.min(20, parseInt(b.rerolls, 10) || 0));
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
// Vaciar: saca a todos y borra el sorteo, pero la sala (y su enlace) sigue viva.
app.post('/api/5v5/reset', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  if (!fvIsHost(st, req.user)) return res.status(403).json({ error: 'Solo el anfitrión puede vaciar la sala' });
  st.players = []; st.draw = null; st.host = st.owner;
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
// Cerrar: elimina la sala; el enlace deja de funcionar.
app.post('/api/5v5/close', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  if (!fvIsHost(st, req.user)) return res.status(403).json({ error: 'Solo el anfitrión puede cerrar la sala' });
  delete (await fvRooms())[st.code];
  try { await q("DELETE FROM tool_state WHERE id=$1", ['5v5:' + st.code]); } catch {}
  res.json({ ok: true, closed: true });
}));
// Sorteo: equipos de elo parecido + roles + (opcional) campeones.
// Devuelve un mensaje de error, o null si sorteó (deja el resultado en st.draw).
async function fvDoDraw(st){
  const P = st.players;
  if (P.length !== FV_SIZE) return `Se necesitan ${FV_SIZE} jugadores (hay ${P.length})`;
  // A quien no tiene elo conocido se le asigna la mediana del resto, para no desbalancear el reparto.
  const known = P.map(p => p.abs).filter(v => v != null).sort((a, b) => a - b);
  const med = known.length ? known[Math.floor(known.length / 2)] : 0;
  const elo = P.map(p => p.abs != null ? p.abs : med);
  // Las 126 formas de repartir 10 jugadores en 5 y 5; se sortea entre las más parejas.
  const splits = [];
  (function rec(start, pick){
    if (pick.length === 5){ const B = [...Array(10).keys()].filter(i => !pick.includes(i));
      const sa = pick.reduce((s, i) => s + elo[i], 0), sb = B.reduce((s, i) => s + elo[i], 0);
      splits.push({ A: pick, B, sa, sb, diff: Math.abs(sa - sb) }); return; }
    for (let i = start; i < 10; i++) rec(i + 1, pick.concat(i));
  })(1, [0]);
  splits.sort((a, b) => a.diff - b.diff);
  // 'elo' = se sortea entre los repartos más parejos; 'random' = cualquier reparto, sin mirar el elo.
  const anyTeams = st.settings.teamMode === 'random';
  // Parejos: entre los repartos a no más de 100 PL totales (20 por jugador) del mejor posible, y nunca
  // menos de 8 opciones, para que el sorteo no dé siempre los mismos equipos.
  let balanced = splits.filter(s => s.diff <= splits[0].diff + 100); if (balanced.length < 8) balanced = splits.slice(0, 8);
  // Las 120 formas de repartir los 5 roles en un equipo, y qué tan bien calza cada jugador con su rol.
  const perms = []; (function pm(a, r){ if (!r.length){ perms.push(a); return; } r.forEach((x, i) => pm(a.concat(x), r.filter((_, j) => j !== i))); })([], FV_ROLES);
  const fit = (team, pr) => team.reduce((sc, i, k) => sc + (P[i].roles ? (P[i].roles[pr[k]] || 0) : (P[i].main === pr[k] ? 1 : 0)), 0);
  const bestFit = team => Math.max(...perms.map(pr => fit(team, pr)));
  // Priorizando roles: entre los repartos parejos se prefieren los que dejan a más gente en lo suyo
  // (p.ej. que no caigan tres ADC en el mismo equipo). No aplica al modo totalmente al azar.
  if (!anyTeams && st.settings.roleMode === 'main'){
    const scored = balanced.map(sp => ({ sp, f: bestFit(sp.A) + bestFit(sp.B) })), top = Math.max(...scored.map(x => x.f));
    balanced = scored.filter(x => x.f >= top - 0.25).map(x => x.sp);
  }
  const cand = anyTeams ? splits : balanced;
  const S = cand[fvRand(cand.length)];
  const teamsIdx = fvRand(2) ? [S.A, S.B] : [S.B, S.A];
  const rolesFor = team => {
    if (st.settings.roleMode === 'main'){
      // Priorizar roles: el reparto en que el equipo juega lo más posible en lo que suele jugar. Vale más
      // el rol principal; si dos lo comparten, el otro va a su siguiente rol más jugado. Empates al azar.
      const top = bestFit(team), ok = perms.filter(pr => fit(team, pr) >= top - 1e-9);
      return ok[fvRand(ok.length)];
    }
    if (st.settings.roleMode !== 'off') return fvShuffle(FV_ROLES);
    const hits = pr => team.reduce((s, i, k) => s + (P[i].main && P[i].main === pr[k] ? 1 : 0), 0);
    const best = Math.min(...perms.map(hits)), ok = perms.filter(pr => hits(pr) === best);
    return ok[fvRand(ok.length)];
  };
  const pool = st.settings.champs ? await fvChampPool() : null;
  const taken = new Set();   // un campeón no puede repetirse en toda la partida (ni en el equipo rival)
  const teams = teamsIdx.map(team => {
    const pr = rolesFor(team);
    const players = team.map((i, k) => {
      let champ = null;
      if (pool){ const opts = (pool[pr[k]] || []).filter(c => !taken.has(c)); champ = opts.length ? opts[fvRand(opts.length)] : null; if (champ) taken.add(champ); }
      return { id: P[i].id, role: pr[k], champ, used: champ ? [champ] : [], left: st.settings.rerolls };
    }).sort((a, b) => FV_ROLES.indexOf(a.role) - FV_ROLES.indexOf(b.role));
    const sum = team.reduce((s, i) => s + elo[i], 0);
    return { avg: Math.round(sum / team.length), players };
  });
  st.draw = { at: Date.now(), diff: S.diff, teamMode: anyTeams ? 'random' : 'elo', roleMode: st.settings.roleMode, champs: !!pool, hidden: !!pool && !!st.settings.hidden, teams, votes: [] };
  return null;
}
app.post('/api/5v5/draw', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  if (!fvIsHost(st, req.user)) return res.status(403).json({ error: 'Solo el anfitrión puede sortear' });
  const err = await fvDoDraw(st); if (err) return res.status(400).json({ error: err });
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
// Votación de remake: cada jugador de la sala puede votar (o quitar su voto). Con MÁS de 5 votos
// —o sea, 6 de los 10— el sorteo se rehace solo con las mismas opciones, y los votos vuelven a cero.
const FV_REMAKE_VOTES = 6;
app.post('/api/5v5/remake', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  if (!st.draw) return res.status(400).json({ error: 'Aún no hay sorteo' });
  const me = st.players.find(p => p.uid === req.user.id);
  if (!me) return res.status(403).json({ error: 'Solo los jugadores de la sala pueden votar' });
  const votes = Array.isArray(st.draw.votes) ? st.draw.votes : (st.draw.votes = []);
  const i = votes.indexOf(me.id); if (i >= 0) votes.splice(i, 1); else votes.push(me.id);
  let remade = false;
  if (votes.length >= FV_REMAKE_VOTES){ const err = await fvDoDraw(st); if (err) return res.status(400).json({ error: err }); remade = true; }
  await fvSave(st); res.json({ ...(await fvView(st, req.user.id)), remade });
}));
app.post('/api/5v5/reveal', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  if (!fvIsHost(st, req.user)) return res.status(403).json({ error: 'Solo el anfitrión puede revelar los campeones' });
  if (st.draw) st.draw.hidden = false;
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));
// Cambiar el campeón propio: sale otro del mismo rol que no le haya salido antes ni tenga otro
// jugador de la partida (de cualquiera de los dos equipos).
app.post('/api/5v5/reroll', auth, wrap(async (req, res) => {
  const st = await fvRoom(req, res); if (!st) return;
  const id = String((req.body && req.body.id) || '');
  if (!st.draw || !st.draw.champs) return res.status(400).json({ error: 'No hay campeones sorteados' });
  const team = st.draw.teams.find(t => t.players.some(p => p.id === id)), slot = team && team.players.find(p => p.id === id);
  const pl = st.players.find(p => p.id === id);
  if (!slot || !pl) return res.status(400).json({ error: 'Jugador no encontrado en el sorteo' });
  if (pl.uid !== req.user.id && !fvIsHost(st, req.user)) return res.status(403).json({ error: 'Solo puedes cambiar tu propio campeón' });
  if (st.draw.hidden && pl.uid !== req.user.id){
    const mine = st.players.find(p => p.uid === req.user.id);
    if (!mine || !team.players.some(p => p.id === mine.id)) return res.status(403).json({ error: 'Con selección oculta solo puedes cambiar campeones de tu equipo' });
  }
  if (slot.left <= 0) return res.status(400).json({ error: 'No te quedan cambios' });
  const inGame = new Set(st.draw.teams.flatMap(t => t.players).filter(p => p !== slot).map(p => p.champ).filter(Boolean));
  const opts = ((await fvChampPool())[slot.role] || []).filter(c => !slot.used.includes(c) && !inGame.has(c));
  if (!opts.length) return res.status(400).json({ error: 'No quedan campeones disponibles para ese rol' });
  slot.champ = opts[fvRand(opts.length)]; slot.used.push(slot.champ); slot.left--;
  await fvSave(st); res.json(await fvView(st, req.user.id));
}));

// ---- Cola pública del 5v5: cada uno busca partida; con 10 en cola salta "partida encontrada" (20 s para
// aceptar). Si aceptan todos se arma una sala sin anfitrión, ya sorteada (parejos en elo, roles y campeones
// al azar, 1 cambio). Quien no acepta sale de la cola; los que aceptaron vuelven a la cola con su lugar.
// Quien cierra la página sale de la cola a los 45 s. El estado se respalda en tool_state ('5v5q').
const FVQ_ACCEPT_MS = 20000, FVQ_IDLE_MS = 45000, FVQ_KEY = process.env.RK_LOCAL ? null : '5v5q';
let FVQ = null, FVQ_LOCK = Promise.resolve();
const fvqSerial = fn => { const run = FVQ_LOCK.then(fn); FVQ_LOCK = run.catch(() => {}); return run; };
async function fvqState(){
  if (!FVQ){ FVQ = { queue: [], pending: null, last: {} };
    if (FVQ_KEY) try { const r = await q1('SELECT data FROM tool_state WHERE id=$1', [FVQ_KEY]); if (r && r.data) FVQ = { ...FVQ, ...r.data, last: r.data.last || {} }; } catch {}
    const now = Date.now(); FVQ.queue.forEach(e => { e.seen = now; }); }   // tras un reinicio, nadie se cae de la cola por inactivo
  return FVQ;
}
async function fvqSave(){ if (!FVQ_KEY) return;
  try { await q("INSERT INTO tool_state (id, data, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data=$2::jsonb, updated_at=now()", [FVQ_KEY, JSON.stringify(FVQ)]); } catch {} }
async function fvqCreateRoom(uids){
  const rooms = await fvRooms(); let code; do { code = fvCode(); } while (rooms[code]);
  const st = { code, v: 0, owner: null, host: null, queue: true, createdAt: Date.now(), players: [], settings: { teamMode: 'elo', roleMode: 'random', champs: true, rerolls: 1, hidden: false }, draw: null };
  for (const uid of uids){ const u = await q1('SELECT id, riotid, nickname FROM users WHERE id=$1', [uid]); if (u) st.players.push(await fvPlayerForUser(u)); }
  rooms[code] = st;
  if (st.players.length === FV_SIZE) await fvDoDraw(st);
  await fvSave(st); return code;
}
function fvqTick(){ return fvqSerial(async () => {
  const s = await fvqState(), now = Date.now(); let ch = false;
  const inPend = new Set(s.pending ? s.pending.uids : []);
  const n0 = s.queue.length; s.queue = s.queue.filter(e => inPend.has(e.uid) || now - (e.seen || 0) < FVQ_IDLE_MS); if (s.queue.length !== n0) ch = true;
  if (s.pending){ const p = s.pending;
    if (p.accepted.length >= p.uids.length){
      const code = await fvqCreateRoom(p.uids), set = new Set(p.uids);
      s.queue = s.queue.filter(e => !set.has(e.uid)); p.uids.forEach(u => { s.last[u] = { code, at: now }; }); s.pending = null; ch = true;
    } else if (p.declined.length || now > p.deadline){
      const out = new Set(p.declined.length ? p.declined : p.uids.filter(u => !p.accepted.includes(u)));
      s.queue = s.queue.filter(e => !out.has(e.uid)); s.pending = null; ch = true;
    }
  }
  if (!s.pending && s.queue.length >= FV_SIZE){
    const uids = s.queue.slice().sort((a, b) => a.since - b.since).slice(0, FV_SIZE).map(e => e.uid);
    s.pending = { id: fvCode(), uids, accepted: [], declined: [], deadline: now + FVQ_ACCEPT_MS }; ch = true;
  }
  for (const u of Object.keys(s.last)) if (now - s.last[u].at > FV_TTL){ delete s.last[u]; ch = true; }
  if (ch) await fvqSave();
  return s;
}); }
function fvqView(s, uid){
  const out = { now: Date.now(), size: FV_SIZE, count: s.queue.length, inQueue: false, since: null, pending: null, room: null };
  if (!uid) return out;
  const e = s.queue.find(x => x.uid === uid); if (e){ out.inQueue = true; out.since = e.since; }
  const p = s.pending; if (p && p.uids.includes(uid)) out.pending = { id: p.id, deadline: p.deadline, accepted: p.accepted.length, total: p.uids.length, iAccepted: p.accepted.includes(uid) };
  if (s.last[uid]) out.room = s.last[uid].code;
  return out;
}
app.get('/api/5v5/queue', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const uid = await optionalUid(req), s = await fvqState();
  const e = uid && s.queue.find(x => x.uid === uid); if (e) e.seen = Date.now();
  res.json(fvqView(await fvqTick(), uid));
}));
app.post('/api/5v5/queue/join', auth, wrap(async (req, res) => {
  const uid = req.user.id;
  await fvqSerial(async () => { const s = await fvqState(), now = Date.now();
    if (!s.queue.some(x => x.uid === uid)) s.queue.push({ uid, since: now, seen: now });
    delete s.last[uid]; await fvqSave(); });
  res.json(fvqView(await fvqTick(), uid));
}));
app.post('/api/5v5/queue/leave', auth, wrap(async (req, res) => {
  const uid = req.user.id;
  await fvqSerial(async () => { const s = await fvqState();
    if (s.pending && s.pending.uids.includes(uid) && !s.pending.declined.includes(uid)) s.pending.declined.push(uid);
    s.queue = s.queue.filter(x => x.uid !== uid); await fvqSave(); });
  res.json(fvqView(await fvqTick(), uid));
}));
app.post('/api/5v5/queue/accept', auth, wrap(async (req, res) => {
  const uid = req.user.id, yes = !(req.body && req.body.accept === false);
  const err = await fvqSerial(async () => { const s = await fvqState(), p = s.pending;
    if (!p || !p.uids.includes(uid)) return 'No hay partida por aceptar';
    if (yes){ if (!p.accepted.includes(uid)) p.accepted.push(uid); } else if (!p.declined.includes(uid)) p.declined.push(uid);
    await fvqSave(); return null; });
  if (err) return res.status(400).json({ error: err });
  res.json(fvqView(await fvqTick(), uid));
}));
// la cola avanza aunque nadie esté mirando (vencimiento de la aceptación, inactivos)
setInterval(() => { if (FVQ) fvqTick().catch(() => {}); }, 2000).unref();

// ================= HERRAMIENTAS · RANKED (cola interna con ranking propio) =================
// Los jugadores eligen rol principal/secundario y entran a una cola. Al juntarse 10 hay que aceptar
// (como en el LoL); después se arma la sala con equipos parejos por MMR, se hace el pick/ban igual
// por turnos como en torneo (cada jugador banea uno; bans y picks en dos fases) y al terminar los jugadores votan quién ganó.
// Ranking como el del LoL: Hierro→Diamante con 4 divisiones de 100 PL, y Maestro+ con PL abiertos.
// Todos parten en Maestro con 0 PL. El estado vive en memoria y se respalda en la DB.
const RK_ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];
const RK_START = 2800;                         // Maestro, 0 PL (en puntos absolutos de liga)
const RK_SIZE = 10;
const RK_READY_MS = 30000, RK_BAN_MS = 30000, RK_PICK_MS = 30000;
// Gracia: el reloj que se ve llega a 0, pero el turno se cierra unos segundos despues (como en el LoL),
// para que quien aprieta "fijar" en el ultimo segundo no termine con un campeon al azar.
const RK_GRACE_MS = 3000;
// Cambio de campeón: se puede pedir hasta 30 s después de fijarlo (lo acepta el rival). Por eso, tras el último pick
// hay una fase final de 30 s antes de cerrar el draft.
const RK_PICKCHG_MS = 30000, RK_FINAL_MS = 30000;
// Preparación: 1 min al inicio para ponerse de acuerdo. Solo en esa fase se pueden cambiar los roles.
const RK_PREP_MS = 60000;
const RK = { ready: false, players: new Map(), queue: new Map(), pending: new Map(), matches: new Map(), byUser: new Map(), last: new Map(), pseq: 1 };
const RK_TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND'], RK_DIVS = ['IV', 'III', 'II', 'I'];
// Rango visible a partir de los puntos absolutos: 400 por liga (4 divisiones de 100) hasta Diamante I;
// desde 2800 es Maestro (Gran Maestro con 300 PL, Retador con 500 PL).
// La ladder SUBE en general (no es suma cero): se gana más de lo que se pierde (base +23 / -17, o sea +3 PL por partida
// para alguien con 50% de victorias) y el MMR sube lo mismo por partida jugada, para que el ajuste PL↔MMR no lo anule.
// Con 60% de victorias son ~+7 PL por partida: de Diamante IV a Maestro en ~57 partidas y a Retador en ~130.
const RK_WIN_BASE = 23, RK_LOSS_BASE = 17, RK_DRIFT = 3;
function rkRank(abs){
  abs = Math.max(0, Math.round(abs));
  if (abs >= 2800){ const lp = abs - 2800; return { tier: lp >= 500 ? 'CHALLENGER' : lp >= 300 ? 'GRANDMASTER' : 'MASTER', div: '', lp, abs }; }
  const ti = Math.floor(abs / 400), rem = abs - ti * 400, di = Math.floor(rem / 100);
  return { tier: RK_TIERS[ti], div: RK_DIVS[di], lp: rem - di * 100, abs };
}
// Broma temporal y reversible: rango que SE MUESTRA para un jugador en la Ranked interna (tabla, su perfil y el draft).
// No cambia su LP/MMR real ni el emparejamiento. tool_state 'rk:joke' = { uid, abs, until }; se apaga sola al llegar a
// 'until'. Para quitarla antes: DELETE FROM tool_state WHERE id='rk:joke'.
let RK_JOKE = null;
async function rkLoadJoke(){ try { const r = await q1("SELECT data FROM tool_state WHERE id='rk:joke'"); RK_JOKE = r && r.data && r.data.until > Date.now() ? r.data : null; } catch {} }
rkLoadJoke(); setInterval(rkLoadJoke, 60000);
const rkShowLp = (uid, lp) => (RK_JOKE && RK_JOKE.uid === uid && RK_JOKE.until > Date.now()) ? RK_JOKE.abs : lp;
// Peso del voto: quien vota mal seguido pesa menos y, si insiste, pierde el voto.
const rkVoteWeight = strikes => strikes >= 4 ? 0 : strikes >= 2 ? 0.5 : 1;
// Carga inicial (una sola vez; quien llegue mientras carga espera la misma promesa, así nadie ve la cola vacía al arrancar).
function rkInit(){ if (!RK.initP) RK.initP = rkInitLoad(); return RK.initP; }
async function rkInitLoad(){
  RK.ready = true;
  try { for (const r of await q('SELECT * FROM ranked_players')) RK.players.set(r.user_id, { uid: r.user_id, role1: r.role1, role2: r.role2, mmr: +r.mmr, lp: +r.lp, wins: r.wins | 0, losses: r.losses | 0, strikes: r.strikes | 0,
    gMain: r.g_main | 0, gSec: r.g_sec | 0, gOff: r.g_off | 0, gFill: r.g_fill | 0, lastOff: !!r.last_off }); } catch {}
  if (RK_LOCAL){ console.log('Ranked en modo local (RK_LOCAL=1): no se cargan salas reales ni la cola'); return; }
  // Migración (una sola vez): antes se partía en Diamante IV (2400); ahora en Maestro (2800). A quienes ya jugaron se
  // les suman los 400 PL (y 400 de MMR), así conservan lo que ganaron o perdieron; también el rango guardado en cada partida.
  try { if (!(await q1("SELECT 1 FROM tool_state WHERE id='rk:mig:master'"))){
    await q("INSERT INTO tool_state (id, data, updated_at) VALUES ('rk:mig:master', '{}'::jsonb, now()) ON CONFLICT (id) DO NOTHING");
    for (const p of RK.players.values()){ if (p.uid < 0) continue; p.lp += 400; p.mmr += 400; await rkSavePlayer(p); }
    for (const r of await q('SELECT id, data FROM ranked_matches')){ const d = r.data; let ch = false;
      for (const c of Object.values(d.lpChanges || {})) if (c && c.lp != null){ c.lp += 400; ch = true; }
      for (const t of d.teams || []){ if (t.avgMmr != null){ t.avgMmr += 400; ch = true; } for (const p of t.players || []){ if (p.lp != null) p.lp += 400; if (p.mmr != null) p.mmr += 400; } }
      if (ch) await q('UPDATE ranked_matches SET data=$2::jsonb WHERE id=$1', [r.id, JSON.stringify(d)]); }
    console.log('Ranked: migración a Maestro aplicada (+400 PL a ' + [...RK.players.values()].filter(p => p.uid > 0).length + ' jugadores)'); } } catch (e) { console.error('migración Maestro:', e.message); }
  try { for (const r of await q("SELECT id, data FROM ranked_matches WHERE status IN ('draft','playing','dispute')")){ const m = r.data; m.id = r.id; RK.matches.set(m.id, m); rkUids(m).forEach(u => RK.byUser.set(u, m.id)); } } catch {}
  try { const r = await q1("SELECT data FROM tool_state WHERE id='rk:queue' AND updated_at > now() - interval '3 hours'");
    for (const e of (r && Array.isArray(r.data) ? r.data : [])) if (e && Number.isFinite(e.uid) && !RK.byUser.has(e.uid)) RK.queue.set(e.uid, { uid: e.uid, since: e.since || Date.now() });
    _rkQueueSig = [...RK.queue.values()].map(e => e.uid + ':' + e.since).sort().join(','); } catch {}
  try { await q("DELETE FROM tool_state WHERE id LIKE 'rksim:%' AND updated_at < now() - interval '3 hours'");
    for (const r of await q("SELECT data FROM tool_state WHERE id LIKE 'rksim:%'")){ const m = r.data; if (!m || m.id == null || rkUids(m).some(u => RK.byUser.has(u))) continue;
      RK.matches.set(m.id, m); rkUids(m).forEach(u => RK.byUser.set(u, m.id)); } } catch {}
  for (const u of [...RK.queue.keys()]) if (RK.byUser.has(u)) RK.queue.delete(u);   // quien ya está en una sala no sigue en cola
}
const rkUids = m => m.teams.flatMap(t => t.players.map(p => p.uid));
// La cola se respalda en tool_state cada vez que cambia y se recupera al arrancar: así un deploy/reinicio del
// servidor no saca a nadie de la cola (antes había que volver a buscar partida después de cada commit).
let _rkQueueSig = null;
function rkSaveQueue(){
  if (RK_LOCAL) return;
  const list = [...RK.queue.values()].map(e => ({ uid: e.uid, since: e.since })), sig = list.map(e => e.uid + ':' + e.since).sort().join(',');
  if (sig === _rkQueueSig) return; _rkQueueSig = sig;
  q("INSERT INTO tool_state (id, data, updated_at) VALUES ('rk:queue', $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data=$1::jsonb, updated_at=now()", [JSON.stringify(list)]).catch(() => {});
}
function rkPlayer(uid){
  let p = RK.players.get(uid);
  if (!p){ p = { uid, role1: null, role2: null, mmr: RK_START, lp: RK_START, wins: 0, losses: 0, strikes: 0, gMain: 0, gSec: 0, gOff: 0, gFill: 0, lastOff: false }; RK.players.set(uid, p); }
  return p;
}
async function rkSavePlayer(p){
  if (p.uid < 0) return;                       // jugadores ficticios del modo prueba: solo en memoria
  if (RK_LOCAL) return;                        // pruebas locales: no tocar los perfiles reales
  try { await q(`INSERT INTO ranked_players (user_id, role1, role2, mmr, lp, wins, losses, strikes, g_main, g_sec, g_off, g_fill, last_off, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
    ON CONFLICT (user_id) DO UPDATE SET role1=$2, role2=$3, mmr=$4, lp=$5, wins=$6, losses=$7, strikes=$8, g_main=$9, g_sec=$10, g_off=$11, g_fill=$12, last_off=$13, updated_at=now()`,
    [p.uid, p.role1, p.role2, p.mmr, Math.round(p.lp), p.wins, p.losses, p.strikes, p.gMain | 0, p.gSec | 0, p.gOff | 0, p.gFill | 0, !!p.lastOff]); } catch {}
}
async function rkSaveMatch(m){
  // Sala de prueba: no va a ranked_matches (ni a la tabla), pero se respalda en tool_state para que un reinicio del
  // servidor (un deploy) no la borre a mitad del draft. Se borra al terminar o anularse.
  if (m.sim && RK_LOCAL){ if (m.id == null) m.id = -Date.now(); return; }
  if (!m.sim && RK_LOCAL){ if (m.id == null) m.id = -Date.now(); return; }   // modo local: nada a la base
  if (m.sim){ if (m.id == null) m.id = -Date.now();
    try { if (m.status === 'done' || m.status === 'cancelled') await q('DELETE FROM tool_state WHERE id=$1', ['rksim:' + m.id]);
          else await q("INSERT INTO tool_state (id, data, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data=$2::jsonb, updated_at=now()", ['rksim:' + m.id, JSON.stringify(m)]); } catch {}
    return; }
  try {
    if (m.id == null){ const r = await q1('INSERT INTO ranked_matches (status, data) VALUES ($1, $2::jsonb) RETURNING id', [m.status, JSON.stringify(m)]); m.id = r ? r.id : -Date.now(); }
    await q('UPDATE ranked_matches SET status=$2, data=$3::jsonb, ended_at=$4 WHERE id=$1', [m.id, m.status, JSON.stringify(m), m.endedAt ? new Date(m.endedAt) : null]);
  } catch { if (m.id == null) m.id = -Date.now(); }
}
// Nick y Riot ID de cada usuario (cache 5 min).
let RK_USERS = { at: 0, map: new Map() };
async function rkUsers(){
  if (Date.now() - RK_USERS.at < 300000) return RK_USERS.map;
  const map = new Map();
  try { for (const u of await q('SELECT id, nickname, riotid, is_admin FROM users')) map.set(u.id, { nick: (u.nickname || '').trim() || (u.riotid || '').split('#')[0], rid: u.riotid || '', admin: !!u.is_admin }); } catch {}
  try { for (const x of await q('SELECT id, nickname, riotid FROM ext_users')) map.set(RK_EXT + x.id, { nick: (x.nickname || '').trim() || (x.riotid || '').split('#')[0], rid: x.riotid || '', admin: false, external: true }); } catch {}
  RK_BOTS.forEach(b => map.set(b, rkBotUser(b)));
  RK_USERS = { at: Date.now(), map }; return map;
}
// Campeones válidos para el draft (id y nombre desde Data Dragon; si falla, los de las partidas guardadas).
let RK_CHAMPS = { at: 0, list: null };
async function rkChamps(){
  if (RK_CHAMPS.list && Date.now() - RK_CHAMPS.at < 12 * 3600 * 1000) return RK_CHAMPS.list;
  let list = null;
  try { const ver = (liveSnapshot().ddragonVersion) || '16.15.1';
    const r = await fetch(`https://ddragon.leagueoflegends.com/cdn/${ver}/data/es_MX/champion.json`); if (r.ok){ const j = await r.json(); list = Object.values(j.data).filter(c => /^[A-Za-z]+$/.test(c.id)).map(c => ({ id: c.id, name: c.name })); } } catch {}   // fuera variantes de modos ("Jade_Ahri"): salían repetidos
  if (!list || !list.length){ try { list = (await q("SELECT DISTINCT champion c FROM match_participants WHERE coalesce(champion,'')<>''")).map(r => ({ id: r.c, name: r.c })); } catch { list = RK_CHAMPS.list || []; } }
  list.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  RK_CHAMPS = { at: Date.now(), list }; return list;
}
// Preferencia de un jugador por un rol: 1 = principal, 0.6 = secundario, 0.5 = "relleno", 0 = fuera de lo que pidió.
const rkPref = (p, role) => p.role1 === role ? 1 : p.role2 === role ? 0.6 : (p.role1 === 'FILL' || p.role2 === 'FILL') ? 0.5 : 0;
const rkPrefName = v => v >= 1 ? 'main' : v >= 0.6 ? 'sec' : v >= 0.5 ? 'fill' : 'auto';
// Reparto justo de roles: cada jugador tiene memoria de qué le tocó (principal / secundario / fuera de rol).
// Quien ha quedado seguido en su secundario o fuera de rol pesa más al repartir, así que el sistema prefiere
// darle su rol a él y mandar a otro (que suele tener suerte) al secundario o a rellenar. Quien quedó fuera de rol
// en su última partida tiene protección extra (como el "autofill protection" del LoL).
// Las tasas se suavizan (se suman 3 partidas "neutras") para que una sola partida no cambie todo.
function rkFillStats(p){
  const n = (p.gMain | 0) + (p.gSec | 0) + (p.gOff | 0) + (p.gFill | 0), d = n + 3;
  return { n, main: n ? (p.gMain | 0) / n : 0, sec: n ? (p.gSec | 0) / n : 0, off: n ? (p.gOff | 0) / n : 0, fill: n ? (p.gFill | 0) / n : 0,
    weight: 1 + 2.5 * ((p.gOff | 0) / d) + 1 * ((p.gSec | 0) / d) + (p.lastOff ? 1.5 : 0) };
}
// Arma la sala: entre las 126 formas de repartir 10 jugadores y todas las asignaciones de roles, elige la
// que mejor combina "cada uno en lo que pidió" (ponderado por su prioridad de arriba) con equipos de MMR parejo
// (un rol bien asignado vale 60 MMR).
// Partidas en curso con un jugador sin nombre/Riot ID (se creó la sala antes de que su cuenta entrara a la lista de
// nombres): se completan desde la base. Sin Riot ID tampoco se podía casar el resultado con la partida de Riot.
let RK_FIX_AT = 0;
async function rkFixNames(){
  if (Date.now() - RK_FIX_AT < 30000) return; RK_FIX_AT = Date.now();
  const live = [...RK.matches.values()].filter(m => m && ['draft', 'playing', 'dispute'].includes(m.status));
  const bad = p => p && p.uid > 0 && (!p.rid || /^Jugador \d+$/.test(p.nick || ''));
  if (!live.some(m => m.teams.some(t => t.players.some(bad)))) return;
  RK_USERS.at = 0; const users = await rkUsers();
  for (const m of live){ let ch = false;
    m.teams.forEach(t => t.players.forEach(p => { if (!bad(p)) return; const u = users.get(p.uid); if (u && u.rid){ p.nick = u.nick; p.rid = u.rid; ch = true; } }));
    if (ch){ await rkSaveMatch(m); console.log('Ranked: nombres completados en la partida #' + m.id); } }
}
async function rkCreateMatch(uids){
  let users = await rkUsers();
  if (uids.some(u => u > 0 && !users.has(u))){ RK_USERS.at = 0; users = await rkUsers(); }   // cuenta recién creada: refresca la lista
  const P = uids.map(uid => { const p = rkPlayer(uid), u = users.get(uid) || { nick: 'Jugador ' + uid, rid: '' }; return { uid, nick: u.nick, rid: u.rid, mmr: p.mmr, lp: p.lp, role1: p.role1, role2: p.role2, w: rkFillStats(p).weight }; });
  const perms = []; (function pm(a, r){ if (!r.length){ perms.push(a); return; } r.forEach((x, i) => pm(a.concat(x), r.filter((_, j) => j !== i))); })([], RK_ROLES);
  const bestPerm = team => { let bs = -Infinity, opts = []; for (const pr of perms){ const sc = team.reduce((s, i, k) => s - (1 - rkPref(P[i], pr[k])) * P[i].w, 0); if (sc > bs + 1e-9){ bs = sc; opts = [pr]; } else if (Math.abs(sc - bs) < 1e-9) opts.push(pr); } return { sc: bs, pr: opts[fvRand(opts.length)] }; };
  let best = null, bestScore = -Infinity;
  (function rec(start, pick){
    if (pick.length === 5){ const B = [...Array(10).keys()].filter(i => !pick.includes(i));
      const a = bestPerm(pick), b = bestPerm(B), diff = Math.abs(pick.reduce((s, i) => s + P[i].mmr, 0) - B.reduce((s, i) => s + P[i].mmr, 0)) / 5;
      const score = (a.sc + b.sc) * 60 - diff + Math.random() * 0.01;
      if (score > bestScore){ bestScore = score; best = { A: pick, B, pa: a.pr, pb: b.pr }; } return; }
    for (let i = start; i < 10; i++) rec(i + 1, pick.concat(i));
  })(1, [0]);
  const mk = (idx, pr, side) => ({ side, avgMmr: Math.round(idx.reduce((s, i) => s + P[i].mmr, 0) / 5),
    players: idx.map((i, k) => ({ uid: P[i].uid, nick: P[i].nick, rid: P[i].rid, role: pr[k], pref: rkPrefName(rkPref(P[i], pr[k])), mmr: P[i].mmr, lp: P[i].lp }))
      .sort((x, y) => RK_ROLES.indexOf(x.role) - RK_ROLES.indexOf(y.role)) });
  // El equipo con menos elo (rango promedio; si empatan, MMR) va al lado rojo. Empate total: al azar.
  const avg = (idx, k) => idx.reduce((s, i) => s + P[i][k], 0) / idx.length;
  const dLp = avg(best.A, 'lp') - avg(best.B, 'lp'), dMmr = avg(best.A, 'mmr') - avg(best.B, 'mmr');
  const flip = dLp !== 0 ? dLp < 0 : dMmr !== 0 ? dMmr < 0 : fvRand(2) === 1;   // flip = A va a rojo
  const blue = mk(flip ? best.B : best.A, flip ? best.pb : best.pa, 'blue'), red = mk(flip ? best.A : best.B, flip ? best.pa : best.pb, 'red');
  // Draft por turnos, como en torneo (azul = equipo de la izquierda). El orden dentro de cada equipo es al azar
  // y vale para banear y para elegir; dos compañeros pueden intercambiar sus turnos (ver /api/ranked/swap).
  //   bans  A R A R A R  →  picks A · RR · AA · R  →  bans A R A R  →  picks R · AA · R
  // Cada pick es su propio turno con su propio tiempo (en un doble pick, primero uno y después el otro).
  const bo = fvShuffle(blue.players.map(p => p.uid)), ro = fvShuffle(red.players.map(p => p.uid));
  const bb = bo, rb = ro;
  const B = u => ({ t: 'ban', u: [u] }), K = (...u) => ({ t: 'pick', u });
  const seq = [B(bb[0]), B(rb[0]), B(bb[1]), B(rb[1]), B(bb[2]), B(rb[2]), K(bo[0]), K(ro[0]), K(ro[1]), K(bo[1]), K(bo[2]), K(ro[2]),
               B(bb[3]), B(rb[3]), B(bb[4]), B(rb[4]), K(ro[3]), K(bo[3]), K(bo[4]), K(ro[4])];
  const assigned = {}; [blue, red].forEach(t => t.players.forEach(p => { assigned[p.uid] = p.pref; }));
  const m = { id: null, sim: uids.some(u => u < 0), status: 'draft', createdAt: Date.now(), teams: [blue, red], assigned,
    draft: { phase: 'prep', deadline: Date.now() + RK_PREP_MS, bans: {}, locked: {}, step: 0, picks: {}, seq, swaps: {}, hover: {}, banHover: {}, roleSwaps: {}, banReq: {}, banChanged: {} }, kicks: {},
    lobby: null, votes: {}, winner: null, resolvedBy: null, lpChanges: {} };
  await rkSaveMatch(m);
  RK.matches.set(m.id, m); uids.forEach(u => { RK.byUser.set(u, m.id); RK.queue.delete(u); });
  return m;
}
// Cambio de lado: en la preparación, el equipo rojo (el de menos elo) puede votar para jugar en azul; con 4 de 5
// votos los equipos intercambian lados. Cada jugador toma el turno equivalente del otro lado (el 1° en banear del
// rojo pasa a ser el 1° del azul, etc.).
const RK_SIDE_NEED = 4;
function rkSwapSides(m){
  const d = m.draft, [blue, red] = m.teams, side = u => blue.players.some(p => p.uid === u) ? 'blue' : 'red';
  const order = s => d.seq.filter(x => x.t === 'ban').flatMap(x => x.u).filter(u => side(u) === s);
  const bo = order('blue'), ro = order('red'), mate = {};
  bo.forEach((u, i) => { mate[u] = ro[i]; mate[ro[i]] = u; });
  d.seq.forEach(x => { x.u = x.u.map(u => mate[u] != null ? mate[u] : u); });
  red.side = 'blue'; blue.side = 'red'; m.teams = [red, blue];
  d.sideSwapped = true; d.sideVotes = [];
}
// Borra las selecciones (sin fijar) de campeones que ya fueron baneados o elegidos.
function rkPurgeHovers(d){
  const taken = new Set([...Object.values(d.bans || {}).filter(Boolean), ...Object.values(d.picks || {})]);
  for (const k of ['hover', 'banHover']) for (const u of Object.keys(d[k] || {})) if (taken.has(d[k][u])) delete d[k][u];
}
const rkTeamOf = (m, uid) => m.teams.find(t => t.players.some(p => p.uid === uid));
const rkSlot = (m, uid) => { for (const t of m.teams){ const p = t.players.find(x => x.uid === uid); if (p) return p; } return null; };
// Avanza el draft cuando el turno terminó o se acabó el tiempo. Quien no banea a tiempo pierde su ban; a quien
// no elige se le asigna un campeón al azar jugable en su rol (para no cancelar la sala por un despistado).
// Las revisiones de una misma sala van en fila (una termina antes de que empiece la otra). Antes corrían en paralelo
// (la del latido de cada segundo y la de quien acababa de fijar campeón) y, como el paso de picks espera la lista de
// campeones, las dos avanzaban un turno: se saltaba el siguiente entero (p.ej. los 2 picks del rojo).
const RK_ADV = new Map();
function rkAdvance(m){
  const prev = RK_ADV.get(m.id) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => rkAdvanceOnce(m));
  RK_ADV.set(m.id, run);
  run.finally(() => { if (RK_ADV.get(m.id) === run) RK_ADV.delete(m.id); }).catch(() => {});
  return run;
}
async function rkAdvanceOnce(m){
  const d = m.draft; let changed = false;
  if (m.status !== 'draft') return false;
  if (!d.seq){ await rkCancel(m, 'formato antiguo'); return true; }
  while (m.status === 'draft'){
    if (d.phase === 'prep'){
      if (Date.now() < d.deadline) break;
      d.phase = d.seq[d.step].t; d.deadline = Date.now() + (d.phase === 'ban' ? RK_BAN_MS : RK_PICK_MS); d.roleSwaps = {};
      changed = true; continue;
    }
    if (d.phase === 'final'){
      if (Date.now() < d.deadline) break;
      d.phase = 'done'; d.deadline = null; m.status = 'playing'; m.playingAt = Date.now(); d.banReq = {}; d.roleSwaps = {}; d.swaps = {}; d.pickReq = {}; d.trades = {};
      m.lobby = { name: 'SQC-' + String(Math.abs(m.id)).slice(-3).padStart(3, '0'), pass: String(1000 + fvRand(9000)) };
      changed = true; break;
    }
    const st = d.seq[d.step], done = u => st.t === 'ban' ? d.locked[u] : d.picks[u];
    if (!(st.u.every(done) || Date.now() >= d.deadline + RK_GRACE_MS)) break;
    // se acabo el tiempo: se fija lo que tenia seleccionado (si sigue libre); si no, ban vacio / campeon al azar
    const takenNow = () => new Set([...Object.values(d.bans).filter(Boolean), ...Object.values(d.picks)]);
    if (st.t === 'ban') st.u.forEach(u => { if (!d.locked[u]){ const h = (d.banHover || {})[u]; d.locked[u] = true; d.bans[u] = h && !takenNow().has(h) ? h : null; } });
    else if (st.u.some(u => !d.picks[u])){   // solo si falta alguien (si ya eligieron todos, no hay nada que esperar)
      const at = d.step, pool = await fvChampPool(), valid = (await rkChamps()).map(c => c.id), byRole = await rkChampRoles();
      if (d.step !== at || m.status !== 'draft') continue;   // por si algo cambió mientras se esperaba
      for (const u of st.u){ if (d.picks[u]) continue;
        const taken = takenNow(), h = (d.hover || {})[u];
        d.pickAt = d.pickAt || {}; d.pickAt[u] = Date.now();
        if (h && !taken.has(h)){ d.picks[u] = h; continue; }
        const role = rkSlot(m, u).role;
        let opts = byRole.filter(c => c.roles.includes(role) && !taken.has(c.id)).map(c => c.id);
        if (!opts.length) opts = (pool[role] || []).filter(c => !taken.has(c)); if (!opts.length) opts = valid.filter(c => !taken.has(c));
        d.picks[u] = opts[fvRand(opts.length)]; rkSlot(m, u).auto = true; }
    }
    d.step++; changed = true; rkPurgeHovers(d);
    if (d.step >= d.seq.length){ d.phase = 'final'; d.deadline = Date.now() + RK_FINAL_MS; }
    else { d.phase = d.seq[d.step].t; d.deadline = Date.now() + (d.phase === 'ban' ? RK_BAN_MS : RK_PICK_MS); }
  }
  if (changed) await rkSaveMatch(m);
  return changed;
}
// Cierra la partida: reparte MMR y PL, y anota quién votó bien o mal.
async function rkResolve(m, winner, by){
  const [blue, red] = m.teams, eBlue = 1 / (1 + Math.pow(10, (red.avgMmr - blue.avgMmr) / 400));
  m.winner = winner; m.resolvedBy = by; m.status = 'done'; m.endedAt = Date.now();
  if (m.sim){   // sala de prueba: se muestra el resultado, pero no se mueven PL, MMR ni faltas de nadie
    for (const t of m.teams) for (const s of t.players){ const won = t.side === winner, lp = rkPlayer(s.uid).lp;
      RK.last.set(s.uid, { matchId: m.id, won, delta: won ? RK_WIN_BASE : -RK_LOSS_BASE, before: lp, after: lp, at: m.endedAt, by, sim: true }); }
    try { await q('DELETE FROM tool_state WHERE id=$1', ['rksim:' + m.id]); } catch {}
    RK.matches.delete(m.id); rkUids(m).forEach(u => RK.byUser.delete(u)); return;
  }
  for (const t of m.teams){
    const won = t.side === winner, e = t.side === 'blue' ? eBlue : 1 - eBlue;
    for (const s of t.players){ const p = rkPlayer(s.uid);
      const pf = m.assigned && m.assigned[s.uid], lastOffBefore = !!p.lastOff;   // memoria de roles (lo que asignó el emparejamiento)
      if (pf){ if (pf === 'main') p.gMain = (p.gMain | 0) + 1; else if (pf === 'sec') p.gSec = (p.gSec | 0) + 1; else if (pf === 'fill') p.gFill = (p.gFill | 0) + 1; else p.gOff = (p.gOff | 0) + 1; p.lastOff = pf === 'auto'; }
      const gap = (p.mmr - p.lp) / 25;          // quien tiene más MMR que rango sube más rápido (y al revés)
      const delta = won ? Math.max(12, Math.min(35, Math.round(RK_WIN_BASE + gap + (0.5 - e) * 10)))
                        : -Math.max(8, Math.min(30, Math.round(RK_LOSS_BASE - gap + (e - 0.5) * 10)));
      const before = p.lp, mmrDelta = 40 * ((won ? 1 : 0) - e) + RK_DRIFT, strikesBefore = p.strikes; p.lp = Math.max(0, p.lp + delta); p.mmr = p.mmr + mmrDelta;
      if (won) p.wins++; else p.losses++;
      const v = m.votes[s.uid]; if (v){ if (v === winner) p.strikes = Math.max(0, p.strikes - 1); else p.strikes++; }
      m.lpChanges[s.uid] = { delta: p.lp - before, lp: p.lp, voted: v || null, ok: v ? v === winner : null, mmr: mmrDelta, won, strikes: strikesBefore, pf: pf || null, lastOff: lastOffBefore };
      await rkSavePlayer(p);
      RK.last.set(s.uid, { matchId: m.id, won, delta: p.lp - before, before, after: p.lp, at: m.endedAt, by });
    }
  }
  await rkSaveMatch(m); RK.matches.delete(m.id); rkUids(m).forEach(u => RK.byUser.delete(u)); RK_HIST.at = 0;
}
async function rkCancel(m, by, kicked){
  m.status = 'cancelled'; m.resolvedBy = by; m.endedAt = Date.now(); if (kicked != null) m.kicked = kicked;
  const kn = kicked != null ? (rkSlot(m, kicked) || {}).nick : null;
  rkUids(m).forEach(u => RK.last.set(u, { matchId: m.id, cancelled: true, kicked: kn, wasMe: u === kicked, at: m.endedAt, by }));
  await rkSaveMatch(m); RK.matches.delete(m.id); rkUids(m).forEach(u => RK.byUser.delete(u));
}
// Cambio de turno entre dos compañeros: solo se intercambian los turnos (de ban y/o de pick) que AMBOS tienen
// todavía por delante; un turno en curso o ya jugado no se toca (así nadie banea dos veces ni se queda sin elegir).
function rkSwapTypes(m, a, b){
  const d = m.draft; if (m.status !== 'draft' || !d.seq) return [];
  const from = d.phase === 'prep' ? d.step : d.step + 1;
  const pend = (u, t) => d.seq.some((x, i) => i >= from && x.t === t && x.u.includes(u));
  return ['ban', 'pick'].filter(t => pend(a, t) && pend(b, t));
}
function rkDoSwap(m, a, b){
  const d = m.draft, types = rkSwapTypes(m, a, b);
  const from = d.phase === 'prep' ? d.step : d.step + 1;
  d.seq.forEach((x, i) => { if (i >= from && types.includes(x.t)) x.u = x.u.map(u => u === a ? b : u === b ? a : u); });
  rkSyncBans(m);
  return types;
}
// El orden de bans sigue al orden de picks: tras un cambio de turno, los bans que faltan (los que aún no empiezan) se
// reparten entre quienes todavía no banean, en el orden en que eligen. Así el ban no queda pegado al orden inicial.
function rkSyncBans(m){
  const d = m.draft; if (!d.seq) return;
  const from = d.phase === 'prep' ? d.step : d.step + 1, cur = d.phase === 'prep' ? null : d.seq[d.step];
  for (const t of m.teams){
    const mine = new Set(t.players.map(p => p.uid));
    const pickOrder = d.seq.filter(x => x.t === 'pick').flatMap(x => x.u).filter(u => mine.has(u));
    const busy = new Set(cur && cur.t === 'ban' ? cur.u : []);   // quien está baneando ahora conserva su turno
    const free = pickOrder.filter(u => !d.locked[u] && !busy.has(u));
    const slots = d.seq.map((x, i) => i).filter(i => i >= from && d.seq[i].t === 'ban' && mine.has(d.seq[i].u[0]));
    slots.forEach((i, k) => { if (free[k] != null) d.seq[i].u = [free[k]]; });
  }
}
// Expulsión por votación: si 9 de los 10 marcan al mismo jugador (troleo, o jugar algo distinto a lo elegido),
// la partida se cancela sin cambios de PL.
const RK_KICK_NEED = 9;
async function rkKickVote(m, voter, target, on){
  m.kicks = m.kicks || {}; const v = new Set(m.kicks[target] || []); if (on === false) v.delete(voter); else v.add(voter); m.kicks[target] = [...v];
  if (v.size >= RK_KICK_NEED){ await rkCancel(m, 'expulsion', target); return true; }
  await rkSaveMatch(m); return false;
}
// Recuento ponderado. Gana quien supera la mitad del peso total; si ya votaron todos los que pueden y
// nadie la supera (p.ej. 5 contra 5), queda "en disputa" y lo resuelve un admin.
async function rkCheckVotes(m){
  const uids = rkUids(m), w = u => rkVoteWeight(rkPlayer(u).strikes), total = uids.reduce((s, u) => s + w(u), 0);
  const sum = side => uids.reduce((s, u) => s + (m.votes[u] === side ? w(u) : 0), 0), b = sum('blue'), r = sum('red');
  if (b > total / 2) return rkResolve(m, 'blue', 'votos');
  if (r > total / 2) return rkResolve(m, 'red', 'votos');
  if (uids.filter(u => w(u) > 0).every(u => m.votes[u])){ m.status = 'dispute'; await rkSaveMatch(m); }
  else await rkSaveMatch(m);
}
// Latido: aceptar partida, emparejar y avanzar drafts.
let _rkTicking = false;
async function rkTick(){
  if (RK.stopped) return;
  if (_rkTicking){ await rkInit(); return; } _rkTicking = true;
  try {
    await rkInit(); const now = Date.now();
    try { await rkFixNames(); } catch {}
    for (const pd of [...RK.pending.values()]){
      const all = pd.players.every(u => pd.accepted.has(u));
      if (all){ RK.pending.delete(pd.id); await rkCreateMatch(pd.players); }
      else if (pd.declined.size){
        // alguien rechazó: sale de la cola solo quien rechazó; el resto sigue buscando con su espera intacta
        RK.pending.delete(pd.id); pd.declined.forEach(u => RK.queue.delete(u));
      }
      else if (now >= pd.deadline){
        // se acabó el tiempo: sale de la cola quien no aceptó
        RK.pending.delete(pd.id); pd.players.forEach(u => { if (!pd.accepted.has(u)) RK.queue.delete(u); });
      }
    }
    const busy = new Set([...RK.pending.values()].flatMap(pd => pd.players));
    const free = [...RK.queue.values()].filter(e => !busy.has(e.uid) && !RK.byUser.has(e.uid)).sort((a, b) => a.since - b.since);
    if (free.length >= RK_SIZE){ const id = RK.pseq++; RK.pending.set(id, { id, players: free.slice(0, RK_SIZE).map(e => e.uid), accepted: new Set(), declined: new Set(), deadline: now + RK_READY_MS }); }
    for (const m of [...RK.matches.values()]) await rkAdvance(m);
    rkSaveQueue();
  } catch (e) { console.error('rkTick:', e.message); }
  finally { _rkTicking = false; }
}
// Un solo proceso a cargo de las salas. Si dos servidores avanzan el mismo draft a la vez (en un deploy Render tiene
// un rato el viejo y el nuevo funcionando; o una prueba local apuntando a esta base), cada uno lleva su copia y pasan
// cosas como turnos saltados. Por eso:
//  · RK_LOCAL=1 (pruebas locales): no carga ni guarda las salas reales ni la cola, solo salas de prueba en memoria.
//  · El servidor recién arrancado no toca las salas hasta recibir la primera consulta de Ranked (o sea, cuando ya le
//    llega el tráfico) y recién ahí las carga de la base, con lo último que dejó el anterior.
//  · Al recibir SIGTERM (el deploy lo reemplaza), deja de avanzar salas.
const RK_LOCAL = process.env.RK_LOCAL === '1';
app.use('/api/ranked', (req, res, next) => { RK.armed = true; next(); });
process.on('SIGTERM', () => { RK.stopped = true; });
setInterval(() => { if (RK.armed && !RK.stopped) rkTick(); }, 1000);
// ---- Modo prueba (solo el superadmin): 9 jugadores ficticios (ids negativos) que el superadmin maneja como
// si fuera cada uno, para probar cola, aceptar, draft y votación sin juntar a 10 personas. Una sala con
// algún ficticio queda marcada como `sim`: no se guarda en la base ni cambia PL, MMR o faltas.
const RK_BOTS = [-1, -2, -3, -4, -5, -6, -7, -8, -9];
// Ranked abierto a todos: un usuario externo (cuenta creada fuera de la org) juega con el id RK_EXT + su id de ext_users.
const RK_EXT = 1000000;
async function rkExtUser(xid, tv){
  const x = await q1('SELECT * FROM ext_users WHERE id=$1', [xid]);
  if (!x || (tv || 0) !== (x.token_version || 0)) return null;
  return { id: RK_EXT + x.id, riotid: x.riotid, nickname: x.nickname, is_admin: false, external: true };
}
// Como auth, pero también acepta usuarios externos.
async function rkAuth(req, res, next){
  const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error: 'No autenticado' });
  let p; try { p = jwt.verify(t, JWT_SECRET); } catch { return res.status(401).json({ error: 'Sesión inválida' }); }
  if (p.xid && !p.uid){ const u = await rkExtUser(p.xid, p.tv); if (!u) return res.status(401).json({ error: 'Sesión inválida' }); req.user = u; return next(); }
  return auth(req, res, next);
}
// id de Ranked de quien llama (o null), sea de la org o externo.
async function rkOptionalUid(req){
  const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return null;
  try { const p = jwt.verify(t, JWT_SECRET); if (p.uid) return optionalUid(req); if (p.xid){ const u = await rkExtUser(p.xid, p.tv); return u ? u.id : null; } } catch {}
  return null;
}
const rkIsSuper = uid => uid === SUPER_ID;
const rkBotUser = uid => ({ nick: 'Bot ' + (-uid), rid: 'Bot ' + (-uid) + '#TEST', admin: false });
// Tras `auth`: si el superadmin manda `as` con un ficticio, la acción se ejecuta como ese jugador.
function rkImp(req, res, next){
  const as = Number(req.body && req.body.as);
  if (RK_BOTS.includes(as) && rkIsSuper(req.user.id)) req.user = { id: as, riotid: rkBotUser(as).rid, is_admin: false };
  next();
}
app.post('/api/ranked/admin/sim', auth, wrap(async (req, res) => {
  if (!rkIsSuper(req.user.id)) return res.status(403).json({ error: 'Solo superadmin' });
  await rkInit(); const act = req.body && req.body.action, now = Date.now();
  if (act === 'fill'){
    RK_BOTS.forEach((b, i) => { const p = rkPlayer(b);
      if (!p.role1){ p.role1 = RK_ROLES[i % 5]; p.role2 = RK_ROLES[(i + 1 + fvRand(4)) % 5]; }
      if (!RK.byUser.has(b) && !RK.queue.has(b)) RK.queue.set(b, { uid: b, since: now }); });
  } else if (act === 'accept'){
    for (const pd of RK.pending.values()) pd.players.forEach(u => { if (u < 0) pd.accepted.add(u); });
  } else if (act === 'draft'){
    const valid = (await rkChamps()).map(c => c.id), pool = await fvChampPool();
    for (const m of [...RK.matches.values()]){ if (!m.sim || m.status !== 'draft') continue; const d = m.draft;
      // actúan solo los bots a los que les toca en el turno actual
      if (!d.seq[d.step]) continue;
      if (d.phase === 'prep'){ d.deadline = Date.now(); await rkAdvance(m); continue; }
      for (const u of d.seq[d.step].u){ if (u >= 0) continue; const taken = new Set([...Object.values(d.bans).filter(Boolean), ...Object.values(d.picks)]);
        if (d.phase === 'ban'){ if (!d.locked[u]){ const o = valid.filter(c => !taken.has(c)); d.bans[u] = o[fvRand(o.length)] || null; d.locked[u] = true; } }
        else if (!d.picks[u]){ let o = (pool[rkSlot(m, u).role] || []).filter(c => !taken.has(c)); if (!o.length) o = valid.filter(c => !taken.has(c)); d.picks[u] = o[fvRand(o.length)]; } }
      await rkAdvance(m); }
  } else if (act === 'side'){
    for (const m of [...RK.matches.values()]){ if (!m.sim || m.status !== 'draft' || m.draft.phase !== 'prep' || m.draft.sideSwapped) continue; const d = m.draft;
      const v = new Set(d.sideVotes || []), lim = m.teams[1].players.some(p => p.uid > 0 && !v.has(p.uid)) ? RK_SIDE_NEED - 1 : RK_SIDE_NEED;   // si hay un humano en rojo, el último voto es suyo
      m.teams[1].players.forEach(p => { if (p.uid < 0 && v.size < lim) v.add(p.uid); }); d.sideVotes = [...v];
      if (v.size >= RK_SIDE_NEED) rkSwapSides(m); await rkSaveMatch(m); }
  } else if (act === 'remake'){
    for (const m of [...RK.matches.values()]){ if (!m.sim || (m.status !== 'playing' && m.status !== 'dispute')) continue;
      const lim = rkUids(m).some(u => u > 0 && !(m.remake || []).includes(u)) ? RK_REMAKE_NEED - 1 : RK_REMAKE_NEED;   // el último voto es del humano
      for (const u of rkUids(m)) if (u < 0 && (m.remake || []).length < lim && RK.matches.has(m.id)) await rkRemakeVote(m, u, true); }
  } else if (act === 'vote'){
    const side = req.body.team; if (side !== 'blue' && side !== 'red') return res.status(400).json({ error: 'Voto inválido' });
    for (const m of [...RK.matches.values()]){ if (!m.sim || m.status !== 'playing') continue;
      rkUids(m).forEach(u => { if (u < 0 && !m.votes[u]) m.votes[u] = side; }); await rkCheckVotes(m); }
  } else if (act === 'kick'){
    // los bots se suman a toda expulsión que ya tenga algún voto
    for (const m of [...RK.matches.values()]){ if (!m.sim) continue;
      for (const [t, v] of Object.entries(m.kicks || {})){ if (!v.length || !RK.matches.has(m.id)) continue;
        for (const b of rkUids(m)) if (b < 0 && b !== Number(t) && RK.matches.has(m.id)) await rkKickVote(m, b, Number(t), true); } }
  } else if (act === 'clear'){
    RK_BOTS.forEach(b => RK.queue.delete(b));
    for (const pd of [...RK.pending.values()]) if (pd.players.some(u => u < 0)) RK.pending.delete(pd.id);
    for (const m of [...RK.matches.values()]) if (m.sim) await rkCancel(m, 'prueba');
    RK_BOTS.forEach(b => { RK.players.delete(b); RK.last.delete(b); });
  } else return res.status(400).json({ error: 'Acción inválida' });
  await rkTick(); res.json({ ok: true });
}));
// Lo que ve cada jugador de su sala.
async function rkMatchView(m, uid){
  const d = m.draft, my = rkTeamOf(m, uid), cur = m.status === 'draft' && d.seq && d.phase !== 'prep' ? d.seq[d.step] : null, sw = d.swaps || {};
  // posición de cada jugador en el orden de bans / de picks (para mostrarlos en ese orden)
  const flat = { ban: [], pick: [] }; (d.seq || []).forEach(x => flat[x.t].push(...x.u));
  const ord = (t, u) => { const i = flat[t].indexOf(u); return i < 0 ? 99 : i; };
  const w = u => rkVoteWeight(rkPlayer(u).strikes);
  // Finalización del draft: del equipo rival se ven sus 5 campeones, pero NO quién juega cuál (evita la carrera
  // de cambiar campeones según lo que se ve del otro lado). Se revela al empezar la partida.
  const hideRival = m.status === 'draft' && d.phase === 'final' && !!my;
  const hid = t => hideRival && t !== my;
  return { id: m.id, status: m.status, createdAt: m.createdAt, lobby: m.lobby, winner: m.winner, resolvedBy: m.resolvedBy,
    kickNeed: RK_KICK_NEED,
    teams: m.teams.map(t => ({ side: t.side, mine: t === my,
      rivalChamps: hid(t) ? t.players.map(p => d.picks[p.uid]).filter(Boolean).sort() : undefined, avgRank: rkRank(t.players.reduce((s, p) => s + rkShowLp(p.uid, p.lp), 0) / 5),
      players: t.players.slice().sort((x, y) => ord('pick', x.uid) - ord('pick', y.uid)).map(p => ({ uid: p.uid, nick: p.nick, rid: p.rid, role: p.role, pref: p.pref, rank: rkRank(rkShowLp(p.uid, p.lp)), me: p.uid === uid,
        champ: hid(t) ? null : (d.picks[p.uid] || null), hiddenPick: hid(t) && !!d.picks[p.uid], auto: hid(t) ? false : !!p.auto, banned: !!d.locked[p.uid],
        kick: ((m.kicks || {})[p.uid] || []).length, myKick: ((m.kicks || {})[p.uid] || []).includes(uid),
        canSwap: t === my && p.uid !== uid && rkSwapTypes(m, uid, p.uid).length > 0,
        hover: !hid(t) && !d.picks[p.uid] && (t === my || (cur && cur.t === 'pick' && cur.u.includes(p.uid))) ? ((d.hover || {})[p.uid] || null) : null,
        canRole: m.status === 'draft' && d.phase === 'prep' && t === my && p.uid !== uid,
        canTrade: m.status === 'draft' && t === my && p.uid !== uid && !!d.picks[uid] && !!d.picks[p.uid] })),
      bans: t.players.slice().sort((x, y) => ord('ban', x.uid) - ord('ban', y.uid)).map(p => ({ uid: p.uid, nick: p.nick, champ: d.bans[p.uid] || null, done: !!d.locked[p.uid] })) })),
    draft: { phase: d.phase, deadline: d.deadline, step: d.step, turn: cur ? cur.u : [], order: d.seq || [],
      myBanLocked: !!d.locked[uid], myBan: d.bans[uid] || null, bansHidden: false, graceMs: RK_GRACE_MS, myHover: (d.hover || {})[uid] || null, myBanHover: (d.banHover || {})[uid] || null,
      roleOut: m.status === 'draft' && (d.roleSwaps || {})[uid] != null ? d.roleSwaps[uid] : null, roleIn: m.status === 'draft' ? Object.keys(d.roleSwaps || {}).map(Number).filter(a => d.roleSwaps[a] === uid) : [],
      myBanChanged: !!(d.banChanged || {})[uid], pickChgMs: RK_PICKCHG_MS,
      tradeOut: m.status === 'draft' && (d.trades || {})[uid] != null ? d.trades[uid] : null, tradeIn: m.status === 'draft' ? Object.keys(d.trades || {}).map(Number).filter(a => d.trades[a] === uid) : [],
      side: { votes: (d.sideVotes || []).length, need: RK_SIDE_NEED, mine: (d.sideVotes || []).includes(uid), swapped: !!d.sideSwapped,
        open: m.status === 'draft' && d.phase === 'prep' && !d.sideSwapped, canVote: m.status === 'draft' && d.phase === 'prep' && !d.sideSwapped && m.teams[1].players.some(p => p.uid === uid) },
      myPickAt: (d.pickAt || {})[uid] || null, myPickChanged: !!(d.pickChanged || {})[uid],
      pickReqs: m.status === 'draft' ? Object.entries(d.pickReq || {}).map(([a, to]) => { a = Number(a); const t = rkTeamOf(m, a);
        // en la finalización el pedido del rival se ve anónimo (sin quién ni desde qué campeón); igual se puede aceptar
        if (hid(t)) return { uid: a, nick: null, side: t.side, from: null, to, mine: false, rival: true, anon: true };
        return { uid: a, nick: (rkSlot(m, a) || {}).nick, side: t.side, from: d.picks[a] || null, to, mine: a === uid, rival: !!my && t !== my }; }).filter(Boolean) : [],
      banReqs: m.status === 'draft' ? Object.entries(d.banReq || {}).map(([a, to]) => { a = Number(a); const t = rkTeamOf(m, a);
        return { uid: a, nick: (rkSlot(m, a) || {}).nick, side: t.side, from: d.bans[a] || null, to, mine: a === uid, rival: !!my && t !== my }; }) : [],
      swapOut: m.status === 'draft' && sw[uid] != null ? sw[uid] : null, swapIn: m.status === 'draft' ? Object.keys(sw).map(Number).filter(a => sw[a] === uid) : [] },
    votes: { blue: Object.values(m.votes).filter(v => v === 'blue').length, red: Object.values(m.votes).filter(v => v === 'red').length, mine: m.votes[uid] || null,
      weight: w(uid), need: rkUids(m).reduce((s, u) => s + w(u), 0) / 2 },
    remake: { votes: (m.remake || []).length, need: RK_REMAKE_NEED, mine: (m.remake || []).includes(uid) },
    lpChange: m.lpChanges[uid] || null };
}
app.get('/api/ranked/state', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store'); await rkTick();
  const real = await rkOptionalUid(req); let uid = real, sup = false;
  if (real){ const ru = (await rkUsers()).get(real), as = Number(req.query.as); sup = !!ru && rkIsSuper(real); if (sup && RK_BOTS.includes(as)) uid = as; }
  const out = { now: Date.now(), size: RK_SIZE, queue: { count: RK.queue.size }, me: null, pending: null, match: null, last: null };
  if (uid){
    const users = await rkUsers(), u = users.get(uid) || { nick: '', rid: '', admin: false }, p = rkPlayer(uid);
    out.me = { uid, nick: u.nick, rid: u.rid, admin: u.admin, role1: p.role1, role2: p.role2, rank: rkRank(rkShowLp(uid, p.lp)), wins: p.wins, losses: p.losses, strikes: p.strikes, voteWeight: rkVoteWeight(p.strikes), roles: rkFillStats(p), lastOff: !!p.lastOff };
    const e = RK.queue.get(uid); out.queue.inQueue = !!e; out.queue.since = e ? e.since : null;
    const pd = [...RK.pending.values()].find(x => x.players.includes(uid));
    if (pd) out.pending = { id: pd.id, deadline: pd.deadline, accepted: pd.accepted.size, total: RK_SIZE, iAccepted: pd.accepted.has(uid) };
    const mid = RK.byUser.get(uid), m = mid != null ? RK.matches.get(mid) : null;
    if (m) out.match = await rkMatchView(m, uid);
    out.last = RK.last.get(uid) || null;
    if (u.admin){ try { out.conflicts = (await q("SELECT id, data FROM ranked_matches WHERE status='done' AND data->'conflict' IS NOT NULL AND data->'conflict'->>'reviewed' IS NULL ORDER BY id DESC LIMIT 10"))
      .map(r => ({ id: r.id, winner: r.data.winner, reportedBy: r.data.game && r.data.game.reportedBy, by: r.data.conflict.by, claims: r.data.conflict.claims, endedAt: r.data.endedAt,
        blue: r.data.teams[0].players.map(p => p.nick), red: r.data.teams[1].players.map(p => p.nick) })); } catch { out.conflicts = []; } }
    if (sup) out.sim = { as: uid < 0 ? uid : null, bots: RK_BOTS.map(b => ({ uid: b, nick: rkBotUser(b).nick, inQueue: RK.queue.has(b), inMatch: RK.byUser.has(b) })) };
  }
  res.json(out);
}));
// Posiciones habituales por campeón (fuente abierta de Meraki Analytics; caché de 12 h). Si falla, queda solo lo de las partidas guardadas.
const RK_POS = { at: 0, map: null };
async function rkPositions(){
  if (RK_POS.map && Date.now() - RK_POS.at < 12 * 3600 * 1000) return RK_POS.map;
  try { const r = await fetch('https://cdn.merakianalytics.com/riot/lol/resources/latest/en-US/champions.json');
    if (r.ok){ const j = await r.json(), map = {};
      for (const k of Object.keys(j)) map[k.toLowerCase()] = (j[k].positions || []).map(x => x === 'SUPPORT' ? 'UTILITY' : x);
      if (Object.keys(map).length){ RK_POS.map = map; RK_POS.at = Date.now(); } } } catch {}
  return RK_POS.map || {};
}
// Campeones recomendados por línea (lista del admin).
const RK_ROLE_LIST = {
  TOP: 'Aatrox Akali Ambessa Camille Chogath Darius DrMundo Fiora Gangplank Garen Gnar Gragas Gwen Heimerdinger Illaoi Irelia Jax Jayce KSante Kayle Kennen Kled Malphite Mordekaiser Nasus Olaf Ornn Pantheon Renekton Riven Rumble Sett Shen Singed Sion TahmKench Teemo Trundle Tryndamere Urgot Vayne Volibear Yasuo Yone Yorick Zaahen',
  JUNGLE: 'Amumu Belveth Briar Diana Ekko Elise Evelynn Fiddlesticks Graves Hecarim Ivern JarvanIV Jax Karthus Kayn Khazix Kindred LeeSin Lillia Locke MasterYi Naafiri Nasus Nidalee Nocturne Nunu Pantheon Qiyana Quinn Rammus RekSai Rengar Sejuani Shaco Shyvana Skarner Sylas Talon Udyr Vi Viego Warwick MonkeyKing XinZhao Zac Zed',
  MIDDLE: 'Ahri Akali Akshan Anivia Annie AurelionSol Aurora Azir Cassiopeia Diana Ekko Fizz Galio Hwei Irelia Kassadin Katarina Leblanc Lissandra Locke Lux Malzahar Mel Naafiri Orianna Qiyana Ryze Sylas Syndra Taliyah Talon TwistedFate Veigar Vex Viktor Vladimir Xerath Yasuo Yone Zed Zoe',
  BOTTOM: 'Aphelios Ashe Caitlyn Corki Draven Ezreal Jhin Jinx Kaisa Kalista KogMaw Lucian Mel MissFortune Nilah Samira Senna Seraphine Sivir Smolder Syndra Tristana Twitch Varus Vayne Veigar Viktor Xayah Xerath Yasuo Yunara Zeri Ziggs',
  UTILITY: 'Alistar Bard Blitzcrank Brand Braum Camille Janna Karma Leona Lulu Lux Maokai Mel Milio Morgana Nami Nautilus Neeko Pantheon Poppy Pyke Rakan Rell Renata Senna Seraphine Sona Soraka Swain TahmKench Taric Thresh Velkoz Xerath Yuumi Zilean Zyra',
};
const RK_ROLE_SET = Object.fromEntries(Object.entries(RK_ROLE_LIST).map(([r, l]) => [r, new Set(l.split(' '))]));
async function rkChampRoles(){
  return (await rkChamps()).map(c => ({ ...c, roles: RK_ROLES.filter(r => RK_ROLE_SET[r].has(c.id)) }));
}
app.get('/api/ranked/champs', wrap(async (req, res) => { res.set('Cache-Control', 'public, max-age=600'); res.json(await rkChampRoles()); }));
app.post('/api/ranked/roles', rkAuth, rkImp, wrap(async (req, res) => {
  await rkInit(); const ok = v => RK_ROLES.includes(v) || v === 'FILL', r1 = String((req.body && req.body.role1) || ''), r2 = String((req.body && req.body.role2) || '');
  if (!ok(r1) || !ok(r2)) return res.status(400).json({ error: 'Elige rol principal y secundario' });
  if (r1 === r2 && r1 !== 'FILL') return res.status(400).json({ error: 'El rol secundario debe ser distinto del principal' });
  if (RK.queue.has(req.user.id)) return res.status(400).json({ error: 'Sal de la cola para cambiar de rol' });
  const p = rkPlayer(req.user.id); p.role1 = r1; p.role2 = r2; await rkSavePlayer(p);
  res.json({ ok: true });
}));
app.post('/api/ranked/queue', rkAuth, rkImp, wrap(async (req, res) => {
  await rkInit(); const p = rkPlayer(req.user.id);
  if (!req.user.riotid) return res.status(400).json({ error: 'Tu cuenta no tiene Riot ID' });
  if (!p.role1 || !p.role2) return res.status(400).json({ error: 'Elige primero tu rol principal y secundario' });
  if (RK.byUser.has(req.user.id)) return res.status(400).json({ error: 'Ya estás en una partida' });
  if (!RK.queue.has(req.user.id)) RK.queue.set(req.user.id, { uid: req.user.id, since: Date.now() });
  await rkTick(); res.json({ ok: true });
}));
app.post('/api/ranked/dequeue', rkAuth, rkImp, wrap(async (req, res) => {
  await rkInit();
  const pd = [...RK.pending.values()].find(x => x.players.includes(req.user.id)); if (pd) pd.declined.add(req.user.id);
  RK.queue.delete(req.user.id); await rkTick(); res.json({ ok: true });
}));
app.post('/api/ranked/accept', rkAuth, rkImp, wrap(async (req, res) => {
  await rkInit(); const pd = [...RK.pending.values()].find(x => x.players.includes(req.user.id));
  if (!pd) return res.status(400).json({ error: 'No hay partida por aceptar' });
  if (req.body && req.body.accept === false){ pd.declined.add(req.user.id); pd.accepted.delete(req.user.id); } else pd.accepted.add(req.user.id);
  await rkTick(); res.json({ ok: true });
}));
// Partida activa del usuario (o 400).
async function rkMine(req, res){
  await rkTick(); const mid = RK.byUser.get(req.user.id), m = mid != null ? RK.matches.get(mid) : null;
  if (!m){ res.status(400).json({ error: 'No estás en una partida' }); return null; } return m;
}
app.post('/api/ranked/ban', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id;
  if (m.status !== 'draft' || d.phase !== 'ban') return res.status(400).json({ error: 'No es la fase de bans' });
  if (d.locked[uid]) return res.status(400).json({ error: 'Ya baneaste' });
  if (!d.seq[d.step].u.includes(uid)) return res.status(400).json({ error: 'No es tu turno de ban' });
  const champ = (req.body && req.body.champ) || null;
  if (champ && !(await rkChamps()).some(c => c.id === champ)) return res.status(400).json({ error: 'Campeón inválido' });
  if (champ && (Object.values(d.bans).includes(champ) || Object.values(d.picks).includes(champ))) return res.status(400).json({ error: 'Ese campeón ya fue baneado o elegido' });
  d.bans[uid] = champ; d.locked[uid] = true; rkPurgeHovers(d); await rkSaveMatch(m); await rkAdvance(m); res.json({ ok: true });
}));
app.post('/api/ranked/pick', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id;
  if (m.status !== 'draft' || d.phase !== 'pick') return res.status(400).json({ error: 'No es la fase de picks' });
  if (!d.seq[d.step].u.includes(uid)) return res.status(400).json({ error: 'No es tu turno' });
  if (d.picks[uid]) return res.status(400).json({ error: 'Ya elegiste' });
  const champ = String((req.body && req.body.champ) || '');
  if (!(await rkChamps()).some(c => c.id === champ)) return res.status(400).json({ error: 'Campeón inválido' });
  if (Object.values(d.bans).includes(champ)) return res.status(400).json({ error: 'Ese campeón está baneado' });
  if (Object.values(d.picks).includes(champ)) return res.status(400).json({ error: 'Ese campeón ya fue elegido' });
  d.picks[uid] = champ; d.pickAt = d.pickAt || {}; d.pickAt[uid] = Date.now(); rkPurgeHovers(d); await rkSaveMatch(m); await rkAdvance(m); res.json({ ok: true });
}));
// Campeón seleccionado (sin fijar). Si se acaba el tiempo, se fija ese. En tu turno de ban es el ban; si no, tu pick
// (se puede dejar elegido antes de que llegue tu turno, como en el LoL). Solo lo ve tu equipo.
app.post('/api/ranked/hover', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id;
  if (m.status !== 'draft') return res.status(400).json({ error: 'El draft ya terminó' });
  const champ = (req.body && req.body.champ) || null;
  if (champ && !(await rkChamps()).some(c => c.id === champ)) return res.status(400).json({ error: 'Campeón inválido' });
  if (champ && (Object.values(d.bans).includes(champ) || Object.values(d.picks).includes(champ))) return res.status(400).json({ error: 'Ese campeón ya fue baneado o elegido' });
  d.hover = d.hover || {}; d.banHover = d.banHover || {};
  const cur = d.seq[d.step];
  if (!cur) return res.json({ ok: true });
  if (d.phase !== 'prep' && cur.t === 'ban' && cur.u.includes(uid) && !d.locked[uid]) d.banHover[uid] = champ;
  else if (!d.picks[uid]) d.hover[uid] = champ;
  res.json({ ok: true });
}));
app.post('/api/ranked/side', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id;
  if (m.status !== 'draft' || d.phase !== 'prep') return res.status(400).json({ error: 'El cambio de lado solo se vota en la preparación' });
  if (d.sideSwapped) return res.status(400).json({ error: 'Los equipos ya cambiaron de lado' });
  if (!m.teams[1].players.some(p => p.uid === uid)) return res.status(400).json({ error: 'Solo vota el equipo rojo (el de menos elo)' });
  const v = new Set(d.sideVotes || []); if (req.body && req.body.on === false) v.delete(uid); else v.add(uid); d.sideVotes = [...v];
  if (v.size >= RK_SIDE_NEED) rkSwapSides(m);
  await rkSaveMatch(m); res.json({ ok: true, swapped: !!d.sideSwapped });
}));
// Intercambio de CAMPEONES con un compañero (como en el LoL): cuando los dos ya eligieron, uno lo pide y el otro
// acepta. Se puede apenas ambos tienen campeón y durante la fase final de 30 s.
app.post('/api/ranked/trade', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id, other = Number(req.body && req.body.with), act = req.body && req.body.action;
  if (m.status !== 'draft') return res.status(400).json({ error: 'El draft ya terminó' });
  d.trades = d.trades || {};
  if (act === 'cancel') delete d.trades[uid];
  else if (act === 'decline'){ if (d.trades[other] === uid) delete d.trades[other]; }
  else {
    const t = rkTeamOf(m, uid);
    if (other === uid || !t.players.some(p => p.uid === other)) return res.status(400).json({ error: 'Solo puedes cambiar campeón con alguien de tu equipo' });
    if (!d.picks[uid] || !d.picks[other]) return res.status(400).json({ error: 'Los dos tienen que haber elegido campeón' });
    if (act === 'accept'){
      if (d.trades[other] !== uid) return res.status(400).json({ error: 'Esa solicitud ya no existe' });
      [d.picks[uid], d.picks[other]] = [d.picks[other], d.picks[uid]];
      [uid, other].forEach(u => { const sl = rkSlot(m, u); if (sl) sl.auto = false; if (d.pickReq) delete d.pickReq[u]; });
      for (const k of Object.keys(d.trades)) if ([uid, other].includes(Number(k)) || [uid, other].includes(d.trades[k])) delete d.trades[k];
    } else d.trades[uid] = other;
  }
  await rkSaveMatch(m); res.json({ ok: true });
}));
// Cambio de ROL con un compañero (se pide y el otro tiene que aceptar).
app.post('/api/ranked/roleswap', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id, other = Number(req.body && req.body.with), act = req.body && req.body.action;
  if (m.status !== 'draft') return res.status(400).json({ error: 'El draft ya terminó' });
  d.roleSwaps = d.roleSwaps || {};
  if (act === 'cancel') delete d.roleSwaps[uid];
  else if (act === 'decline'){ if (d.roleSwaps[other] === uid) delete d.roleSwaps[other]; }
  else {
    const t = rkTeamOf(m, uid);
    if (other === uid || !t.players.some(p => p.uid === other)) return res.status(400).json({ error: 'Solo puedes cambiar de rol con alguien de tu equipo' });
    if (d.phase !== 'prep') return res.status(400).json({ error: 'Los roles solo se pueden cambiar en la fase de preparación' });
    if (act === 'accept'){
      if (d.roleSwaps[other] !== uid) return res.status(400).json({ error: 'Esa solicitud ya no existe' });
      const a = rkSlot(m, uid), b = rkSlot(m, other); [a.role, b.role] = [b.role, a.role];
      a.pref = rkPrefName(rkPref(rkPlayer(a.uid), a.role)); b.pref = rkPrefName(rkPref(rkPlayer(b.uid), b.role));
      for (const k of Object.keys(d.roleSwaps)) if ([uid, other].includes(Number(k)) || [uid, other].includes(d.roleSwaps[k])) delete d.roleSwaps[k];
    } else d.roleSwaps[uid] = other;
  }
  await rkSaveMatch(m); res.json({ ok: true });
}));
// Cambio de BAN: quien ya baneó (o se quedó sin ban) pide cambiarlo durante el turno del otro equipo; se aplica
// solo si alguien del equipo rival acepta. Una vez por jugador.
app.post('/api/ranked/banchange', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id, act = req.body && req.body.action;
  if (m.status !== 'draft') return res.status(400).json({ error: 'El draft ya terminó' });
  d.banReq = d.banReq || {}; d.banChanged = d.banChanged || {};
  const my = rkTeamOf(m, uid);
  if (act === 'cancel'){ delete d.banReq[uid]; }
  else if (act === 'accept' || act === 'decline'){
    const who = Number(req.body && req.body.who), wt = rkTeamOf(m, who);
    if (!(who in d.banReq) || !wt || wt === my) return res.status(400).json({ error: 'Esa solicitud ya no existe' });
    if (act === 'accept'){
      const to = d.banReq[who];
      if (to && (Object.values(d.bans).includes(to) || Object.values(d.picks).includes(to))){ delete d.banReq[who]; await rkSaveMatch(m); return res.status(400).json({ error: 'Ese campeón ya fue baneado o elegido: la solicitud se anuló' }); }
      d.bans[who] = to; d.locked[who] = true; d.banChanged[who] = true; rkPurgeHovers(d);
    }
    delete d.banReq[who];
  } else {
    const champ = (req.body && req.body.champ) || null;
    if (!d.locked[uid]) return res.status(400).json({ error: 'Todavía no has baneado' });
    if (d.banChanged[uid]) return res.status(400).json({ error: 'Ya cambiaste tu ban una vez' });
    const cur = d.seq[d.step];
    if (cur && rkTeamOf(m, cur.u[0]) === my) return res.status(400).json({ error: 'El cambio de ban se pide durante el turno del otro equipo' });
    if (!champ || !(await rkChamps()).some(c => c.id === champ)) return res.status(400).json({ error: 'Elige el campeón nuevo' });
    if (champ === d.bans[uid]) return res.status(400).json({ error: 'Ese ya es tu ban' });
    if (Object.values(d.bans).includes(champ) || Object.values(d.picks).includes(champ)) return res.status(400).json({ error: 'Ese campeón ya fue baneado o elegido' });
    d.banReq[uid] = champ;
  }
  await rkSaveMatch(m); res.json({ ok: true });
}));
// Cambio de CAMPEÓN: hasta 30 s después de fijarlo se puede pedir otro; se aplica solo si alguien del equipo rival
// acepta. Una vez por jugador.
app.post('/api/ranked/pickchange', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id, act = req.body && req.body.action;
  if (m.status !== 'draft') return res.status(400).json({ error: 'El draft ya terminó' });
  d.pickReq = d.pickReq || {}; d.pickChanged = d.pickChanged || {}; d.pickAt = d.pickAt || {};
  const my = rkTeamOf(m, uid);
  if (act === 'cancel'){ delete d.pickReq[uid]; }
  else if (act === 'accept' || act === 'decline'){
    const who = Number(req.body && req.body.who), wt = rkTeamOf(m, who);
    if (!(who in d.pickReq) || !wt || wt === my) return res.status(400).json({ error: 'Esa solicitud ya no existe' });
    if (act === 'accept'){
      const to = d.pickReq[who];
      if (Object.values(d.bans).includes(to) || Object.values(d.picks).includes(to)){ delete d.pickReq[who]; await rkSaveMatch(m); return res.status(400).json({ error: 'Ese campeón ya fue baneado o elegido: la solicitud se anuló' }); }
      d.picks[who] = to; d.pickChanged[who] = true; const sl = rkSlot(m, who); if (sl) sl.auto = false; rkPurgeHovers(d);
    }
    delete d.pickReq[who];
  } else {
    const champ = String((req.body && req.body.champ) || '');
    if (!d.picks[uid]) return res.status(400).json({ error: 'Todavía no eliges campeón' });
    if (d.pickChanged[uid]) return res.status(400).json({ error: 'Ya cambiaste tu campeón una vez' });
    if (!d.pickAt[uid] || Date.now() - d.pickAt[uid] > RK_PICKCHG_MS) return res.status(400).json({ error: 'Pasaron más de 30 s desde que fijaste tu campeón' });
    if (!(await rkChamps()).some(c => c.id === champ)) return res.status(400).json({ error: 'Elige el campeón nuevo' });
    if (Object.values(d.bans).includes(champ) || Object.values(d.picks).includes(champ)) return res.status(400).json({ error: 'Ese campeón ya fue baneado o elegido' });
    d.pickReq[uid] = champ;
  }
  await rkSaveMatch(m); res.json({ ok: true });
}));
// Pedir / aceptar / rechazar / cancelar un cambio de turno con un compañero de equipo.
app.post('/api/ranked/swap', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const d = m.draft, uid = req.user.id, other = Number(req.body && req.body.with), act = req.body && req.body.action;
  if (m.status !== 'draft') return res.status(400).json({ error: 'El draft ya terminó' });
  d.swaps = d.swaps || {};
  if (act === 'cancel') delete d.swaps[uid];
  else if (act === 'decline'){ if (d.swaps[other] === uid) delete d.swaps[other]; }
  else {
    const t = rkTeamOf(m, uid);
    if (other === uid || !t.players.some(p => p.uid === other)) return res.status(400).json({ error: 'Solo puedes cambiar de turno con alguien de tu equipo' });
    if (!rkSwapTypes(m, uid, other).length) return res.status(400).json({ error: 'Ya no se puede cambiar: esos turnos ya pasaron o están en curso' });
    if (act === 'accept'){
      if (d.swaps[other] !== uid) return res.status(400).json({ error: 'Esa solicitud ya no existe' });
      rkDoSwap(m, uid, other);
      for (const k of Object.keys(d.swaps)) if ([uid, other].includes(Number(k)) || [uid, other].includes(d.swaps[k])) delete d.swaps[k];
    } else d.swaps[uid] = other;
  }
  await rkSaveMatch(m); res.json({ ok: true });
}));
app.post('/api/ranked/kick', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const uid = req.user.id, target = Number(req.body && req.body.target);
  if (target === uid || !rkUids(m).includes(target)) return res.status(400).json({ error: 'Jugador inválido' });
  res.json({ ok: true, cancelled: await rkKickVote(m, uid, target, req.body.on) });
}));
// Remake: si la partida no se va a jugar, con 9 de 10 votos se anula (nadie gana ni pierde PL).
const RK_REMAKE_NEED = 9;
async function rkRemakeVote(m, uid, on){
  const v = new Set(m.remake || []); if (on === false) v.delete(uid); else v.add(uid); m.remake = [...v];
  if (v.size >= RK_REMAKE_NEED){ await rkCancel(m, 'remake'); return true; }
  await rkSaveMatch(m); return false;
}
app.post('/api/ranked/remake', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return;
  if (m.status !== 'playing' && m.status !== 'dispute') return res.status(400).json({ error: 'El remake se vota cuando la partida ya está armada' });
  res.json({ ok: true, cancelled: await rkRemakeVote(m, req.user.id, req.body && req.body.on) });
}));
app.post('/api/ranked/vote', rkAuth, rkImp, wrap(async (req, res) => {
  const m = await rkMine(req, res); if (!m) return; const side = req.body && req.body.team;
  if (m.status !== 'playing') return res.status(400).json({ error: m.status === 'dispute' ? 'La votación quedó empatada: decide un admin' : 'Aún no se puede votar' });
  if (side !== 'blue' && side !== 'red') return res.status(400).json({ error: 'Voto inválido' });
  if (rkVoteWeight(rkPlayer(req.user.id).strikes) <= 0) return res.status(403).json({ error: 'Perdiste el derecho a voto por votar mal repetidas veces' });
  m.votes[req.user.id] = side; await rkCheckVotes(m); res.json({ ok: true });
}));
// Admin: conflicto entre dos overlays. "keep" mantiene el resultado; "flip" deshace PL/MMR/V-D/faltas/roles y lo
// vuelve a calcular con el otro ganador; "void" lo deshace y anula la partida.
app.post('/api/ranked/admin/conflict', auth, requireAdmin, wrap(async (req, res) => {
  await rkInit(); const id = Number(req.body && req.body.matchId), act = req.body && req.body.action;
  const row = await q1('SELECT id, data FROM ranked_matches WHERE id=$1', [id]);
  if (!row || row.data.status !== 'done' || !row.data.conflict) return res.status(400).json({ error: 'Partida no encontrada o sin conflicto' });
  const m = row.data; m.id = row.id;
  RK_HIST.at = 0;
  if (act === 'keep'){ m.conflict.reviewed = 'keep'; await rkSaveMatch(m); return res.json({ ok: true }); }
  if (act !== 'flip' && act !== 'void') return res.status(400).json({ error: 'Acción inválida' });
  for (const [uid, c] of Object.entries(m.lpChanges || {})){ const p = rkPlayer(Number(uid)); if (!c || c.won == null) continue;
    p.lp = Math.max(0, p.lp - c.delta); p.mmr -= (c.mmr || 0); if (c.won) p.wins = Math.max(0, p.wins - 1); else p.losses = Math.max(0, p.losses - 1);
    if (c.strikes != null) p.strikes = c.strikes;
    if (c.pf){ const k = c.pf === 'main' ? 'gMain' : c.pf === 'sec' ? 'gSec' : c.pf === 'fill' ? 'gFill' : 'gOff'; p[k] = Math.max(0, (p[k] | 0) - 1); p.lastOff = !!c.lastOff; }
    await rkSavePlayer(p); }
  m.lpChanges = {}; m.conflict.reviewed = act;
  if (act === 'void'){ m.status = 'cancelled'; m.resolvedBy = 'admin'; await rkSaveMatch(m); return res.json({ ok: true }); }
  await rkResolve(m, m.winner === 'blue' ? 'red' : 'blue', 'admin'); res.json({ ok: true });
}));
// Admin: resolver una partida abierta o en disputa, o anularla (sin cambios de PL).
app.post('/api/ranked/admin/resolve', auth, requireAdmin, wrap(async (req, res) => {
  await rkInit(); const m = RK.matches.get(Number(req.body && req.body.matchId)), w = req.body && req.body.winner;
  if (!m) return res.status(400).json({ error: 'Partida no encontrada o ya cerrada' });
  if (w === 'cancel'){ await rkCancel(m, 'admin'); return res.json({ ok: true, cancelled: true }); }
  if (w !== 'blue' && w !== 'red') return res.status(400).json({ error: 'Ganador inválido' });
  if (m.status === 'draft') return res.status(400).json({ error: 'La partida aún está en el draft' });
  await rkResolve(m, w, 'admin'); res.json({ ok: true });
}));
function rkRecentP(d, p){
  const st = d.game && (d.game.players || []).find(x => x.uid === p.uid);
  return { nick: p.nick, champ: (st && st.champ) || (d.draft.picks || {})[p.uid] || null, ...(st ? { k: st.k, d: st.d, a: st.a, cs: st.cs, gold: st.gold, dmg: st.dmg, vision: st.vision } : {}) };
}
// Tabla de posiciones + salas abiertas (para admins) + últimas partidas.
// ---- Historial de partidas (cache 20 s; se invalida al cerrar una) ----
const RK_HIST = { at: 0, rows: [] };
async function rkHistRows(){
  if (Date.now() - RK_HIST.at < 20000) return RK_HIST.rows;
  try { RK_HIST.rows = (await q("SELECT id, data FROM ranked_matches WHERE status='done' ORDER BY id DESC LIMIT 500")).map(r => { r.data.id = r.id; return r.data; }); RK_HIST.at = Date.now(); } catch {}
  return RK_HIST.rows;
}
const rkGameP = (d, uid) => d.game && (d.game.players || []).find(x => x.uid === uid);
// Campeón que realmente jugó: el de las stats de la partida; si no llegaron, la corrección manual (champFix: { uid: champ }); si no, el pickeado.
const rkPlayedChamp = (d, uid) => { const st = rkGameP(d, uid); return (st && st.champ) || (d.champFix || {})[uid] || (d.draft.picks || {})[uid] || null; };
const rkSideOf = (d, uid) => { const t = d.teams.find(t => t.players.some(p => p.uid === uid)); return t ? t.side : null; };
function rkSummary(d, uid){
  const pl = p => { const st = rkGameP(d, p.uid); return { uid: p.uid, nick: p.nick, role: p.role, champ: rkPlayedChamp(d, p.uid), ...(st ? { k: st.k, d: st.d, a: st.a } : {}) }; };
  const side = uid ? rkSideOf(d, uid) : null, c = side ? (d.lpChanges || {})[uid] || {} : null, mine = side ? pl(d.teams.find(t => t.side === side).players.find(p => p.uid === uid)) : null;
  return { id: d.id, endedAt: d.endedAt, duration: d.game ? d.game.duration : null, winner: d.winner, by: d.resolvedBy, reportedBy: d.game ? d.game.reportedBy : null, stats: !!d.game,
    conflict: !!(d.conflict && !d.conflict.reviewed), blue: d.teams[0].players.map(pl), red: d.teams[1].players.map(pl),
    me: side ? { side, won: side === d.winner, delta: c.delta != null ? c.delta : null, lp: c.lp != null ? c.lp : null, ...mine } : null };
}
app.get('/api/ranked/history', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store'); await rkInit();
  const page = Math.max(0, Number(req.query.page) || 0), size = 15, mine = req.query.mine === '1';
  let uid = null; if (mine){ uid = await rkOptionalUid(req); if (!uid) return res.status(401).json({ error: 'Inicia sesión para ver tus partidas' }); }
  let rows = await rkHistRows(); if (mine) rows = rows.filter(d => rkSideOf(d, uid));
  const viewer = mine ? uid : await rkOptionalUid(req);
  res.json({ items: rows.slice(page * size, page * size + size).map(d => rkSummary(d, viewer)), more: rows.length > (page + 1) * size, total: rows.length });
}));
app.get('/api/ranked/match/:id', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store'); await rkInit();
  const r = await q1("SELECT id, data FROM ranked_matches WHERE id=$1 AND status='done'", [Number(req.params.id)]);
  if (!r) return res.status(404).json({ error: 'Partida no encontrada' });
  const d = r.data, picks = d.draft.picks || {}, bans = d.draft.bans || {};
  const votes = Object.values(d.votes || {});
  res.json({ id: r.id, createdAt: d.createdAt, endedAt: d.endedAt, duration: d.game ? d.game.duration : null, winner: d.winner, by: d.resolvedBy,
    reportedBy: d.game ? d.game.reportedBy : null, stats: !!d.game, conflict: d.conflict || null, offPick: d.game ? d.game.offPick || [] : [],
    votes: { blue: votes.filter(v => v === 'blue').length, red: votes.filter(v => v === 'red').length },
    teams: d.teams.map(t => ({ side: t.side, won: t.side === d.winner,
      bans: t.players.map(p => ({ nick: p.nick, champ: bans[p.uid] || null })),
      players: t.players.map(p => { const st = rkGameP(d, p.uid) || {}, c = (d.lpChanges || {})[p.uid] || {};
        return { uid: p.uid, nick: p.nick, rid: p.rid, role: p.role, pref: p.pref, champ: rkPlayedChamp(d, p.uid), picked: picks[p.uid] || null,
          k: st.k, d: st.d, a: st.a, cs: st.cs, gold: st.gold, dmg: st.dmg, vision: st.vision, level: st.level, items: st.items || [],
          delta: c.delta != null ? c.delta : null, rank: c.lp != null ? rkRank(c.lp) : null, voted: c.voted || null }; }) })) });
}));
app.get('/api/ranked/leaderboard', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store'); await rkInit(); const users = await rkUsers();
  // racha (últimas 10) y campeones más jugados de cada uno, desde el historial
  const form = {}, champs = {};
  for (const d of await rkHistRows()) for (const t of d.teams) for (const p of t.players){
    (form[p.uid] = form[p.uid] || []); if (form[p.uid].length < 10) form[p.uid].push(t.side === d.winner ? 1 : 0);
    const c = rkPlayedChamp(d, p.uid); if (c){ const m = champs[p.uid] = champs[p.uid] || {}; m[c] = (m[c] || 0) + 1; } }
  const board = [...RK.players.values()].filter(p => p.uid > 0 && p.wins + p.losses > 0).sort((a, b) => rkShowLp(b.uid, b.lp) - rkShowLp(a.uid, a.lp) || b.wins - a.wins)
    .map((p, i) => { const u = users.get(p.uid) || { nick: '?', rid: '' }; const f = rkFillStats(p);
      return { pos: i + 1, uid: p.uid, nick: u.nick, rid: u.rid, rank: rkRank(rkShowLp(p.uid, p.lp)), wins: p.wins, losses: p.losses, role1: p.role1, role2: p.role2, roles: { n: f.n, main: f.main, sec: f.sec, off: f.off, fill: f.fill },
        form: form[p.uid] || [], champs: Object.entries(champs[p.uid] || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, n]) => ({ c, n })) }; });
  const open = [...RK.matches.values()].map(m => ({ id: m.id, sim: !!m.sim, status: m.status, createdAt: m.createdAt, blue: m.teams[0].players.map(p => p.nick), red: m.teams[1].players.map(p => p.nick),
    votes: { blue: Object.values(m.votes).filter(v => v === 'blue').length, red: Object.values(m.votes).filter(v => v === 'red').length } }));
  let recent = [];
  try { recent = (await q("SELECT id, data FROM ranked_matches WHERE status='done' ORDER BY ended_at DESC NULLS LAST LIMIT 10")).map(r => ({ id: r.id, winner: r.data.winner, endedAt: r.data.endedAt, by: r.data.resolvedBy,
    reportedBy: r.data.game ? r.data.game.reportedBy : null, duration: r.data.game ? r.data.game.duration : null, conflict: !!r.data.conflict,
    blue: r.data.teams[0].players.map(p => rkRecentP(r.data, p)), red: r.data.teams[1].players.map(p => rkRecentP(r.data, p)) })); } catch {}
  res.json({ board, open, recent, queue: RK.queue.size });
}));

// ================= HERRAMIENTAS · SUBASTA (capitanes arman su equipo pujando) =================
// Abierta a cualquier usuario con sesión. Quien crea la sala es el anfitrión y DIRIGE la subasta (empieza,
// saca cada jugador y puede adjudicarlo antes de que corra el tiempo); se unen hasta 5 capitanes en total
// (6 si los capitanes también salen a subasta; el anfitrión incluido) con 1.000 dólares cada uno, y cada uno compra 6 jugadores: 5 titulares + 1
// suplente comodín (menos si no alcanzan los jugadores para tantos capitanes).
// Salen jugadores AL AZAR, sin importar su rol (se muestra su rol de torneo, o el de SoloQ si no juega
// torneo), y cada uno se descubre recién cuando sale. La puja es abierta: cualquier capitán al que le falten
// jugadores puede subir en cualquier momento; cada puja reinicia una cuenta regresiva corta y, cuando
// termina sin nuevas pujas, se lo lleva el mejor postor. Si nadie puja, se recicla: vuelve a salir al final de
// la fila (si da una vuelta completa sin que se venda nadie, los que siguen sin pujas van gratis al que más
// jugadores necesita, para que la subasta no se trabe). Al terminar, cada capitán reparte a los suyos en
// top/jungla/mid/ADC/support + suplente y confirma; después cada uno ordena a los OTROS equipos de mejor a
// peor y la tabla final sale de esas votaciones (Borda: en una votación de n equipos, el 1º suma n-1 puntos).
// Salen todos los jugadores (coaches incluidos). Por defecto los capitanes no salen; el anfitrión puede activar
// que también salgan (así un capitán puede terminar jugando en el equipo de otro, o comprarse a sí mismo). Salas con enlace:
// viven 3 h sin actividad (memoria + tool_state).
const SB_ROLES = ['TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT'], SB_SLOTS = [...SB_ROLES, 'SUB'];
const SB_BUDGET = 1000, SB_STEP = 10, SB_MAX_CAPS = 5, SB_MAX_CAPS_IN = 6, SB_TEAM = 6;   // hasta 6 capitanes si ellos también salen a subasta
const sbMaxCaps = st => st.settings && st.settings.capsInPool ? SB_MAX_CAPS_IN : SB_MAX_CAPS;
// SB_BID_MS: una puja no alarga el tiempo, salvo que queden menos de 5 s (ahí vuelve a 5). SB_FINAL_MS: inicio de la puja final.
const SB_OPEN_MS = 20000, SB_BID_MS = 5000, SB_FINAL_MS = 10000, SB_TTL = 3 * 3600 * 1000;
// Margen tras la cuenta regresiva: una puja enviada justo al final que llega tarde por la conexión igual vale.
const SB_GRACE_MS = 1500;
// Modo pistas: cuánto dura cada pista por defecto (el anfitrión lo ajusta y puede adelantarla) y recargo (%) por defecto
// para la 1ª puja de cada fase.
const SB_CLUE_MS = 15000, SB_CLUE_PCT = 25, SB_REVEAL_MS = 3000, SB_CLUE_MIN_MS = 5000;   // modo pistas: el nombre se muestra 3 s al cerrar y sigue solo
const sbClueMs = st => (st.settings && st.settings.clueSecs ? st.settings.clueSecs * 1000 : SB_CLUE_MS);
let SB_ROOMS = null;
async function sbRooms(){
  if (!SB_ROOMS){ SB_ROOMS = {};
    try { for (const r of await q("SELECT data FROM tool_state WHERE id LIKE 'sub:%'")) if (r.data && r.data.code) { r.data.caps = (r.data.caps || []).filter(Boolean); r.data.starting = false; SB_ROOMS[r.data.code] = r.data; } } catch {}
    // salas que venían de antes del historial: se importan sus ventas (no duplica gracias al UNIQUE)
    const imp = []; for (const st of Object.values(SB_ROOMS)) for (const i of Object.keys(st.sold || {})) imp.push(sbRecord(st, Number(i)));
    await Promise.all(imp); }
  const now = Date.now();
  for (const c of Object.keys(SB_ROOMS)) if ((SB_ROOMS[c].expiresAt || 0) <= now){ delete SB_ROOMS[c]; q('DELETE FROM tool_state WHERE id=$1', ['sub:' + c]).catch(() => {}); }
  return SB_ROOMS;
}
async function sbSave(st){
  st.v = (st.v || 0) + 1; st.expiresAt = Date.now() + SB_TTL;
  try { await q("INSERT INTO tool_state (id, data, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data=$2::jsonb, updated_at=now()", ['sub:' + st.code, JSON.stringify(st)]); } catch {}
}
async function sbRoom(req, res){
  const code = String((req.query && req.query.room) || (req.body && req.body.room) || '').trim().toUpperCase();
  const st = code ? (await sbRooms())[code] : null;
  if (!st){ res.status(404).json({ error: 'La subasta no existe o ya expiró' }); return null; }
  return st;
}
// Candidatos: los jugadores de los rosters (con su rol de torneo) + las cuentas principales del ranking
// (con su rol de SoloQ). Sin smurfs y sin los capitanes de esta subasta. Uno por jugador.
const nrSb = r => String(r || '').toLowerCase().replace(/\s+/g, '');   // Riot no distingue espacios ni mayúsculas
const SB_SOLO_ROLE = { Top: 'TOP', Jungla: 'JUNGLE', Medio: 'MID', ADC: 'ADC', Support: 'SUPPORT' };
async function sbCandidates(exclude){
  const seen = new Set(), out = [];
  const smurf = new Set();
  try { for (const r of await q('SELECT riotid r FROM smurfs')) smurf.add(nrSb(r.r)); } catch {}
  try { for (const r of await q('SELECT smurf_riotid r FROM smurf_links')) smurf.add(nrSb(r.r)); } catch {}
  const skip = k => !k || seen.has(k) || exclude.has(k) || smurf.has(k);
  const R = await buildRosters();
  for (const [team, list] of Object.entries(R)) for (const p of list){
    const k = nrSb(p.riotid), b = nrSb(p.bestRiotid);
    if (!p.role || skip(k) || exclude.has(b)) continue; seen.add(k); if (b) seen.add(b);
    out.push({ rid: p.riotid, nick: p.nickname || p.riotid.split('#')[0], role: p.role, roleSrc: 'torneo', team, tier: p.tier, div: p.div, lp: p.lp, opgg: p.bestRiotid || p.riotid });
  }
  // jugadores del ranking que no juegan torneo: su cuenta más alta entre la principal y sus smurfs
  const snap = liveSnapshot().players || [], byRid = {}; snap.forEach(p => { byRid[(p.rid || '').toLowerCase()] = p; });
  const smurfsOf = {};
  try { for (const r of await q('SELECT lower(u.riotid) main, s.riotid smurf FROM smurfs s JOIN users u ON u.id = s.user_id')) (smurfsOf[r.main] = smurfsOf[r.main] || []).push(r.smurf); } catch {}
  try { for (const r of await q('SELECT lower(main_riotid) main, smurf_riotid smurf FROM smurf_links')) (smurfsOf[r.main] = smurfsOf[r.main] || []).push(r.smurf); } catch {}
  for (const p of snap){
    const k = nrSb(p.rid), role = SB_SOLO_ROLE[p.role];
    if (!role || skip(k)) continue; seen.add(k);
    let best = p; for (const r of (smurfsOf[k] || [])){ const x = byRid[r.toLowerCase()]; if (x && (absLPof(x.tier, x.div, x.lp) || -1) > (absLPof(best.tier, best.div, best.lp) || -1)) best = x; }
    out.push({ rid: p.rid, nick: p.nm || p.rid.split('#')[0], role, roleSrc: 'soloq', team: '', tier: best.tier, div: best.div, lp: best.lp, opgg: best.rid });
  }
  return out;
}
const sbCapsIdx = st => st.caps.map((_, k) => k);
const sbBought = (st, c) => st.pool.map((_, i) => i).filter(i => st.sold[i] && st.sold[i].cap === c);
const sbNeed = (st, c) => st.teamSize - sbBought(st, c).length;
const sbNeeders = st => sbCapsIdx(st).filter(c => sbNeed(st, c) > 0);
// Reparto inicial sugerido: cada uno a su rol si está libre; el resto a los huecos; el que sobra → suplente.
function sbAutoAssign(st, c){
  const mine = sbBought(st, c).slice(), a = {};
  for (const r of SB_ROLES){ const k = mine.findIndex(i => st.pool[i].role === r); if (k >= 0) a[r] = mine.splice(k, 1)[0]; }
  for (const s of SB_SLOTS) if (a[s] == null && mine.length) a[s] = mine.shift();
  return a;
}
function sbToAssign(st){ st.lot = null; st.status = 'assign'; st.assign = sbCapsIdx(st).map(c => sbAutoAssign(st, c)); st.confirmed = st.caps.map(() => false); }
// Historial de ventas pagadas (para el ranking de los más caros). No frena la subasta si falla.
function sbRecord(st, i){
  const s = st.sold && st.sold[i], p = st.pool && st.pool[i]; if (!s || !p || !(s.price > 0)) return Promise.resolve();
  const buyer = st.caps[s.cap] ? st.caps[s.cap].nick : null;
  return q(`INSERT INTO auction_sales (room, started_at, riotid, nick, price, buyer) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (room, started_at, riotid) DO UPDATE SET price=EXCLUDED.price, buyer=EXCLUDED.buyer`,
    [st.code, st.startedAt || st.createdAt || 0, p.rid, p.nick, s.price, buyer]).catch(() => {});
}
// Ranking histórico: el precio más alto que se pagó por cada jugador, cuántas veces lo compraron y el promedio.
app.get('/api/subasta/ranking', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  await sbRooms();   // la primera vez importa al historial las ventas de las salas guardadas
  let rows = [];
  try { rows = await q(`SELECT lower(riotid) k, (array_agg(riotid ORDER BY sold_at DESC))[1] rid, (array_agg(nick ORDER BY sold_at DESC))[1] nick,
      max(price)::int top, round(avg(price))::int avg, count(*)::int n, (array_agg(buyer ORDER BY price DESC, sold_at DESC))[1] buyer
    FROM auction_sales GROUP BY 1 ORDER BY top DESC, avg DESC LIMIT 1000`); } catch {}   // todos los jugadores que se han vendido
  res.json(rows.map(({ k, ...r }) => r));
}));
// Saca el siguiente jugador de la fila (lo decide el anfitrión).
function sbNext(st){
  if (!sbNeeders(st).length || !st.queue.length) return sbToAssign(st);
  const i = st.queue.shift(); st.seen[i] = true;
  // vuelta completa sin ventas → los que nadie quiere van gratis (si no, la subasta no terminaría nunca)
  const free = (st.noSale || 0) > st.queue.length;
  const clues = !!(st.settings && st.settings.clues) && !st.recycled[i];   // un reciclado ya se conoce: sale con nombre
  st.lot = { i, price: 0, leader: null, bids: [], deadline: clues ? null : Date.now() + SB_OPEN_MS, free, again: !!st.recycled[i],
    stage: clues ? 1 : null, stageEnd: clues ? Date.now() + sbClueMs(st) : null };
  st.last = null; st.reveal = null; st.autoNextAt = null;
}
// Cierra el jugador en juego: al mejor postor; sin pujas, se recicla al final de la fila (o va gratis al que más necesita).
function sbClose(st, how){
  const L = st.lot; if (!L) return;
  let winner = L.leader, price = L.price;
  if (winner == null && L.free){
    const need = sbNeeders(st).sort((a, b) => sbNeed(st, b) - sbNeed(st, a) || st.caps[a].spent - st.caps[b].spent);
    if (need.length){ winner = need[0]; price = 0; how = 'asignado gratis'; }
  }
  if (winner == null){ st.queue.push(L.i); st.recycled[L.i] = (st.recycled[L.i] || 0) + 1; st.noSale = (st.noSale || 0) + 1; how = 'sin pujas · vuelve al final'; }
  else { st.sold[L.i] = { cap: winner, price, how }; st.caps[winner].spent += price; delete st.recycled[L.i]; if (L.leader != null) st.noSale = 0; sbRecord(st, L.i); }
  st.log.unshift({ i: L.i, cap: winner, price: winner == null ? null : price, how, at: Date.now() }); st.log = st.log.slice(0, 40);
  st.last = st.log[0]; st.lot = null;
  if (L.stage){ st.reveal = { i: L.i, until: Date.now() + SB_REVEAL_MS }; st.autoNextAt = Date.now() + SB_REVEAL_MS; }
  if (!sbNeeders(st).length) sbToAssign(st);
}
// Puja mínima. Modo pistas: la puja que quedó ganando al cerrar una fase "se arrastra" a la siguiente, y la
// PRIMERA puja de la nueva fase (pista 2, pista 3 o ya revelado) debe superarla en un % (premia al que se la
// jugó con menos información). Las siguientes de esa misma fase suben de a $10 como siempre.
function sbMinBid(st){
  const L = st.lot; if (!L) return null;
  if (L.leader == null) return SB_STEP;
  if (L.carry != null && L.firstOfStage){ const pct = (st.settings && st.settings.cluePct) || SB_CLUE_PCT;
    return Math.max(L.price + SB_STEP, Math.ceil(L.carry * (1 + pct / 100) / SB_STEP) * SB_STEP); }
  return L.price + SB_STEP;
}
function sbBid(st, c, amount){
  const L = st.lot; if (st.status !== 'auction' || !L) return 'No hay ningún jugador en subasta';
  if (sbNeed(st, c) <= 0) return 'Ya completaste tu equipo';
  if (L.leader === c) return 'Ya vas ganando esta puja';
  if ((L.out || []).includes(c)) return 'Te retiraste de este jugador';
  const left = SB_BUDGET - st.caps[c].spent, amt = Math.floor(Number(amount));
  const min = sbMinBid(st);
  if (!Number.isFinite(amt) || amt < min) return `La puja mínima es $${min}`;
  if (amt > left) return `Solo te quedan $${left}`;
  L.price = amt; L.leader = c; L.bids.unshift({ c, amt, stage: L.stage || null }); L.bids = L.bids.slice(0, 12); L.firstOfStage = false;
  if (!L.stage || L.stage >= 3) L.deadline = Math.max(L.deadline, Date.now() + SB_BID_MS);   // pista 3 = la última: se cierra con el tiempo
  else if (L.stageEnd - Date.now() < SB_CLUE_MIN_MS) L.stageEnd = Date.now() + SB_CLUE_MIN_MS;   // puja en los últimos segundos de una pista: la pista vuelve a 5 s
  return null;
}
// Se acabó la cuenta regresiva del jugador en juego → se cierra solo.
// Modo pistas: pasa a la siguiente pista. La 3ª es la última: cuando se acaba su tiempo se adjudica (y ahí se revela el nombre).
function sbClueNext(st){
  const L = st.lot; if (!L || !L.stage || L.stage >= 3) return false;
  L.stage++; const now = Date.now();
  L.carry = L.leader != null ? L.price : null; L.firstOfStage = L.carry != null;
  // pista 3 (la última): su tiempo es la cuenta regresiva final; las anteriores duran lo configurado
  if (L.stage >= 3){ L.stageEnd = null; L.deadline = now + sbClueMs(st); } else L.stageEnd = now + sbClueMs(st);
  return true;
}
function sbTick(st){
  if (st.status === 'auction' && !st.lot && st.autoNextAt && Date.now() >= st.autoNextAt){ st.autoNextAt = null; sbNext(st); return true; }
  if (st.status !== 'auction' || !st.lot) return false;
  if (st.lot.stage && st.lot.stage < 3){ if (Date.now() >= st.lot.stageEnd){ sbClueNext(st); return true; } return false; }
  if (Date.now() < st.lot.deadline + SB_GRACE_MS) return false;
  sbClose(st, 'puja'); return true;
}
function sbView(st, uid){
  const me = st.caps.findIndex(c => c && c.uid === uid);
  const L = st.lot, now = Date.now(), mystery = !!(L && L.stage), cluing = !!(L && L.stage && L.stage < 3);
  const reveal = i => st.status !== 'auction' || st.sold[i] || (st.seen && st.seen[i] && !(mystery && L.i === i));
  const pl = i => { const { clue, ...p } = st.pool[i]; return { ...p, i, price: st.sold[i] ? st.sold[i].price : null }; };
  // Modo censura (solo mientras dura la subasta): los jugadores comprados por OTROS capitanes van ocultos en
  // sus equipos, en el tablero y en el historial; hay que acordarse de quién se llevó a quién.
  const censor = !!(st.settings && st.settings.censor) && st.status === 'auction', mine = i => st.sold[i] && st.sold[i].cap === me;
  const C = L && st.pool[L.i].clue, P = L && st.pool[L.i];
  return { code: st.code, status: st.status, v: st.v, now, expiresAt: st.expiresAt, budget: SB_BUDGET, step: SB_STEP, maxCaps: sbMaxCaps(st),
    teamSize: st.teamSize || SB_TEAM, poolSize: st.pool.length, roles: SB_ROLES, slots: SB_SLOTS, queueLeft: (st.queue || []).length,
    me, isHost: uid != null && uid === st.host, hostNick: (st.caps[0] || {}).nick, starting: !!st.starting, capsInPool: !!(st.settings && st.settings.capsInPool), clues: !!(st.settings && st.settings.clues), censor: !!(st.settings && st.settings.censor), clueSecs: sbClueMs(st) / 1000, cluePct: (st.settings && st.settings.cluePct != null) ? st.settings.cluePct : SB_CLUE_PCT,
    caps: st.caps.map((c, k) => ({ nick: c.nick, rid: c.rid, host: c.uid === st.host, left: SB_BUDGET - c.spent, spent: c.spent,
      bought: sbBought(st, k).map(i => censor && k !== me ? { hidden: true } : pl(i)), need: st.status === 'lobby' ? null : sbNeed(st, k),
      lineup: st.assign ? SB_SLOTS.map(s => st.assign[k][s] != null ? pl(st.assign[k][s]) : null) : null,
      confirmed: !!(st.confirmed && st.confirmed[k]) })),
    // Los que aún no salen van ocultos (sin nombre ni rol): se descubren al salir, para darle suspenso.
    pool: st.pool.map((_, i) => i).sort((a, b) => st.order.indexOf(a) - st.order.indexOf(b))
      .map(i => censor && st.sold[i] && !mine(i) ? { hidden: true, censored: true } : reveal(i) ? { ...pl(i), sold: st.sold[i] || null, recycled: (st.recycled || {})[i] || 0 } : { hidden: true }),
    lot: L && { i: mystery ? null : L.i, price: L.price, leader: L.leader, bids: L.bids.slice(0, 8), left: L.deadline ? Math.max(0, L.deadline - now) : null, free: !!L.free, again: !!L.again,
      stage: L.stage || null, stageLeft: cluing ? Math.max(0, L.stageEnd - now) : null, minBid: sbMinBid(st), carry: L.firstOfStage ? L.carry : null, out: L.out || [],
      // si nadie sube antes de que cambie la fase: mínimo para la 1ª puja de la fase siguiente
      nextMin: cluing && L.leader != null ? Math.max(L.price + SB_STEP, Math.ceil(L.price * (1 + (((st.settings && st.settings.cluePct) != null ? st.settings.cluePct : SB_CLUE_PCT)) / 100) / SB_STEP) * SB_STEP) : null,
      // pistas que ya salieron, en orden: 1) una partida suya, 2) su rol, 3) un campeón que jugó.
      // Cuál de los 5 era él (y el nombre) recién se sabe al cerrar su puja.
      clues: L.stage ? { role: L.stage >= 2 ? P.role : null, game: C ? C.game : null, champ: L.stage >= 3 && C ? C.champ : null,
        none: !C || (!C.game && !C.champ), idx: null } : null },
    // revelación tras cerrar (modo pistas): quién era, a quién fue y cuánto falta para el siguiente
    reveal: st.reveal && !L && st.pool[st.reveal.i] ? (() => { const R = st.pool[st.reveal.i], RC = R.clue, s = st.sold[st.reveal.i];
      return { p: pl(st.reveal.i), cap: s ? s.cap : null, price: s ? s.price : null, left: st.autoNextAt ? Math.max(0, st.autoNextAt - now) : 0,
        clues: { role: R.role, game: RC ? RC.game : null, champ: RC ? RC.champ : null, none: !RC || (!RC.game && !RC.champ), idx: RC ? RC.idx : null,
          // la partida de la pista 1 en League of Graphs (LA2_123456 → /match/las/123456)
          lg: RC && RC.matchId ? 'https://www.leagueofgraphs.com/match/las/' + String(RC.matchId).replace(/^[A-Z0-9]+_/, '') : null } }; })() : null,
    player: L && !mystery ? pl(L.i) : null,
    last: st.last ? { ...st.last, p: pl(st.last.i) } : null,
    log: st.log.slice(0, 15).map(l => { const c = st.pool[l.i].clue; if (censor && l.cap != null && l.cap !== me) return { ...l, i: null, p: { hidden: true }, lg: null }; return { ...l, p: pl(l.i), lg: c && c.matchId ? 'https://www.leagueofgraphs.com/match/las/' + String(c.matchId).replace(/^[A-Z0-9]+_/, '') : null }; }),
    // votación final: quién ya votó (lo que votó cada uno se ve recién al terminar) y mi propio voto
    voted: st.votes ? st.caps.map((_, k) => !!st.votes[k]) : null, myVote: st.votes && me >= 0 ? st.votes[me] || null : null,
    final: st.final || null, votes: st.status === 'done' ? st.votes || null : null };
}
app.get('/api/subasta/access', auth, wrap(async (req, res) => res.json({ ok: true })));
app.get('/api/subasta', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store'); const st = await sbRoom(req, res); if (!st) return;
  if (sbTick(st)) await sbSave(st);
  res.json(sbView(st, req.user.id));
}));
async function sbCapOf(uid){ const u = await q1('SELECT id, nickname, riotid FROM users WHERE id=$1', [uid]); return { uid, nick: (u && (u.nickname || '').trim()) || (u && u.riotid ? u.riotid.split('#')[0] : 'Capitán'), rid: (u && u.riotid) || '', spent: 0 }; }
const sbFresh = st => Object.assign(st, { status: 'lobby', pool: [], order: [], queue: [], sold: {}, seen: {}, recycled: {}, noSale: 0, lot: null, last: null, reveal: null, autoNextAt: null, log: [], assign: null, confirmed: null, votes: null, final: null });
app.post('/api/subasta/create', auth, wrap(async (req, res) => {
  const rooms = await sbRooms(); let code; do code = fvCode(); while (rooms[code]);
  const st = sbFresh({ code, host: req.user.id, createdAt: Date.now(), caps: [await sbCapOf(req.user.id)], teamSize: SB_TEAM });
  rooms[code] = st; await sbSave(st); res.json(sbView(st, req.user.id));
}));
app.post('/api/subasta/join', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  const cap = await sbCapOf(req.user.id);   // primero la consulta; después revisar y agregar sin esperas de por medio
  if (st.caps.some(c => c.uid === req.user.id)) return res.json(sbView(st, req.user.id));
  if (st.status !== 'lobby' || st.starting) return res.status(400).json({ error: 'La subasta ya empezó' });
  if (st.caps.length >= sbMaxCaps(st)) return res.status(400).json({ error: `La sala ya tiene ${sbMaxCaps(st)} capitanes` });
  st.caps.push(cap); await sbSave(st); res.json(sbView(st, req.user.id));
}));
app.post('/api/subasta/leave', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  if (st.status !== 'lobby' || st.starting) return res.status(400).json({ error: 'La subasta ya empezó' });
  const k = req.body && req.body.k != null ? Number(req.body.k) : -1, target = st.caps[k] ? st.caps[k].uid : req.user.id;
  if (target !== req.user.id && req.user.id !== st.host) return res.status(403).json({ error: 'Solo el anfitrión puede sacar a otro' });
  if (target === st.host) return res.status(400).json({ error: 'El anfitrión no puede salir: cierra la subasta' });
  st.caps = st.caps.filter(c => c.uid !== target); await sbSave(st); res.json(sbView(st, req.user.id));
}));
// Acciones del anfitrión: empezar, sacar el siguiente jugador y adjudicar ya.
app.post('/api/subasta/host', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return; sbTick(st);
  if (req.user.id !== st.host) return res.status(403).json({ error: 'Solo el anfitrión dirige la subasta' });
  const act = req.body && req.body.action;
  if (act === 'start'){
    if (st.status !== 'lobby' || st.starting) return res.status(400).json({ error: 'La subasta ya empezó' });
    if (st.caps.length < 2) return res.status(400).json({ error: 'Se necesitan al menos 2 capitanes' });
    // Mientras se arma (puede tardar unos segundos con el modo pistas) nadie puede unirse ni salir: antes un capitán
    // que entraba en ese momento quedaba en una subasta calculada para un capitán menos (equipos de 6 que no daban).
    st.starting = true;
    try {
    const capsInPool = !!(st.settings && st.settings.capsInPool);
    const cands = await sbCandidates(capsInPool ? new Set() : new Set(st.caps.map(c => (c.rid || '').toLowerCase()).filter(Boolean)));
    const team = Math.min(st.caps.length >= SB_MAX_CAPS_IN ? 5 : SB_TEAM, Math.floor(cands.length / st.caps.length));   // con 6 capitanes: sin suplente
    if (team < 5){ st.starting = false; return res.status(400).json({ error: `No alcanzan los jugadores: hay ${cands.length} para ${st.caps.length} capitanes (se necesitan ${st.caps.length * 5})` }); }
    sbFresh(st); st.teamSize = team;
    // Con "los capitanes también salen a subasta", los capitanes entran SIEMPRE; el resto de la lista se completa al azar.
    const capKeys = new Set(capsInPool ? st.caps.map(c => nrSb(c.rid)).filter(Boolean) : []);
    const capCands = cands.filter(c => capKeys.has(nrSb(c.rid))), rest = fvShuffle(cands.filter(c => !capKeys.has(nrSb(c.rid))));
    st.pool = fvShuffle([...capCands, ...rest.slice(0, Math.max(0, Math.min(cands.length, team * st.caps.length + 3) - capCands.length))]);
    st.order = st.pool.map((_, i) => i); st.queue = st.order.slice();
    if (st.settings && st.settings.clues){ const res = await clueResolver();
      // las pistas salen SOLO de la cuenta más alta del jugador (opgg = su mejor cuenta según el ranking)
      for (const p of st.pool){ try { p.clue = await clueGame(res.one(p.opgg || p.rid)); } catch { p.clue = null; } } }
    st.caps.forEach(c => { c.spent = 0; }); st.status = 'auction'; st.startedAt = Date.now(); sbNext(st);
    } finally { st.starting = false; }
  } else if (act === 'settings'){
    if (st.status !== 'lobby' || st.starting) return res.status(400).json({ error: 'Las opciones se cambian antes de empezar' });
    st.settings = st.settings || {};
    if (req.body && req.body.capsInPool !== undefined){ const on = !!req.body.capsInPool;
      if (!on && st.caps.length > SB_MAX_CAPS) return res.status(400).json({ error: `Hay ${st.caps.length} capitanes: sin esta opción el máximo es ${SB_MAX_CAPS}` });
      st.settings.capsInPool = on; }
    if (req.body && req.body.clues !== undefined) st.settings.clues = !!req.body.clues;
    if (req.body && req.body.censor !== undefined) st.settings.censor = !!req.body.censor;
    if (req.body && req.body.clueSecs !== undefined){ const v = Number(req.body.clueSecs); if ([10, 15, 20, 30, 45, 60].includes(v)) st.settings.clueSecs = v; }
    if (req.body && req.body.cluePct !== undefined){ const v = Number(req.body.cluePct); if ([0, 10, 15, 20, 25, 30, 40, 50].includes(v)) st.settings.cluePct = v; }
  } else if (act === 'next'){
    if (st.status !== 'auction') return res.status(400).json({ error: 'La subasta no está en curso' });
    if (st.lot) return res.status(400).json({ error: 'Todavía hay un jugador en subasta' });
    sbNext(st);
  } else if (act === 'clue'){
    if (!st.lot || !st.lot.stage || st.lot.stage >= 3) return res.status(400).json({ error: 'No hay más pistas: esta es la última' });
    sbClueNext(st);
  } else if (act === 'hammer'){
    if (!st.lot) return res.status(400).json({ error: 'No hay ningún jugador en subasta' });
    if (st.lot.stage && st.lot.stage < 3) return res.status(400).json({ error: 'Espera la última pista' });
    sbClose(st, 'adjudicado');
  } else return res.status(400).json({ error: 'Acción inválida' });
  await sbSave(st); res.json(sbView(st, req.user.id));
}));
// Retirarse del jugador en juego (no vuelve a pujar por él). Si ya no queda nadie que pueda superar al que va
// ganando, se cierra al tiro (o, sin pujas, se recicla), para agilizar.
app.post('/api/subasta/withdraw', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return; sbTick(st);
  const L = st.lot, c = st.caps.findIndex(x => x.uid === req.user.id);
  if (c < 0) return res.status(403).json({ error: 'Solo los capitanes' });
  if (!L || st.status !== 'auction') return res.status(400).json({ error: 'No hay ningún jugador en subasta' });
  if (L.leader === c) return res.status(400).json({ error: 'Vas ganando: no puedes retirarte' });
  L.out = L.out || []; if (!L.out.includes(c)) L.out.push(c);
  const rivals = sbNeeders(st).filter(k => k !== L.leader && !L.out.includes(k));
  if (!rivals.length) sbClose(st, L.leader == null ? 'todos se retiraron' : 'los demás se retiraron');
  await sbSave(st); res.json(sbView(st, req.user.id));
}));
app.post('/api/subasta/bid', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  if (sbTick(st)){ await sbSave(st); return res.status(400).json({ error: 'Se acabó el tiempo de ese jugador' }); }
  const c = st.caps.findIndex(x => x.uid === req.user.id);
  if (c < 0) return res.status(403).json({ error: 'Solo los capitanes pujan' });
  const err = sbBid(st, c, req.body && req.body.amount);
  if (err) return res.status(400).json({ error: err });
  await sbSave(st); res.json(sbView(st, req.user.id));
}));
// Reparto de los comprados en los 5 roles + suplente (cada uno el suyo). Cambiarlo quita la confirmación.
app.post('/api/subasta/assign', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  const c = st.caps.findIndex(x => x.uid === req.user.id);
  if (c < 0) return res.status(403).json({ error: 'Solo los capitanes arman su equipo' });
  if (st.status !== 'assign') return res.status(400).json({ error: 'Ahora no se puede cambiar el equipo' });
  const mine = sbBought(st, c), body = (req.body && req.body.slots) || {}, a = {};
  for (const s of SB_SLOTS){ const v = body[s]; if (v == null || v === '') continue; const n = Number(v);
    if (!mine.includes(n)) return res.status(400).json({ error: 'Ese jugador no es tuyo' }); a[s] = n; }
  if (new Set(Object.values(a)).size !== Object.values(a).length) return res.status(400).json({ error: 'Un jugador no puede ir en dos puestos' });
  st.assign[c] = a; st.confirmed[c] = false; await sbSave(st); res.json(sbView(st, req.user.id));
}));
app.post('/api/subasta/confirm', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  const c = st.caps.findIndex(x => x.uid === req.user.id);
  if (c < 0 || st.status !== 'assign') return res.status(400).json({ error: 'No hay equipo que confirmar' });
  if (req.body && req.body.on === false) st.confirmed[c] = false;
  else { if (!SB_ROLES.every(r => st.assign[c][r] != null)) return res.status(400).json({ error: 'Te falta poner a alguien en algún rol' }); st.confirmed[c] = true; }
  if (st.confirmed.every(Boolean)){ st.status = 'vote'; st.votes = {}; }
  await sbSave(st); res.json(sbView(st, req.user.id));
}));
// Votación final: cada capitán ordena a los OTROS equipos de mejor a peor. Con todos los votos, la tabla
// final se arma por puntos (Borda); a igualdad de puntos, más primeros lugares y después menos gastado.
function sbFinal(st){
  const n = st.caps.length, pts = st.caps.map(() => 0), firsts = st.caps.map(() => 0);
  for (const order of Object.values(st.votes)) order.forEach((c, p) => { pts[c] += (n - 1) - p; if (p === 0) firsts[c]++; });
  const rows = st.caps.map((cap, c) => ({ cap: c, pts: pts[c], firsts: firsts[c], spent: cap.spent }))
    .sort((a, b) => b.pts - a.pts || b.firsts - a.firsts || a.spent - b.spent);
  rows.forEach((r, k) => { r.pos = k > 0 && rows[k - 1].pts === r.pts && rows[k - 1].firsts === r.firsts ? rows[k - 1].pos : k + 1; });
  return rows;
}
app.post('/api/subasta/vote', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  const c = st.caps.findIndex(x => x.uid === req.user.id);
  if (c < 0) return res.status(403).json({ error: 'Solo los capitanes votan' });
  if (st.status !== 'vote') return res.status(400).json({ error: 'Ahora no hay votación' });
  const order = ((req.body && req.body.order) || []).map(Number), others = st.caps.map((_, k) => k).filter(k => k !== c);
  if (order.length !== others.length || new Set(order).size !== order.length || !order.every(k => others.includes(k)))
    return res.status(400).json({ error: 'Ordena a todos los demás equipos (sin el tuyo)' });
  st.votes[c] = order;
  if (st.caps.every((_, k) => st.votes[k])){ st.final = sbFinal(st); st.status = 'done'; }
  await sbSave(st); res.json(sbView(st, req.user.id));
}));
// Cerrar la subasta: se borra la sala (el enlace deja de funcionar).
app.post('/api/subasta/close', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  if (req.user.id !== st.host && !req.user.is_admin) return res.status(403).json({ error: 'Solo el anfitrión puede cerrarla' });
  delete (await sbRooms())[st.code]; try { await q('DELETE FROM tool_state WHERE id=$1', ['sub:' + st.code]); } catch {}
  res.json({ ok: true, closed: true });
}));
// Volver a la sala de espera (misma sala y capitanes) para repetir la subasta (en cualquier momento).
app.post('/api/subasta/reset', auth, wrap(async (req, res) => {
  const st = await sbRoom(req, res); if (!st) return;
  if (req.user.id !== st.host && !req.user.is_admin) return res.status(403).json({ error: 'Solo el anfitrión' });
  sbFresh(st); st.caps.forEach(c => { c.spent = 0; });
  await sbSave(st); res.json(sbView(st, req.user.id));
}));

// ================= SUBASTA · MODO PISTAS: ayudantes =================
// En el modo pistas el jugador sale "misterioso" y se descubre en 3 pistas antes del nombre:
//   1) su rol de torneo (o el de SoloQ si no juega torneo); 2) una partida suya al azar: los 5 de su equipo
//   con campeón, KDA y farm, sin decir cuál era él; 3) un campeón al azar de todas sus partidas.
// Resuelve los puuid de un jugador: su cuenta + la mejor cuenta del roster + smurfs registradas + vinculadas.
async function clueResolver(){
  const smurfs = await q('SELECT u.riotid main, s.riotid smurf FROM smurfs s JOIN users u ON u.id = s.user_id');
  const links = await q('SELECT main_riotid main, smurf_riotid smurf FROM smurf_links');
  const rid2pu = await ridPuuidMap(), nr = r => (r || '').trim().toLowerCase().replace(/\s*#\s*/g, '#');
  const puOf = {}; for (const [r, pu] of Object.entries(rid2pu)) puOf[nr(r)] = pu;
  for (const p of (liveSnapshot().players || [])) if (p.rid && p.puuid) puOf[nr(p.rid)] = p.puuid;
  const all = (rid, extra) => {
    const rids = [rid, ...(extra || []), ...smurfs.filter(s => nr(s.main) === nr(rid)).map(s => s.smurf), ...links.filter(l => nr(l.main) === nr(rid)).map(l => l.smurf)];
    return [...new Set(rids.map(r => puOf[nr(r)]).filter(Boolean))];
  };
  all.one = rid => puOf[nr(rid)] ? [puOf[nr(rid)]] : [];   // solo esa cuenta
  return all;
}
// Pistas 2 y 3 a partir de sus puuid (null si no tiene partidas guardadas).
async function clueGame(pus){
  if (!pus.length) return null;
  const g = await q1(`SELECT match_id, team_id, puuid FROM match_participants WHERE puuid = ANY($1) AND coalesce(duration,0) >= 600 ORDER BY random() LIMIT 1`, [pus]);
  const ch = await q1(`SELECT champion FROM match_participants WHERE puuid = ANY($1) AND coalesce(champion,'')<>'' ORDER BY random() LIMIT 1`, [pus]);
  let game = null, idx = -1;
  if (g){
    const team = await q(`SELECT puuid, champion, coalesce(kills,0) k, coalesce(deaths,0) d, coalesce(assists,0) a, coalesce(cs,0) cs, win, coalesce(duration,0) dur, game_end
      FROM match_participants WHERE match_id=$1 AND team_id=$2`, [g.match_id, g.team_id]);
    if (team.length >= 5){ const five = fvShuffle(team.slice(0, 5)); idx = five.findIndex(t => t.puuid === g.puuid);
      game = { win: !!team[0].win, durMin: Math.round((+team[0].dur) / 60), end: Number(team[0].game_end) || 0, players: five.map(t => ({ champ: t.champion, k: +t.k, d: +t.d, a: +t.a, cs: +t.cs })) }; }
  }
  return { game, idx, champ: ch ? ch.champion : null, matchId: g ? g.match_id : null };
}

// ---- RÉCORDS: extremos de una sola partida (+ rachas de V/D) ----
const RECORDS_CACHE = { at: 0, data: null };
let _recSig = {};   // firma por categoría (nm|valor de cada uno del top-5) para detectar entradas nuevas
const REC_SIG_V = { kdaBest:r=>r.kda, kdaWorst:r=>r.kda, kills:r=>r.k, deaths:r=>r.d, assists:r=>r.a,
              cs:r=>r.cs, csMin:r=>r.csMin, vision:r=>r.vis, duration:r=>r.durMin, winStreak:r=>r.value, loseStreak:r=>r.value };
function recordsSig(R){
  const s = {};
  // Firma el TOP-5 completo de cada categoría: así cualquier ENTRADA nueva al top-5 (no solo el #1)
  // cambia la firma y dispara la notificación de "récord nuevo".
  for (const k in REC_SIG_V){ s[k] = (R[k] || []).slice(0, 5).map(t => (t.nm || '') + '|' + REC_SIG_V[k](t)).join(';'); }
  return s;
}
// Fecha de la partida MÁS RECIENTE dentro del top-5 de cada categoría. Un récord solo es "nuevo" si se
// jugó después de la última vez que el usuario los vio: así un recálculo (deploy, cambio de reglas,
// renombres, cuentas vinculadas) que reordena partidas ANTIGUAS no dispara avisos falsos.
let _recEnd = {};
function recordsEnd(R){
  const e = {};
  for (const k in REC_SIG_V) e[k] = Math.max(0, ...(R[k] || []).slice(0, 5).map(t => t.end || 0));
  return e;
}
app.get('/api/records', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  const recFor = async d => { if (await reqOrg(req)){ res.set('Cache-Control', 'private, no-store'); return d; } return stripSmurfs(d); };
  if (RECORDS_CACHE.data && Date.now() - RECORDS_CACHE.at < 300000) return res.json(await recFor(RECORDS_CACHE.data));
  // puuid -> Riot ID actual + nick (para OP.GG correcto aunque la cuenta se haya renombrado).
  const players = liveSnapshot().players || [];
  const ridByPuuid = {}, nickByRid = {};
  players.forEach(p => { if (p.puuid) ridByPuuid[p.puuid] = p.rid; nickByRid[(p.rid || '').toLowerCase()] = p.nm; });
  // Nickname del JUGADOR REGISTRADO por puuid: si la cuenta (main o smurf) es de un usuario, en Records
  // mostramos SU nick, no el nombre de la cuenta (p.ej. Maio#AZIR -> "Kriideastoraa").
  const rid2puuid = await ridPuuidMap();
  const userNick = {}, ownerNickByPuuid = {};
  try {
    for (const u of await q("SELECT id, nickname, lower(riotid) rid FROM users")){
      userNick['u' + u.id] = (u.nickname || '').trim();
      const pu = u.rid && rid2puuid[u.rid];
      if (pu && userNick['u' + u.id]) ownerNickByPuuid[pu] = userNick['u' + u.id];
    }
    for (const s of await q("SELECT user_id, lower(riotid) rid FROM smurfs WHERE coalesce(riotid,'')<>''")){
      const pu = rid2puuid[s.rid];
      if (pu && userNick['u' + s.user_id]) ownerNickByPuuid[pu] = userNick['u' + s.user_id];
    }
  } catch {}
  const N = 5;
  const K='coalesce(kills,0)', D='coalesce(deaths,0)', A='coalesce(assists,0)', CS='coalesce(cs,0)', DUR='coalesce(duration,0)', VIS='coalesce(vision,0)';
  const cols = `name, lower(riotid) rid, puuid, champion, match_id, game_end, ${K} k, ${D} d, ${A} a, ${CS} cs, ${DUR} dur, ${VIS} vis`;
  const base = `FROM mp_stats WHERE is_tournament=true AND coalesce(puuid,'')<>''`;
  const kda = `(${K}+${A})::float/GREATEST(${D},1)`;
  const topBy = (order, extra = '') => q(`SELECT ${cols} ${base} ${extra} ORDER BY ${order} LIMIT ${N}`);
  const [kdaBest, kdaWorst, cs, dur, kills, deaths, assists, vision, csMin] = await Promise.all([
    topBy(`${kda} DESC, ${D} ASC, (${K}+${A}) DESC`),     // KDA+: mayor; empate -> menos muertes
    topBy(`${kda} ASC, ${D} DESC, (${K}+${A}) ASC`),      // KDA-: menor; empate -> más muertes
    topBy(`${CS} DESC`), topBy(`${DUR} DESC`), topBy(`${K} DESC`), topBy(`${D} DESC`), topBy(`${A} DESC`), topBy(`${VIS} DESC`),
    topBy(`${CS}::float / ${DUR} DESC`, `AND ${DUR} >= 900`),   // CS/min: solo partidas de 15 min o más (sin remakes ni cortas)
  ]);
  const map = r => { const rid = ridByPuuid[r.puuid] || r.rid;
    return { nm: ownerNickByPuuid[r.puuid] || nickByRid[(rid || '').toLowerCase()] || r.name || (r.rid || '').split('#')[0], rid, matchId: r.match_id,
      champ: r.champion, k:+r.k, d:+r.d, a:+r.a, kda:+(((+r.k) + (+r.a)) / Math.max(1, +r.d)).toFixed(2),
      cs:+r.cs, csMin: (+r.dur) > 0 ? +((+r.cs) / ((+r.dur) / 60)).toFixed(1) : 0, durMin: Math.round((+r.dur) / 60), vis:+r.vis, end: Number(r.game_end) || 0 }; };
  // Rachas de victorias/derrotas por cuenta (consecutivas en el tiempo); dedup por jugador (máx).
  // 'end' = fecha de la partida con que la racha alcanzó su máximo (para saber si es reciente).
  // Desde match_participants (NO mp_stats): mp_stats saca las partidas de support fuera de rol, y eso hacía saltarse derrotas y
  // unir victorias separadas (racha de 10 inexistente). Remakes (<5 min), anuladas y derrotas mitigadas no cuentan ni cortan.
  const gs = await q(`SELECT puuid, win, game_end FROM match_participants WHERE is_tournament=true AND coalesce(puuid,'')<>'' AND game_end IS NOT NULL
    AND NOT coalesce(voided,false) AND (coalesce(duration,0) >= 300 OR coalesce(afk_loss,false)) AND NOT (coalesce(no_lp,false) AND NOT coalesce(win,false)) ORDER BY puuid, game_end ASC`);
  const byP = {}; gs.forEach(r => (byP[r.puuid] = byP[r.puuid] || []).push({ w: !!r.win, t: Number(r.game_end) || 0 }));
  const wmax = {}, lmax = {};
  for (const puuid in byP){ let cw=0, cl=0, mw=0, ml=0, mwT=0, mlT=0;
    byP[puuid].forEach(g => { if (g.w){ cw++; cl=0; } else { cl++; cw=0; } if (cw>mw){ mw=cw; mwT=g.t; } if (cl>ml){ ml=cl; mlT=g.t; } });
    const rid = ridByPuuid[puuid]; const nm = ownerNickByPuuid[puuid] || (rid ? (nickByRid[(rid||'').toLowerCase()] || rid.split('#')[0]) : null);
    if (!nm) continue;
    if (mw > ((wmax[nm]||{}).v||0)) wmax[nm]={ v:mw, t:mwT }; if (ml > ((lmax[nm]||{}).v||0)) lmax[nm]={ v:ml, t:mlT };
  }
  const streaks = obj => Object.entries(obj).filter(([,x]) => x.v>=2).map(([nm,x]) => ({ nm, value:x.v, end:x.t })).sort((a,b) => b.value-a.value).slice(0, N);
  // RÉCORD DE LP: peak absoluto por cuenta (base sembrada + runner lo sube). Consolidado por jugador, top 5.
  let peakLp = [];
  try {
    const peakRows = await q('SELECT lower(rid) rid, peak_abs FROM peak_lp');
    const byKey = {};
    for (const r of peakRows){
      const pu = rid2puuid[r.rid];
      const key = (pu && ownerNickByPuuid[pu]) || r.rid;   // agrupa por dueño registrado; si no, por cuenta
      const cur = byKey[key];
      if (!cur || +r.peak_abs > cur.abs) byKey[key] = { abs: +r.peak_abs, rid: r.rid, puuid: pu };
    }
    peakLp = Object.values(byKey).map(v => {
      const rid = ridByPuuid[v.puuid] || v.rid;
      const nm = (v.puuid && ownerNickByPuuid[v.puuid]) || nickByRid[(rid || '').toLowerCase()] || v.rid.split('#')[0];
      return { rid, nm, high: v.abs >= 2800, value: v.abs };
    }).sort((a, b) => b.value - a.value).slice(0, 5);
  } catch {}
  RECORDS_CACHE.data = { peakLp, kdaBest: kdaBest.map(map), kdaWorst: kdaWorst.map(map), cs: cs.map(map), csMin: csMin.map(map), duration: dur.map(map),
    kills: kills.map(map), deaths: deaths.map(map), assists: assists.map(map), vision: vision.map(map),
    winStreak: streaks(wmax), loseStreak: streaks(lmax) };
  _recSig = recordsSig(RECORDS_CACHE.data);
  RECORDS_CACHE.data._sig = _recSig;   // firma incluida en la respuesta (para resaltar lo nuevo)
  _recEnd = recordsEnd(RECORDS_CACHE.data);
  RECORDS_CACHE.at = Date.now();
  res.json(await recFor(RECORDS_CACHE.data));
}));

// Admin: quién está usando el overlay (desde overlay_reports — cada overlay con LoL abierto
// reporta ~1/min). min_ago pequeño = lo tiene corriendo ahora.
app.get('/api/admin/overlay-usage', auth, requireAdmin, wrap(async (_req, res) => {
  const rows = await q(`SELECT riotid, in_game,
     round(EXTRACT(EPOCH FROM (now()-updated_at))/60)::int AS min_ago
     FROM overlay_reports ORDER BY updated_at DESC`);
  res.json(rows.map(r => ({ riotid: r.riotid, inGame: !!r.in_game, minAgo: Number(r.min_ago) })));
}));

// Health-check ultra liviano (para UptimeRobot / monitoreo): responde "ok" sin tocar la DB.
app.get('/ping', (_req, res) => res.type('text').send('ok'));

// ---- Sitio estático ----
// URLs limpias: /premios sirve premios.html, y /premios.html redirige (301) a /premios. /index.html → /.
// (Se mantiene la query y el #, así no se rompen enlaces viejos ni salas compartidas.)
const qsOf = req => { const i = req.originalUrl.indexOf('?'); return i >= 0 ? req.originalUrl.slice(i) : ''; };
const PAGE_RE = /^\/([a-z0-9_-]+)$/i, HTML_RE = /^\/([a-z0-9_-]+)\.html$/i;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const h = req.path.match(HTML_RE);
  if (h){ const name = h[1].toLowerCase();
    if (name === 'index') return res.redirect(301, '/' + qsOf(req));
    if (name === 'ranked' || fs.existsSync(path.join(ROOT, name + '.html'))) return res.redirect(301, '/' + name + qsOf(req));
    return next(); }
  const m = req.path.match(PAGE_RE);
  if (m && !req.path.startsWith('/api')){ const name = m[1].toLowerCase();
    // Pestaña "Ranked": la misma página de Herramientas, que al abrirse como /ranked muestra solo Ranked.
    const file = name === 'ranked' ? 'herramientas.html' : name + '.html';
    if (fs.existsSync(path.join(ROOT, file))){ res.set('Cache-Control', 'no-cache'); return res.sendFile(path.join(ROOT, file)); } }
  next();
});
const PUBLIC_FILES = new Set(['api.js', 'auth-fetch.js', 'sfx.js', 'nav.css', 'roulette.js', 'torneo-data.js', 'uleague-data.json']);
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let p = req.path; try { p = decodeURIComponent(p); } catch { return res.status(400).end(); }
  if (p.startsWith('/api/') || p === '/ping' || p === '/' || p === '/players.json' || p === '/players.js') return next();
  if (/^\/[^/]+\.(html|webp|png|jpe?g|gif|svg|ico|pdf)$/i.test(p) || PUBLIC_FILES.has(p.slice(1))) return next();
  if (/^\/overlay\/assets\/[^]+\.(webp|png|jpe?g|gif|svg|ico|mp3|ogg|wav|webm|mp4|woff2?|ttf)$/i.test(p) && !p.includes('..')) return next();
  res.status(404).send('No encontrado');
});
app.use(express.static(ROOT, {
  setHeaders(res, filePath){
    // players.json/js cacheables ~20s: Cloudflare sirve la mayoría de los polls desde el
    // borde (1 fetch al origen cada ~20s en vez de 1 por cliente) → baja mucho la banda.
    // El ranking igual se actualiza cada ~2 min, así que ~20s de "atraso" es imperceptible.
    if (/players\.json$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=20');
    // imágenes y fuentes: casi nunca cambian → una semana en el navegador y en Cloudflare (no vuelven a salir de Render)
    else if (/\.(webp|png|jpe?g|gif|svg|ico|woff2?|ttf|mp3|ogg|webm|mp4)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=604800');
    else if (/players\.js$/.test(filePath)) res.setHeader('Cache-Control', 'no-store');   // carga inicial: siempre fresca
  }
}));

// ---- Runner embebido (opcional) ----
// Si RIOT_API_KEY está en el entorno, el propio server actualiza el ranking
// corriendo fetch-data.js cada INTERVAL_SEC (por defecto 90s). Así NO hace
// falta correr el runner en un PC: todo vive en la nube. La key nunca se
// expone al navegador (solo la usa el proceso del server).
function startEmbeddedRunner(){
  if (process.env.NO_RUNNER) return;   // para desarrollo/preview: arranca el server sin el runner de Riot
  if (!process.env.RIOT_API_KEY) return;
  const { spawn } = require('child_process');
  const INTERVAL = (Number(process.env.INTERVAL_SEC) || 90) * 1000;   // más frecuente = live games más frescos (ojo rate limit Riot)
  const CACHE_DIR = path.join(ROOT, 'cache');
  const CACHE_FILES = { puuids:'puuids.json', puuids2:'puuids2.json', ranks:'ranks.json', matches:'matches.json', encounters:'encounters.json', regions:'regions.json', positions:'positions.json', ddragon:'ddragon.json' };
  // Escribe roster-extra.json (cuentas agregadas por el admin) para que fetch-data las incluya.
  const writeRoster = async () => {
    // Cuentas a trackear: mains de jugadores REGISTRADOS + sus smurfs + roster manual (admin).
    try {
      const us   = await q("SELECT riotid FROM users  WHERE coalesce(riotid,'')<>'' AND coalesce(org_ok, true)");
      const rows = await q('SELECT riotid FROM roster ORDER BY created_at');
      const sm   = await q('SELECT riotid FROM smurfs ORDER BY id');
      const all  = [...new Set([...us.map(r=>r.riotid), ...rows.map(r=>r.riotid), ...sm.map(r=>r.riotid)])];
      fs.writeFileSync(path.join(ROOT, 'roster-extra.json'), JSON.stringify(all));
    } catch {}
    try { const hid = await q('SELECT riotid FROM roster_hidden');
      fs.writeFileSync(path.join(ROOT, 'roster-removed.json'), JSON.stringify(hid.map(r=>r.riotid))); } catch {}
    // Reportes frescos del overlay (últimos 10 min): el runner los usa para saltarse llamadas a Riot.
    try {
      const reps = await q("SELECT riotid, entry, in_game, (EXTRACT(EPOCH FROM updated_at)*1000)::bigint AS at FROM overlay_reports WHERE updated_at > now() - interval '10 minutes'");
      const obj = {}; reps.forEach(r => { obj[r.riotid] = { entry:r.entry, inGame:r.in_game, at:Number(r.at) }; });
      fs.writeFileSync(path.join(ROOT, 'overlay-reports.json'), JSON.stringify(obj));
    } catch {}
    // Partidas que el overlay avisó que terminaron (últimas 3 h): el runner las pide directo a Riot.
    try {
      const gs = await q("SELECT riotid, game_id FROM overlay_game_end WHERE at > now() - interval '3 hours'");
      const og = {}; gs.forEach(r => { (og[r.riotid] = og[r.riotid] || []).push(r.game_id); });
      fs.writeFileSync(path.join(ROOT, 'overlay-games.json'), JSON.stringify(og));
      q("DELETE FROM overlay_game_end WHERE at < now() - interval '2 days'").catch(() => {});
    } catch {}
  };

  // El caché (PUUIDs, rangos y sobre todo el historial ±LP/aegis) se guarda en
  // Postgres para que sobreviva los reinicios/redeploys de Render (disco efímero).
  const loadCache = async () => {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive:true });
    for (const [id, file] of Object.entries(CACHE_FILES)){
      try { const row = await q1('SELECT data FROM fetch_cache WHERE id=$1', [id]);
        if (row && row.data){ const raw = JSON.stringify(row.data); fs.writeFileSync(path.join(CACHE_DIR, file), raw); lastSaved[id] = hashOf(raw); } } catch {}
    }
    await mergeSeed();
  };
  // Semilla permanente (fetch_seed): el runner NUNCA la sobrescribe. Se fusiona en
  // el caché en cada arranque para restaurar el historial ±LP/aegis inicial. La
  // fusión es idempotente (dedup por 'end'/'id') y los datos viejos caen solos
  // cuando entran 40 partidas nuevas más recientes.
  const mergeSeed = async () => {
    let seed; try { const r = await q1("SELECT data FROM fetch_seed WHERE id='matches'"); seed = r && r.data; } catch { return; }
    if (seed){
      const file = path.join(CACHE_DIR, CACHE_FILES.matches);
      let cur = {}; try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      for (const puuid in seed){
        const s = seed[puuid] || {};
        const c = cur[puuid] || (cur[puuid] = { games:[], lpGames:[], lastAbsLP:null });
        // Une el seed (línea base) con lo YA acumulado, sin perder partidas (dedup por end+delta).
        const seen = new Set(), merged = [];
        const refEnds = new Set((c.lpGames || []).filter(g => g && g.refunded).map(g => g.end));   // LP devuelto: manda la versión nueva
        for (const g of [...(c.lpGames || []), ...(s.lpGames || [])]){
          if (!g || g.end == null) continue;
          if (refEnds.has(g.end) && !g.refunded) continue;
          const k = g.end + '|' + (g.delta || 0);
          if (seen.has(k)) continue; seen.add(k); merged.push(g);
        }
        // El runner trabaja con lpGames del MÁS NUEVO al más viejo (unshift + slice(0,40) + [0].pending).
        // Antes aquí se ordenaba al revés (viejo→nuevo): tras cada reinicio el runner insertaba la
        // partida nueva al frente y su slice(0,40) botaba las MÁS RECIENTES → partidas sin ±LP.
        merged.sort((a, b) => (b.end || 0) - (a.end || 0));
        c.lpGames = merged.slice(0, 80);   // conserva las 80 más recientes
        if (c.lastAbsLP == null && s.lastAbsLP != null) c.lastAbsLP = s.lastAbsLP;
        if ((!c.games || !c.games.length) && s.games) c.games = s.games;
      }
      fs.writeFileSync(file, JSON.stringify(cur));
    }
    try {   // sembrar puuids que falten (evita re-resolver contra Riot)
      const pr = await q1("SELECT data FROM fetch_seed WHERE id='puuids'");
      if (pr && pr.data){
        const pf = path.join(CACHE_DIR, CACHE_FILES.puuids);
        let pcur = {}; try { pcur = JSON.parse(fs.readFileSync(pf,'utf8')); } catch {}
        for (const k in pr.data) if (!pcur[k]) pcur[k] = pr.data[k];
        fs.writeFileSync(pf, JSON.stringify(pcur));
      }
    } catch {}
  };
  // Solo se sube lo que cambió desde el último respaldo (p.ej. regions.json pesa ~1,9 MB y casi nunca cambia):
  // era la mayor parte de la banda "Service-Initiated" de Render.
  const lastSaved = {};
  const hashOf = raw => crypto.createHash('sha1').update(raw).digest('hex');
  // only: guardar solo esos ids (p. ej. ['matches']). 'matches' va primero: es el ±LP de cada partida y es lo que más duele perder.
  const saveCache = async (only) => {
    const order = ['matches', ...Object.keys(CACHE_FILES).filter(k => k !== 'matches')];
    for (const id of order){ const file = CACHE_FILES[id]; if (only && !only.includes(id)) continue;
      try { const raw = fs.readFileSync(path.join(CACHE_DIR, file), 'utf8'), h = hashOf(raw);
        if (lastSaved[id] === h) continue;
        await q('INSERT INTO fetch_cache (id,data,updated_at) VALUES ($1,$2::jsonb,now()) ON CONFLICT (id) DO UPDATE SET data=$2::jsonb, updated_at=now()', [id, raw]);
        lastSaved[id] = h; } catch {}
    }
  };
  // Un ciclo del tracker nunca puede durar más de RUN_MAX_MS: antes, si quedaba colgado, el ranking (y las
  // partidas en vivo) se congelaban hasta el próximo reinicio.
  // Normal: 8 min (un ciclo dura 1-3). El primero tras un reinicio puede tardar más (re-pide datos a Riot): 15 min.
  const RUN_MAX_MS = (Number(process.env.RUN_MAX_MIN) || 8) * 60 * 1000, RUN_MAX_FIRST_MS = 15 * 60 * 1000;
  let runCount = 0;
  const runOnce = () => new Promise(res => {
    const lim = runCount++ === 0 ? Math.max(RUN_MAX_MS, RUN_MAX_FIRST_MS) : RUN_MAX_MS;
    const p = spawn(process.execPath, [path.join(ROOT, 'fetch-data.js')], { cwd: ROOT, env: process.env, stdio: 'inherit' });
    const kill = setTimeout(() => { console.warn('⚠ ciclo del tracker excedió ' + (lim / 60000) + ' min: se corta'); try { p.kill('SIGKILL'); } catch {} }, lim);
    const done = () => { clearTimeout(kill); res(); };
    p.on('exit', done); p.on('error', done);
  });

  console.log(`▶ Runner embebido activo — actualiza el ranking cada ${INTERVAL / 1000}s`);
  (async () => {
    // Muestra de inmediato el ÚLTIMO ranking bueno (guardado en DB), para no servir el
    // players.json viejo del repo durante los ~2-3 min del primer ciclo tras un redeploy.
    let bootAt = 0, firstCycleDone = false;
    try { const row = await q1("SELECT data, updated_at FROM fetch_cache WHERE id='players'"); if (row && row.data){ liveData = row.data; bootAt = new Date(row.updated_at).getTime(); } } catch {}
    // Deploy sin corte: Render arranca este servidor ANTES de apagar el viejo, que guarda su ranking al apagarse.
    // Hasta terminar el primer ciclo propio, cada 10 s se revisa si llegó un ranking más nuevo y se usa (si no, se
    // mostraba unos minutos un ranking atrasado: LP que 'se deshacían').
    const bootPoll = setInterval(async () => {
      if (firstCycleDone) return clearInterval(bootPoll);
      try { const r = await q1("SELECT updated_at FROM fetch_cache WHERE id='players'"); const at = r ? new Date(r.updated_at).getTime() : 0;
        if (at > bootAt){ const row = await q1("SELECT data FROM fetch_cache WHERE id='players'"); if (row && row.data && !firstCycleDone){ liveData = row.data; bootAt = at; console.log('Ranking del servidor anterior cargado'); } } } catch {}
    }, 10000);
    setTimeout(() => clearInterval(bootPoll), 15 * 60 * 1000);
    // Deploy sin corte: el servidor anterior sigue vivo y guarda su caché (±LP de cada partida) recién cuando Render lo apaga,
    // DESPUÉS de que este arrancó. Antes se cargaba el caché viejo de inmediato y se perdía el LP de las partidas de las
    // últimas horas (quedaban sin LP). Se espera hasta 30 s a que llegue ese guardado; si no hay servidor anterior, sigue igual.
    try {
      const at0 = await q1("SELECT updated_at FROM fetch_cache WHERE id='matches'"), t0 = at0 ? new Date(at0.updated_at).getTime() : 0, until = Date.now() + 30000;
      while (Date.now() < until){
        await new Promise(r => setTimeout(r, 3000));
        const r = await q1("SELECT updated_at FROM fetch_cache WHERE id='matches'");
        if (r && new Date(r.updated_at).getTime() > t0){ console.log('Caché del servidor anterior recibido'); await new Promise(r => setTimeout(r, 8000)); break; }
      }
    } catch {}
    await loadCache();   // restaura el historial ±LP/aegis persistido
    let lastPersist = Date.now(), lastPlayersHash = '', lastPlayersAt = 0, lastMatchesAt = Date.now();   // el ranking (liviano) se respalda tras el 1er ciclo y luego cada 20 min
    const PERSIST_MS = (Number(process.env.PERSIST_MIN) || 120) * 60 * 1000;   // cada cuánto persistir los blobs a Supabase (antes: cada ciclo; luego 30 min)
    const persistPlayers = async () => { const raw = JSON.stringify(liveData), h = hashOf(raw); if (h === lastPlayersHash) return;
      try { await q("INSERT INTO fetch_cache (id,data,updated_at) VALUES ('players',$1::jsonb,now()) ON CONFLICT (id) DO UPDATE SET data=$1::jsonb, updated_at=now()", [raw]); lastPlayersHash = h; } catch {} };
    // Al apagarse (deploy/reinicio, Render manda SIGTERM y espera ~30 s) se respalda lo último: así el intervalo
    // largo no pierde historial.
    let stopping = false;
    process.once('SIGTERM', async () => { if (stopping) return; stopping = true;
      const t = setTimeout(() => process.exit(0), 20000);   // primero el ranking (liviano y es lo que se ve al reiniciar), después los cachés grandes
      // primero el ±LP de cada partida (si se pierde, las partidas recientes quedan sin LP), luego el ranking y el resto
      console.log('SIGTERM: guardando caché');
      try { await saveCache(['matches']); console.log('SIGTERM: ±LP guardado'); } catch (e) { console.log('SIGTERM: ±LP falló ' + e.message); }
      try { await persistPlayers(); } catch {} try { await saveCache(); } catch {} clearTimeout(t); process.exit(0); });
    for (;;){
      const t = Date.now();
      try {
        await writeRoster(); await runOnce();
        liveData = JSON.parse(fs.readFileSync(path.join(ROOT, 'players.json'), 'utf8'));   // ranking fresco EN MEMORIA cada ciclo (gratis)
        firstCycleDone = true;
        // Los blobs de caché SOLO se leen al arrancar (restaurar tras un redeploy), así que persistirlos
        // cada 90s era ~64 GB/mes de egress a Supabase. Se persisten cada PERSIST_MS (30 min).
        if (Date.now() - lastPersist >= PERSIST_MS){
          lastPersist = Date.now();
          await saveCache();
          await persistPlayers(); lastPlayersAt = Date.now();
        } else { await persistPlayers(); lastPlayersAt = Date.now(); }   // cada ciclo (solo si cambió): tras un reinicio se parte con el ranking de hace 1-2 min, no de hasta 20
        // El ±LP de cada partida (matches, ~65 KB) se respalda cada 5 min: en los redeploys el guardado al apagarse no alcanza a correr,
        // se perdía el LP de las partidas de las últimas horas (quedaban sin LP en el historial).
        if (Date.now() - lastMatchesAt >= 5 * 60 * 1000){ lastMatchesAt = Date.now(); await saveCache(['matches', 'ranks', 'puuids', 'puuids2', 'positions']); }   // + rangos: así el 1er ciclo tras un redeploy no re-pide todo a Riot (tardaba ~6 min)
        // Récord de LP: sube el peak_abs de cada cuenta si su LP actual lo supera (batch en un solo statement).
        try {
          const pls = (liveData.players || []).map(pl => ({ rid:(pl.rid||'').toLowerCase(), abs:absLPof(pl.tier, pl.div, pl.lp), tier: pl.tier || null })).filter(x => x.rid && x.abs != null);
          if (pls.length){
            // el tier del peak se guarda cuando se marca un peak nuevo (para mostrar Gran Maestro / Challenger en la vista Peak). Riot sube a Challenger una vez al día: si llega con los mismos LP del peak, se corrige.
            const vals = pls.map((_, i) => `($${i*3+1},$${i*3+2},$${i*3+3})`).join(',');
            await q(`INSERT INTO peak_lp (rid, peak_abs, peak_tier) VALUES ${vals} ON CONFLICT (rid) DO UPDATE SET
              peak_tier = CASE WHEN EXCLUDED.peak_abs > peak_lp.peak_abs THEN EXCLUDED.peak_tier WHEN EXCLUDED.peak_abs = peak_lp.peak_abs AND (peak_lp.peak_tier IS NULL OR EXCLUDED.peak_tier = 'CHALLENGER') THEN EXCLUDED.peak_tier ELSE peak_lp.peak_tier END,
              peak_abs=GREATEST(peak_lp.peak_abs, EXCLUDED.peak_abs), updated_at=now()`, pls.flatMap(x => [x.rid, x.abs, x.tier]));
          }
        } catch {}
      }
      catch (e){ console.error('Runner embebido:', e.message); }
      await new Promise(r => { const tm = setTimeout(r, Math.max(0, INTERVAL - (Date.now() - t))); RUNNER_WAKE = () => { clearTimeout(tm); r(); }; });
      RUNNER_WAKE = null;
    }
  })();
}

// ---- Auto-detección de cambios de nombre (renames) ----
// El PUUID de una cuenta de Riot NO cambia aunque el jugador cambie su Riot ID. Cada ~30 min
// consultamos el nombre actual de cada cuenta registrada por su puuid y, si cambió, actualizamos
// el Riot ID guardado (jugadores, smurfs, roster y equipos). El historial ya se consolida por puuid.
async function accountByPuuid(puuid, KEY){
  try {
    const r = await fetch(`https://americas.api.riotgames.com/riot/account/v1/accounts/by-puuid/${encodeURIComponent(puuid)}`, { headers: { 'X-Riot-Token': KEY } });
    if (!r.ok) return null;
    const j = await r.json();
    return (j && j.gameName) ? (j.gameName + '#' + j.tagLine) : null;
  } catch { return null; }
}
async function applyRename(w, newRid){
  const oldRid = w.rid;
  try {
    if (w.kind === 'user')   await q('UPDATE users  SET riotid=$1 WHERE id=$2', [newRid, w.id]);
    if (w.kind === 'smurf')  await q('UPDATE smurfs SET riotid=$1 WHERE id=$2', [newRid, w.id]);
    if (w.kind === 'roster') await q('UPDATE roster SET riotid=$1 WHERE lower(riotid)=lower($2)', [newRid, oldRid]);
    // Equipos: mueve las filas al nombre nuevo evitando choque de PK (riotid,team).
    await q('DELETE FROM team_members WHERE lower(riotid)=lower($1) AND team IN (SELECT team FROM team_members WHERE lower(riotid)=lower($2))', [newRid, oldRid]);
    await q('UPDATE team_members SET riotid=$1 WHERE lower(riotid)=lower($2)', [newRid, oldRid]);
    console.log(`↻ rename detectado: ${oldRid} → ${newRid} (${w.kind})`);
  } catch (e){ console.error('applyRename:', e.message); }
}
async function detectRenames(){
  const KEY = process.env.RIOT_API_KEY; if (!KEY) return;
  const watch = [];
  for (const u of await q("SELECT id, riotid FROM users  WHERE coalesce(riotid,'')<>''")) watch.push({ kind:'user',   id:u.id, rid:u.riotid });
  for (const s of await q("SELECT id, riotid FROM smurfs WHERE coalesce(riotid,'')<>''")) watch.push({ kind:'smurf',  id:s.id, rid:s.riotid });
  for (const r of await q("SELECT riotid    FROM roster WHERE coalesce(riotid,'')<>''")) watch.push({ kind:'roster',          rid:r.riotid });
  // puuid por rid desde el historial crudo (sin gastar llamadas a Riot para resolver).
  const rid2puuid = await ridPuuidMap();   // mapa cacheado (evita re-escanear match_participants)
  for (const w of watch){
    const puuid = rid2puuid[(w.rid || '').toLowerCase()]; if (!puuid) continue;
    const cur = await accountByPuuid(puuid, KEY);
    await new Promise(r => setTimeout(r, 120));   // suave con el rate limit de Riot
    if (!cur) continue;
    if (cur.toLowerCase() === (w.rid || '').toLowerCase()) continue;   // sin cambios
    await applyRename(w, cur);
  }
}

// ================= PREINSCRIPCIONES AL SOLOQ CHALLENGE =================
// Formulario público (preinscripcion.html). Una por correo: si reenvía con el mismo correo, se actualiza.
const PRE = {
  // todas las universidades de Chile; la facultad solo se pide para la Universidad de Chile
  universities: ["Universidad de Chile","Universidad Academia de Humanismo Cristiano","Universidad de Aconcagua","Universidad Adolfo Ibáñez (UAI)","Universidad Adventista de Chile","Universidad del Alba","Universidad Alberto Hurtado","Universidad Andrés Bello (UNAB)","Universidad de Antofagasta","Universidad de Artes, Ciencias y Comunicación (UNIACC)","Universidad Arturo Prat","Universidad de Atacama","Universidad Austral de Chile","Universidad Autónoma de Chile","Universidad de Aysén","Universidad Bernardo O'Higgins","Universidad del Bío-Bío","Pontificia Universidad Católica de Chile (UC)","Universidad Católica de la Santísima Concepción","Universidad Católica de Temuco","Pontificia Universidad Católica de Valparaíso (PUCV)","Universidad Católica del Maule","Universidad Católica del Norte","Universidad Católica Silva Henríquez","Universidad Central de Chile","Universidad de Concepción","Universidad del Desarrollo (UDD)","Universidad Diego Portales (UDP)","Universidad Finis Terrae","Universidad Gabriela Mistral","Universidad de La Frontera","Universidad de La Serena","Universidad de las Américas (UDLA)","Universidad de los Andes","Universidad de Los Lagos","Universidad de Magallanes","Universidad Mayor","Universidad Metropolitana de Ciencias de la Educación (UMCE)","Universidad Miguel de Cervantes","Universidad de O'Higgins","Universidad de Playa Ancha","Universidad San Sebastián","Universidad de Santiago de Chile (USACH)","Universidad Santo Tomás","Universidad SEK","Universidad de Talca","Universidad de Tarapacá","Universidad Técnica Federico Santa María (USM)","Universidad Tecnológica de Chile INACAP","Universidad Tecnológica Metropolitana (UTEM)","Universidad de Valparaíso","Universidad Viña del Mar","Otra"],
  faculties: ['Arquitectura y Urbanismo', 'Artes', 'Ciencias', 'Ciencias Agronómicas', 'Ciencias Físicas y Matemáticas (FCFM)',
    'Ciencias Forestales y de la Conservación de la Naturaleza', 'Ciencias Químicas y Farmacéuticas', 'Ciencias Sociales',
    'Ciencias Veterinarias y Pecuarias', 'Comunicación e Imagen', 'Derecho', 'Economía y Negocios (FEN)', 'Filosofía y Humanidades',
    'Gobierno', 'Medicina', 'Odontología', 'Instituto de Estudios Internacionales', 'Programa de Bachillerato', 'Otra'],
  interest: ['si', 'talvez', 'no'], way: ['grinding', 'compra', 'nose'], fee: [0, 3000, 5000, 10000],
  roles: ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY', 'FILL'],
  ranks: ['UNRANKED', 'IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'],
  sources: ['Un amigo', 'Discord', 'Redes sociales', 'U-Cursos', 'Grupos organizados', 'Esta página', 'Otro'],
};
const PRE_HITS = new Map();   // ip -> [timestamps] (máx. 6 envíos por hora por IP)
app.post('/api/preinscripcion', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true });   // trampa para bots (campo oculto)
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const now = Date.now(), hits = (PRE_HITS.get(ip) || []).filter(t => now - t < 3600e3);
  if (hits.length >= 6) return res.status(429).json({ error: 'Demasiados envíos. Intenta en un rato.' });
  hits.push(now); PRE_HITS.set(ip, hits);
  const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const email = str(b.email, 120).toLowerCase(), name = str(b.name, 100), discord = str(b.discord, 60), career = str(b.career, 100);
  if (!PRE.interest.includes(b.interest)) return res.status(400).json({ error: 'Responde si jugarías el challenge' });
  if (name.length < 3) return res.status(400).json({ error: 'Escribe tu nombre completo' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Correo inválido' });
  if (discord.length < 2) return res.status(400).json({ error: 'Escribe tu Discord' });
  const university = b.university == null || b.university === '' ? 'Universidad de Chile' : String(b.university);   // formularios viejos: U. de Chile
  if (!PRE.universities.includes(university)) return res.status(400).json({ error: 'Elige tu universidad' });
  const isUch = university === 'Universidad de Chile';
  if (isUch && !PRE.faculties.includes(b.faculty)) return res.status(400).json({ error: 'Elige tu facultad' });
  const faculty = isUch ? b.faculty : '';
  if (career.length < 2) return res.status(400).json({ error: 'Escribe tu carrera' });
  if (!PRE.way.includes(b.account_way)) return res.status(400).json({ error: 'Elige cómo conseguirías tu cuenta' });
  const fee = b.fee !== '' && b.fee != null && PRE.fee.includes(Number(b.fee)) ? Number(b.fee) : null; if (fee === null) return res.status(400).json({ error: 'Elige cuánto pagarías de entrada' });
  if (!PRE.roles.includes(b.role)) return res.status(400).json({ error: 'Elige el rol que te gustaría jugar' });
  if (!PRE.ranks.includes(b.peak_rank)) return res.status(400).json({ error: 'Elige tu rango más alto' });
  if (!b.rules_ok) return res.status(400).json({ error: 'Tienes que confirmar que leíste las reglas' });
  const riotid = str(b.riotid, 40); if (riotid && !/^.+#.+$/.test(riotid)) return res.status(400).json({ error: 'La cuenta debe ser Nombre#TAG' });
  // ¿jugador de la organización? → elige quién es (y no se pregunta cómo se enteró). Con sesión de la org, es él mismo.
  const me = await optionalUid(req), meUser = me ? await q1('SELECT id FROM users WHERE id=$1', [me]) : null;
  const org = !!meUser || b.org_member === true || b.org_member === 'si';
  let orgUid = null;
  if (org){ orgUid = meUser ? meUser.id : (Number(b.org_user_id) || null);
    if (!orgUid || !(await q1('SELECT 1 FROM users WHERE id=$1', [orgUid]))) return res.status(400).json({ error: 'Elige qué jugador de la organización eres' });
    // un jugador de la org se preinscribe una sola vez (con otro correo no puede volver a tomarlo)
    if (await q1('SELECT 1 FROM preinscriptions WHERE org_user_id=$1 AND email<>$2', [orgUid, email])) return res.status(400).json({ error: 'Ese jugador de la organización ya está preinscrito. Si eres tú y quieres corregir algo, usa el mismo correo de la primera vez.' }); }
  const source = !org && PRE.sources.includes(b.source) ? b.source : null;
  const extendUc = org && ['si', 'no', 'nose', 'igual'].includes(b.extend_uc) ? b.extend_uc : null;
  // meses que le acomodan (puede marcar varios): se guardan en orden, separados por coma
  const MONTHS = ['enero', 'febrero', 'marzo', 'despues'], picked = new Set([].concat(b.start_month || []).map(String));
  const startMonth = MONTHS.filter(m => picked.has(m)).join(',') || null;
  if (!startMonth) return res.status(400).json({ error: 'Elige al menos un mes para el inicio' });
  if (org && !extendUc) return res.status(400).json({ error: 'Responde si extenderías la invitación a la comunidad UC' });
  // corregir una preinscripción: solo desde la misma conexión o con la sesión del jugador (antes bastaba saber el correo)
  const prev = await q1('SELECT ip, org_user_id FROM preinscriptions WHERE email=$1', [email]);
  if (prev && prev.ip !== ip && !(meUser && prev.org_user_id === meUser.id)) return res.status(409).json({ error: 'Ese correo ya está preinscrito. Para corregirla, hazlo desde la misma conexión o escríbele a un admin.' });
  await q(`INSERT INTO preinscriptions (email, name, discord, faculty, career, interest, account_way, fee, role, riotid, peak_rank, source, comments, contact_ok, ip, org_member, org_user_id, extend_uc, start_month, university)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
           ON CONFLICT (email) DO UPDATE SET name=$2, discord=$3, faculty=$4, career=$5, interest=$6, account_way=$7, fee=$8, role=$9, riotid=$10,
             peak_rank=$11, source=$12, comments=$13, contact_ok=$14, ip=$15, org_member=$16, org_user_id=$17, extend_uc=$18, start_month=$19, university=$20, updated_at=now()`,
    [email, name, discord, faculty, career, b.interest, b.account_way, fee, b.role, riotid || null, b.peak_rank, source, str(b.comments, 1000) || null, !!b.contact_ok, ip, org, orgUid, extendUc, startMonth, university]);
  res.json({ ok: true });
}));
// Contador público: cuántos se han preinscrito (los que dijeron Sí o Tal vez; el "No" no cuenta como preinscrito)
app.get('/api/preinscripcion/count', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=30');
  const r = await q1("SELECT count(*)::int n FROM preinscriptions WHERE interest IN ('si','talvez')");
  res.json({ count: r ? r.n : 0 });
}));
// ¿Este usuario ya se preinscribió? (para el popup de la portada). Sin sesión de la org → null (lo decide el navegador).
app.get('/api/preinscripcion/me', wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const uid = await optionalUid(req); if (!uid) return res.json({ done: null });
  res.json({ done: !!(await q1('SELECT 1 FROM preinscriptions WHERE org_user_id=$1', [uid])) });
}));
app.get('/api/preinscripcion/options', wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  // jugadores de la organización que aún no se preinscriben (solo el nick, que ya es público en el ranking)
  const players = (await q(`SELECT id, nickname FROM users WHERE coalesce(nickname,'')<>''
                            AND id NOT IN (SELECT org_user_id FROM preinscriptions WHERE org_user_id IS NOT NULL) ORDER BY lower(nickname)`)).map(u => ({ id: u.id, nick: u.nickname }));
  // con sesión de la org: se detecta solo (aunque ya esté preinscrito, para que pueda corregir)
  const uid = await optionalUid(req), u = uid ? await q1('SELECT id, nickname, discord, email FROM users WHERE id=$1', [uid]) : null;
  const done = u ? await q1('SELECT email FROM preinscriptions WHERE org_user_id=$1', [u.id]) : null;
  res.json({ ...PRE, players, me: u ? { id: u.id, nick: u.nickname, discord: u.discord || '', email: (done && done.email) || u.email || '', already: !!done } : null });
}));
app.get('/api/admin/preinscripciones', auth, requireAdmin, wrap(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await q(`SELECT p.id, p.email, p.name, p.discord, coalesce(p.university, 'Universidad de Chile') AS university, p.faculty, p.career, p.interest, p.account_way, p.fee, p.role, p.riotid, p.peak_rank, p.source, p.comments, p.contact_ok,
                      p.org_member, p.org_user_id, u.nickname AS org_nick, p.extend_uc, p.start_month, p.created_at, p.updated_at
                    FROM preinscriptions p LEFT JOIN users u ON u.id = p.org_user_id ORDER BY p.created_at DESC`));
}));
// Usuarios externos (cuentas creadas en la página por gente que no es de la org), con si se preinscribió y su Ranked.
app.get('/api/admin/externos', auth, requireAdmin, wrap(async (req, res) => {
  res.json(await q(`SELECT x.id, x.email, x.riotid, x.nickname, x.realname, x.university, x.avatar, x.created_at,
                           (p.id IS NOT NULL) AS preinscrito, p.interest AS pre_interest,
                           r.lp AS rk_lp, coalesce(r.wins, 0) AS rk_wins, coalesce(r.losses, 0) AS rk_losses
                      FROM ext_users x
                      LEFT JOIN preinscriptions p ON lower(p.email) = lower(x.email)
                      LEFT JOIN ranked_players r ON r.user_id = $1 + x.id
                     ORDER BY x.created_at DESC`, [RK_EXT]));
}));
app.post('/api/admin/preinscripciones/:id/delete', auth, requireAdmin, wrap(async (req, res) => {
  await q('DELETE FROM preinscriptions WHERE id=$1', [Number(req.params.id)]); res.json({ ok: true });
}));

// Cuentas de prueba (solo superadmin), con su propia API key: ver track.js
// identidad de quien llama (para "una cuenta por persona"): uid = jugador de la org, xid = usuario externo
async function reqIdentity(req){
  const id = await rkOptionalUid(req); if (!id) return {};
  return id > RK_EXT ? { uid: null, xid: id - RK_EXT } : { uid: id, xid: null };
}
require('./track')(app, { q, q1, wrap, auth, isSuper: rkIsSuper, reqIdentity, reqIsAdmin, tooMany });

init()
  .then(() => app.listen(PORT, () => {
    console.log(`✔ Backend + web en http://localhost:${PORT}`);
    loadChampions();
    startEmbeddedRunner();
    // Detección automática de cumplimiento de castigos (cada 3 min) si hay Riot key.
    if (process.env.RIOT_API_KEY){
      const check = () => runCheck({ q, KEY: process.env.RIOT_API_KEY, champTags: CHAMP_TAGS }).catch(e => console.error('checker:', e.message));
      setTimeout(check, 20000);
      setInterval(check, 180000);
      // Otorga Blue Shells automáticamente por logros en SoloQ (cada GRANTER_SEC, 5 min por defecto).
      const grant = () => runGrant({ q, KEY: process.env.RIOT_API_KEY }).catch(e => console.error('granter:', e.message));
      const GRANT_MS = (Number(process.env.GRANTER_SEC) || 300) * 1000;
      setTimeout(grant, 45000);
      setInterval(grant, GRANT_MS);
      // Auto-detección de cambios de nombre (cada 30 min).
      const renames = () => detectRenames().catch(e => console.error('renames:', e.message));
      setTimeout(renames, 90000);
      setInterval(renames, 30 * 60 * 1000);
    }
  }))
  .catch(e => { console.error('❌ No se pudo conectar a la base de datos:', e.message); process.exit(1); });
