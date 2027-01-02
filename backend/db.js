/* Base de datos Postgres del SoloQ Challenge (pg).
   Requiere la variable de entorno DATABASE_URL (cadena de conexión). */
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
if (!url){ console.error('❌ Falta DATABASE_URL (la cadena de conexión de Postgres/Supabase).'); process.exit(1); }

const isLocal = url.includes('localhost') || url.includes('127.0.0.1');
const pool = new Pool({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false } });

const q  = (sql, params = []) => pool.query(sql, params).then(r => r.rows);
const q1 = (sql, params = []) => q(sql, params).then(rows => rows[0] || null);

async function init(){
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            SERIAL PRIMARY KEY,
      email         TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      nickname      TEXT NOT NULL,
      realname      TEXT NOT NULL,
      riotid        TEXT NOT NULL,
      main          TEXT,
      discord       TEXT,
      pos1          TEXT,
      pos2          TEXT,
      avatar        TEXT,
      is_admin      BOOLEAN DEFAULT false,
      created_at    TIMESTAMPTZ DEFAULT now()
    );
    -- Cuentas EXTERNAS (fuera de la organización): pueden entrar al sitio, pero no ven los datos sensibles
    -- (análisis, smurfs, live games, encuentros, historiales). Tabla aparte a propósito: así nunca entran al
    -- ranking ni al tracker, que leen la tabla users.
    CREATE TABLE IF NOT EXISTS ext_users (
      id            SERIAL PRIMARY KEY,
      email         TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      riotid        TEXT NOT NULL,
      nickname      TEXT NOT NULL,
      realname      TEXT,
      university    TEXT,
      avatar        TEXT,
      created_at    TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS shells (
      id         SERIAL PRIMARY KEY,
      owner_id   INTEGER NOT NULL,
      motivo     TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS events (
      id         SERIAL PRIMARY KEY,
      kind       TEXT NOT NULL,                 -- 'sent' | 'received'
      user_id    INTEGER NOT NULL,
      other      TEXT,
      castigo    TEXT NOT NULL,
      estado     TEXT DEFAULT 'pendiente',      -- 'pendiente' | 'cumplido'
      bounce     BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      asunto     TEXT,
      mensaje    TEXT,
      estado     TEXT DEFAULT 'abierto',        -- 'abierto' | 'resuelto'
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS verifications (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      castigo    TEXT,
      estado     TEXT DEFAULT 'pendiente',      -- 'pendiente' | 'aprobado' | 'rechazado'
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS drops (
      id         SERIAL PRIMARY KEY,
      reto       TEXT NOT NULL,
      estado     TEXT DEFAULT 'activo',         -- 'activo' | 'cerrado'
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS fetch_cache (
      id         TEXT PRIMARY KEY,              -- 'puuids' | 'ranks' | 'matches'
      data       JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS fetch_seed (     -- semilla inicial; el runner nunca la sobrescribe
      id         TEXT PRIMARY KEY,              -- 'puuids' | 'matches'
      data       JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS roster (         -- cuentas agregadas manualmente por el admin
      riotid     TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS smurfs (         -- cuentas smurf asociadas a un jugador (aparecen en el ranking)
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      riotid     TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS smurfs_user_idx ON smurfs (user_id);
    CREATE TABLE IF NOT EXISTS roster_hidden (  -- cuentas eliminadas del ranking por el admin
      riotid     TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS counters (       -- contadores simples compartidos (p.ej. palmaditas)
      name       TEXT PRIMARY KEY,
      n          BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS soloqdle_results ( -- resultado diario del SoloQdle por usuario y modo (para el scoreboard)
      user_id    INTEGER NOT NULL,
      day        TEXT NOT NULL,                  -- 'YYYY-MM-DD' (día de Chile)
      mode       TEXT NOT NULL DEFAULT 'games',  -- 'games' (por partidas) | 'classic' (por atributos)
      solved     BOOLEAN NOT NULL DEFAULT false,
      guesses    INTEGER NOT NULL DEFAULT 0,     -- intentos usados (si resolvió); tope si se rindió
      gave_up    BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (user_id, day, mode)
    );
    CREATE TABLE IF NOT EXISTS peak_lp (        -- LP absoluto MÁXIMO alcanzado por cuenta (record de LP)
      rid        TEXT PRIMARY KEY,              -- riotid en minúsculas
      peak_abs   INTEGER NOT NULL,              -- LP absoluto (Master=2800+apexLP; sub = tier*400+div*100+lp)
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE peak_lp ADD COLUMN IF NOT EXISTS peak_tier TEXT;   -- tier en el momento del peak (MASTER / GRANDMASTER / CHALLENGER)
    CREATE TABLE IF NOT EXISTS match_participants ( -- datos crudos: cada participante de cada partida de un jugador del torneo (historial para stats)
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
      cs            INTEGER,
      gold          INTEGER,
      damage        INTEGER,
      vision        INTEGER,
      penta         INTEGER,
      first_blood   BOOLEAN,
      champ_level   INTEGER,
      duration      INTEGER,
      created_at    TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (match_id, puuid)
    );
    CREATE INDEX IF NOT EXISTS mp_puuid_idx        ON match_participants (puuid);
    CREATE INDEX IF NOT EXISTS mp_tournament_idx   ON match_participants (is_tournament);
    -- columnas nuevas (para tablas ya creadas)
    -- derrota SIN pérdida de LP (partida terminada por conducta disruptiva de un compañero)
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS no_lp       BOOLEAN DEFAULT false;
    -- partida ANULADA (terminada por conducta disruptiva): se muestra, pero no cuenta en estadísticas
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS voided      BOOLEAN DEFAULT false;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS afk_loss    BOOLEAN DEFAULT false;   -- remake por AFK propio: cuenta como derrota
    -- fase de líneas (vienen de 'challenges' del match-v5): CS al min 10, ventaja máx. de CS y de nivel
    -- sobre el rival directo, solo kills y placas. Para la pestaña Análisis.
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS cs10        REAL;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS cs_adv      REAL;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS lvl_lead    REAL;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS solo_kills  INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS plates      INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS cs          INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS gold        INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS damage      INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS vision      INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS penta       INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS first_blood BOOLEAN;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS champ_level INTEGER;
    ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS duration    INTEGER;
    CREATE TABLE IF NOT EXISTS matches (        -- partida COMPLETA (match-v5 entero) para historial detallado
      match_id   TEXT PRIMARY KEY,
      data       JSONB NOT NULL,
      game_end   BIGINT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS admin_messages ( -- mensajes (texto y/o voz) del admin al overlay de un jugador
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      text       TEXT,
      audio      TEXT,                           -- data URL base64 del audio grabado (opcional)
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS admin_msg_user_idx ON admin_messages (user_id, id);
    CREATE TABLE IF NOT EXISTS shell_log (      -- registro permanente de Blue Shells CONSEGUIDAS (el granter otorga)
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER,
      motivo     TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS shell_log_user_idx ON shell_log (user_id);
    CREATE TABLE IF NOT EXISTS overlay_reports ( -- datos que el overlay (exe) manda para ahorrar API a la nube
      riotid     TEXT PRIMARY KEY,
      entry      JSONB,                          -- entrada de liga (tier, rank, leaguePoints, wins, losses)
      in_game    BOOLEAN DEFAULT false,          -- si está en una SoloQ ahora mismo
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS shell_progress ( -- progreso para otorgar Blue Shells automáticamente
      user_id     INTEGER PRIMARY KEY,
      last_end    BIGINT  DEFAULT 0,            -- gameEndTimestamp (ms) de la última partida procesada
      streak      INTEGER DEFAULT 0,            -- racha de victorias en curso
      champ_wins  JSONB   DEFAULT '[]',         -- campeones distintos ganados (hacia "5 distintos")
      castigo_wins INTEGER DEFAULT 0,           -- victorias jugando con castigo (hacia "5 con castigo")
      updated_at  TIMESTAMPTZ DEFAULT now()
    );
    -- Progreso POR CUENTA (main + smurfs): { riotid: {last_end, streak, champ_wins, castigo_wins} }.
    -- Así el granter otorga shells por logros hechos en cualquier cuenta del jugador, no solo la main.
    ALTER TABLE shell_progress ADD COLUMN IF NOT EXISTS accounts JSONB DEFAULT '{}';
    -- Columnas nuevas (perfil): 3 campeones más jugados, slot del Flash, confirmación del admin.
    ALTER TABLE users  ADD COLUMN IF NOT EXISTS champ1     TEXT;
    ALTER TABLE users  ADD COLUMN IF NOT EXISTS champ2     TEXT;
    ALTER TABLE users  ADD COLUMN IF NOT EXISTS champ3     TEXT;
    ALTER TABLE users  ADD COLUMN IF NOT EXISTS flash_slot INTEGER;   -- 1 (D) | 2 (F)
    ALTER TABLE users  ADD COLUMN IF NOT EXISTS confirmed  BOOLEAN DEFAULT false;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS extra      TEXT;       -- ej. campeón aleatorio asignado
    ALTER TABLE events ADD COLUMN IF NOT EXISTS audio      TEXT;       -- audio opcional (voz) que suena al recibir la shell
    ALTER TABLE users  ADD COLUMN IF NOT EXISTS team       TEXT;       -- equipo de la U: Exilium | Tide | Zenith (o null)
    CREATE TABLE IF NOT EXISTS team_members (   -- equipo(s) por cuenta; ahora un jugador puede tener varios
      riotid     TEXT,
      team       TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    -- Multi-equipo: la PK pasa de (riotid) a (riotid, team) para permitir varios equipos por cuenta.
    DELETE FROM team_members WHERE team IS NULL OR team='';
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='team_members'::regclass AND contype='p' AND array_length(conkey,1)=1) THEN
        ALTER TABLE team_members DROP CONSTRAINT team_members_pkey;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='team_members'::regclass AND contype='p') THEN
        ALTER TABLE team_members ADD PRIMARY KEY (riotid, team);
      END IF;
    END $$;
    -- Pasa los equipos elegidos por los jugadores (users.team) a team_members (fuente única del display).
    INSERT INTO team_members (riotid, team)
      SELECT riotid, team FROM users WHERE team IS NOT NULL AND team<>''
      ON CONFLICT (riotid, team) DO NOTHING;
    -- Rol en el equipo (puede diferir del de SoloQ) y titular/suplente, por (cuenta, equipo).
    ALTER TABLE team_members ADD COLUMN IF NOT EXISTS role    TEXT;             -- TOP|JUNGLE|MID|ADC|SUPPORT|null
    ALTER TABLE team_members ADD COLUMN IF NOT EXISTS starter BOOLEAN DEFAULT true;  -- true=titular, false=suplente
    -- Vínculos smurf→main para jugadores NO registrados (para que los rosters muestren una sola
    -- fila por jugador con el elo de su cuenta más alta, igual que hace 'smurfs' con los registrados).
    CREATE TABLE IF NOT EXISTS smurf_links (
      smurf_riotid TEXT PRIMARY KEY,
      main_riotid  TEXT NOT NULL,
      created_at   TIMESTAMPTZ DEFAULT now()
    );
    -- Resultados de la fase de grupos del torneo (los pone el admin desde la web).
    -- match_id = "grupo|ronda|local|visita"; winner = nombre del equipo ganador.
    CREATE TABLE IF NOT EXISTS tourney_results (
      match_id   TEXT PRIMARY KEY,
      winner     TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Resultados de las CLASIFICATORIAS INTERNAS (round-robin Bo3 de nuestros 4 equipos, define A/B/C/D).
    -- match_id = par canónico "equipoX__equipoY" (nombres ordenados); winner = equipo ganador de la serie
    -- ('' = serie sin resultado / borrada); loser_maps = mapas que ganó el perdedor (0 o 1) -> score 2-0 / 2-1.
    CREATE TABLE IF NOT EXISTS qualifier_results (
      match_id   TEXT PRIMARY KEY,
      winner     TEXT NOT NULL DEFAULT '',
      loser_maps INT  NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Asignación manual de una partida a un jugador (account sharing): en esta partida, la cuenta
    -- con este puuid la jugaba en realidad el user_id indicado. Lo pone el admin desde el historial.
    CREATE TABLE IF NOT EXISTS game_assignments (
      match_id   TEXT    NOT NULL,
      puuid      TEXT    NOT NULL,
      user_id    INTEGER NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (match_id, puuid)
    );
    -- Votos de la APUESTA (quién llega antes a Challenger, etc.). Un voto por jugador logueado y apuesta.
    CREATE TABLE IF NOT EXISTS bet_votes (
      bet_id     TEXT    NOT NULL,
      user_id    INTEGER NOT NULL,
      choice     TEXT    NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (bet_id, user_id)
    );
    -- Etiqueta manual de un jugador (PRO / Streamer / Competitivo), la pone el admin.
    CREATE TABLE IF NOT EXISTS player_tags (
      riotid     TEXT PRIMARY KEY,
      tag        TEXT NOT NULL,           -- PRO | STREAMER | COMPETITIVO
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Canal del streamer (Twitch / Kick): si no hay stream del admin, el inicio rota entre los que estén en vivo.
    ALTER TABLE player_tags ADD COLUMN IF NOT EXISTS stream_url TEXT;
    ALTER TABLE player_tags ADD COLUMN IF NOT EXISTS stream_url2 TEXT;   -- segundo canal (p. ej. Kick y Twitch)
    -- Jugadores del torneo SoloBoom (aurea.gg/soloboom): cuenta del torneo (#SB6) y sus cuentas de Riot vinculadas,
    -- con sus canales. Si alguien de la org se los cruza, el overlay y Live Games los marcan (y su stream si está en vivo).
    -- Confesiones anónimas (Herramientas). user_id se guarda SOLO para limitar envíos y moderar: nunca se muestra.
    -- LeagueUch Awards: un voto por usuario de la org y categoría (picks = ids de users; 2 en "Dúo inseparable").
    -- cuenta aprobada por un admin para entrar a la org (las nuevas parten en false; las que ya existían quedan en true)
    ALTER TABLE users ADD COLUMN IF NOT EXISTS org_ok BOOLEAN DEFAULT true;
    CREATE TABLE IF NOT EXISTS awards_votes (
      user_id    INTEGER NOT NULL,
      category   TEXT NOT NULL,
      picks      INTEGER[] NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (user_id, category)
    );
    -- Mejor clip: un orden completo por persona (ids de clip, del 1.º al último).
    CREATE TABLE IF NOT EXISTS awards_clips (
      user_id    INTEGER PRIMARY KEY,
      ranking    TEXT[] NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- LeagueUch Wrapped: resumen del año ya calculado, uno por jugador (lo llena tools/wrapped-build.js).
    CREATE TABLE IF NOT EXISTS wrapped (
      name     TEXT PRIMARY KEY,
      user_id  INTEGER,
      data     JSONB NOT NULL,
      built_at TIMESTAMPTZ DEFAULT now()
    );
    -- Música del Wrapped (tools/wrapped-musica.js), en orden.
    CREATE TABLE IF NOT EXISTS wrapped_music (n INTEGER PRIMARY KEY, data BYTEA NOT NULL);
    CREATE TABLE IF NOT EXISTS awards_media (id TEXT PRIMARY KEY, data BYTEA NOT NULL);
    CREATE TABLE IF NOT EXISTS confessions (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER,
      text       TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    -- Tier list de los integrantes de la org: una por usuario ({ S:[key], A:[...], ... }, key = Riot ID en minúsculas).
    CREATE TABLE IF NOT EXISTS tierlists (
      user_id    INTEGER PRIMARY KEY,
      data       JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Tier lists publicadas (galería): con autor o anónimas (user_id se guarda para borrar la propia; si es anónima no se muestra).
    CREATE TABLE IF NOT EXISTS tierlists_pub (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER,
      title      TEXT NOT NULL,
      data       JSONB NOT NULL,
      anonymous  BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS soloboom_players (
      rid_key    TEXT PRIMARY KEY,        -- Riot ID en minúsculas y sin espacios
      riotid     TEXT NOT NULL,
      name       TEXT NOT NULL,           -- nombre público en SoloBoom
      slug       TEXT,                    -- perfil: aurea.gg/profile/<slug>
      kick       TEXT,
      twitch     TEXT,
      server     TEXT,
      sb_account BOOLEAN DEFAULT false,   -- true = la cuenta creada para el torneo (#SB6)
      updated_at TIMESTAMPTZ DEFAULT now()
    );

    -- Transmisiones en vivo (streams) que el admin agrega a mano para verlas embebidas en la web.
    CREATE TABLE IF NOT EXISTS streams (
      id         SERIAL PRIMARY KEY,
      url        TEXT NOT NULL,
      label      TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    -- Resultados de la FASE SUIZA de uLeague, puestos a mano por el admin desde el fixture.
    -- match_id = "r{ronda}:{equipoA}__{equipoB}" con los dos equipos ordenados (par canónico);
    -- winner = código del equipo ganador (debe ser team_a o team_b). Se fusiona en la web encima
    -- de uleague-data.json (que trae los resultados que entran por sync/Discord).
    CREATE TABLE IF NOT EXISTS uleague_results (
      match_id   TEXT PRIMARY KEY,
      round      INT  NOT NULL,
      team_a     TEXT NOT NULL,
      team_b     TEXT NOT NULL,
      winner     TEXT NOT NULL,
      loser_maps INT  NOT NULL DEFAULT 0,   -- mapas que ganó el perdedor (BO3: 0 -> 2-0, 1 -> 2-1)
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE uleague_results ADD COLUMN IF NOT EXISTS loser_maps INT NOT NULL DEFAULT 0;

    -- Estado de las herramientas (p.ej. la sala del organizador de 5v5): un JSON por herramienta.
    CREATE TABLE IF NOT EXISTS tool_state (
      id         TEXT PRIMARY KEY,
      data       JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Subasta: cada jugador vendido (historial para el ranking de "los más caros"). Una fila por jugador
    -- por subasta (sala + momento en que empezó), así reimportar una sala no duplica.
    CREATE TABLE IF NOT EXISTS auction_sales (
      id         SERIAL PRIMARY KEY,
      room       TEXT NOT NULL,
      started_at BIGINT NOT NULL,
      riotid     TEXT NOT NULL,
      nick       TEXT,
      price      INTEGER NOT NULL,
      buyer      TEXT,
      sold_at    TIMESTAMPTZ DEFAULT now(),
      UNIQUE (room, started_at, riotid)
    );

    -- Ranked (cola interna): perfil de cada jugador. lp y mmr van en puntos absolutos de liga
    -- (2400 = Diamante IV con 0 PL, donde parten todos). strikes = votos de resultado equivocados.
    CREATE TABLE IF NOT EXISTS ranked_players (
      user_id    INTEGER PRIMARY KEY,
      role1      TEXT,
      role2      TEXT,
      mmr        REAL    NOT NULL DEFAULT 2400,
      lp         INTEGER NOT NULL DEFAULT 2400,
      wins       INTEGER NOT NULL DEFAULT 0,
      losses     INTEGER NOT NULL DEFAULT 0,
      strikes    INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    -- Memoria de roles asignados por el emparejamiento (para repartirlos de forma justa):
    -- principal / secundario / fuera de rol / "relleno" (si pidió FILL); last_off = la última vez quedó fuera de rol.
    ALTER TABLE ranked_players ADD COLUMN IF NOT EXISTS g_main  INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ranked_players ADD COLUMN IF NOT EXISTS g_sec   INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ranked_players ADD COLUMN IF NOT EXISTS g_off   INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ranked_players ADD COLUMN IF NOT EXISTS g_fill  INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ranked_players ADD COLUMN IF NOT EXISTS last_off BOOLEAN NOT NULL DEFAULT false;
    -- Ranked: cada sala con sus equipos, draft, votos y resultado (JSON).
    -- Historial privado de cada equipo (scrims y partidas de torneo). El overlay manda un RESUMEN de cada personalizada
    -- (bandeja temporal, status 'pending'); el capitán la cataloga ('requested') y recién ahí el overlay de un jugador de
    -- esa partida sube la partida completa + línea de tiempo ('filed').
    CREATE TABLE IF NOT EXISTS team_games (
      id         SERIAL PRIMARY KEY,
      team       TEXT NOT NULL,
      game_id    TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending',
      kind       TEXT,
      tournament TEXT,
      rival      TEXT,
      comment    TEXT,
      side       INTEGER,
      won        BOOLEAN,
      duration   INTEGER,
      game_at    TIMESTAMPTZ,
      summary    JSONB,
      data       JSONB,
      timeline   JSONB,
      reported_by TEXT,
      filed_by   INTEGER,
      filed_at   TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (team, game_id)
    );
    ALTER TABLE team_games ADD COLUMN IF NOT EXISTS game_no SMALLINT;   -- game 1..5 de la serie (scrim o torneo)
    ALTER TABLE team_games ADD COLUMN IF NOT EXISTS roles JSONB;   -- roles fijados a mano por el capitán {pid: ROL}
    -- Preinscripciones al SoloQ Challenge universitario (formulario público; una por correo, se puede reenviar para corregir)
    CREATE TABLE IF NOT EXISTS preinscriptions (
      id          SERIAL PRIMARY KEY,
      email       TEXT UNIQUE NOT NULL,      -- en minúsculas
      name        TEXT NOT NULL,
      discord     TEXT NOT NULL,
      faculty     TEXT NOT NULL,
      career      TEXT NOT NULL,
      interest    TEXT NOT NULL,             -- si | talvez | no
      account_way TEXT NOT NULL,             -- grinding | compra | nose
      fee         INTEGER,                   -- 3000 | 5000 | 10000 (lo que estaría dispuesto a pagar)
      role        TEXT,
      riotid      TEXT,                      -- cuenta actual (opcional)
      peak_rank   TEXT,
      source      TEXT,
      comments    TEXT,
      contact_ok  BOOLEAN DEFAULT false,
      ip          TEXT,
      created_at  TIMESTAMPTZ DEFAULT now(),
      updated_at  TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE preinscriptions ADD COLUMN IF NOT EXISTS org_member BOOLEAN DEFAULT false;
    ALTER TABLE preinscriptions ADD COLUMN IF NOT EXISTS org_user_id INTEGER;   -- qué jugador de la organización es (si org_member)
    ALTER TABLE preinscriptions ADD COLUMN IF NOT EXISTS start_month TEXT;      -- meses que le acomodan para el inicio (varios, separados por coma): enero,febrero,marzo,despues
    ALTER TABLE preinscriptions ADD COLUMN IF NOT EXISTS university TEXT;       -- universidad (la facultad solo se pide si es la Universidad de Chile)
    ALTER TABLE preinscriptions ADD COLUMN IF NOT EXISTS extend_uc TEXT;        -- solo org: ¿extender la invitación a la comunidad UC? si | no | nose | igual
    -- Cuentas de prueba (solo superadmin): se trackean con su propia API key (TRACK_RIOT_KEY), aparte del ranking.
    CREATE TABLE IF NOT EXISTS track_accounts (
      id         SERIAL PRIMARY KEY,
      riotid     TEXT NOT NULL,
      puuid      TEXT UNIQUE NOT NULL,
      user_id    INTEGER,                 -- jugador existente al que pertenece (opcional)
      note       TEXT,
      rank       JSONB,                   -- {solo:{tier,div,lp,w,l}, flex:{...}}
      level      INTEGER,
      icon       INTEGER,
      last_check TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS track_matches (
      match_id   TEXT NOT NULL,
      puuid      TEXT NOT NULL,
      queue      INTEGER,
      counted    BOOLEAN DEFAULT false,   -- grieta con MMR (normales, rankeds, quickplay); el resto queda solo para no volver a pedirla
      game_end   BIGINT,
      dur        INTEGER,
      win        BOOLEAN,
      remake     BOOLEAN DEFAULT false,
      champ      TEXT,
      pos        TEXT,
      k INTEGER, d INTEGER, a INTEGER, cs INTEGER, gold INTEGER, dmg INTEGER, vis INTEGER, lvl INTEGER, kp INTEGER,
      PRIMARY KEY (match_id, puuid)
    );
    CREATE INDEX IF NOT EXISTS track_matches_puuid ON track_matches (puuid, game_end DESC);
    -- MMR estimado: los otros 9 jugadores de cada partida y el promedio de su rango Solo/Dúo (escala absoluta)
    ALTER TABLE track_matches ADD COLUMN IF NOT EXISTS others JSONB;          -- [puuid, ...] de los otros 9
    ALTER TABLE track_matches ADD COLUMN IF NOT EXISTS lobby_avg INTEGER;     -- promedio absoluto de los que tienen rango
    ALTER TABLE track_matches ADD COLUMN IF NOT EXISTS lobby_n INTEGER;       -- cuántos de los 9 tenían rango
    -- Recuperar contraseña por correo: enlace de un solo uso (se guarda solo el hash) que vence en 1 hora
    CREATE TABLE IF NOT EXISTS password_resets (
      token_hash TEXT PRIMARY KEY,
      kind       TEXT NOT NULL,                 -- 'u' = jugador de la org, 'x' = externo
      account_id INTEGER NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at    TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    -- versión de sesión: al cambiar la contraseña sube y las sesiones anteriores dejan de valer
    ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 0;
    ALTER TABLE ext_users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 0;
    -- Cuentas del SoloQ Challenge (página pública /cuentas): una por persona; se sigue su nivel, tag y rankeds.
    -- Fin de SoloQ avisado por el overlay (solo el ID): el runner pide esa partida a Riot al tiro.
    CREATE TABLE IF NOT EXISTS overlay_game_end (
      riotid  TEXT NOT NULL,
      game_id TEXT NOT NULL,
      at      TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (riotid, game_id)
    );
    CREATE TABLE IF NOT EXISTS challenge_accounts (
      id         SERIAL PRIMARY KEY,
      puuid      TEXT UNIQUE NOT NULL,
      game_name  TEXT NOT NULL,
      tag_line   TEXT NOT NULL,                 -- con mayúsculas tal como está en Riot (debe ser exactamente SQUCH)
      level      INTEGER,
      icon       INTEGER,
      ranked     JSONB,                         -- {solo:{w,l,tier,div,lp}, flex:{...}} de esta season
      user_id    INTEGER UNIQUE,                -- jugador de la org (con sesión)
      ext_id     INTEGER UNIQUE,                -- usuario externo (con sesión)
      owner_name TEXT,                          -- nombre que escribió (sin sesión de la org)
      claim      TEXT,                          -- token del navegador de quien la inscribió (para reconocerla y quitarla)
      ip         TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      checked_at TIMESTAMPTZ
    );
    ALTER TABLE challenge_accounts ADD COLUMN IF NOT EXISTS lp_log JSONB;   -- últimos cambios de PL en Solo/Dúo: [{r:'W'|'L', d:+/-PL}]
    CREATE TABLE IF NOT EXISTS track_rank_cache (                            -- rango Solo/Dúo por puuid (se refresca cada 3 días)
      puuid      TEXT PRIMARY KEY,
      abs        INTEGER,                   -- null = sin rango
      checked_at TIMESTAMPTZ DEFAULT now()
    );
    -- Herramientas → Links: enlaces útiles (generales o de un campeón) que agrega la org.
    CREATE TABLE IF NOT EXISTS links (
      id         SERIAL PRIMARY KEY,
      kind       TEXT NOT NULL DEFAULT 'general',   -- general | champ
      champ      TEXT,                              -- id de Data Dragon (p.ej. KSante) si kind='champ'
      title      TEXT NOT NULL,
      url        TEXT NOT NULL,
      note       TEXT,
      user_id    INTEGER,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    -- Overlays vinculados a una cuenta de la web. Solo se guarda el hash del token. tv = token_version del usuario al
    -- vincular: si cambia la contraseña, sus overlays quedan desvinculados.
    CREATE TABLE IF NOT EXISTS overlay_devices (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      tv         INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now(),
      last_seen  TIMESTAMPTZ DEFAULT now()
    );
    -- Ruleta navideña 2026: quién la abrió y quién la giró (lo ve solo el superadmin).
    CREATE TABLE IF NOT EXISTS xmas_spins (
      user_id   INTEGER PRIMARY KEY,
      opened_at TIMESTAMPTZ DEFAULT now(),
      spun_at   TIMESTAMPTZ,
      spins     INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS team_captains (
      team    TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      PRIMARY KEY (team, user_id)
    );
    CREATE TABLE IF NOT EXISTS ranked_matches (
      id         SERIAL PRIMARY KEY,
      status     TEXT NOT NULL,            -- draft | playing | dispute | done | cancelled
      data       JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      ended_at   TIMESTAMPTZ
    );

    -- Vista para TODAS las estadísticas (tops, ficha, récords, duelos, dúos…). Deja fuera:
    --   1) las partidas anuladas (terminadas por conducta disruptiva), y
    --   2) las partidas jugadas de SUPPORT por una cuenta del challenge cuyo rol principal no es
    --      support (suelen ser autofill y distorsionan CS, daño, etc.). A los supports se les cuenta todo.
    -- El historial y Encuentros leen la tabla directa, así que esas partidas se siguen viendo.
    -- security_invoker hace que respete el RLS de la tabla (si no, quedaría legible por la API pública).
    DROP VIEW IF EXISTS mp_stats;
    CREATE VIEW mp_stats WITH (security_invoker = true) AS
      SELECT m.* FROM match_participants m
      LEFT JOIN (
        -- rol principal de cada cuenta del challenge = el más jugado (sin remakes ni anuladas)
        SELECT puuid, mode() WITHIN GROUP (ORDER BY upper(position)) AS role
        FROM match_participants
        WHERE is_tournament = true AND NOT coalesce(voided, false) AND coalesce(duration, 0) >= 300
          AND coalesce(position, '') <> '' AND coalesce(puuid, '') <> ''
        GROUP BY puuid
      ) r ON r.puuid = m.puuid
      WHERE NOT coalesce(m.voided, false)
        AND NOT (coalesce(m.no_lp, false) AND NOT coalesce(m.win, false))   -- derrota mitigada (0 LP): no cuenta como derrota
        AND NOT (m.is_tournament = true AND upper(coalesce(m.position, '')) = 'UTILITY'
                 AND r.role IS NOT NULL AND r.role <> 'UTILITY');

    -- Seguridad: activa Row-Level Security en TODAS las tablas del schema public. Sin políticas,
    -- esto bloquea la API pública (anon) de Supabase (PostgREST). El backend NO se ve afectado
    -- porque se conecta como 'postgres' (bypassrls). Idempotente y cubre tablas futuras.
    DO $$ DECLARE t text; BEGIN
      FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      END LOOP;
    END $$;
  `);
  console.log('✔ Esquema Postgres listo');
}

module.exports = { pool, q, q1, init };
