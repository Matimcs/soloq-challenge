/* ============================================================
   fetch-data.js  —  Consulta la Riot API y escribe players.json / players.js
   ------------------------------------------------------------
   La API key SOLO vive aquí (backend). Nunca en el frontend.
   Uso:  RIOT_API_KEY=xxxx node fetch-data.js
   Región: LAS  (cluster de cuentas: americas · plataforma: la2)

   Genera:
     - Ranking (tabla)
     - Live Games estilo scoreboard: ambos equipos, 10 jugadores con
       campeón + hechizos + rango, bans, y el jugador del challenge
       resaltado con su posición.
   ============================================================ */
const fs = require('fs');
const path = require('path');

const API_KEY = process.env.RIOT_API_KEY;
// Segunda key de tracking (opcional): se usa para el RANGO de las cuentas del ranking, que es la consulta que más se repite
// (una por cuenta por ciclo). Tiene su propio límite de peticiones. Los PUUID son distintos por key, así que el historial
// (match-v5) y las partidas en vivo siguen con la key principal: así la base no mezcla PUUIDs.
const API_KEY_2 = process.env.RIOT_API_KEY_2 || '';
if (!API_KEY) { console.error('Falta RIOT_API_KEY'); process.exit(1); }

const CLUSTER  = 'americas';   // account-v1
const PLATFORM = 'la2';        // league-v4 / spectator-v5  (LAS = la2)

const RIOT_IDS = [
  'SionAntisionista#SAS', 'Krok#DEUS', 'Petu#99999', 'Plüs#SICK', 'Sunless#0410',
  'Yoyobox#1899', 'Kriida#7777', 'HudsonHornet#gueon',
  'Yutsero#LAS', 'Lacosabuena#LAS', 'Dekai#LAS', 'vishh#LAS', 'kıwı#wıkı',
  'elmaio04#LAS', 'DeSean#Elba', 'Henry Miller#379',
  'Hunßatz#LAS', 'pancho pistolas2#LAS',
];
// NOTA: 'AntisionistaSion#SMURF' se renombró a 'Maio#Fidd' (smurf de user 1 en la DB → llega vía
// roster-extra.json). Se quitó de esta lista fija porque, aunque Riot ya devuelve 404 para el nombre
// viejo, el puuidCache persistido lo resolvía igual y ganaba el dedup por puuid, tapando a Maio#Fidd.
// Cuentas agregadas manualmente desde el admin (el server escribe roster-extra.json desde la DB).
try {
  const extra = JSON.parse(fs.readFileSync(path.join(__dirname, 'roster-extra.json'), 'utf8'));
  if (Array.isArray(extra)) for (const rid of extra) if (rid && !RIOT_IDS.includes(rid)) RIOT_IDS.push(rid);
} catch {}
// Cuentas eliminadas por el admin (roster_hidden en la DB): se excluyen del ranking
// aunque estén en la lista fija de arriba.
try {
  const removed = JSON.parse(fs.readFileSync(path.join(__dirname, 'roster-removed.json'), 'utf8'));
  if (Array.isArray(removed) && removed.length){
    const hide = new Set(removed);
    for (let i = RIOT_IDS.length - 1; i >= 0; i--) if (hide.has(RIOT_IDS[i])) RIOT_IDS.splice(i, 1);
  }
} catch {}
// Reportes del overlay (exe): rango/estado que los jugadores mandan desde su cliente (GRATIS,
// vía LCU). Si hay uno fresco para un jugador, el runner NO llama a Riot para su rango/spectator.
let OVERLAY_REPORTS = {};
try { OVERLAY_REPORTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'overlay-reports.json'), 'utf8')) || {}; } catch {}
const REPORT_TTL = 6 * 60 * 1000;
const ovKey = r => String(r || '').toLowerCase().replace(/\s+/g, '');
const OVERLAY_REPORTS_N = {}; for (const k in OVERLAY_REPORTS) OVERLAY_REPORTS_N[ovKey(k)] = OVERLAY_REPORTS[k];
function freshReport(rid){
  const r = OVERLAY_REPORTS[rid] || OVERLAY_REPORTS_N[ovKey(rid)];
  return (r && r.at && (Date.now() - r.at) < REPORT_TTL) ? r : null;
}
// SoloQ que el overlay avisó que terminaron (por cuenta): se piden directo a Riot, sin listar.
let OVERLAY_GAMES = {};
try { const og = JSON.parse(fs.readFileSync(path.join(__dirname, 'overlay-games.json'), 'utf8')) || {}; for (const k in og) OVERLAY_GAMES[ovKey(k)] = og[k]; } catch {}

// ===== Persistencia de datos crudos en Postgres (para stats históricas a futuro) =====
// Guarda CADA participante de CADA partida que juega un jugador del torneo: aliado/rival,
// campeón, KDA, si es del torneo o externo. Idempotente (PK match_id+puuid). Así se puede
// hacer luego, p.ej., "top de externos más enfrentados a favor/en contra" con solo consultar.
const TOURNAMENT_SET = new Set(RIOT_IDS.map(s => s.toLowerCase()));
let pgPool = null;
async function initDB(){
  if (!process.env.DATABASE_URL) return;
  try {
    // El runner corre desde la raíz, pero 'pg' vive en backend/node_modules.
    let Pool;
    try { ({ Pool } = require('pg')); }
    catch { ({ Pool } = require(path.join(__dirname, 'backend', 'node_modules', 'pg'))); }
    const isLocal = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
    pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: isLocal ? false : { rejectUnauthorized: false }, max: 3 });
    await pgPool.query(`CREATE TABLE IF NOT EXISTS match_participants (
      match_id      TEXT,
      puuid         TEXT,
      riotid        TEXT,
      name          TEXT,
      champion      TEXT,
      position      TEXT,
      team_id       INTEGER,
      win           BOOLEAN,
      kills         INTEGER,
      deaths        INTEGER,
      assists       INTEGER,
      is_tournament BOOLEAN DEFAULT false,
      game_end      BIGINT,
      created_at    TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (match_id, puuid)
    )`);
    console.log('✔ DB conectada (match_participants)');
    try { (await pgPool.query("SELECT match_id || '|' || puuid AS k FROM match_participants WHERE afk_loss AND is_tournament")).rows.forEach(r => AFK_IDS.add(r.k)); } catch {}
    try { (await pgPool.query("SELECT match_id || '|' || puuid AS k FROM match_participants WHERE voided")).rows.forEach(r => VOID_IDS.add(r.k)); } catch {}
  } catch (e) { console.error('DB match_participants:', e.message); pgPool = null; }
}
// Derrota SIN pérdida de LP: la partida terminó por comportamiento disruptivo de un compañero
// ("IGNB surrender" de Riot). El equipo que rinde no pierde LP, salvo el causante.
// Derrota sin LP SEGURA: Riot terminó la partida por conducta disruptiva de un compañero. (Con un compañero AFK
// Riot a veces mitiga y a veces no — no se puede saber por la API —, así que eso solo se marca como "compañero AFK".)
// Quien quedó AFK, causó el término de la partida o iba de premade con el causante no tiene protección de LP: su derrota cuenta.
const atFault = p => !!(p.wasAfk || p.causedGameEndFromIGNBSurrender || p.wasPremadeWithIGNBGameEndCauser);
const noLpLoss = p => !p.win && !!p.teamIGNBSurrendered && !atFault(p);
// Fase de líneas desde 'challenges' de Riot: [CS al min 10, ventaja máx. de CS, ventaja máx. de nivel, solo kills, placas].
function laneStats(p){
  const c = p.challenges || {}, num = v => (typeof v === 'number' && isFinite(v)) ? v : null, int = v => num(v) == null ? null : Math.round(v);
  const jg = String(p.teamPosition || p.individualPosition || '').toUpperCase() === 'JUNGLE';
  return [num(jg ? c.jungleCsBefore10Minutes : c.laneMinionsFirst10Minutes), num(c.maxCsAdvantageOnLaneOpponent), num(c.maxLevelLeadLaneOpponent), int(c.soloKills), int(c.turretPlatesTaken)];
}
// Remake provocado por la propia cuenta (quedó AFK): Riot le resta LP y es una derrota; para el resto es un remake sin efecto.
const isAfkLoss = (p, dur) => !p.win && !!p.wasAfk && (dur > 0 && dur < 300 || !!p.gameEndedInEarlySurrender);
const AFK_LP = { 1798698485532: -17 };   // Yutsero 31-dic, Galio: tenía 17 LP y quedó en 0 sin jugar otra
const AFK_IDS = new Set();    // "matchId|puuid" de los remakes por AFK propio ya guardados
const VOID_IDS = new Set();   // "matchId|puuid" de las derrotas anuladas ya guardadas (se carga de la DB al iniciar)
// Partida ANULADA (Riot la termina por conducta disruptiva): el que pierde no pierde LP → no cuenta;
// el que gana SÍ gana LP → cuenta como victoria normal.
const isVoidLoss = p => !!p.gameEndedInIGNBSurrender && !p.win && !atFault(p);
async function saveParticipants(matchId, info){
  if (!pgPool || !info || !Array.isArray(info.participants)) return;
  const end = info.gameEndTimestamp || 0;
  const dur = info.gameDuration || 0;
  const rows = info.participants.map(p => {
    const gn = p.riotIdGameName || p.summonerName || '';
    const tg = p.riotIdTagline || '';
    const riotid = gn ? (tg ? `${gn}#${tg}` : gn) : '';
    const cs = (p.totalMinionsKilled || 0) + (p.neutralMinionsKilled || 0);
    return [matchId, p.puuid || '', riotid, gn, p.championName || '', p.teamPosition || p.individualPosition || '',
      p.teamId || 0, !!p.win, p.kills || 0, p.deaths || 0, p.assists || 0,
      riotid ? TOURNAMENT_SET.has(riotid.toLowerCase()) : false, end,
      cs, p.goldEarned || 0, p.totalDamageDealtToChampions || 0, p.visionScore || 0,
      p.pentaKills || 0, !!p.firstBloodKill, p.champLevel || 0, dur, noLpLoss(p), isVoidLoss(p), isAfkLoss(p, dur),
      ...laneStats(p)];
  }).filter(r => r[1]);   // requiere puuid
  if (!rows.length) return;
  const cols = 29;
  const values = rows.map((_, i) => '(' + Array.from({length:cols}, (_,j) => `$${i*cols+j+1}`).join(',') + ')').join(',');
  const flat = rows.flat();
  try {
    await pgPool.query(
      `INSERT INTO match_participants (match_id,puuid,riotid,name,champion,position,team_id,win,kills,deaths,assists,is_tournament,game_end,cs,gold,damage,vision,penta,first_blood,champ_level,duration,no_lp,voided,afk_loss,cs10,cs_adv,lvl_lead,solo_kills,plates)
       VALUES ${values} ON CONFLICT (match_id,puuid) DO NOTHING`, flat);
  } catch (e) { /* no romper el runner por un fallo de escritura */ }
}
// Guarda la partida COMPLETA (match-v5 entero) para el historial detallado.
async function saveMatch(matchId, m){
  if (!pgPool || !m || !m.info) return;
  try {
    await pgPool.query(
      `INSERT INTO matches (match_id,data,game_end) VALUES ($1,$2::jsonb,$3) ON CONFLICT (match_id) DO NOTHING`,
      [matchId, JSON.stringify(m), m.info.gameEndTimestamp || 0]);
  } catch (e) { /* idem */ }
}
// Auto-corrección: is_tournament se estampa al GUARDAR (con ON CONFLICT DO NOTHING,
// nunca se corrige). Si un jugador se registró DESPUÉS de que se guardó una partida
// suya, su fila quedó is_tournament=false y no aparece en encuentros/duelos. Esto
// re-marca en cada ciclo todas las filas cuyo riotid ya es del torneo. Barato (1 query).
async function reflagTournament(){
  if (!pgPool || !TOURNAMENT_SET.size) return;
  try {
    await pgPool.query(
      `UPDATE match_participants SET is_tournament=true
       WHERE is_tournament=false AND lower(riotid) = ANY($1)`, [[...TOURNAMENT_SET]]);
  } catch (e) { /* no romper el runner por un fallo de escritura */ }
}

// Master/GM/Challenger comparten escala de LP (ladder apex): se ordenan por LP entre sí,
// así un Master con más LP que un GM va arriba. El resto de tiers por debajo, por tier+div.
const TIER_ORDER = { CHALLENGER:7, GRANDMASTER:7, MASTER:7, DIAMOND:6, EMERALD:5,
                     PLATINUM:4, GOLD:3, SILVER:2, BRONZE:1, IRON:0, UNRANKED:-1 };
const DIV_VAL = { I:4, II:3, III:2, IV:1, '':0 };
const NO_DIVISION = new Set(['MASTER','GRANDMASTER','CHALLENGER']);
const HIGH_ELO = new Set(['CHALLENGER','GRANDMASTER','MASTER']);
const QUEUES = { 420:'Ranked SoloQ', 440:'Flex', 400:'Normal Draft', 430:'Normal',
                 450:'ARAM', 490:'Quickplay', 700:'Clash', 720:'ARAM Clash',
                 1700:'Arena', 900:'ARURF', 1900:'URF' };
// Nombre de tier en formato "Master" (como el sitio original)
const ROLE_LBL = { TOP:'Top', JUNGLE:'Jungla', MIDDLE:'Medio', BOTTOM:'ADC', UTILITY:'Support' };
const TIER_LABEL = { CHALLENGER:'Challenger', GRANDMASTER:'Grandmaster', MASTER:'Master',
                     DIAMOND:'Diamond', EMERALD:'Emerald', PLATINUM:'Platinum', GOLD:'Gold',
                     SILVER:'Silver', BRONZE:'Bronze', IRON:'Iron' };

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ===== Caché persistente (reduce requests entre ciclos) =====
const CACHE_DIR  = path.join(__dirname, 'cache');
const PUUID_FILE = path.join(CACHE_DIR, 'puuids.json');
const RANK_FILE  = path.join(CACHE_DIR, 'ranks.json');
const RANK_TTL   = 15 * 60 * 1000;   // rango de un RIVAL vale 15 min (dura ~1 partida)
function loadJSON(f, def){ try { return JSON.parse(fs.readFileSync(f,'utf8')); } catch { return def; } }
const MATCH_FILE = path.join(CACHE_DIR, 'matches.json');
const ENC_FILE   = path.join(CACHE_DIR, 'encounters.json');
const puuidCache = loadJSON(PUUID_FILE, {});   // "RiotId#TAG" -> puuid  (nunca caduca)
const PUUID2_FILE = path.join(CACHE_DIR, 'puuids2.json');
const puuidCache2 = loadJSON(PUUID2_FILE, {});  // "RiotId#TAG" -> puuid de la SEGUNDA key (solo para pedir el rango)
// Purga de puuids MUERTOS: si una cuenta se renombró, su viejo Riot ID puede seguir cacheado
// apuntando a un puuid que ya no resuelve (p.ej. AntisionistaSion#SMURF → Maio#Fidd). Ese puuid
// muerto además choca en el dedup por-puuid y tapa a la cuenta con su nombre nuevo. Borramos toda
// entrada que apunte a un puuid muerto conocido para forzar UNA re-resolución fresca contra Riot;
// una vez recacheado el puuid bueno, esta purga deja de aplicar (self-healing, idempotente).
const DEAD_PUUIDS = new Set([
  '6ALB0UuINXTL7rhqtk_sssLfwUVw2_RONjsmdrWB8giwsxtEXKChBMS7LaSTLrnxRA0MPbiZ19ZGLQ', // AntisionistaSion#SMURF (renombrada a Maio#Fidd)
  'fbrgBpMeobdDNVDORgXcp4rSxcA6a48O4rBPwOzDSOBPv2Haag4jvBN7XMuDsZxvi-MkuJK_aBst4Q', // SKT T1 seiya157#LAS (renombrada a Minitas Hunter#zzz, smurf de vijseia)
]);
for (const k of Object.keys(puuidCache)) if (DEAD_PUUIDS.has(puuidCache[k])) delete puuidCache[k];
const rankStore  = loadJSON(RANK_FILE,  {});   // puuid -> { entry, at }
const matchStore = loadJSON(MATCH_FILE, {});   // puuid -> { games:[{id,win,champ,end}], lastAbsLP, lpGames:[{win,delta}] }
// Derrotas que quedaron en 0 LP solo porque Riot tardó en descontar (sin AFK ni conducta disruptiva): son derrotas normales
// con LP desconocido, no mitigadas. Se quita su 0 para que no se vean grises ni dejen de contar.
const NOT_MITIG_ENDS = new Set([1792297280024, 1792295200172, 1790929612239, 1791403334796, 1792438240098, 1794260008137,
  1790037327533, 1786505006661, 1793806507844, 1794268359681, 1793179674862, 1794458960382]);
for (const pu of Object.keys(matchStore)){ const st = matchStore[pu]; if (!st || !Array.isArray(st.lpGames)) continue;
  st.lpGames = st.lpGames.filter(g => !(g && !g.win && g.delta === 0 && NOT_MITIG_ENDS.has(+g.end))); }
// LP corregido a mano (partidas cuyo LP se perdió en un redeploy y quedó repartido en partes iguales). Se aplica una vez.
const LP_FIX = { 1795717238889: 20, 1795721499246: 20, 1795724448678: 40,   // Maio#Fidd 26-nov: +20, +20, doble LP
  1795723019051: 39, 1795725397210: -21,                                      // carloco69 26-nov: doble LP, derrota normal
  1795719464472: 19, 1795721750501: 37, 1795724366228: 19 };                  // Muspe 26-nov: Sylas, Nasus top (doble LP), Zaahen
for (const pu of Object.keys(matchStore)){ const st = matchStore[pu]; if (!st || !Array.isArray(st.lpGames)) continue;
  for (const g of st.lpGames){ const v = g && LP_FIX[+g.end]; if (v == null || g.fixed) continue;
    g.delta = v; g.fixed = true; delete g.est; delete g.batch; if (v >= 35) st.aegisTotal = (st.aegisTotal || 0) + 1; } }
// LP devuelto ANTES de existir la detección automática (Riot sancionó a un compañero): la derrota pasa a 0 LP.
const REFUND_FIX = new Set([1797983942346]);   // k1sseshugs 22-dic, Nautilus (Cinnamon023n sancionado, +21 devuelto)
for (const pu of Object.keys(matchStore)){ const st = matchStore[pu]; if (!st || !Array.isArray(st.lpGames)) continue;
  for (const g of st.lpGames) if (g && !g.win && !g.refunded && g.delta < 0 && REFUND_FIX.has(+g.end)) { g.refunded = g.delta; g.delta = 0; }
  for (const g of (st.games || [])) if (g && REFUND_FIX.has(+g.end)) g.refunded = true; }
// Derrotas jugadas estando ya en 0 LP que habían quedado como mitigadas: son derrotas normales (Riot no tenía LP que quitar).
const FLOOR_FIX = new Set([1798690557843, 1798667962231]);   // Yutsero: Janna y Camille (en esta el AFK fue Yutsero)
for (const pu of Object.keys(matchStore)){ const st = matchStore[pu]; if (!st || !Array.isArray(st.lpGames)) continue;
  for (const g of st.lpGames) if (g && !g.win && g.delta === 0 && !g.remake && FLOOR_FIX.has(+g.end)) { g.floor = true; delete g.zeroAt; } }
const encounterStore = loadJSON(ENC_FILE, {}); // matchId -> { id, end, players:[{nm,rid,win,champ}] }
const REGION_FILE = path.join(CACHE_DIR, 'regions.json');
const regionStore = loadJSON(REGION_FILE, {}); // puuid -> plataforma real (la2, br1, na1…) para league/spectator
const POS_FILE = path.join(CACHE_DIR, 'positions.json');
const posStore = loadJSON(POS_FILE, {});       // puuid -> [{t, pos}]  (historial de posición para el ±puestos 24h)
let REQ_COUNT = 0;                             // requests reales a Riot este ciclo

// Puestos subidos (+) o bajados (−) en las últimas 24h respecto a la posición actual.
function movePos24h(snaps, curPos, now){
  if (!Array.isArray(snaps) || !snaps.length) return 0;
  const target = now - 24*3600*1000;
  let ref = null;
  for (const s of snaps) if (s.t <= target && (!ref || s.t > ref.t)) ref = s;   // el más cercano a hace 24h
  if (!ref){ ref = snaps.reduce((a,b) => a.t < b.t ? a : b); if (now - ref.t < 3600*1000) return 0; }  // si no hay, el más viejo (≥1h)
  return ref.pos - curPos;   // subió = más arriba = pos menor = positivo
}

// Cada petición tiene tiempo límite (antes una sola respuesta colgada congelaba el ciclo entero y el ranking
// dejaba de actualizarse). Con { soft: true } (datos secundarios, p.ej. el rango de un rival en vivo), si Riot
// pide esperar por el límite de peticiones NO se espera: se devuelve null y el ciclo sigue.
let LIMITED_UNTIL = 0;   // hasta cuándo estamos en el límite de peticiones (para las consultas "soft")
let REQ_COUNT_2 = 0;     // peticiones con la segunda key este ciclo
async function riot(url, opts) {
  opts = opts || {};
  if (opts.soft && Date.now() < LIMITED_UNTIL) return null;
  if (opts.k2) REQ_COUNT_2++; else REQ_COUNT++;
  let res;
  try { res = await fetch(url, { headers: { 'X-Riot-Token': opts.k2 ? API_KEY_2 : API_KEY }, signal: AbortSignal.timeout(12000) }); }
  catch (e) {
    if ((opts.tries || 0) < 2){ await sleep(1000); return riot(url, { ...opts, tries: (opts.tries || 0) + 1 }); }
    throw new Error(`sin respuesta de Riot (${e.name}) @ ${url}`);
  }
  if (res.status === 404) return null;
  if (res.status === 429) {
    const retry = Number(res.headers.get('retry-after') || 2);
    if (opts.k2) return null;   // segunda key en su límite: quien llama vuelve a la principal (no se espera)
    LIMITED_UNTIL = Date.now() + retry * 1000;
    if (opts.soft){ console.warn(`  429 rate limit (secundario): se omite y sigue`); return null; }
    console.warn(`  429 rate limit, esperando ${retry}s...`);
    await sleep(retry * 1000);
    return riot(url, opts);
  }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} @ ${url}`);
  return res.json();
}

/* ===== Data Dragon (campeones, hechizos, runas) — sin API key ===== */
const DD_FILE = path.join(CACHE_DIR, 'ddragon.json');
const DD_TTL  = 12 * 60 * 60 * 1000;   // DDragon cambia poco: se cachea 12h (antes se bajaba cada ciclo → ~500KB c/2min)
async function getDDragon() {
  const cached = loadJSON(DD_FILE, null);
  if (cached && cached._at && (Date.now() - cached._at) < DD_TTL && cached.champById) return cached;
  const version = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
  const base = `https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US`;
  const [cj, sj, rr] = await Promise.all([
    (await fetch(`${base}/champion.json`)).json(),
    (await fetch(`${base}/summoner.json`)).json(),
    (await fetch(`${base}/runesReforged.json`)).json(),
  ]);
  const champById = {}, spellByKey = {}, runeById = {};
  for (const k in cj.data) { const c = cj.data[k]; champById[c.key] = { id:c.id, name:c.name }; }
  for (const k in sj.data) { const s = sj.data[k]; spellByKey[s.key] = s.id; }
  rr.forEach(st => { runeById[st.id] = st.icon; }); // icon: "perk-images/Styles/7200_Domination.png"
  const dd = { version, champById, spellByKey, runeById, _at: Date.now() };
  try { if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive:true }); fs.writeFileSync(DD_FILE, JSON.stringify(dd)); } catch {}
  return dd;
}

/* ===== LP de corte de Grandmaster y Challenger (league-v4). Cacheado 15 min: 2 llamadas cada
   ~15 min como mucho, no cada ciclo. El corte = LP mínimo entre los jugadores de esa liga. ===== */
const CUTOFF_FILE = path.join(CACHE_DIR, 'cutoffs.json');
const CUTOFF_TTL  = 15 * 60 * 1000;
async function getCutoffs() {
  try { const c = JSON.parse(fs.readFileSync(CUTOFF_FILE, 'utf8'));
    if (c && Date.now() - (c.at || 0) < CUTOFF_TTL) return { gm: c.gm, chall: c.chall }; } catch {}
  const Q = 'RANKED_SOLO_5x5';
  try {
    // Se incluye Master porque un Master en ascenso puede tener MÁS LP que los GM más bajos
    // (Riot tarda en promoverlo); si no, el corte del puesto 700 sale más bajo del real.
    const [ch, gm, ma] = await Promise.all([
      riot(`https://${PLATFORM}.api.riotgames.com/lol/league/v4/challengerleagues/by-queue/${Q}`).catch(() => null),
      riot(`https://${PLATFORM}.api.riotgames.com/lol/league/v4/grandmasterleagues/by-queue/${Q}`).catch(() => null),
      riot(`https://${PLATFORM}.api.riotgames.com/lol/league/v4/masterleagues/by-queue/${Q}`).catch(() => null),
    ]);
    // Corte VIVO = LP del jugador en el puesto N ordenando TODO el pool apex por LP.
    // 200 = Challenger, 700 = Grandmaster.
    const pool = [...(ch && ch.entries || []), ...(gm && gm.entries || []), ...(ma && ma.entries || [])]
      .map(e => e.leaguePoints || 0).sort((a, b) => b - a);
    const at = n => pool.length >= n ? pool[n - 1] : (pool.length ? pool[pool.length - 1] : null);
    const res = { chall: at(200), gm: at(700), n: pool.length, at: Date.now() };
    if (res.chall == null && res.gm == null) throw new Error('sin datos de liga');
    try { fs.writeFileSync(CUTOFF_FILE, JSON.stringify(res)); } catch {}
    return { gm: res.gm, chall: res.chall };
  } catch {
    try { const c = JSON.parse(fs.readFileSync(CUTOFF_FILE, 'utf8')); return { gm: c.gm, chall: c.chall }; } catch {}
    return { gm: null, chall: null };
  }
}

async function getPuuid(riotId) {
  if (puuidCache[riotId]) return puuidCache[riotId];   // ya resuelto antes → 0 requests
  const [name, tag] = riotId.split('#');
  const data = await riot(`https://${CLUSTER}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/`
            + `${encodeURIComponent(name)}/${encodeURIComponent(tag)}`);
  if (data && data.puuid) puuidCache[riotId] = data.puuid;
  return data ? data.puuid : null;
}

/* ===== Cambios de nombre (Riot ID) — automático =====
   El puuid nunca cambia; el nombre#tag sí. Cada 12 h por cuenta se le pregunta a Riot el nombre actual
   (account-v1 by-puuid). Si cambió, se actualiza en TODA la base (usuarios, smurfs, ranking, historial…)
   y se recuerda en riot_renames para que la lista fija de arriba también lo siga.
   Si el puuid guardado no se puede leer (quedó de otra API key) y el nombre viejo ya no existe, se ubica la
   cuenta en su última partida guardada (mismo campeón y KDA) para obtener su puuid y nombre nuevos. */
const NAMECHK_FILE = path.join(CACHE_DIR, 'namecheck.json');
const nameChecked = loadJSON(NAMECHK_FILE, {});   // rid (minúsculas, sin espacios) -> última revisión (ms)
const NAME_TTL = 12 * 60 * 60 * 1000;
const nrid = r => String(r || '').toLowerCase().replace(/\s+/g, '');
async function applyRename(oldRid, newRid, newPuuid){
  console.log(`  ✎ cambio de nombre: ${oldRid} → ${newRid}`);
  delete puuidCache[oldRid]; if (newPuuid) puuidCache[newRid] = newPuuid;
  nameChecked[nrid(newRid)] = Date.now();
  if (!pgPool) return;
  const newName = newRid.split('#')[0];
  const W = col => `lower(regexp_replace(${col}, '[[:space:]]', '', 'g')) = $2`;
  const stmts = [
    `UPDATE users SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE smurfs SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE ext_users SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE roster SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE roster_hidden SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE team_members SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE player_tags SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE track_accounts SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE smurf_links SET smurf_riotid=$1 WHERE ${W('smurf_riotid')}`,
    `UPDATE smurf_links SET main_riotid=$1 WHERE ${W('main_riotid')}`,
    `UPDATE peak_lp SET rid=$1 WHERE ${W('rid')}`,
    `UPDATE auction_sales SET riotid=$1 WHERE ${W('riotid')}`,
    `UPDATE match_participants SET riotid=$1, name=$3 WHERE ${W('riotid')}`,
  ];
  for (const sql of stmts){
    try { await pgPool.query(sql, sql.includes('$3') ? [newRid, nrid(oldRid), newName] : [newRid, nrid(oldRid)]); }
    catch (e) { console.warn(`  ✎ no se pudo actualizar (${sql.split(' ')[1]}): ${e.message}`); }   // p. ej. ya existe con el nombre nuevo
  }
  try { await pgPool.query('INSERT INTO riot_renames (old_rid, new_rid) VALUES ($1,$2) ON CONFLICT (old_rid) DO UPDATE SET new_rid=$2, at=now()', [nrid(oldRid), newRid]); } catch {}
}
// Devuelve { rid, puuid } al día (o los mismos si no cambió / aún no toca revisar).
async function checkRename(rid, puuid){
  const k = nrid(rid);
  if (Date.now() - (nameChecked[k] || 0) < NAME_TTL) return { rid, puuid };
  let acc = null;
  if (puuid){ try { acc = await riot(`https://${CLUSTER}.api.riotgames.com/riot/account/v1/accounts/by-puuid/${puuid}`); } catch {} await sleep(110); }
  if (acc && acc.gameName){
    const cur = `${acc.gameName}#${acc.tagLine}`;
    nameChecked[k] = Date.now();
    if (nrid(cur) === k) return { rid, puuid };
    await applyRename(rid, cur, puuid); return { rid: cur, puuid };
  }
  // puuid ilegible (de otra key) o sin puuid: ¿el nombre viejo sigue existiendo?
  let byName = null;
  try { const [n, t] = rid.split('#'); byName = await riot(`https://${CLUSTER}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(n.trim())}/${encodeURIComponent((t || '').trim())}`); } catch {}
  await sleep(110);
  if (byName && byName.puuid){ puuidCache[rid] = byName.puuid; nameChecked[k] = Date.now(); return { rid, puuid: byName.puuid }; }
  // ya no existe con ese nombre → se busca en su última partida guardada
  if (!pgPool) return { rid, puuid };
  try {
    const r = (await pgPool.query(`SELECT match_id, champion, kills, deaths, assists FROM match_participants
      WHERE lower(regexp_replace(riotid, '[[:space:]]', '', 'g')) = $1 ORDER BY game_end DESC LIMIT 1`, [k])).rows[0];
    if (!r) return { rid, puuid };
    const m = await riot(`https://${CLUSTER}.api.riotgames.com/lol/match/v5/matches/${r.match_id}`); await sleep(110);
    const pp = m && m.info && m.info.participants.find(x => x.championName === r.champion && x.kills === r.kills && x.deaths === r.deaths && x.assists === r.assists);
    if (!pp) return { rid, puuid };
    const a = await riot(`https://${CLUSTER}.api.riotgames.com/riot/account/v1/accounts/by-puuid/${pp.puuid}`); await sleep(110);
    if (!a || !a.gameName) return { rid, puuid };
    const cur = `${a.gameName}#${a.tagLine}`;
    nameChecked[k] = Date.now();
    if (nrid(cur) === k){ puuidCache[rid] = pp.puuid; return { rid, puuid: pp.puuid }; }
    await applyRename(rid, cur, pp.puuid); return { rid: cur, puuid: pp.puuid };
  } catch (e) { console.warn('  ✎ no se pudo revisar el nombre: ' + e.message); return { rid, puuid }; }
}

// Plataforma real de una cuenta (la2, br1, na1…) para consultar league/spectator en el
// servidor correcto. Así funcionan cuentas de otras regiones (p.ej. #BR). Cacheada.
async function regionOf(puuid) {
  if (!puuid || puuid.length < 10) return PLATFORM;
  if (regionStore[puuid]) return regionStore[puuid];
  const r = await riot(`https://${CLUSTER}.api.riotgames.com/riot/account/v1/region/by-game/lol/by-puuid/${puuid}`).catch(() => null);
  const reg = (r && r.region) ? r.region : PLATFORM;
  regionStore[puuid] = reg;
  return reg;
}

async function getSoloEntry(puuid, opts) {
  if (!puuid || puuid.length < 10) return null;   // participante anonimizado
  const plat = await regionOf(puuid);
  let entries = await riot(`https://${plat}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`, opts)
                  .catch(() => null);
  if (!entries && !(opts && opts.soft)) {
    const summ = await riot(`https://${plat}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`);
    if (summ && summ.id)
      entries = await riot(`https://${plat}.api.riotgames.com/lol/league/v4/entries/by-summoner/${summ.id}`);
  }
  if (!Array.isArray(entries)) return null;
  return entries.find(e => e.queueType === 'RANKED_SOLO_5x5') || null;
}

// Rango de una cuenta del ranking: con la segunda key si está configurada (su propio límite); si falla, con la principal.
// ¿El rango que manda el overlay es creíble? Cualquiera puede mandar uno, así que se compara con el último confirmado por Riot
// (máx. 20 min): pocas partidas de diferencia y un cambio de LP acorde. Si no calza, se le pregunta a Riot.
const REP_VERIFY = 20 * 60 * 1000;
function plausibleRep(rep, base){
  if (!base || !base.tier) return false;
  const games = (rep.wins + rep.losses) - (base.wins + base.losses);
  if (games < 0 || games > 4 || rep.wins < base.wins || rep.losses < base.losses) return false;
  return Math.abs(absLP(rep) - absLP(base)) <= (games ? games * 60 : 0);
}
async function getTrackedEntry(rid, puuid){
  if (API_KEY_2 && rid){
    try {
      let p2 = puuidCache2[rid];
      if (!p2){ const [name, tag] = rid.split('#');
        const a = await riot(`https://${CLUSTER}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(name)}/${encodeURIComponent(tag)}`, { k2: true });
        if (a && a.puuid){ p2 = a.puuid; puuidCache2[rid] = p2; } }
      if (p2){
        const plat = await regionOf(puuid);   // la región sale de la cuenta (cacheada con la key principal)
        const entries = await riot(`https://${plat}.api.riotgames.com/lol/league/v4/entries/by-puuid/${p2}`, { k2: true });
        if (Array.isArray(entries)) return entries.find(e => e.queueType === 'RANKED_SOLO_5x5') || null;
      }
    } catch (e) { if (/400/.test(String(e.message))) delete puuidCache2[rid]; }   // puuid ilegible: se vuelve a buscar
  }
  return getSoloEntry(puuid);
}

async function getSpectator(puuid) {
  const plat = await regionOf(puuid);
  return riot(`https://${plat}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${puuid}`)
           .catch(() => null);
}

/* ===== Historial de partidas (match-v5) + tracking de LP ===== */
// LP absoluto para calcular deltas entre snapshots (cada división = 100 LP)
const TIER_IDX = { IRON:0,BRONZE:1,SILVER:2,GOLD:3,PLATINUM:4,EMERALD:5,DIAMOND:6,MASTER:7,GRANDMASTER:7,CHALLENGER:7 };
const DIV_OFF  = { I:300, II:200, III:100, IV:0, '':0 };
function absLP(e){
  if (!e) return null;
  if (e.tier==='MASTER'||e.tier==='GRANDMASTER'||e.tier==='CHALLENGER') return 2800 + e.leaguePoints;
  return (TIER_IDX[e.tier] ?? 0) * 400 + (DIV_OFF[e.rank] || 0) + e.leaguePoints;
}
const avg    = a => a.length ? a.reduce((s,x)=>s+x,0)/a.length : null;
// Lo que la cuenta pierde de verdad por derrota (recientes primero). No sirve una derrota que la dejó en 0 LP: Riot no baja de ahí
// y resta solo lo que quedaba (Yutsero con 4 LP: −4). Las anteriores a la marca `floor` se reconocen por ser < mitad de lo típico.
const realLosses = gs => { const l = gs.filter(g => g.delta < 0 && !g.floor && !g.afk).map(g => -g.delta), t = median(l.slice(0, 15)); return l.filter(d => d >= 0.5 * t); };
const median = a => { if(!a.length) return null; const s=[...a].sort((x,y)=>x-y); const m=s.length>>1; return s.length%2 ? s[m] : (s[m-1]+s[m])/2; };

// Sesión = racha de partidas sin un hueco >= 5h entre una y otra.
// Tras 5h de inactividad, se reinicia (0-0-0).
const SESSION_GAP = 5 * 60 * 60 * 1000;
function computeSession(games, lpGames){
  if (!games || !games.length) return { w:0, l:0, lp:0 };
  const sorted = games.filter(g => g.end && !g.void && !g.remake && !g.refunded).sort((a,b) => b.end - a.end);   // nuevas→viejas (sin anuladas)
  if (!sorted.length || (Date.now() - sorted[0].end) >= SESSION_GAP) return { w:0, l:0, lp:0 };
  const ses = [sorted[0]];
  for (let i = 1; i < sorted.length; i++){
    if (sorted[i-1].end - sorted[i].end < SESSION_GAP) ses.push(sorted[i]); else break;
  }
  const startEnd = ses[ses.length-1].end;
  const w = ses.filter(g => g.win).length;
  const lp = (lpGames||[]).filter(g => g.end && g.end >= startEnd).reduce((s,g) => s + g.delta, 0);
  return { w, l: ses.length - w, lp };
}

async function getMatchIds(puuid, count){
  const r = await riot(`https://${CLUSTER}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?queue=420&count=${count}`).catch(()=>null);
  return Array.isArray(r) ? r : [];
}
async function getMatch(id){
  return riot(`https://${CLUSTER}.api.riotgames.com/lol/match/v5/matches/${id}`).catch(()=>null);
}

// Actualiza historial (solo pide detalles de partidas NUEVAS) y trackea ±LP.
// Marca/desmarca en la base una derrota mitigada (0 LP) para que las estadísticas no la cuenten como derrota.
// Reparte el LP neto de varias partidas juntas (no se sabe el de cada una): cada victoria el +LP típico y cada derrota el
// −LP típico de la cuenta (por separado: p. ej. +19 / −21); remakes 0. Si sobra ~una victoria más y hay UNA sola victoria,
// esa victoria fue de doble LP (antes se repartía entre todas: +28 / −10 en vez de +39 / −21). Si no, el resto se reparte.
// LP típico de una victoria NORMAL: mediana de las victorias que no son dobles (≤1.5× la menor, con piso de 8 LP para
// ignorar repartos raros). Antes era la mediana de todas, y con varios aegis seguidos (46, 46, 44, 22, 22, 24) daba 34
// → un +44 no se reconocía como aegis y el ±LP mostraba ▲44 en vez de ▲22.
function typicalWin(ds){
  const v = ds.filter(d => d >= 8).sort((a, b) => a - b);
  if (!v.length) return median(ds);
  return median(v.filter(d => d <= 1.5 * v[0]));
}
function splitLp(store, list, net){
  const real = store.lpGames.filter(g => !g.est && !g.remake);
  const magW = typicalWin(real.filter(g => g.delta > 0).map(g => g.delta).slice(0, 15)) || 20;
  const magL = median(realLosses(real).slice(0, 15)) || magW;
  const est = list.map(g => g.remake ? 0 : (g.win ? magW : -magL));
  const resid = net - est.reduce((a, b) => a + b, 0);
  const wins = list.map((g, i) => (!g.remake && g.win) ? i : -1).filter(i => i >= 0);
  if (wins.length === 1 && resid >= 0.6 * magW) { est[wins[0]] += resid; return { est, aegisIdx: wins[0] }; }
  const vivas = list.filter(g => !g.remake).length || 1;
  return { est: est.map((d, i) => list[i].remake ? 0 : Math.round(d + resid / vivas)), aegisIdx: -1 };
}
// Derrota a la que corresponde una subida de LP SIN partida nueva: la más reciente de las últimas 24 h cuyo −LP coincide (±2)
// con la subida. Riot devuelve el LP cuando sanciona a un compañero por conducta disruptiva (llega horas después).
function refundOf(store, net){
  const now = Date.now();
  return store.lpGames.find(g => g && !g.win && !g.remake && !g.refunded && !g.pending && g.delta < 0 && g.end
    && now - g.end < 24 * 3600 * 1000 && Math.abs(-g.delta - net) <= 2) || null;
}
function markNoLp(puuid, end, on){
  if (!pgPool || !puuid || !end) return;
  pgPool.query('UPDATE match_participants SET no_lp=$3 WHERE puuid=$1 AND game_end=$2 AND NOT coalesce(win,false)', [puuid, end, !!on]).catch(() => {});
}
async function updatePlayerStats(puuid, entry, rid){
  const store = matchStore[puuid] || { games:[], lpGames:[], lastAbsLP:null };
  const known = new Set(store.games.map(g=>g.id));
  const backfill = store.games.length === 0;
  // Con el overlay abierto, el overlay avisa cuando termina cada SoloQ → no hace falta pedirle a Riot la lista de
  // partidas en cada ciclo: se pide directo la avisada. Por seguridad igual se lista cada 20 min (por si un aviso se perdió).
  const pend = (OVERLAY_GAMES[ovKey(rid)] || []).map(gid => `${PLATFORM.toUpperCase()}_${gid}`).filter(id => !known.has(id))
    .sort((a, b) => Number(b.split('_')[1]) - Number(a.split('_')[1]));   // nuevas primero (como las da Riot)
  const viaOverlay = !backfill && !!freshReport(rid) && Date.now() - (store.listAt || 0) < 20 * 60 * 1000;
  let ids;
  if (viaOverlay) ids = pend;
  // 10 (no 3): misma única llamada; si el caché quedó atrasado (reinicio) o hubo varias partidas seguidas, no se pierde ninguna.
  else { ids = await getMatchIds(puuid, backfill ? 20 : 10); await sleep(110); store.listAt = Date.now();
    for (const id of pend.slice().reverse()) if (!ids.includes(id)) ids.unshift(id); }
  const newIds = ids.filter(id => !known.has(id));

  const fetched = [];
  const prevNewest = store.games.reduce((m, g) => Math.max(m, g.end || 0), 0);   // la más nueva que ya conocíamos
  for (const id of newIds.reverse()) {           // viejas→nuevas; unshift mantiene orden
    const m = await getMatch(id); await sleep(110);
    if (!m || !m.info) continue;
    const me = (m.info.participants || []).find(p => p.puuid === puuid);
    if (!me) continue;
    await saveParticipants(id, m.info);   // guarda los 10 participantes en la DB (idempotente)
    await saveMatch(id, m);               // guarda la partida COMPLETA
    // Remake: partida abortada temprano (early surrender / alguien no cargó). No otorga LP (±0).
    // Se detecta por duración corta (< 5 min) o por el flag de Riot en el participante.
    const dur = m.info.gameDuration || 0;
    const afkLoss = isAfkLoss(me, dur), remake = !afkLoss && (dur > 0 && dur < 300 || !!me.gameEndedInEarlySurrender);
    const g = { id, win: !!me.win, champ: me.championName, end: m.info.gameEndTimestamp || 0, pos: me.teamPosition || me.individualPosition || '', remake };
    if (afkLoss) g.afkLoss = true;
    if (!me.win && atFault(me)) g.atFault = true;
    else if (!me.win && m.info.participants.some(p => p.teamId === me.teamId && p.puuid !== puuid && p.wasAfk)) g.afkMate = true;
    if (noLpLoss(me)) g.noLp = true;   // derrota sin LP (terminada por conducta disruptiva)
    if (isVoidLoss(me)) g.void = true;   // derrota anulada: se muestra, no cuenta (las victorias anuladas sí cuentan)
    store.games.unshift(g); fetched.push(g);
  }
  store.games = store.games.sort((a, b) => (b.end || 0) - (a.end || 0)).slice(0, 20);

  // Backfill acotado: guarda en la DB las partidas recientes que ya conocíamos pero
  // aún no están guardadas (p.ej. jugadas antes de arreglar la persistencia). Máx 4
  // por jugador por ciclo → se rellena en pocos ciclos sin saturar la API.
  if (pgPool){
    try {
      const recent = store.games.slice(0, 15).map(g => g.id).filter(Boolean);
      if (recent.length){
        const ex = await pgPool.query('SELECT match_id FROM matches WHERE match_id = ANY($1)', [recent]);
        const have = new Set(ex.rows.map(r => r.match_id));
        const missing = recent.filter(id => !have.has(id)).slice(0, 4);
        for (const id of missing){
          const m = await getMatch(id); await sleep(110);
          if (m && m.info){ await saveParticipants(id, m.info); await saveMatch(id, m); }
        }
      }
    } catch {}
  }

  // ±LP: solo hacia adelante. El delta de una partida = cambio de LP entre ciclos. OJO: Riot
  // tarda 1-2 min en actualizar el LP tras terminar la partida, así que al DETECTAR la partida
  // el delta suele salir 0 (el LP no propagó todavía). Si lo guardáramos como 0 quedaría mal
  // para siempre (era el bug del ±LP de sesión). Solución: marcar esa partida como PENDIENTE y
  // confirmar el delta real en el ciclo siguiente, cuando el LP ya cambió.
  const cur = absLP(entry);
  // Aegis PERMANENTE (acumulativo): un aegis = victoria de ~doble LP (≥1.8× el LP típico reciente).
  // Solo cuenta deltas CONFIRMADOS de una sola partida (no los estimados de un ciclo multi-partida,
  // que podrían ser 2 partidas sumadas y darían aegis fantasma).
  const aegisBase = () => typicalWin(store.lpGames.filter(g => g.delta > 0 && !g.est).map(g => g.delta).slice(0, 15));
  const countAegis = d => { const b = aegisBase(); if (d > 0 && b && d >= 1.8 * b) store.aegisTotal = (store.aegisTotal || 0) + 1; };
  if (store.aegisTotal == null) {
    const b = aegisBase();
    store.aegisTotal = b ? store.lpGames.filter(g => g.delta > 0 && !g.est && g.delta >= 1.8 * b).length : 0;
  }
  if (cur != null && store.lastAbsLP != null) {
    // Partidas a atribuir desde el último LP conocido: el PENDIENTE del ciclo anterior (si lo hay,
    // LP que aún no había propagado) + las NUEVAS de este ciclo (viejo→nuevo). Riot no da el LP por
    // partida, así que el "neto" (cur - lastAbsLP) se reparte entre estas partidas. Los REMAKES no
    // dan LP → siempre 0 (y no quedan "pendientes" esperando un delta que nunca llega).
    const pend = (store.lpGames[0] && store.lpGames[0].pending) ? store.lpGames[0] : null;
    const list = [...(pend ? [{ win: pend.win, end: pend.end, remake: !!pend.remake }] : []),
                  ...fetched.filter(g => (g.end || 0) > prevNewest).map(g => ({ win: g.win, end: g.end, remake: !!g.remake || !!g.noLp }))];
    const net = cur - store.lastAbsLP;
    const N = list.length;
    if (N >= 1 && Math.abs(net) <= 100 * N) {   // descarta saltos raros (promo de tier, decay, reset)
      if (N === 1 && list[0].remake) {
        // Remake: 0 LP CONFIRMADO (no pendiente, no aegis).
        if (pend) { pend.delta = 0; delete pend.pending; pend.remake = true; }
        else store.lpGames.unshift({ win: list[0].win, delta: 0, end: list[0].end, remake: true });
      } else if (N === 1 && net === 0) {
        // Una sola partida (no remake) y el LP NO se movió. Dos casos:
        //  (a) el LP aún no propagó (lag de 1-2 min) → queda PENDIENTE y se confirma en un ciclo futuro.
        //  (b) la partida no movió LP de verdad: DERROTA MITIGADA (un aliado se fue AFK → -0 LP) o
        //      victoria sin LP. Se detecta como pediste: si tras el tiempo de propagación (~3 min) el
        //      LP sigue sin moverse, se CONFIRMA en 0 (así la siguiente victoria se atribuye completa).
        if (!pend) store.lpGames.unshift({ win: list[0].win, delta: 0, end: list[0].end, pending: true, pendAt: Date.now() });
        // 10 min (antes 3): Riot a veces tarda más en mover el LP y una derrota normal quedaba como 'mitigada' (0 LP)
        else if (pend.pendAt && (Date.now() - pend.pendAt) > 10 * 60 * 1000) { pend.delta = 0; delete pend.pending; pend.zeroAt = Date.now();
          // Si ya estaba en 0 LP y ningún compañero quedó AFK, no es mitigada: Riot no tenía LP que quitar. Cuenta como derrota.
          // Tampoco si el AFK (o quien arruinó la partida) fue la propia cuenta.
          const pg = store.games.find(g => g.end === pend.end) || {};
          if (!pend.win && (pg.atFault || (entry.leaguePoints === 0 && !pg.afkMate))) pend.floor = true;
          else if (!pend.win) markNoLp(puuid, pend.end, true); }   // derrota en 0 LP = mitigada: deja de contar en estadísticas
      } else if (N === 1) {
        // Una sola partida con el LP ya movido → atribución directa (caso normal, ±LP exacto).
        if (pend) { pend.delta = net; delete pend.pending; }
        else store.lpGames.unshift({ win: list[0].win, delta: net, end: list[0].end });
        if (!list[0].win && net < 0 && entry.leaguePoints === 0) store.lpGames[0].floor = true;   // cortada en 0 LP
        countAegis(net);
      } else {
        // VARIAS partidas en un ciclo: no se puede separar el LP exacto de cada una. Los remakes van
        // 0; el neto se reparte por V/D (LP típico reciente) SOLO entre las que dan LP. Marcadas como
        // estimadas (est) para no contarlas como aegis (evita el "doble" fantasma de 2 partidas).
        const { est, aegisIdx } = splitLp(store, list, net);
        if (aegisIdx >= 0) countAegis(est[aegisIdx]);
        if (pend) store.lpGames.shift();                          // quita el pendiente; se re-inserta
        const batch = Date.now();   // lote: si en los próximos minutos llega LP que Riot aún no había sumado, se reparte entre ellas
        for (let i = 0; i < N; i++) store.lpGames.unshift({ win: list[i].win, delta: est[i], end: list[i].end, est: !list[i].remake, remake: list[i].remake, batch });
      }
      store.lpGames = store.lpGames.slice(0, 40);
    } else if (N === 0 && net > 0 && !(store.lpGames[0] && store.lpGames[0].zeroAt && store.lpGames[0].win) && refundOf(store, net)) {
      // LP DEVUELTO: Riot sancionó a un compañero de una derrota reciente y devolvió el LP (horas después, sin partida nueva).
      // La derrota queda en 0 LP y deja de contar como derrota (igual que una mitigada). No se reparte en lotes ni es aegis.
      const g = refundOf(store, net);
      g.refunded = g.delta; g.delta = 0; delete g.est; delete g.batch;
      const sg = store.games.find(x => x.end === g.end); if (sg) sg.refunded = true;
      markNoLp(puuid, g.end, true);
    } else if (N === 0 && net !== 0 && Math.abs(net) <= 60) {
      // Sin partidas nuevas pero el LP se movió: si hace poco se estimó un lote de varias partidas, es LP que Riot sumó tarde
      // (antes quedaba +9/+9 en vez de +19/+19). Se re-reparte el lote con el neto completo. Si no hay lote reciente (p. ej.
      // decay por inactividad), no se atribuye a nadie.
      const top = store.lpGames[0];
      // una partida que se dio por 0 LP y el LP se movió después en el sentido esperado (pérdida tras derrota, subida tras
      // victoria): era LP que Riot sumó tarde → se le asigna a esa partida en vez de dejarla como 'mitigada'.
      if (top && top.zeroAt && !top.remake && Date.now() - top.zeroAt < 30 * 60 * 1000 && ((top.win && net > 0) || (!top.win && net < 0))){
        top.delta = net; delete top.zeroAt; if (top.win) countAegis(net); else { markNoLp(puuid, top.end, false); if (entry.leaguePoints === 0) top.floor = true; }
      } else if (top && top.batch && Date.now() - top.batch < 30 * 60 * 1000){
        const lote = store.lpGames.filter(g => g.batch === top.batch), full = lote.reduce((a, g) => a + (g.delta || 0), 0) + net;
        const { est } = splitLp(store, lote, full);
        lote.forEach((g, i) => { g.delta = est[i]; });
      }
    }
  }
  if (cur != null) store.lastAbsLP = cur;
  matchStore[puuid] = store;

  // Métricas para el frontend. Las partidas ANULADAS (terminadas por conducta disruptiva) no cuentan:
  // también se marcan las ya guardadas antes de que existiera el flag (VOID_IDS viene de la DB).
  store.games.forEach(g => { if (g.win) delete g.void; else if (VOID_IDS.has(g.id + '|' + puuid)) g.void = true; });
  // Remakes por AFK propio guardados antes de esta regla: pasan a derrota; su LP no se registró (queda desconocido, no 0).
  for (const g of store.games){ if (!AFK_IDS.has(g.id + '|' + puuid) || g.afkLoss) continue; g.afkLoss = g.atFault = true; g.remake = false;
    const x = store.lpGames.find(y => y.remake && y.end === g.end); if (!x) continue;
    if (AFK_LP[g.end]){ x.delta = AFK_LP[g.end]; x.floor = true; delete x.remake; } else store.lpGames.splice(store.lpGames.indexOf(x), 1); }
  for (const g of store.games) if (g.atFault){ const x = store.lpGames.find(y => y.end === g.end); if (x) x.afk = true; }   // trae castigo de LP: no es lo que pierde normalmente
  const counted = store.games.filter(g => !g.void);
  // Forma (sparkline) y rachas: sin remakes — no son victoria ni derrota (no mueven LP), antes contaban como derrota.
  // derrotas mitigadas: con flag de Riot (noLp) o confirmadas en 0 LP
  const zeroLoss = new Set(store.lpGames.filter(g => !g.win && g.delta === 0 && !g.floor && !g.pending && !g.remake).map(g => g.end));
  const mitig = g => !g.win && (g.noLp || zeroLoss.has(g.end));
  const played = counted.filter(g => !g.remake && !mitig(g));
  const form = played.slice(0, 20).reverse().map(g => g.win);   // últimas 20, viejas→nuevas (para sparkline/racha)
  // LP de cada partida de la forma (misma alineación); null = LP desconocido (el frontend usa el típico)
  const lpByEnd = {}; store.lpGames.forEach(g => { if (g.end && !g.pending) lpByEnd[g.end] = g.delta; });
  const formLp = played.slice(0, 20).reverse().map(g => (g.end in lpByEnd) ? lpByEnd[g.end] : null);
  const formT = played.slice(0, 20).map(g => ({ w: !!g.win, t: g.end || 0 }));   // con fecha (para racha combinada por equipo)
  // Rol principal = posición más jugada en el historial (se llena a medida que entran partidas)
  const posCount = {};
  counted.forEach(g => { if (g.pos) posCount[g.pos] = (posCount[g.pos] || 0) + 1; });
  let mainPos = null, mainN = 0;
  for (const k in posCount) if (posCount[k] > mainN){ mainN = posCount[k]; mainPos = k; }
  const winD  = store.lpGames.filter(g=>g.delta>0).map(g=>g.delta);   // recientes primero (unshift)
  const lossD = realLosses(store.lpGames);
  // LP típico = mediana de las últimas 15 victorias (robusta a los dobles).
  // Un aegis es una victoria de ≥1.8× ese típico (~el doble).
  const win15 = store.lpGames.filter(g=>g.delta>0 && !g.est).map(g=>g.delta).slice(0, 15);
  const baseA = typicalWin(win15);
  const isAegis = d => baseA && d >= 1.8 * baseA;
  // Racha de victorias actual (de la más nueva hacia atrás). Remakes y derrotas anuladas no la cortan.
  let streak = 0;
  for (const g of store.games){ if (g.remake || g.void || mitig(g)) continue; if (!g.win) break; streak++; }
  return {
    form, formLp, formT, streak,
    role: mainPos ? (ROLE_LBL[mainPos] || null) : null,
    // ±LP: la última victoria/derrota NORMAL (la victoria se toma sin aegis, que
    // es ~el doble). El aegis se cuenta aparte.
    up:   winD.length  ? (winD.find(d => !isAegis(d)) ?? winD[0]) : null,
    down: lossD.length ? lossD[0] : null,
    aegis: store.aegisTotal || 0,                                    // aegis PERMANENTE (acumulado)
    session: computeSession(store.games, store.lpGames),
    recent: store.games.slice(0, 5).map(g => (g.remake || g.refunded) ? { win: false, remake: true, champ: g.champ } : { win: g.win, champ: g.champ }),   // últimas 5 (borde + campeón)
  };
}

function ladderValue(p) {
  return (TIER_ORDER[p.tier] ?? -1) * 1e7 + DIV_VAL[p.div] * 1e5 + (p.lp || 0);
}
// "Master · 643 LP" / "Diamond II · 75 LP" / "Unranked"
function rankText(entry) {
  if (!entry) return { tier:'UNRANKED', label:'Unranked', lp:null };
  const tier = entry.tier;
  const div  = NO_DIVISION.has(tier) ? '' : ` ${entry.rank}`;
  return { tier, label:`${TIER_LABEL[tier]||tier}${div} · ${entry.leaguePoints} LP`, lp:entry.leaguePoints };
}

(async () => {
  await initDB();   // conexión a Postgres para guardar participantes (si hay DATABASE_URL)
  // Renombres ya detectados: la lista fija (y la de la DB) siguen a la cuenta con su nombre nuevo.
  if (pgPool){
    try {
      await pgPool.query('CREATE TABLE IF NOT EXISTS riot_renames (old_rid TEXT PRIMARY KEY, new_rid TEXT NOT NULL, at TIMESTAMPTZ DEFAULT now())');
      const ren = {}; (await pgPool.query('SELECT old_rid, new_rid FROM riot_renames')).rows.forEach(r => { ren[r.old_rid] = r.new_rid; });
      for (let i = 0; i < RIOT_IDS.length; i++){ let n = ren[nrid(RIOT_IDS[i])], hops = 0; while (n && ren[nrid(n)] && hops++ < 5) n = ren[nrid(n)]; if (n) RIOT_IDS[i] = n; }
      for (let i = RIOT_IDS.length - 1; i >= 0; i--) if (RIOT_IDS.findIndex(x => nrid(x) === nrid(RIOT_IDS[i])) !== i) RIOT_IDS.splice(i, 1);   // sin duplicados
    } catch (e) { console.warn('riot_renames: ' + e.message); }
  }
  process.stdout.write('Cargando Data Dragon... ');
  const DD = await getDDragon();
  console.log(`v${DD.version}\n`);
  const champImg = id => (DD.champById[id] ? DD.champById[id].id : null);
  const champName = id => (DD.champById[id] ? DD.champById[id].name : ('#' + id));

  const rankCache = new Map();  // puuid -> entry (para no repetir lookups)
  const trackedByPuuid = new Map();
  await reflagTournament();     // corrige is_tournament de partidas ya guardadas (jugadores registrados después)

  // ---- PASS 1: ranking + guardar spectator crudo de cada jugador ----
  const players = [];
  const rawByPlayer = [];  // {puuid, raw}
  const seenPuuids = new Set();   // evita duplicados (misma cuenta con distinto casing/tag)
  for (let rid of RIOT_IDS) {
    process.stdout.write(`→ ${rid} ... `);
    try {
      let puuid = await getPuuid(rid); await sleep(110);
      // ¿cambió de nombre? (revisa cada 12 h; también rescata cuentas cuyo nombre viejo ya no existe)
      { const r = await checkRename(rid, puuid); if (r.rid !== rid) TOURNAMENT_SET.add(r.rid.toLowerCase()); rid = r.rid; puuid = r.puuid; }
      if (!puuid) { console.log('cuenta no encontrada'); continue; }
      if (seenPuuids.has(puuid)) { console.log('duplicada (misma cuenta) — omitida'); continue; }
      seenPuuids.add(puuid);

      // Si el overlay del jugador reportó hace poco, usamos SUS datos (0 llamadas a Riot).
      const rep = freshReport(rid);
      const repEntry = rep && rep.entry && rep.entry.tier && Number.isFinite(rep.entry.wins) && Number.isFinite(rep.entry.losses)
        ? rep.entry : null;

      // Cuentas inactivas (sin partidas hace 2+ días, p.ej. muchas smurfs): su rango no cambia y casi nunca están
      // en partida → se ahorra pedirle a Riot en cada ciclo (el límite de peticiones alargaba mucho los ciclos).
      const lastGame = (matchStore[puuid] && Array.isArray(matchStore[puuid].games) && matchStore[puuid].games[0] && matchStore[puuid].games[0].end) || 0;
      const idle = Date.now() - lastGame > 2 * 24 * 3600 * 1000;
      const cachedRank = rankStore[puuid];

      let entry, riotOk = cachedRank && cachedRank.vEntry ? { vEntry: cachedRank.vEntry, vAt: cachedRank.vAt } : null;   // último rango confirmado por Riot
      if (repEntry && riotOk && Date.now() - riotOk.vAt < REP_VERIFY && plausibleRep(repEntry, riotOk.vEntry)) { entry = repEntry; }   // rango GRATIS del overlay
      else if (idle && cachedRank && Date.now() - cachedRank.at < 45 * 60 * 1000) { entry = cachedRank.entry; }   // inactiva: rango reciente en caché
      else {
        entry = await getTrackedEntry(rid, puuid); await sleep(API_KEY_2 ? 60 : 110);
        if (entry) riotOk = { vEntry: entry, vAt: Date.now() };
        // Riot tarda 1-2 min en sumar la última partida: si el overlay ya la trae y calza, vale el overlay (evita que el LP retroceda)
        if (entry && repEntry && repEntry.wins + repEntry.losses > entry.wins + entry.losses && plausibleRep(repEntry, entry)) entry = repEntry;
      }

      let raw;
      // el overlay dice que NO está en partida: se le cree 2 de cada 3 ciclos (si se equivoca o quedó atrasado, igual se revisa a Riot)
      if (rep && rep.inGame === false && Math.random() < 0.67) { raw = null; }
      else if (idle && Math.random() < 0.67) { raw = null; }               // inactiva: se revisa ~1 de cada 3 ciclos
      else { raw = await getSpectator(puuid); await sleep(110); }

      rankCache.set(puuid, entry);
      if (!(cachedRank && entry === cachedRank.entry && idle)) rankStore[puuid] = { entry, at: Date.now(), ...(riotOk || {}) };   // trackeado → fresco (si vino de la caché por inactiva, conserva su hora para refrescarlo a los 45 min)
      const [name] = rid.split('#');
      trackedByPuuid.set(puuid, { nm:name, rid });

      const stats = await updatePlayerStats(puuid, entry, rid);   // historial + ±LP + aegis

      const tier = entry ? entry.tier : 'UNRANKED';
      const div  = entry ? (NO_DIVISION.has(tier) ? '' : entry.rank) : '';
      const soloRaw = (raw && raw.gameQueueConfigId === 420) ? raw : null;   // SOLO SoloQ (420)
      players.push({
        nm:name, rid, puuid, role: stats.role || '—',
        tier, div, lp: entry ? entry.leaguePoints : 0,
        w: entry ? entry.wins : 0, l: entry ? entry.losses : 0,
        inGame: !!soloRaw, hotStreak: entry ? !!entry.hotStreak : false,
        game: soloRaw ? { queue: 'Ranked SoloQ' } : null,
        form: stats.form, formLp: stats.formLp, formT: stats.formT, streak: stats.streak || 0, up: stats.up, down: stats.down, aegis: stats.aegis,
        session: stats.session, recent: stats.recent,
      });
      if (soloRaw) rawByPlayer.push({ puuid, raw: soloRaw });
      console.log(`${tier} ${div} ${entry?entry.leaguePoints+'LP':''}`.trim() + (soloRaw ? ' [EN SOLOQ]' : ''));
    } catch (e) {
      console.log('ERROR ' + e.message);
      // puuid ilegible para la key actual (quedó de una key anterior: Riot responde 400 'Exception decrypting'):
      // se olvida y se vuelve a resolver por Riot ID en el próximo ciclo; su historial (partidas, ±LP, rango) se
      // traspasa al puuid nuevo. Antes la cuenta quedaba congelada en su último rango (no veía el decay, etc.).
      if (/^400 /.test(e.message) && /by-puuid/.test(e.message)) {
        try {
          const old = puuidCache[rid]; delete puuidCache[rid];
          const fresh = await getPuuid(rid); await sleep(110);
          if (fresh && old && fresh !== old) {
            if (matchStore[old] && !matchStore[fresh]) matchStore[fresh] = matchStore[old];
            if (rankStore[old] && !rankStore[fresh]) rankStore[fresh] = rankStore[old];
            console.log(`  ↻ puuid renovado para ${rid} (era de una key anterior)`);
          }
        } catch (e2) { console.log('  ↻ no se pudo renovar el puuid: ' + e2.message); }
      }
    }
  }

  // Orden del ranking y mapa de posiciones
  // Rol de cada CUENTA: el que juega en MÁS del 50% de sus últimas 50 partidas guardadas (sin remakes).
  // Cada cuenta por separado: una smurf puede tener otro rol que la main del mismo jugador.
  // Sin mayoría: roleMaj=false y roleTop = el más jugado (la web decide qué mostrar).
  if (pgPool && players.length){
    try {
      const rows = (await pgPool.query(`SELECT puuid, position FROM (
          SELECT puuid, position, row_number() OVER (PARTITION BY puuid ORDER BY game_end DESC) rn
          FROM match_participants WHERE puuid = ANY($1) AND coalesce(position,'') <> '' AND coalesce(duration,0) >= 300) t
        WHERE rn <= 50`, [players.map(p => p.puuid)])).rows;
      const cnt = {};
      for (const r of rows){ const c = cnt[r.puuid] = cnt[r.puuid] || {}; c[r.position] = (c[r.position] || 0) + 1; }
      for (const p of players){
        const c = cnt[p.puuid]; if (!c) continue;
        const n = Object.values(c).reduce((a, b) => a + b, 0), [top, k] = Object.entries(c).sort((a, b) => b[1] - a[1])[0];
        p.roleTop = ROLE_LBL[top] || null; p.roleN = n; p.roleMaj = k / n > 0.5;
        p.role = p.roleMaj ? (ROLE_LBL[top] || '—') : '—';
      }
    } catch (e) { console.warn('roles por cuenta: ' + e.message); }
  }
  players.sort((a, b) => ladderValue(b) - ladderValue(a));
  const posByPuuid = new Map();
  const nowMs = Date.now();
  players.forEach((p, i) => {
    const pos = i + 1;
    posByPuuid.set(p.puuid, pos);
    // ±puestos en 24h (respecto al historial), y registra el snapshot actual.
    const snaps = posStore[p.puuid] || (posStore[p.puuid] = []);
    p.move = movePos24h(snaps, pos, nowMs);
    const last = snaps[snaps.length - 1];
    if (!last || nowMs - last.t > 15*60*1000) snaps.push({ t: nowMs, pos });   // 1 snapshot cada ~15 min
    posStore[p.puuid] = snaps.filter(s => nowMs - s.t < 26*3600*1000);         // poda >26h
  });

  // ---- PASS 2: construir scoreboards de Live Games ----
  async function entryFor(puuid) {
    if (!puuid || puuid.length < 10) return null;
    if (rankCache.has(puuid)) return rankCache.get(puuid);          // ya resuelto este ciclo
    const cached = rankStore[puuid];
    if (cached && (Date.now() - cached.at) < RANK_TTL) {           // rival cacheado y fresco → 0 requests
      rankCache.set(puuid, cached.entry);
      return cached.entry;
    }
    // rival: consulta "soft" (si estamos en el límite de peticiones, se usa el rango viejo o queda sin rango)
    if (Date.now() < LIMITED_UNTIL){ const old = cached ? cached.entry : null; rankCache.set(puuid, old); return old; }
    let e = null; try { e = await getSoloEntry(puuid, { soft: true }); } catch {} await sleep(110);
    if (e == null && cached){ rankCache.set(puuid, cached.entry); return cached.entry; }
    rankCache.set(puuid, e);
    if (e != null || Date.now() >= LIMITED_UNTIL) rankStore[puuid] = { entry: e, at: Date.now() };
    return e;
  }
  async function buildParticipant(pt) {
    const entry = await entryFor(pt.puuid);
    const rt = rankText(entry);
    const tracked = trackedByPuuid.get(pt.puuid) || null;
    const [gn, tg] = (pt.riotId || '#').split('#');
    return {
      champion: champName(pt.championId),
      championImg: champImg(pt.championId),
      spell1: DD.spellByKey[pt.spell1Id] || null,
      spell2: DD.spellByKey[pt.spell2Id] || null,
      runeIcon: (pt.perks && DD.runeById[pt.perks.perkStyle]) || null,
      name: gn || (tracked ? tracked.nm : '—'),
      tag: tg || '',
      tier: rt.tier, rankLabel: rt.label,
      tracked: !!tracked,
      position: tracked ? (posByPuuid.get(pt.puuid) || null) : null,
    };
  }

  // Games que YA terminaron: match-v5 registra la partida ~1-3 min después de acabar, normalmente
  // ANTES de que el spectator de Riot deje de devolverla (que puede tardar bastante más). Si el
  // gameId ya está en el historial de algún jugador trackeado, la partida terminó → NO se muestra
  // como "en vivo". Esto reduce el delay de las tarjetas LIVE fantasma.
  const endedGameIds = new Set();
  for (const store of Object.values(matchStore)){
    for (const g of (store.games || [])){ const n = g && g.id ? String(g.id).split('_').pop() : ''; if (n) endedGameIds.add(n); }
  }

  const liveGames = [];
  const seenGames = new Set();
  console.log('\nConstruyendo scoreboards de partidas en vivo...');
  for (const { puuid, raw } of rawByPlayer) {
    if (seenGames.has(raw.gameId)) continue;
    seenGames.add(raw.gameId);
    if (endedGameIds.has(String(raw.gameId))){ console.log(`  ↳ game ${raw.gameId} ya está en el historial → terminó, no se muestra en vivo`); continue; }

    const blue = [], red = [];
    for (const pt of raw.participants) {
      const row = await buildParticipant(pt);
      (pt.teamId === 100 ? blue : red).push(row);
    }
    const bansBlue = raw.bannedChampions.filter(b => b.teamId === 100 && b.championId > 0).map(b => champImg(b.championId));
    const bansRed  = raw.bannedChampions.filter(b => b.teamId === 200 && b.championId > 0).map(b => champImg(b.championId));

    // Jugador(es) del challenge en esta partida → elo y título de la tarjeta
    const trackedRows = [...blue, ...red].filter(r => r.tracked);
    const mainTier = trackedRows[0] ? trackedRows[0].tier : 'UNRANKED';
    liveGames.push({
      gameId: String(raw.gameId),
      elo: HIGH_ELO.has(mainTier) ? 'HIGH ELO' : 'LOW ELO',
      queue: QUEUES[raw.gameQueueConfigId] || 'Partida',
      gameStartTime: raw.gameStartTime || 0,
      gameLength: raw.gameLength || 0,
      tracked: trackedRows.map(r => ({ nm:r.name, rid: (r.name && r.tag) ? (r.name + '#' + r.tag) : null, position:r.position })),
      blue, red, bansBlue, bansRed,
    });
    const who = trackedRows.map(r => r.name).join(', ');
    console.log(`  ✔ ${who} — ${blue.length}v${red.length}`);
  }

  // ---- ENCUENTROS: partidas donde coincidieron 2+ jugadores del torneo ----
  // Se cruzan los match IDs de los historiales. Aliado/rival se deduce del
  // resultado: en SoloQ, mismo equipo → mismo resultado; rivales → opuesto.
  const byMatch = {};
  for (const [puuid, store] of Object.entries(matchStore)){
    const t = trackedByPuuid.get(puuid); if (!t) continue;
    for (const g of (store.games || [])){
      if (!g.id || g.remake || g.afkLoss) continue;   // remakes: la página de Encuentros no las muestra (dejaban el contador pegado en 1)
      (byMatch[g.id] = byMatch[g.id] || []).push({ nm:t.nm, rid:t.rid, win:!!g.win, champ:g.champ || null, end:g.end || 0 });
    }
  }
  for (const [id, ps] of Object.entries(byMatch)){
    // dedup por rid (un jugador no puede estar 2 veces en la misma partida)
    const uniq = []; const seen = new Set();
    for (const p of ps){ if (!seen.has(p.rid)){ seen.add(p.rid); uniq.push(p); } }
    if (uniq.length >= 2) encounterStore[id] = { id, end: Math.max(...uniq.map(p=>p.end||0)), players: uniq };
  }
  // remakes que ya estaban guardadas en el historial de encuentros: se sacan (la página no las muestra)
  for (const st of Object.values(matchStore)) for (const g of (st.games || [])) if ((g.remake || g.afkLoss) && g.id) delete encounterStore[g.id];
  const encList = Object.values(encounterStore).sort((a,b)=>(b.end||0)-(a.end||0)).slice(0, 60);
  for (const k in encounterStore) delete encounterStore[k];
  encList.forEach(e => { encounterStore[e.id] = e; });

  const cutoffs = await getCutoffs();   // { gm, chall } — LP de corte apex, cacheado 15 min
  const out = {
    updatedAt: new Date().toISOString(), region: 'LAS',
    ddragonVersion: DD.version, players, liveGames, encounters: encList, cutoffs,
  };
  fs.writeFileSync(path.join(__dirname, 'players.json'), JSON.stringify(out, null, 2), 'utf8');
  fs.writeFileSync(path.join(__dirname, 'players.js'),
    'window.SQC_DATA = ' + JSON.stringify(out) + ';\n', 'utf8');

  // Guardar cachés (poda rangos con más de 1 día)
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const k in rankStore) if (rankStore[k].at < cutoff) delete rankStore[k];
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR);
  fs.writeFileSync(PUUID_FILE, JSON.stringify(puuidCache));
  try { fs.writeFileSync(PUUID2_FILE, JSON.stringify(puuidCache2)); } catch {}
  try { fs.writeFileSync(NAMECHK_FILE, JSON.stringify(nameChecked)); } catch {}
  fs.writeFileSync(RANK_FILE,  JSON.stringify(rankStore));
  fs.writeFileSync(MATCH_FILE, JSON.stringify(matchStore));
  fs.writeFileSync(ENC_FILE, JSON.stringify(encounterStore));
  fs.writeFileSync(REGION_FILE, JSON.stringify(regionStore));
  fs.writeFileSync(POS_FILE, JSON.stringify(posStore));

  console.log(`\n✔ ${players.length} jugadores · ${liveGames.length} live games → players.json + players.js`);
  console.log(`   Requests a Riot este ciclo: ${REQ_COUNT}${API_KEY_2 ? ` (+ ${REQ_COUNT_2} con la 2ª key)` : ""}`
    + ` · PUUIDs en caché: ${Object.keys(puuidCache).length}`
    + ` · rangos en caché: ${Object.keys(rankStore).length}`);

  // Cerrar la conexión a Postgres para que el proceso del runner termine (el server espera su exit).
  if (pgPool) { try { await pgPool.end(); } catch {} }
})();
