// Guarda la música del Wrapped en la base (no en el repo: es público y son canciones con derechos).
//   node tools/wrapped-musica.js 1.m4a 2.m4a   -> suenan en ese orden y después se repiten
const fs = require('fs'), path = require('path'), B = path.join(__dirname, '..', 'backend');
const env = fs.readFileSync(path.join(B, '.env'), 'utf8').match(/^\s*DATABASE_URL\s*=\s*(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');
const { Pool } = require(path.join(B, 'node_modules', 'pg')), db = new Pool({ connectionString: env, ssl: { rejectUnauthorized: false } });
(async () => {
  const f = process.argv.slice(2).map(x => fs.readFileSync(x)); if (f.some(b => b.length > 8e6)) throw new Error('Cada canción debe pesar menos de 8 MB');
  await db.query('CREATE TABLE IF NOT EXISTS wrapped_music (n INTEGER PRIMARY KEY, data BYTEA NOT NULL)'); await db.query('ALTER TABLE wrapped_music ENABLE ROW LEVEL SECURITY');
  if (f.length){ for (let i = 0; i < f.length; i++) await db.query('INSERT INTO wrapped_music (n, data) VALUES ($1, $2) ON CONFLICT (n) DO UPDATE SET data=EXCLUDED.data', [i + 1, f[i]]); await db.query('DELETE FROM wrapped_music WHERE n > $1', [f.length]); }
  console.log((await db.query('SELECT n, length(data) bytes FROM wrapped_music ORDER BY n')).rows); await db.end();
})().catch(e => { console.error(e.message); process.exit(1); });
