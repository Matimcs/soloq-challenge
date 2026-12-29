// Configura la gala de los Awards (video, 5 clips y hora de apertura). Vive en la base, no en el repo: es público.
//   node tools/awards-gala.js               -> muestra lo guardado
//   node tools/awards-gala.js archivo.json  -> lo guarda: { "opensAt":"2026-12-30T00:00:00-03:00", "closesAt":"2027-01-06T00:00:00-03:00", "video":"https://…", "clips":[{ "id":"c1", "url":"https://…", "title":"…", "by":"…" }] }
// Enlaces: YouTube (sirve "No listado"), clip de Twitch o un .mp4/.webm directo. Sin opensAt, solo la ve la vista previa.
// Los votos anteriores a opensAt no cuentan (son pruebas): NO mover la hora hacia adelante una vez abierta.
const fs = require('fs'), path = require('path'), B = path.join(__dirname, '..', 'backend');
const env = fs.readFileSync(path.join(B, '.env'), 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');
const { Pool } = require(path.join(B, 'node_modules', 'pg')), db = new Pool({ connectionString: env, ssl: { rejectUnauthorized: false } });
const okUrl = u => /^https:\/\//.test(u) && (/(youtube\.com|youtu\.be|clips\.twitch\.tv|twitch\.tv\/[^/]+\/clip)\//.test(u) || /\.(mp4|webm)(\?|$)/i.test(u));
(async () => {
  if (process.argv[2]){
    const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), bad = [];
    if (d.opensAt && !/(Z|[+-]\d\d:\d\d)$/.test(d.opensAt) || d.opensAt && isNaN(Date.parse(d.opensAt))) bad.push('opensAt necesita fecha con zona horaria (-03:00)');
    if (d.closesAt && (!/(Z|[+-]\d\d:\d\d)$/.test(d.closesAt) || !(Date.parse(d.closesAt) > Date.parse(d.opensAt)))) bad.push('closesAt necesita zona horaria y ser posterior a opensAt');
    if (d.video && !okUrl(d.video)) bad.push('video: enlace no reconocido');
    const ids = (d.clips || []).map(c => c.id); if (new Set(ids).size !== ids.length) bad.push('clips: ids repetidos');
    (d.clips || []).forEach((c, i) => { if (!c.id || !c.title || !okUrl(c.url || '')) bad.push(`clip ${i + 1}: falta id, título o un enlace válido`); });
    if (bad.length){ console.error(bad.join('\n')); process.exit(1); }
    await db.query("INSERT INTO tool_state (id, data, updated_at) VALUES ('awards:gala', $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data=$1::jsonb, updated_at=now()", [JSON.stringify(d)]);
  }
  const r = await db.query("SELECT data, updated_at FROM tool_state WHERE id='awards:gala'"); console.log(JSON.stringify(r.rows[0] || 'Sin configurar', null, 2)); await db.end();
})().catch(e => { console.error(e.message); process.exit(1); });
