// Guarda los clips de los Awards en la base (no en el repo: es público y se verían antes de la gala).
// La página los reproduce sin nada encima; el enlace de YouTube de awards-gala.js queda de respaldo si alguno no carga.
//   node tools/awards-clips.js c1=clip1.mp4 c2=clip2.mp4 …   -> guarda o reemplaza esos (mismos id que en awards-gala.js)
//   node tools/awards-clips.js                                -> muestra lo guardado
// Comprimirlos antes a 720p (~2,5 Mbps, h264_nvenc, +faststart): cada uno se descarga entero.
const fs = require('fs'), path = require('path'), B = path.join(__dirname, '..', 'backend');
const env = fs.readFileSync(path.join(B, '.env'), 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');
const { Pool } = require(path.join(B, 'node_modules', 'pg')), db = new Pool({ connectionString: env, ssl: { rejectUnauthorized: false } });
(async () => {
  const f = process.argv.slice(2).map(x => { const i = x.indexOf('='); if (i < 1) throw new Error('Formato: id=archivo.mp4'); return [x.slice(0, i), fs.readFileSync(x.slice(i + 1))]; });
  if (f.some(x => x[1].length > 12e6)) throw new Error('Cada clip debe pesar menos de 12 MB');
  await db.query('CREATE TABLE IF NOT EXISTS awards_media (id TEXT PRIMARY KEY, data BYTEA NOT NULL)'); await db.query('ALTER TABLE awards_media ENABLE ROW LEVEL SECURITY');
  for (const [id, data] of f) await db.query('INSERT INTO awards_media (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data', [id, data]);
  console.log((await db.query('SELECT id, length(data) bytes FROM awards_media ORDER BY id')).rows); await db.end();
})().catch(e => { console.error(e.message); process.exit(1); });
