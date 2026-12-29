// LeagueUch Wrapped 2026: calcula el resumen del año de cada jugador (todas sus cuentas juntas).
// Función pura: recibe las partidas ya leídas y devuelve un objeto por jugador. La usa tools/wrapped-build.js.
const TZ = 'America/Santiago';
const PINGS = { allInPings:'All in', assistMePings:'Ayúdame', commandPings:'Orden', dangerPings:'Peligro', enemyMissingPings:'¿Dónde están?', enemyVisionPings:'Visión enemiga', getBackPings:'Retrocede', holdPings:'Espera', needVisionPings:'Falta visión', onMyWayPings:'Voy en camino', pushPings:'Empuja', retreatPings:'Retirada', basicPings:'Ping simple', visionClearedPings:'Visión limpia' };
const champ = c => c === 'FiddleSticks' ? 'Fiddlesticks' : c;
const fmtP = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', hourCycle:'h23' });
const parts = t => { const o = {}; fmtP.formatToParts(new Date(t)).forEach(p => o[p.type] = p.value); return { day: `${o.year}-${o.month}-${o.day}`, h: +o.hour }; };
const sum = (a, f) => a.reduce((x, y) => x + (Number(f(y)) || 0), 0);
const pct = (a, b) => b ? Math.round(1000 * a / b) / 10 : 0;
const wr = a => pct(sum(a, x => x.w ? 1 : 0), a.length);
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100;
const group = (a, f) => { const m = {}; a.forEach(x => { const k = f(x); if (k != null && k !== '') (m[k] = m[k] || []).push(x); }); return m; };
const game = x => ({ id: x.mid, ch: champ(x.ch), k: x.k, d: x.d, a: x.a, w: !!x.w, dur: x.dur, at: x.e, cs: x.cs, dmg: x.dm, share: Math.round(100 * (x.c.teamDamagePercentage || 0)) });

/* rows: [{ who, mid, pu, ch, pos, w, k, d, a, cs, dm, v, penta, dur, e(ms fin), gs(ms inicio), cs10, sk, f:{participante}, c:{challenges} }]
   all:  [{ mid, pu, ch, pos, t, w }] los 10 de cada partida · who: pu -> jugador */
function computeWrapped(rows, all, who){
  const byM = group(all, x => x.mid), out = {};
  const by = group(rows.filter(r => r.dur >= 300), r => r.who);
  for (const name in by){
    const a = by[name].sort((x, y) => x.gs - y.gs), N = a.length, o = out[name] = { n: N };
    a.forEach(x => { const p = parts(x.gs); x.h = p.h; x.day = p.day; x.wd = new Date(p.day + 'T12:00:00Z').getUTCDay(); });
    const T = sum(a, x => x.dur), dead = sum(a, x => x.f.totalTimeSpentDead), K = sum(a, x => x.k), D = sum(a, x => x.d), A = sum(a, x => x.a), wins = a.filter(x => x.w), loss = a.filter(x => !x.w);
    Object.assign(o, { w: wins.length, l: loss.length, wr: wr(a), from: a[0].e, to: a[N - 1].e, sec: T, accts: new Set(a.map(x => x.pu)).size, k: K, d: D, a: A, kda: r2((K + A) / Math.max(1, D)) });
    // días
    const days = group(a, x => x.day), dk = Object.keys(days).sort(), big = dk.reduce((b, k) => days[k].length > days[b].length ? k : b, dk[0]);
    let run = 1, best = 1, end = dk[0]; for (let i = 1; i < dk.length; i++){ run = (Date.parse(dk[i]) - Date.parse(dk[i - 1])) === 864e5 ? run + 1 : 1; if (run > best){ best = run; end = dk[i]; } }
    o.days = { n: dk.length, streak: best, streakEnd: end, big: { day: big, n: days[big].length, w: sum(days[big], x => x.w ? 1 : 0), sec: sum(days[big], x => x.dur) } };
    // horas y días de la semana
    const H = Array(24).fill(0), HW = Array(24).fill(0); a.forEach(x => { H[x.h]++; if (x.w) HW[x.h]++; });
    const night = a.filter(x => x.h < 6), rest = a.filter(x => x.h >= 6);
    o.hours = { all: H, w: HW, peak: H.indexOf(Math.max(...H)), night: { n: night.length, pct: pct(night.length, N), wr: wr(night), restWr: wr(rest) } };
    o.week = [0,1,2,3,4,5,6].map(d => { const g = a.filter(x => x.wd === d); return { n: g.length, wr: wr(g) }; });
    // campeones
    const cs = Object.entries(group(a, x => champ(x.ch))).map(([c, g]) => ({ c, n: g.length, wr: wr(g), kda: r2((sum(g, x => x.k) + sum(g, x => x.a)) / Math.max(1, sum(g, x => x.d))), sec: sum(g, x => x.dur) })).sort((x, y) => y.n - x.n || y.wr - x.wr);
    const minC = Math.max(5, Math.min(15, Math.round(N * .03))), el = cs.filter(c => c.n >= minC);
    o.champs = { distinct: cs.length, top: cs.slice(0, 5), once: cs.filter(c => c.n === 1).length, min: minC,
      best: el.length > 1 ? el.slice().sort((x, y) => y.wr - x.wr || y.n - x.n)[0] : null, worst: el.filter(c => c.wr < 50).sort((x, y) => x.wr - y.wr || y.n - x.n)[0] || null };
    const pos = Object.entries(group(a, x => x.pos)).map(([p, g]) => ({ p, n: g.length, pct: pct(g.length, N), wr: wr(g) })).sort((x, y) => y.n - x.n); o.pos = pos;
    const sup = pos[0].p === 'UTILITY';
    // mejor y peor partida
    const sc = x => x.k + x.a * (x.pos === 'UTILITY' ? .8 : .45) - x.d * 1.3 + (x.c.teamDamagePercentage || 0) * 22 + (x.penta ? 12 : 0) + (x.f.quadraKills ? 4 : 0);
    const bad = x => x.d * 1.6 - x.k * 1.4 - x.a * .7 + (x.dur < 1500 ? 2 : 0);
    const bg = wins.filter(x => x.dur >= 900).sort((x, y) => sc(y) - sc(x))[0], wg = loss.filter(x => x.dur >= 900).sort((x, y) => bad(y) - bad(x))[0];
    o.best = bg && game(bg); o.worst = wg && game(wg);
    o.long = game(a.slice().sort((x, y) => y.dur - x.dur)[0]);
    // rachas
    const st = { w: { n: 0 }, l: { n: 0 } }; let cur = [], cw = null; a.slice().sort((x, y) => x.e - y.e).forEach(x => { if (x.w !== cw){ cur = []; cw = x.w; } cur.push(x); const s = st[cw ? 'w' : 'l']; if (cur.length > s.n){ s.n = cur.length; s.from = cur[0].e; s.to = x.e; } }); o.streak = st;
    // tilt: la siguiente partida (menos de 30 min después) según cómo salió la anterior
    const after = { w: [], l: [], l3: [] }; let ls = 0, reqL = 0;
    for (let i = 0; i < N; i++){ const x = a[i], y = a[i + 1]; ls = x.w ? 0 : ls + 1; if (!y) break; const soon = y.gs - x.e < 30 * 6e4; if (soon){ (x.w ? after.w : after.l).push(y); if (!x.w) reqL++; if (ls >= 3) after.l3.push(y); } }
    o.tilt = { requeue: pct(reqL, loss.length), afterL: { n: after.l.length, wr: wr(after.l) }, afterW: { n: after.w.length, wr: wr(after.w) }, afterL3: { n: after.l3.length, wr: wr(after.l3) } };
    // muerto, pings y detalles
    o.dead = { sec: dead, pct: pct(dead, T), long: Math.max(...a.map(x => x.f.longestTimeSpentLiving || 0)), noDeath: a.filter(x => x.d === 0).length };
    const pg = Object.keys(PINGS).map(k => ({ k: PINGS[k], n: sum(a, x => x.f[k]) })).sort((x, y) => y.n - x.n), pt = sum(pg, x => x.n); o.pings = { total: pt, per: r1(pt / N), top: pg.slice(0, 3) };
    const fl = x => (x.f.summoner1Id === 4 ? x.f.summoner1Casts : 0) + (x.f.summoner2Id === 4 ? x.f.summoner2Casts : 0);
    o.misc = { flash: sum(a, fl), pinks: sum(a, x => x.f.visionWardsBoughtInGame), pinksNS: sum(a.filter(x => x.pos !== 'UTILITY'), x => x.f.visionWardsBoughtInGame), nNS: a.filter(x => x.pos !== 'UTILITY').length, minions: sum(a, x => x.cs), steals: sum(a, x => x.f.objectivesStolen), hp1: sum(a, x => x.c.survivedSingleDigitHpCount), fb: sum(a, x => x.f.firstBloodKill ? 1 : 0), penta: sum(a, x => x.penta), quadra: sum(a, x => x.f.quadraKills), triple: sum(a, x => x.f.tripleKills), solo: sum(a, x => x.sk), towers: sum(a, x => x.f.turretKills),
      openNexus: wins.filter(x => x.c.hadOpenNexus > 0).length, saves: sum(a, x => x.c.saveAllyFromDeath), wards: sum(a, x => x.f.wardsPlaced), heal: sum(a, x => (x.f.totalHealsOnTeammates || 0) + (x.f.totalDamageShieldedOnTeammates || 0)), cc: sum(a, x => x.f.timeCCingOthers), ff: loss.filter(x => x.f.gameEndedInSurrender).length, ffPct: pct(loss.filter(x => x.f.gameEndedInSurrender).length, loss.length), gold: sum(a, x => x.f.goldEarned), dmg: sum(a, x => x.dm), maxK: Math.max(...a.map(x => x.k)), maxD: Math.max(...a.map(x => x.d)), maxA: Math.max(...a.map(x => x.a)), maxDmg: Math.max(...a.map(x => x.dm)) };
    // gente: compañeros y rivales de la org, y campeones de línea
    const mate = {}, foe = {}, lane = {};
    a.forEach(x => { const g = byM[x.mid] || [], me = g.find(p => p.pu === x.pu); if (!me) return;
      const seen = new Set(); g.forEach(p => { const w = who[p.pu]; if (!w || w === name || seen.has(w + p.t)) return; seen.add(w + p.t); if (p.t === me.t) (x.mt = x.mt || []).push(w); const m = p.t === me.t ? mate : foe; (m[w] = m[w] || []).push(x); });
      const op = g.find(p => p.t !== me.t && p.pos === me.pos && me.pos); if (op) (lane[champ(op.ch)] = lane[champ(op.ch)] || []).push(x); });
    const L = m => Object.entries(m).map(([k, g]) => ({ who: k, n: g.length, w: sum(g, x => x.w ? 1 : 0), wr: wr(g) })).sort((x, y) => y.n - x.n || y.wr - x.wr);
    const mates = L(mate), foes = L(foe), ln = L(lane).filter(x => x.n >= Math.max(4, Math.min(8, Math.round(N * .015))));
    o._mates = mates; o._foes = foes; o._lane = L(lane);
    o.mates = mates.slice(0, 4); o.foes = foes.slice(0, 3); o.mateGames = new Set([].concat(...Object.values(mate)).map(x => x.mid)).size;
    o.lane = { nemesis: ln.slice().sort((x, y) => x.wr - y.wr || y.n - x.n)[0] || null, victim: ln.slice().sort((x, y) => y.wr - x.wr || y.n - x.n)[0] || null };
    if (o.lane.nemesis && o.lane.nemesis.wr >= 50) o.lane.nemesis = null; if (o.lane.victim && o.lane.victim.wr <= 50) o.lane.victim = null;
    // mes a mes
    o.months = Object.entries(group(a, x => x.day.slice(0, 7))).sort().map(([m, g]) => ({ m, n: g.length, wr: wr(g) }));
    // tasas para comparar con la org
    // Lo que depende del rol (farm, kills, daño, torres…) se mide en TODOS sin sus partidas de support, también en quien es support principal; con menos de 20 fuera de support no hay dato.
    // Visión, pinks, asistencias, control, KDA, muertes y hábitos siguen con todas sus partidas.
    const ns = a.filter(x => x.pos !== 'UTILITY'), l10 = ns.filter(x => x.cs10 != null), ln20 = (g, f) => g.length < 20 ? null : sum(g, f) / g.length;
    o._r = { games: N, hours: T / 3600, night: 100 * night.length / N, dawn: 100 * a.filter(x => x.h >= 6 && x.h < 12).length / N, kda: o.kda, kills: ln20(ns, x => x.k), deathsLow: -D / N, deaths: D / N, assists: A / N, deadPct: 100 * dead / T, pings: pt / N, missing: sum(a, x => x.f.enemyMissingPings) / N, solo: ln20(ns, x => x.sk), pinks: o.misc.pinks / N, vision: 60 * sum(a, x => x.v) / T, steals: 100 * o.misc.steals / N, dmgShare: ln20(ns, x => 100 * x.c.teamDamagePercentage), kp: 100 * sum(a, x => x.c.killParticipation) / N, fb: ln20(ns, x => x.f.firstBloodKill ? 100 : 0), multi: ln20(ns, x => 100 * ((x.f.quadraKills || 0) + (+x.penta || 0))), hp1: 100 * o.misc.hp1 / N, cs10: ln20(l10, x => x.cs10), csmin: ns.length < 20 ? null : 60 * sum(ns, x => x.cs) / sum(ns, x => x.dur), pool: cs.length / Math.sqrt(N), onetrick: 100 * cs[0].n / N, requeue: o.tilt.requeue, ff: o.misc.ffPct, wr: o.wr, perDay: N / dk.length, towers: ln20(ns, x => x.f.turretKills), cc: o.misc.cc / N, nexus: 100 * o.misc.openNexus / Math.max(1, wins.length), noDeath: 100 * o.dead.noDeath / N, saves: o.misc.saves / N, friends: 100 * o.mateGames / N, dur: T / N / 60 };
  }
  // puesto de cada uno en la org (solo quienes tienen 50+ partidas) y cuán lejos está del promedio
  const pool = Object.keys(out).filter(k => out[k].n >= 50);
  for (const m of Object.keys(Object.values(out)[0]._r)){
    const v = pool.map(k => [k, out[k]._r[m]]).filter(x => x[1] != null).sort((x, y) => y[1] - x[1]), mu = sum(v, x => x[1]) / v.length, sd = Math.sqrt(sum(v, x => (x[1] - mu) ** 2) / v.length) || 1;
    for (const k in out){ const x = out[k]._r[m]; if (x == null) continue; (out[k].rank = out[k].rank || {})[m] = { v: r2(x), avg: r2(mu), z: r2((x - mu) / sd), pos: pool.includes(k) ? v.findIndex(y => y[0] === k) + 1 : null, of: v.length }; }
  }
  for (const k in out) delete out[k]._r;
  return out;
}
/* Datos de cada lámina personal. `kind` viene del guion: two | champ:X | org:métrica(-) | dots:qué | pool | clock | week | day:big | run | games:penta | duo:nombre | cal
   mine: las partidas de esa persona, ya pasadas por computeWrapped · W: el resultado completo */
function sceneData(kind, name, mine, W){
  const o = W[name], [t, a, b] = kind.split(':'), g = mine.slice().sort((x, y) => x.gs - y.gs), wl = q => q.map(x => x.w ? 1 : 0).join('');
  const lite = x => ({ ch: champ(x.ch), k: x.k, d: x.d, a: x.a, w: !!x.w, at: x.gs });
  if (t === 'champ'){ const q = g.filter(x => champ(x.ch) === a); if (!q.length) throw new Error('sin partidas con ' + a); return { t, c: a, s: wl(q), wr: wr(q) }; }
  if (t === 'duo'){ const q = g.filter(x => (x.mt || []).includes(a)); if (!q.length) throw new Error('sin partidas con ' + a); return { t, who: a, s: wl(q) }; }
  if (t === 'org'){ const low = a.endsWith('-'), m = a.replace(/-$/, ''), key = { steals100: 'steals', requeue0: 'requeue' }[m] || m;
    const l = Object.keys(W).filter(k => W[k].rank[key] && (W[k].n >= 50 || k === name)).map(k => [k, W[k].rank[key].v]).sort((x, y) => low ? x[1] - y[1] || (x[0] === name ? -1 : 1) : y[1] - x[1]);
    const i = l.findIndex(x => x[0] === name); if (i < 0) throw new Error('sin métrica ' + key); return { t, m: key, low, pos: i + 1, of: l.length, list: i < 8 ? l.slice(0, 8) : [...l.slice(0, 7), l[i]] }; }
  if (t === 'dots'){ const F = { night: x => x.h < 6, nodeath: x => x.d === 0, hp1: x => x.c.survivedSingleDigitHpCount > 0, pink: x => x.f.visionWardsBoughtInGame > 0, champ: x => champ(x.ch) === b }[a], q = a === 'pink' ? g.filter(x => x.pos !== 'UTILITY') : g; return { t, s: q.map(x => F(x) ? 1 : 0).join('') }; }
  if (t === 'pool') return { t, list: Object.entries(group(g, x => champ(x.ch))).map(([c, q]) => [c, q.length]).sort((x, y) => y[1] - x[1]) };
  if (t === 'day') return { t: 'list', games: g.filter(x => x.day === o.days.big.day).map(lite) };
  if (t === 'run') return { t: 'list', games: g.slice().sort((x, y) => x.e - y.e).filter(x => x.e >= o.streak.w.from && x.e <= o.streak.w.to).map(lite) };
  if (t === 'games') return { t: 'games', games: g.filter(x => x.penta).map(lite) };
  if (t === 'cal'){ const d = {}; g.forEach(x => d[x.day] = (d[x.day] || 0) + 1); return { t, days: d }; }
  if (t === 'clock' || t === 'week') return { t };
  throw new Error('lámina desconocida: ' + kind);
}
/* Alma gemela: la persona de la org que juega más parecido. Pesa sobre todo la forma de jugar; después campeones, horario y posición.
   Cada parte se mide contra todos los pares de la org, para que ninguna pese más solo por su escala. Candidatos: 50+ partidas. */
const PESO = { style: .5, champs: .2, hours: .15, pos: .15 };
const STYLE = ['kills', 'deaths', 'assists', 'deadPct', 'pings', 'missing', 'solo', 'pinks', 'vision', 'dmgShare', 'kp', 'fb', 'requeue', 'ff', 'perDay', 'onetrick', 'dur', 'towers', 'friends', 'steals', 'saves', 'cc', 'noDeath', 'hp1', 'pool'];
// lo que se muestra, por familias: de cada una sale a lo más un número, para no repetir lo mismo con otro nombre
const FAM = { kills: 'a', dmgShare: 'a', solo: 'a', assists: 'b', kp: 'b', vision: 'c', pinks: 'c', saves: 'd', cc: 'd', deaths: 'e', deadPct: 'e', kda: 'e', noDeath: 'e', night: 'f', dawn: 'f', requeue: 'g', ff: 'h', perDay: 'i', pings: 'j', missing: 'j', fb: 'k', towers: 'l', steals: 'l', friends: 'm', onetrick: 'n', dur: 'o' };
const SOLO_ALTO = ['saves', 'steals', 'dawn'];   // compartir un cero no dice nada: estas solo valen si los dos están por sobre el promedio
function soulmates(rows, W, skip = [], fixed = {}){   // fixed: parejas ya decididas { quien: su alma gemela }; el resto se calcula
  const F = {}, by = group(rows.filter(r => r.dur >= 300), r => r.who), names = Object.keys(W).filter(k => !skip.includes(k));
  for (const k of names){ const g = by[k], n = g.length, ch = {}, po = {}, h = Array(24).fill(0);
    g.forEach(x => { const c = champ(x.ch); ch[c] = (ch[c] || 0) + 1; if (x.pos) po[x.pos] = (po[x.pos] || 0) + 1; for (const [d, w] of [[-1, .25], [0, .5], [1, .25]]) h[(x.h + d + 24) % 24] += w / n; });
    F[k] = { n, ch, po, h, z: STYLE.map(m => Math.max(-2.5, Math.min(2.5, (W[k].rank[m] || { z: 0 }).z))) }; }
  const over = (a, b, na, nb) => Object.keys(a).reduce((s, k) => s + Math.min(a[k] / na, (b[k] || 0) / nb), 0);
  const raw = (a, b) => ({ champs: over(a.ch, b.ch, a.n, b.n), pos: over(a.po, b.po, a.n, b.n), hours: a.h.reduce((s, v, i) => s + Math.min(v, b.h[i]), 0), style: -Math.sqrt(a.z.reduce((s, v, i) => s + (v - b.z[i]) ** 2, 0)) });
  const big = names.filter(k => W[k].n >= 50), all = [], srt = {}, out = {}; big.forEach((a, i) => big.slice(i + 1).forEach(b => all.push(raw(F[a], F[b]))));
  for (const p in PESO) srt[p] = all.map(x => x[p]);
  const pr = (p, v) => srt[p].filter(x => x <= v).length / all.length;
  for (const a of names){
    const best = F[fixed[a]] ? fixed[a] : big.filter(b => b !== a).map(b => { const r = raw(F[a], F[b]); return { b, s: Object.keys(PESO).reduce((s, k) => s + PESO[k] * pr(k, r[k]), 0) }; }).sort((x, y) => y.s - x.s)[0].b, A = F[a], B = F[best], seen = new Set();
    const st = Object.keys(FAM).map(k => ({ k, x: W[a].rank[k], y: W[best].rank[k] })).filter(s => s.x && s.y && s.x.z * s.y.z > 0 && (s.x.z > 0 || !SOLO_ALTO.includes(s.k))).map(s => ({ k: s.k, up: s.x.z > 0, v: [s.x.v, s.y.v], f: Math.min(Math.abs(s.x.z), Math.abs(s.y.z)) - .6 * Math.abs(s.x.z - s.y.z) })).sort((x, y) => y.f - x.f).filter(s => !seen.has(FAM[s.k]) && seen.add(FAM[s.k])).slice(0, 4);
    const sh = Object.keys(A.ch).filter(c => A.ch[c] > 2 && B.ch[c] > 2).map(c => ({ c, m: Math.min(A.ch[c] / A.n, B.ch[c] / B.n) })).sort((x, y) => y.m - x.m).slice(0, 3).map(x => x.c);
    out[a] = { who: best, st, champs: sh };
  }
  return out;
}
module.exports = { computeWrapped, sceneData, soulmates, champ };
