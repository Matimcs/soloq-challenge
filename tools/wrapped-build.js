// Calcula el LeagueUch Wrapped de cada jugador y lo guarda en la tabla `wrapped`.
//   node tools/wrapped-build.js            -> calcula y guarda
//   node tools/wrapped-build.js --dry      -> solo calcula (escribe wrapped.json donde diga --out=...)
// Los textos personales están en backend/wrapped-textos.local.json (fuera del repo) y usan {campos} que se rellenan con los datos.
const fs = require('fs'), path = require('path'), B = path.join(__dirname, '..', 'backend');
const { Pool } = require(path.join(B, 'node_modules', 'pg')), { computeWrapped } = require(path.join(B, 'wrapped.js'));
const env = {}; try { fs.readFileSync(path.join(B, '.env'), 'utf8').split(/\r?\n/).forEach(l => { const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, ''); }); } catch {}
const pool = new Pool({ connectionString: process.env.DATABASE_URL || env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 5 });
const q = async (s, a) => (await pool.query(s, a)).rows, dry = process.argv.includes('--dry'), outF = (process.argv.find(a => a.startsWith('--out=')) || '').slice(6);
const FROM = Date.parse('2026-01-01T00:00:00-03:00'), TO = Date.parse('2027-01-01T00:00:00-03:00');
const n = r => String(r || '').toLowerCase().replace(/\s+/g, '');
const P = ['totalTimeSpentDead','longestTimeSpentLiving','summoner1Id','summoner2Id','summoner1Casts','summoner2Casts','visionWardsBoughtInGame','objectivesStolen','firstBloodKill','quadraKills','tripleKills','turretKills','wardsPlaced','totalHealsOnTeammates','totalDamageShieldedOnTeammates','timeCCingOthers','gameEndedInSurrender','goldEarned','allInPings','assistMePings','commandPings','dangerPings','enemyMissingPings','enemyVisionPings','getBackPings','holdPings','needVisionPings','onMyWayPings','pushPings','retreatPings','basicPings','visionClearedPings'];
const C = ['teamDamagePercentage','killParticipation','survivedSingleDigitHpCount','hadOpenNexus','saveAllyFromDeath'];
const NAMES = { MonkeyKing:'Wukong', LeeSin:'Lee Sin', JarvanIV:'Jarvan IV', Kaisa:"Kai'Sa", XinZhao:'Xin Zhao', RekSai:"Rek'Sai", DrMundo:'Dr. Mundo', MissFortune:'Miss Fortune', Leblanc:'LeBlanc', Velkoz:"Vel'Koz", KogMaw:"Kog'Maw", TwistedFate:'Twisted Fate', MasterYi:'Master Yi', TahmKench:'Tahm Kench', AurelionSol:'Aurelion Sol', Khazix:"Kha'Zix", Chogath:"Cho'Gath", Belveth:"Bel'Veth", KSante:"K'Sante", Renata:'Renata Glasc', Nunu:'Nunu y Willump' };
function fill(t, o){
  const cl = 'es-CL', num = v => typeof v === 'number' ? v.toLocaleString(cl, { maximumFractionDigits: 1 }) : v, get = p => p.split('.').reduce((x, k) => x == null ? x : x[k], o);
  return t.replace(/\{([^}]+)\}/g, (_, k) => { let v, m;
    if (k === 'hrs') v = Math.round(o.sec / 3600); else if (k === 'deadH') v = Math.round(o.dead.sec / 3600);
    else if (k === 'kda') v = o.kda.toLocaleString(cl, { minimumFractionDigits: 2 });
    else if (k === 'bigday') v = new Date(o.days.big.day + 'T12:00:00Z').toLocaleDateString(cl, { day: 'numeric', month: 'long', timeZone: 'UTC' });
    else if (k === 'maxOther') v = o._maxOther;
    else if (m = k.match(/^sum:(.+)$/)) v = m[1].split(',').reduce((s, c) => s + o._ch[c].n, 0);
    else if (m = k.match(/^(c|mate|foe):(.+)\.(n|wr|w)$/)) v = ((o[{ c:'_ch', mate:'_mt', foe:'_fo' }[m[1]]] || {})[m[2]] || {})[m[3]];
    else if (m = k.match(/^po:(\w+)\.(n|wr)$/)) v = (o.pos.find(p => p.p === m[1]) || {})[m[2]];
    else if (m = k.match(/^victim\.(\w+)$/)) v = o.lane.victim[m[1]];
    else v = get(k);
    if (v == null) throw new Error('Texto sin dato: {' + k + '}'); return num(v); });
}
(async () => {
  const users = await q("SELECT id, nickname, riotid FROM users WHERE coalesce(org_ok, true) AND coalesce(nickname,'')<>''"), own = {}, uid = {};
  users.forEach(u => { own[n(u.riotid)] = u.nickname; uid[u.nickname] = u.id; });
  (await q('SELECT user_id, riotid FROM smurfs')).forEach(s => { const u = users.find(x => x.id === s.user_id); if (u) own[n(s.riotid)] = u.nickname; });
  const tm = await q('SELECT riotid FROM team_members'), links = await q('SELECT smurf_riotid s, main_riotid m FROM smurf_links');   // miembros de equipos sin cuenta en la web
  const linkMain = {}; links.forEach(l => linkMain[n(l.s)] = l.m);
  for (const r of tm){ if (own[n(r.riotid)]) continue; own[n(r.riotid)] = String(linkMain[n(r.riotid)] || r.riotid).split('#')[0].trim(); }
  links.forEach(l => { if (!own[n(l.s)]) own[n(l.s)] = own[n(l.m)] || l.m.split('#')[0]; });
  const who = {}; (await q('SELECT DISTINCT puuid, riotid FROM match_participants WHERE is_tournament')).forEach(r => { const o = own[n(r.riotid)]; if (o) who[r.puuid] = o; });   // por cuenta: sirve aunque se cambien el nombre
  // La base solo guarda SoloQ (cola 420). Van TODAS las partidas de SoloQ del año (también las de support de quien no es support, que las estadísticas del sitio omiten)
  const pus = Object.keys(who), base = await q(`SELECT match_id mid, puuid pu, champion ch, position pos, win w, kills k, deaths d, assists a, cs, damage dm, vision v, penta, duration dur, game_end e, cs10, solo_kills sk FROM match_participants WHERE NOT coalesce(voided, false) AND NOT (coalesce(no_lp, false) AND NOT coalesce(win, false)) AND puuid = ANY($1) AND game_end >= $2 AND game_end < $3`, [pus, FROM, TO]);
  const ids = [...new Set(base.map(r => r.mid))], chunk = (a, k) => a.length ? [a.slice(0, k), ...chunk(a.slice(k), k)] : [], det = new Map(), all = [];
  const jobs = chunk(ids, 150); let left = jobs.length;
  await Promise.all([...Array(4)].map(async () => { for (;;){ const c = jobs.shift(); if (!c) return;
    const [r, t] = await Promise.all([q(`SELECT m.match_id mid, x.p->>'puuid' pu, (m.data->'info'->>'gameStartTimestamp')::bigint gs,
        (SELECT jsonb_object_agg(k, v) FROM jsonb_each(x.p) e(k, v) WHERE k = ANY($2)) f, (SELECT jsonb_object_agg(k, v) FROM jsonb_each(x.p->'challenges') e(k, v) WHERE k = ANY($3)) c
      FROM matches m CROSS JOIN LATERAL jsonb_array_elements(m.data->'info'->'participants') x(p) WHERE m.match_id = ANY($1) AND x.p->>'puuid' = ANY($4)`, [c, P, C, pus]),
      q('SELECT match_id mid, puuid pu, champion ch, position pos, team_id t FROM match_participants WHERE match_id = ANY($1)', [c])]);
    r.forEach(x => det.set(x.mid + x.pu, x)); all.push(...t); if (--left % 20 === 0) console.log('faltan', left, 'lotes'); } }));
  const rows = base.filter(r => det.has(r.mid + r.pu)).map(r => { const x = det.get(r.mid + r.pu); return { ...r, who: who[r.pu], e: +r.e, gs: +x.gs, f: x.f, c: x.c || {} }; });
  const W = computeWrapped(rows, all, who);
  // mejor elo del año (por la cuenta más alta)
  const TV = ['IRON','BRONZE','SILVER','GOLD','PLATINUM','EMERALD','DIAMOND'];
  for (const p of await q('SELECT rid, peak_abs, peak_tier FROM peak_lp')){ const o = W[own[n(p.rid)]]; if (!o || (o.peak && o.peak.abs >= +p.peak_abs)) continue; const a = +p.peak_abs;
    o.peak = a >= 2800 ? { abs: a, tier: p.peak_tier && !TV.includes(p.peak_tier) ? p.peak_tier : 'MASTER', lp: a - 2800 } : { abs: a, tier: TV[Math.floor(a / 400)], div: ['IV','III','II','I'][Math.floor(a % 400 / 100)], lp: a % 100 }; }
  let T = {}; try { T = JSON.parse(fs.readFileSync(path.join(B, 'wrapped-textos.local.json'), 'utf8')); } catch { console.log('AVISO: sin textos personales'); }
  const bad = [];
  for (const k in W){ const o = W[k], mine = rows.filter(r => r.who === k && r.dur >= 300);
    o._ch = {}; mine.forEach(r => { const c = o._ch[r.ch] = o._ch[r.ch] || { n: 0, w: 0 }; c.n++; if (r.w) c.w++; c.wr = Math.round(1000 * c.w / c.n) / 10; });
    o._mt = Object.fromEntries(o.mates.map(m => [m.who, m])); o._fo = Object.fromEntries(o.foes.map(m => [m.who, m])); o._maxOther = Math.max(...Object.keys(W).filter(x => x !== k).map(x => W[x].streak.w.n));
    try { const t = T[k]; if (t) o.copy = { title: t[0], text: fill(t[1], o) }; else bad.push(k + ': sin texto'); } catch (e) { bad.push(k + ': ' + e.message); }
    delete o._ch; delete o._mt; delete o._fo; delete o._maxOther;
    const used = new Set([...o.champs.top.map(c => c.c), o.best && o.best.ch, o.worst && o.worst.ch, o.champs.best && o.champs.best.c, o.champs.worst && o.champs.worst.c, o.lane.nemesis && o.lane.nemesis.who, o.lane.victim && o.lane.victim.who]); o.names = {}; used.forEach(c => { if (NAMES[c]) o.names[c] = NAMES[c]; }); }
  console.log(Object.keys(W).length, 'jugadores ·', rows.length, 'partidas ·', base.length - rows.length, 'sin detalle'); if (bad.length) console.log('REVISAR:\n ' + bad.join('\n '));
  if (outF) fs.writeFileSync(outF, JSON.stringify(W));
  if (!dry){ await q('CREATE TABLE IF NOT EXISTS wrapped (name TEXT PRIMARY KEY, user_id INTEGER, data JSONB NOT NULL, built_at TIMESTAMPTZ DEFAULT now())'); await q('ALTER TABLE wrapped ENABLE ROW LEVEL SECURITY');
    await q(`INSERT INTO wrapped (name, user_id, data, built_at) SELECT x.name, x.uid, x.data, now() FROM jsonb_to_recordset($1::jsonb) x(name text, uid int, data jsonb)
      ON CONFLICT (name) DO UPDATE SET user_id = EXCLUDED.user_id, data = EXCLUDED.data, built_at = now()`, [JSON.stringify(Object.keys(W).map(k => ({ name: k, uid: uid[k] || null, data: W[k] })))]); console.log('guardado'); }
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
