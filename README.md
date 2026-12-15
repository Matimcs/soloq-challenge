# SoloQ Challenge

**Plataforma de ranking en vivo para una comunidad universitaria chilena de League of Legends.**
Sitio: **[soloquchile.cl](https://soloquchile.cl)** · En producción desde julio de 2026.

Un SoloQ Challenge es una competencia en la que cada participante sube su propia cuenta en la cola clasificatoria individual (SoloQ) y compite por llegar lo más alto posible en un plazo fijo. Este proyecto es la plataforma que lo hace posible. Trackea en tiempo real las cuentas de los participantes, arma el ranking y muestra las partidas en vivo. También guarda el historial y saca estadísticas de toda la comunidad, y agrega herramientas como partidas internas con draft, un overlay de escritorio y minijuegos.

> ⚠️ Proyecto comunitario e independiente. **No es un evento oficial de Riot Games** y no está respaldado ni patrocinado por Riot. League of Legends y todas las propiedades asociadas son marcas registradas de Riot Games, Inc.

---

## Funcionalidades

### Ranking y seguimiento
- **Ranking en vivo** de todas las cuentas de los participantes, mains y smurfs, con LP, winrate, línea de forma según el LP de cada partida, racha y doble LP.
- **Vista "1 cuenta"**: la mejor cuenta de cada jugador. También hay vistas de **Peak** (el LP más alto que alcanzó cada cuenta) y **por equipos**.
- **LP por partida**: Riot no entrega el LP de cada partida, así que se calcula comparando el LP entre ciclos. Cuando caen varias partidas en un mismo ciclo, el LP se reparte entre ellas. También se detectan las derrotas mitigadas (0 LP por un compañero AFK) y las remakes.
- **Live Games**: tablero de las partidas en curso de los participantes, con rangos, campeones, runas y etiquetas (streamers, pros, jugadores de otros torneos). Si un streamer está transmitiendo en ese momento, se muestra en vivo.

### Estadísticas
- **Récords**, **tops** y **menciones** (premios humorísticos), **dúos** y **coincidencias** (partidas entre participantes, como aliados o como rivales).
- **Buscador de rivales**: el historial completo de la comunidad contra cualquier jugador.
- **Integración con torneos externos**: por ejemplo, los jugadores del torneo de streamers SoloBoom, con su historial con y contra la comunidad.
- **Análisis** por jugador y por rol.

### Ranked interno
- Una **cola 5v5** dentro de la comunidad, con su propio ranking (LP y MMR).
- **Draft por turnos**: bans, picks, intercambio de roles y de campeones, votación de lado y sonidos.
- **Emparejamiento** que reparte los roles según la preferencia de cada jugador y arma equipos parejos en MMR.
- **Resultado automático**: el overlay lee la partida terminada y la registra, incluso cuando hubo cambios de campeón después del draft.

### Overlay de escritorio (Electron)
- Una app para Windows que lee el cliente de LoL (LCU y Live Client Data API) **sin usar la API de Riot**.
- Durante la partida muestra una tarjeta con tu posición en el ranking, tu objetivo, tu sesión y los jugadores etiquetados que hay en la partida.
- Incluye el panel de ranking (Alt+X), se actualiza sola en segundo plano y detecta la pantalla completa exclusiva.

### Comunidad
- **Blue Shells**: un sistema de "castigos" que los jugadores se lanzan entre sí, con ruleta y rebote.
- **Herramientas**: organizador de 5v5, subastas de jugadores, SoloQdle, tier list de la comunidad, confesiones anónimas y links útiles.
- **Preinscripción** al torneo, **panel de administración** y cuentas para usuarios externos.

---

## Arquitectura

```
                ┌───────────────────────────── Render ─────────────────────────────┐
 Navegador ───▶ │  backend/server.js  (Express)                                     │
 (HTML/JS)      │   ├─ API REST: auth, ranking, estadísticas, Ranked, admin…        │
                │   ├─ sirve el frontend estático                                   │
 Overlay  ────▶ │   └─ runner embebido ──▶ fetch-data.js (cada ~2 min) ──▶ Riot API │
 (Electron)     └──────────────────────────────┬───────────────────────────────────┘
                                               ▼
                                   PostgreSQL (Supabase)
                    partidas, usuarios, Ranked, cachés del runner, etc.
```

- **Runner (`fetch-data.js`)**: un proceso que el servidor lanza en cada ciclo.
  - Consulta la API de Riot: rangos, partidas en vivo y lista y detalle de partidas.
  - Calcula LP, rachas y encuentros.
  - Escribe `players.json`, que el servidor mantiene en memoria.
  - Respeta los límites de peticiones de Riot y puede repartir el trabajo entre dos API keys.
  - Si un overlay ya informó el rango o el estado de partida de un jugador, el runner usa ese dato y no le pregunta a Riot.
- **Persistencia**: cada partida y cada participante quedan guardados en PostgreSQL. Las cachés del runner se respaldan periódicamente en la base, así que un redeploy no pierde el historial de LP.
- **Frontend**: HTML, CSS y JavaScript sin framework, servido por el mismo backend y detrás de Cloudflare.
- **Overlay**: Electron con `electron-updater`. Las versiones se publican en un repositorio de releases.

Para más detalle, ver [`ARQUITECTURA.md`](ARQUITECTURA.md).

## Stack

| Capa | Tecnología |
|---|---|
| Backend | Node.js, Express, `pg`, JWT, bcrypt |
| Base de datos | PostgreSQL (Supabase) |
| Frontend | HTML, CSS y JavaScript sin framework |
| Escritorio | Electron, electron-builder, electron-updater |
| Datos | Riot Games API, Data Dragon, LCU / Live Client Data API |
| Infraestructura | Render (web y runner), Cloudflare (DNS, CDN, correo), GitHub Releases |

---

## Estructura

```
backend/        servidor Express (server.js), esquema de la base (db.js), tareas auxiliares
fetch-data.js   runner: consulta a Riot y genera el ranking
*.html          páginas del sitio (ranking, estadísticas, herramientas, draft, admin…)
api.js          cliente compartido del frontend (sesión, navegación, avisos)
overlay/        app de escritorio (Electron)
tools/          scripts de mantenimiento
```

## Correr en local

Requisitos: Node.js 20+, una base PostgreSQL y una API key de Riot.

```bash
cd backend
npm install
# crea backend/.env con las variables de abajo
node server.js        # http://localhost:8123
```

Variables de entorno (en `backend/.env`, que **no** se sube al repo):

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | Conexión a PostgreSQL |
| `JWT_SECRET` | Firma de las sesiones |
| `RIOT_API_KEY` | API key de Riot del runner |
| `RIOT_API_KEY_2` | *(opcional)* segunda key para repartir las consultas de rango |
| `NO_RUNNER=1` | No arranca el runner (útil para probar solo la web) |

El overlay:

```bash
cd overlay
npm install
npm start
```

---

## Licencia

[MIT](LICENSE) © 2026 Matías Sanhueza
