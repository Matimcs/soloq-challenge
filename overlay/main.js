/* ============================================================
   main.js — Electron (overlay sin Overwolf)
   Ventanas independientes:
     - win      : tarjeta de identidad/standing (overlay.html)
     - shellWin : popup de Blue Shells (shells.html)
     - bigWin   : panel scoreboard (panel.html, Alt+X)
   Cada una se mueve y se activa/desactiva por separado.
   Se muestra en partidas de SoloQ (queue 420) y en Practice Tool.
   ============================================================ */
const { app, BrowserWindow, screen, ipcMain, globalShortcut, Tray, Menu, nativeImage, shell, safeStorage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { getCreds, lcu } = require('./lcu');
const { liveClient } = require('./liveclient');
const { autoUpdater } = require('electron-updater');

// ---- Una sola instancia ----
// Si ya hay un overlay corriendo, esta segunda instancia se cierra al instante y le
// pide a la primera que muestre el panel (showAll). Evita popups/atajos duplicados.
// Solo para pruebas: SQC_USERDATA abre una copia con su propia carpeta de datos (no choca con la instalada).
if (process.env.SQC_USERDATA) app.setPath('userData', process.env.SQC_USERDATA);
const hasLock = app.requestSingleInstanceLock();
if (!hasLock){ app.quit(); }
else {
  app.on('second-instance', () => { try { showAll(); } catch {} });
}

const ROSTER_FILE = path.join(__dirname, '..', 'players.json');
const NO_DIV = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);
const HIGH = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);
// Config opcional (para el .exe: sin cmd ni variables de entorno). overlay/config.json:
//   { "riotApiKey": "RGAPI-...", "backend": "https://...onrender.com" }
function loadConfig(){ try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; } }
const CONFIG = loadConfig();
const BACKEND = (process.env.SQC_BACKEND || CONFIG.backend || 'https://soloquchile.cl').replace(/\/+$/, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Catálogo Blue Shell -> nombre de archivo de imagen en /assets/shells/<slug>.png
const SHELL_IMG = {
  'Sin tus 3 campeones más jugados': 'sin-3-campeones', 'Una partida con Yuumi': 'yuumi', 'Campeón aleatorio': 'campeon-aleatorio',
  'Sin Flash': 'sin-flash', 'Autofill': 'autofill', 'Sin botas y sin pies veloces': 'sin-botas', 'Hechizos cambiados': 'hechizos-cambiados',
  'Sin pociones ni pinks': 'sin-pociones', 'Sin objetos completos hasta min 15': 'sin-objetos-min15', 'Reverse': 'reverse', 'Clase de campeón aleatoria': 'clase-campeon',
};
// Traduce el "extra" de una shell para mostrarlo. En "Clase de campeón aleatoria" el extra es un
// tag de DDragon en inglés (Tank, Mage…) -> se muestra en español. En el resto (p.ej.
// "Campeón aleatorio") el extra ya es legible (id del campeón).
const CLASS_ES = { Fighter:'Luchador', Tank:'Tanque', Mage:'Mago', Assassin:'Asesino', Marksman:'Tirador', Support:'Soporte' };
function extraLabel(castigo, extra){ if (!extra) return null; return castigo === 'Clase de campeón aleatoria' ? (CLASS_ES[extra] || extra) : extra; }
// URL absoluta file:// de la imagen (robusto en Electron; la relativa fallaba)
function shellImgUrl(name){ const s = SHELL_IMG[name]; return s ? pathToFileURL(path.join(__dirname, 'assets', 'shells', s + '.png')).href : ''; }
// Castigos actuales del jugador = las Blue Shells recibidas pendientes (para el popup).
// Las llena pollShells desde el backend (ya no hay castigos de prueba).
let myShells = [];
function myCastigosForPopup(){
  return (myShells || [])
    .filter(s => s.estado !== 'cumplido')
    .map(s => { const lbl = extraLabel(s.castigo, s.extra); return { name: s.castigo + (lbl ? ' (' + lbl + ')' : ''), from: s.from || null, to: 'tú', img: shellImgUrl(s.castigo) }; });
}

// LP absoluto (para calcular distancia al jugador de arriba)
const TIER_IDX = { IRON:0,BRONZE:1,SILVER:2,GOLD:3,PLATINUM:4,EMERALD:5,DIAMOND:6,MASTER:7,GRANDMASTER:7,CHALLENGER:7 };
const DIV_OFF  = { I:300, II:200, III:100, IV:0, '':0 };
function absLP(p){ if(!p) return 0; if(HIGH.has(p.tier)) return 2800 + (p.lp||0); return (TIER_IDX[p.tier]??0)*400 + (DIV_OFF[p.div]||0) + (p.lp||0); }

// ---- Settings persistentes ----
// En el .exe empaquetado __dirname es de solo lectura → guardar en la carpeta de datos del usuario.
let SETTINGS_FILE;
try { SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json'); } catch { SETTINGS_FILE = path.join(__dirname, 'settings.json'); }
const DEFAULT_SETTINGS = { smallVisible: true, shellVisible: true, opacity: 1, hideOutOfGame: true, alwaysOnTop: true, volume: 0.8, voiceVolume: 0.9, autoLaunch: true, locked: true };
let settings = { ...DEFAULT_SETTINGS };
try { Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); } catch {}
function saveSettings(){ try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings)); } catch {} }

// Log de diagnóstico (en la carpeta de datos del usuario)
let DEBUG_LOG; try { DEBUG_LOG = path.join(app.getPath('userData'), 'overlay-debug.log'); } catch { DEBUG_LOG = path.join(__dirname, 'overlay-debug.log'); }
function dlog(m){ try { fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${m}\n`); } catch {} }

// Recuerda la última cuenta detectada para poder recibir Blue Shells/mensajes AUNQUE LoL esté
// cerrado o en la pantalla de login (antes, sin LoL abierto y logueado, no llegaban).
let DD = null, myRidForShells = settings.lastRid || null;
const OVERLAY_START = Date.now();
let shownShellIds = new Set(Array.isArray(settings.shownShellIds) ? settings.shownShellIds : []);
let shownMsgIds  = new Set(Array.isArray(settings.shownMsgIds)  ? settings.shownMsgIds  : []);

// El roster/standing se baja del backend (players.json), no de un archivo local:
// así el .exe es independiente y usa datos frescos de la nube.
let rosterCache = { players: [] };
let tourneyMap = {};   // ridLower -> { tag, team } de jugadores inscritos en torneos
let playerTags = {};   // ridLower -> 'PRO' | 'STREAMER' | 'COMPETITIVO'
let sbPlayers = {};    // SoloBoom: Riot ID sin espacios -> { n, s, k, t }
const sbK = s => (s || '').toLowerCase().replace(/\s+/g, '');
const sbLive = { gid: null, at: 0, data: {} };   // quién de SoloBoom de esta partida está transmitiendo (se revisa cada 2 min)
// Normaliza un Riot ID para cruzarlo con lo que reporta el juego: minúsculas y SIN espacios
// alrededor del '#' (muchos rids del Excel vienen "Nombre #tag" y en partida son "Nombre#tag").
const normRid = s => (s || '').trim().toLowerCase().replace(/\s*#\s*/g, '#');
const rekey = obj => { const o = {}; for (const k in obj) o[normRid(k)] = obj[k]; return o; };
async function refreshRoster(){
  try { const r = await fetch(`${BACKEND}/players.json`); if (r.ok) rosterCache = await r.json(); } catch {}   // URL estable → cacheable en Cloudflare
  try { const r = await fetch(`${BACKEND}/api/tourney-players`); if (r.ok) tourneyMap = rekey(await r.json()); } catch {}
  try { const r = await fetch(`${BACKEND}/api/player-tags`);    if (r.ok) playerTags = rekey(await r.json()); } catch {}
  try { const r = await fetch(`${BACKEND}/api/soloboom`);       if (r.ok) sbPlayers = await r.json(); } catch {}
}
const TAG_LABEL = { PRO:'PRO', STREAMER:'Streamer', COMPETITIVO:'Competitivo', GOD:'GOD' };
function loadRoster(){ return rosterCache; }

async function loadDDragon(){
  const ver = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
  const base = `https://ddragon.leagueoflegends.com/cdn/${ver}/data/en_US`;
  const [rr, champ, summ] = await Promise.all([
    (await fetch(`${base}/runesReforged.json`)).json(),
    (await fetch(`${base}/champion.json`)).json(),
    (await fetch(`${base}/summoner.json`)).json(),
  ]);
  const runeById = {}, champById = {}, spellByKey = {};
  rr.forEach(s => { runeById[s.id] = { icon: s.icon, name: s.name };
    s.slots.forEach(sl => sl.runes.forEach(r => { runeById[r.id] = { icon: r.icon, name: r.name }; })); });
  for (const k in champ.data){ const c = champ.data[k]; champById[c.key] = { id: c.id, name: c.name }; }
  for (const k in summ.data){ const s = summ.data[k]; spellByKey[s.key] = s.id; }
  return { ver, runeById, champById, spellByKey };
}
// El scoreboard in-game (matchup de los 10 jugadores con sus rangos) se ELIMINÓ a
// propósito: era lo único que usaba la Riot API key DENTRO del exe. Para eso, quien
// quiera, que use una app aparte tipo Porofessor. La web ya tiene Live Games igual.

// ---- Ventanas ----
let win, shellWin, bigWin, bsWin, msgWin, audioWin, updWin;
// Las ventanas no tienen acceso al sistema: solo hablan con el programa por los canales de preload.js.
const WEB_PREFS = { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false, spellcheck: false, autoplayPolicy: 'no-user-gesture-required' };
// Ninguna ventana puede navegar a otra página ni abrir otras, y no se concede ningún permiso (cámara, micrófono, etc.).
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-navigate', e => e.preventDefault());
  wc.on('will-frame-navigate', e => e.preventDefault());
  wc.on('will-attach-webview', e => e.preventDefault());
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
});
function baseWin(w, h, x, y, show = true, focusable = false, opaque = false){
  // opaque=true: ventana NO transparente (fondo sólido). El panel (que embebe la web en un
  // iframe) debe ser opaco: en Windows, una ventana transparente renderiza en NEGRO el
  // contenido remoto de un iframe (bug de compositing de Electron/Chromium).
  return new BrowserWindow({ width: w, height: h, x, y, show,
    frame: false, transparent: !opaque, backgroundColor: opaque ? '#0b0b0b' : undefined,
    resizable: false, alwaysOnTop: true, skipTaskbar: true, focusable, hasShadow: false,
    webPreferences: WEB_PREFS });
}
function defaults(){ const wa = screen.getPrimaryDisplay().workArea; const M = 16;
  return { wa, M, smallX: wa.x + wa.width - 340 - M, smallY: wa.y + M, shellX: wa.x + wa.width - 278 - M, shellY: wa.y + M + 150 }; }
// Posición recordada (settings.pos[key]) si sigue visible en algún monitor; si no, la de por defecto.
function posFor(key, defX, defY){
  const p = settings.pos && settings.pos[key];
  if (p && Number.isFinite(p.x) && Number.isFinite(p.y)){
    const visible = screen.getAllDisplays().some(dsp => {
      const b = dsp.bounds;
      return p.x < b.x + b.width - 40 && p.x + 60 > b.x && p.y < b.y + b.height - 20 && p.y + 30 > b.y;
    });
    if (visible) return { x: Math.round(p.x), y: Math.round(p.y) };
  }
  return { x: defX, y: defY };
}
// No persistir posiciones hasta que se hayan RESTAURADO las guardadas (evita que, al
// arrancar con el PC —cuando los monitores aún no están listos— un 'moved' espurio
// sobrescriba la buena posición con la de por defecto).
let posReady = false;
function savePos(w){
  if (!posReady) return;
  if (!w || !w._posKey || w.isDestroyed()) return;
  const b = w.getBounds();
  // No persistas una posición FUERA DE PANTALLA: pisaría la buena que tenías guardada. Si por el
  // arranque del PC (monitores no listos) la ventana quedó fuera de pantalla, se conserva la anterior.
  const onScreen = screen.getAllDisplays().some(d => { const a = d.workArea;
    return b.x < a.x + a.width - 40 && b.x + b.width > a.x && b.y < a.y + a.height - 20 && b.y + b.height > a.y; });
  if (!onScreen) return;
  settings.pos = settings.pos || {};
  settings.pos[w._posKey] = { x: b.x, y: b.y, w: b.width, h: b.height, v: 2 };   // w/h se usa para la ruleta (bs); v:2 = tamaño del carrusel por rareza
  saveSettings();
}
// Tamaño de la ventana de la ruleta: el que dejaste con el grip, o el de por defecto.
// Los tamaños guardados antes del carrusel por rareza (sin v:2) se ignoran: eran para una ruleta más baja y lo dejaban chico.
const BS_MAX_W = 1100, BS_MAX_H = 520;   // la ruleta nunca puede tapar toda la pantalla
function bsSize(){
  const sp = (settings.pos && settings.pos.bs) || {};
  // tope: un tamaño gigante guardado (p. ej. por el bug del grip que la agrandaba sola) vuelve al de por defecto
  if (sp.v === 2 && Number.isFinite(sp.w) && Number.isFinite(sp.h) && sp.w > 200 && sp.h > 120 && sp.w <= BS_MAX_W && sp.h <= BS_MAX_H) return { W: sp.w, H: sp.h };
  return { W: 620, H: 285 };
}
// Guarda la posición también con el evento nativo 'moved' (además del drag-end por IPC),
// por si se pierde el mouseup al soltar sobre el juego u otra ventana. Debounced para no
// escribir el archivo en cada píxel del arrastre.
function trackMoves(w){ let t; w.on('moved', () => { clearTimeout(t); t = setTimeout(() => savePos(w), 350); }); }
// Deja un punto dentro de algún monitor: si ya es visible lo respeta; si no (monitor
// desconectado) lo mete al área de trabajo primaria en vez de mandarlo a la esquina.
function clampToDisplays(x, y, w = 60, h = 30){
  const vis = screen.getAllDisplays().some(d => { const b = d.workArea;
    return x < b.x + b.width - 40 && x + w > b.x && y < b.y + b.height - 20 && y + h > b.y; });
  if (vis) return { x: Math.round(x), y: Math.round(y) };
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: Math.round(Math.min(Math.max(x, wa.x), wa.x + wa.width - w)),
           y: Math.round(Math.min(Math.max(y, wa.y), wa.y + wa.height - h)) };
}
// Reaplica las posiciones guardadas a cada ventana. Se llama tras el arranque (cuando los
// monitores ya están listos) y cuando cambia la configuración de pantallas.
function restorePositions(){
  for (const [w, key] of [[win, 'small'], [shellWin, 'shell'], [bigWin, 'big']]){
    if (!w || w.isDestroyed()) continue;
    const p = settings.pos && settings.pos[key];
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)){
      const pt = clampToDisplays(p.x, p.y);
      const b = w.getBounds();
      if (b.x !== pt.x || b.y !== pt.y) w.setPosition(pt.x, pt.y);
    }
  }
}
function createWindows(){
  const d = defaults();
  const sp = posFor('small', d.smallX, d.smallY);
  win = baseWin(340, 130, sp.x, sp.y); win._posKey = 'small'; win.setAlwaysOnTop(true, 'screen-saver'); win.loadFile(path.join(__dirname, 'overlay.html'));
  const shp = posFor('shell', d.shellX, d.shellY);
  shellWin = baseWin(278, 150, shp.x, shp.y); shellWin._posKey = 'shell'; shellWin.setAlwaysOnTop(true, 'screen-saver'); shellWin.loadFile(path.join(__dirname, 'shells.html'));
  // Aplica el zoom (tamaño) guardado de la tarjeta/popup al cargar.
  const applySavedZoom = (w, baseW) => w.webContents.on('did-finish-load', () => {
    const k = settings.scale && w._posKey && settings.scale[w._posKey];
    if (k && k !== 1){ try { w.webContents.setZoomFactor(k); } catch {} const b = w.getBounds(); w.setBounds({ x:b.x, y:b.y, width: Math.round(baseW * k), height: b.height }); }
  });
  applySavedZoom(win, 340); applySavedZoom(shellWin, 278);
  [win, shellWin].forEach(trackMoves);   // recuerda dónde los dejaste
  // El panel, la ruleta, los mensajes, el audio y el aviso de actualización ya NO se crean al arrancar:
  // cada ventana es un proceso de Chromium (~60-180 MB). Se crean al necesitarlas y se cierran solas
  // tras un rato ocultas (ver lazyWin/retireWin) → mucho menos RAM con el LoL cerrado.
}
// ---- Ventanas que se crean al necesitarlas ----
const LAZY = {};   // key -> { ready: Promise<BrowserWindow>, t: timer de cierre }
function lazyWin(key, make, onClosed){
  const c = LAZY[key];
  if (c && c.win && !c.win.isDestroyed()){ clearTimeout(c.t); return c.ready; }
  const w = make();
  if (settings.opacity != null && key !== 'audio') { try { w.setOpacity(settings.opacity); } catch {} }
  const ready = new Promise(res => w.webContents.once('did-finish-load', () => res(w)));
  LAZY[key] = { win: w, ready, t: null };
  w.on('closed', () => { if (LAZY[key] && LAZY[key].win === w) delete LAZY[key]; onClosed(); });
  return ready;
}
// Cierra la ventana si sigue oculta después de `ms` (se vuelve a crear la próxima vez que haga falta).
function retireWin(key, ms){
  const c = LAZY[key]; if (!c) return; clearTimeout(c.t);
  c.t = setTimeout(() => { const w = c.win; if (w && !w.isDestroyed() && !w.isVisible()) w.destroy(); }, ms);
}
function ensureBig(){
  return lazyWin('big', () => {
  const d = defaults(), BW = 560, BH = 720;
  // El panel (Alt+X) muestra SOLO el ranking (ya no embebe la web). Es enfocable para poder hacer scroll y usar la configuración.
  const bp = posFor('big', Math.round(d.wa.x + (d.wa.width - BW) / 2), Math.round(d.wa.y + (d.wa.height - BH) / 2));
  bigWin = baseWin(BW, BH, bp.x, bp.y, false, true, true); bigWin._posKey = 'big';   // opaco (iframe web)
  bigWin.setAlwaysOnTop(true, 'screen-saver'); bigWin.loadFile(path.join(__dirname, 'panel.html'));
  // Con el panel enfocado, el atajo GLOBAL Alt+X no llega (Windows toma el Alt para la ventana),
  // así que el 2º Alt+X "no cerraba". before-input-event captura la tecla aunque el foco esté
  // dentro del iframe web: Alt+X o Escape ocultan el panel.
  bigWin.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && (input.key === 'Escape' || (input.alt && (input.key === 'x' || input.key === 'X')))){
      event.preventDefault(); hideAll();
    }
  });
  trackMoves(bigWin);
  return bigWin; }, () => { bigWin = null; });
}
function ensureBs(){
  return lazyWin('bs', () => {
  const d = defaults();
  // Ventana de evento Blue Shell (ruleta fuera de partida / notificación en partida)
  bsWin = baseWin(720, 440, Math.round(d.wa.x + (d.wa.width - 720) / 2), Math.round(d.wa.y + (d.wa.height - 440) / 2), false);
  bsWin._posKey = 'bs'; bsWin.setResizable(true);   // ruleta movible + redimensionable (mín. lo limita el grip)
  bsWin.setAlwaysOnTop(true, 'screen-saver'); bsWin.loadFile(path.join(__dirname, 'bs-event.html'));
  return bsWin; }, () => { bsWin = null; });
}
function ensureMsg(){
  return lazyWin('msg', () => {
  const d = defaults();
  // Notificación de mensaje del admin (abajo-centro): texto y/o voz.
  const MW = 460, MH = 104;
  msgWin = baseWin(MW, MH, Math.round(d.wa.x + (d.wa.width - MW) / 2), d.wa.y + d.wa.height - MH - 46, false);
  msgWin.setAlwaysOnTop(true, 'screen-saver'); msgWin.loadFile(path.join(__dirname, 'message.html'));
  return msgWin; }, () => { msgWin = null; });
}
function ensureAudio(){
  return lazyWin('audio', () => {
  // Ventana OCULTA que solo reproduce audio (voz adjunta a Blue Shells) — sin UI.
  audioWin = new BrowserWindow({ show:false, width:200, height:120, frame:false, skipTaskbar:true, focusable:false,
    webPreferences: WEB_PREFS });
  audioWin.loadFile(path.join(__dirname, 'audio.html'));
  return audioWin; }, () => { audioWin = null; });
}
function ensureUpd(){
  return lazyWin('upd', () => {
  const d = defaults();
  // Ventana VISIBLE de actualización (abajo-derecha): muestra el progreso del auto-update.
  const UW = 320, UH = 100;
  updWin = baseWin(UW, UH, d.wa.x + d.wa.width - UW - 16, d.wa.y + d.wa.height - UH - 46, false);
  updWin.setAlwaysOnTop(true, 'screen-saver'); updWin.loadFile(path.join(__dirname, 'update.html'));
  return updWin; }, () => { updWin = null; });
}
// Muestra/actualiza la ventana de actualización. text = línea de estado; pct = % (o null = sin barra);
// clickable=true hace la tarjeta clicable (fallback de instalación manual).
function showUpd(text, pct, clickable){
  if (busyInGame && !updManual && !clickable) return;   // no molestar con avisos de update en selección de campeones ni en partida (cualquier cola)
  ensureUpd().then(w => { if (w.isDestroyed()) return; if (!w.isVisible()) w.showInactive(); w.webContents.send('upd', { text, pct, clickable: !!clickable }); }).catch(() => {});
}
function hideUpd(){ if (updWin && !updWin.isDestroyed()) updWin.hide(); retireWin('upd', 30000); }
// Chequeo de actualización. manual=true (desde la bandeja) muestra también "ya estás al día"
// o el error; el automático solo aparece si hay algo que descargar.
let updManual = false;
// Descarga a medio terminar bloqueada (el antivirus revisa el .exe recién bajado y Windows no deja renombrarlo:
// "EPERM: operation not permitted, rename …\pending\…"). Se borra la carpeta pending y se reintenta solo.
const UPD_PENDING = path.join(process.env.LOCALAPPDATA || '', 'sqc-overlay-updater', 'pending');
let updLockErr = false, updLockRetries = 0;
function clearPendingUpdate(){ try { fs.rmSync(UPD_PENDING, { recursive: true, force: true }); dlog('updater: carpeta pending borrada'); } catch (e) { dlog('updater: no se pudo borrar pending: ' + (e && e.message)); } }
function checkUpdates(manual){ if (!app.isPackaged) return; if (!manual && busyInGame) return; updManual = !!manual;
  if (updLockErr){ updLockErr = false; clearPendingUpdate(); }
  try { autoUpdater.checkForUpdates().catch(() => {}); } catch {} }
// Instala la actualización SIN abrir el instalador (modo silencioso) y relanza la app sola.
// No interrumpe si estás en partida: espera a que termines (lo reintenta el interval).
let updateReady = false, pendingVer = null;
// Fallback: si la instalación silenciosa NO se aplica (la app sigue viva a los ~12 s, o al reiniciar
// seguimos en la versión vieja), se ofrece instalación MANUAL clicable en vez de reintentar en loop.
let offeredVer = null;   // el aviso de instalación manual sale UNA vez por sesión (antes se repetía cada 15 min)
function offerManualInstall(v){
  if (v && offeredVer === v) return; offeredVer = v;
  dlog('ofrece instalación manual de ' + v + ' (la silenciosa no se aplicó)');
  updManual = true;
  showUpd('Actualización ' + (v ? 'v' + v : '') + ' lista — haz clic aquí para instalarla', null, true);
}
function tryInstall(){
  if (!updateReady || busyInGame) return;   // en selección o en partida (cualquier cola): se instala al terminar (o al cerrar la app)
  updateReady = false;
  // Recuerda qué versión intentamos auto-instalar; si al reiniciar seguimos en la vieja, no reintentamos
  // en loop (lo detecta update-downloaded) sino que ofrecemos instalación manual.
  try { settings.updTriedVer = pendingVer; saveSettings(); } catch {}
  showUpd('Actualizando…', 100);
  try { autoUpdater.quitAndInstall(true, true); }   // (isSilent, isForceRunAfter): sin ventana de instalador + relanza
  catch (e){ dlog('quitAndInstall: ' + (e && e.message)); offerManualInstall(pendingVer); }
  // Si en ~12 s la app sigue viva, la instalación silenciosa no se aplicó en esta máquina: fallback manual.
  setTimeout(() => offerManualInstall(pendingVer), 12000);
}
// Instalación MANUAL (desde el clic en la tarjeta): abre el instalador visible para que el usuario lo complete.
ipcMain.on('upd-install', () => { try { autoUpdater.quitAndInstall(false, true); } catch (e){ dlog('manual install: ' + (e && e.message)); } });
function playVoice(dataUrl){
  ensureAudio().then(w => { if (!w.isDestroyed()) w.webContents.send('play-audio', { audio: dataUrl, volume: settings.voiceVolume != null ? settings.voiceVolume : 0.9 }); }).catch(() => {});
  retireWin('audio', 3 * 60000);   // se cierra 3 min después (de sobra para terminar de sonar)
}

// Ícono en la bandeja (íconos ocultos) con menú para cerrar el overlay.
let tray;
function createTray(){
  try {
    const raw = nativeImage.createFromPath(path.join(__dirname, 'assets', 'logo.png'));
    tray = new Tray(raw.isEmpty() ? nativeImage.createEmpty() : raw.resize({ width: 18, height: 18 }));
    tray.setToolTip('SoloQ Overlay');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'SoloQ Challenge — Overlay', enabled: false },
      { type: 'separator' },
      { label: 'Mostrar todo (Alt+X)', click: () => showAll() },
      { label: 'Ocultar overlay (Alt+X)', click: () => hideAll() },
      { label: 'Posicionar overlays…', click: () => enterPositioning() },
      { label: 'Probar Blue Shell (Alt+B)', click: () => showBlueShellEvent({ castigo: 'Autofill', from: 'Prueba' }) },
      { type: 'separator' },
      { label: 'Buscar actualizaciones', click: () => checkUpdates(true) },
      { label: 'Instalar actualización y reiniciar', click: () => { try { autoUpdater.quitAndInstall(true, true); } catch {} } },
      { type: 'separator' },
      { label: 'Salir', click: () => app.quit() },
    ]));
    // Doble-click en la bandeja = mostrar TODO (standing + Blue Shells + panel), aunque estés fuera de partida.
    tray.on('double-click', () => showAll());
  } catch (e) { console.error('tray:', e.message); }
}

// ---- Drag / resize (dirigido a la ventana que envía) ----
ipcMain.on('drag-start', (e, { mx, my }) => { const w = BrowserWindow.fromWebContents(e.sender); if (!w) return; const b = w.getBounds(); w._d = { dx: mx - b.x, dy: my - b.y, w: b.width, h: b.height }; });
ipcMain.on('drag-move',  (e, { mx, my }) => { const w = BrowserWindow.fromWebContents(e.sender); if (w && w._d) w.setBounds({ x: Math.round(mx - w._d.dx), y: Math.round(my - w._d.dy), width: w._d.w, height: w._d.h }); });   // tamaño fijo: con escala de Windows 125/150%, setPosition agrandaba la ventana en cada movimiento
ipcMain.on('drag-end',   (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w){ w._d = null; savePos(w); } });
ipcMain.on('resize',     (e, h) => { const w = BrowserWindow.fromWebContents(e.sender); if (!w) return;
  w._cssH = h;   // alto natural del contenido (sin zoom); la ventana se ajusta multiplicando por el zoom
  const k = (settings.scale && w._posKey && settings.scale[w._posKey]) || 1;
  const b = w.getBounds(); w.setBounds({ x: b.x, y: b.y, width: b.width, height: Math.max(40, Math.min(1400, Math.round(h * k))) }); });
// Redimensionado de la ruleta (grip esquina): fija ancho/alto manteniendo la posición.
ipcMain.on('bs-resize',     (e, { w, h }) => { const win = BrowserWindow.fromWebContents(e.sender); if (!win) return; const b = win.getBounds();
  win.setBounds({ x: b.x, y: b.y, width: Math.min(BS_MAX_W, Math.max(300, Math.round(w))), height: Math.min(BS_MAX_H, Math.max(130, Math.round(h))) }); });
ipcMain.on('bs-resize-end', (e) => { const win = BrowserWindow.fromWebContents(e.sender); if (win) savePos(win); });   // guarda tamaño elegido
// ---- Modo posicionar ----
ipcMain.on('enter-positioning', () => enterPositioning());
ipcMain.on('pos-done', () => exitPositioning());
ipcMain.on('pos-reset', () => resetLayout());
function resetLayout(){
  settings.pos = {}; settings.scale = {};
  const d = defaults();
  if (win)      { win.setBounds({ x:d.smallX, y:d.smallY, width:340, height:130 }); try{ win.webContents.setZoomFactor(1); }catch{} }
  if (shellWin) { shellWin.setBounds({ x:d.shellX, y:d.shellY, width:278, height:150 }); try{ shellWin.webContents.setZoomFactor(1); }catch{} }
  if (bsWin && !bsWin.isDestroyed()) { bsWin.setBounds({ x:Math.round(d.wa.x + (d.wa.width - 540)/2), y:d.wa.y + 130, width:540, height:156 }); }
  saveSettings();
}
// Restablecer valores por defecto: opciones + posiciones/tamaños. NO toca el estado interno (cuenta, avisos vistos, partidas reportadas).
ipcMain.handle('reset-defaults', () => {
  Object.assign(settings, DEFAULT_SETTINGS);
  resetLayout();
  applyOpacity(); applyAlwaysOnTop(); applyAutoLaunch(); applyLock(); applyVis();
  return true;
});
// Redimensionar la tarjeta/popup por su grip: ajusta el zoom del contenido (la altura se
// re-mide sola por el ResizeObserver de cada overlay). Se persiste por ventana.
ipcMain.on('zoom-delta', (e, dz) => {
  const w = BrowserWindow.fromWebContents(e.sender); if (!w || !w._posKey) return;
  const cur = (settings.scale && settings.scale[w._posKey]) || 1;
  const k = Math.max(0.6, Math.min(1.8, cur + dz));
  settings.scale = settings.scale || {}; settings.scale[w._posKey] = k; saveSettings();
  try { w.webContents.setZoomFactor(k); } catch {}
  const baseW = w._posKey === 'small' ? 340 : (w._posKey === 'shell' ? 278 : 540);
  const b = w.getBounds();
  w.setBounds({ x: b.x, y: b.y, width: Math.round(baseW * k), height: Math.round((w._cssH || 130) * k) });
});

// ---- Aplicar settings ----
function applyOpacity(){ [win, shellWin, bigWin, bsWin, msgWin].forEach(w => { if (w && !w.isDestroyed()) w.setOpacity(settings.opacity); }); }
function applyAlwaysOnTop(){ [win, shellWin, bigWin, bsWin, msgWin].forEach(w => { if (w && !w.isDestroyed()) w.setAlwaysOnTop(settings.alwaysOnTop, 'screen-saver'); }); }
// Candado: cuando está bloqueado, la tarjeta de standing y el popup de Blue Shells son
// "click-through" (el mouse los atraviesa hacia el juego), así no los mueves sin querer al
// jugar. Al desbloquear (ajustes) vuelven a ser arrastrables para reposicionarlos.
// OJO: sin { forward:true }. Ese "forward" reenvía TODOS los eventos de mouse y hace que el
// cursor se trabe/freezee cada pocos segundos en Windows (bug conocido de Electron). No hace
// falta: las tarjetas son solo informativas (no necesitan hover). Bloqueado = click-through puro.
function applyLock(){ if (positioning) return; [win, shellWin].forEach(w => { if (w && !w.isDestroyed()) w.setIgnoreMouseEvents(!!settings.locked); }); }
let smallShown = true, shellShown = true, lastInGame = false;
// busyInGame: en selección de campeones o en partida de CUALQUIER cola (normales, swiftplay, ARAM, rankeds, personalizadas…).
// lastInGame: en partida de SoloQ, Swiftplay o práctica (decide si se muestran las tarjetas); busyInGame protege las actualizaciones.
let busyInGame = false;
// ---- Modo de ventana del juego ----
// En Pantalla completa (WindowMode 0) Windows no dibuja el overlay encima del juego, y si aparece una ventana nueva
// (Blue Shell, mensaje) el juego pierde la pantalla y se minimiza. Por eso: se avisa que use "Sin bordes", y en
// partida las Blue Shells y mensajes se guardan y se muestran al terminar.
let gameFullscreen = false, fsCheckedAt = 0, inGameNow = false, polledOnce = false;
// Además de la opción guardada del cliente, se le pregunta a WINDOWS si hay un juego en pantalla completa
// exclusiva (SHQueryUserNotificationState = 3). Cubre el Alt+Enter dentro del juego, que el cliente no ve.
// En "Sin bordes" Windows responde 2, así que no se confunde. Solo se consulta en partida (cada 15 s).
let d3dFull = false, d3dBusy = false, d3dAt = 0, fsKnownForGame = false;
const FS_PS = "Add-Type -Namespace W -Name Q -MemberDefinition '[DllImport(\"shell32.dll\")] public static extern int SHQueryUserNotificationState(out int s);'; $s=0; [void][W.Q]::SHQueryUserNotificationState([ref]$s); $s";
function checkD3DFullscreen(){
  if (d3dBusy || Date.now() - d3dAt < 15000) return; d3dBusy = true; d3dAt = Date.now();
  require('child_process').execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', FS_PS], { windowsHide: true, timeout: 8000 }, (err, out) => {
    d3dBusy = false; if (!inGameNow) return;
    const f = parseInt(String(out || '').trim(), 10) === 3;
    if (f !== d3dFull) dlog('pantalla completa exclusiva según Windows: ' + f);
    d3dFull = f; fsKnownForGame = true; applyVis(); afterGameFullscreen();
  });
}
const isFullscreen = () => gameFullscreen || d3dFull;
const deferredFs = [];   // lo que llegó en partida con pantalla completa (se muestra al terminar)
async function checkWindowMode(creds){
  if (Date.now() - fsCheckedAt < 30000) return; fsCheckedAt = Date.now();
  try {
    const s = await lcu(creds, '/lol-game-settings/v1/game-settings');
    const m = process.env.SQC_FORCE_FS ? 0 : s && s.General && s.General.WindowMode;   // 0 = pantalla completa, 1 = en ventana, 2 = sin bordes (SQC_FORCE_FS: solo pruebas)
    if (Number.isFinite(m)){ const fs = m === 0; if (fs !== gameFullscreen) dlog('modo de ventana del juego: ' + m); gameFullscreen = fs; }
  } catch {}
}
function holdForFullscreen(fn, what){
  if (!(inGameNow && (isFullscreen() || !fsKnownForGame))) return false;   // en partida, también mientras no se sabe el modo
  if (what === 'Aviso') return false;   // el aviso lo pidió el jugador con el atajo: se muestra igual
  deferredFs.push(fn); dlog(what + (fsKnownForGame ? ': en partida con pantalla completa → se muestra al terminar' : ': esperando confirmar el modo de pantalla')); return true;
}
function afterGameFullscreen(){
  const canShow = !inGameNow || (fsKnownForGame && !isFullscreen());
  if (canShow && deferredFs.length) deferredFs.splice(0).forEach((fn, i) => setTimeout(fn, 1500 + i * 12000));
  // Aviso automático SOLO la primera vez que se detecta (fuera de partida). Después, solo con el atajo del panel.
  if (gameFullscreen && !inGameNow && !settings.fsWarned){ settings.fsWarned = true; saveSettings(); warnFullscreen(); }
}
function warnFullscreen(){
  showAdminMessage({ who: 'Aviso del overlay', icon: '⚠️', h: 132, ms: 16000, kind: 'Aviso',
    text: 'Tienes LoL en Pantalla completa: el overlay no se ve en partida (las Blue Shells te llegan al terminar). Para verlo, cámbialo a "Sin bordes" (Opciones → Video → Modo de ventana).' });
}
// Override manual: al hacer doble-click en la bandeja (o Alt+X) se muestra TODO aunque
// estés fuera de partida; al cerrar (Alt+X / botón ✕) se apaga y vuelve a mandar la config.
let forceShowAll = false;
function applyVis(){
  if (positioning) return;   // en modo posicionar los overlays quedan visibles y desbloqueados; no los toques
  // Regla fija: la tarjeta de standing y el popup de Blue Shells SOLO se ven en partida,
  // salvo que se pida mostrar todo a mano (doble-click en bandeja / Alt+X).
  // En Pantalla completa no se abren solas: ahí no se dibujan encima del juego y abrir una ventana puede minimizarlo.
  // En partida, las tarjetas esperan a que Windows confirme que NO es pantalla completa exclusiva (~1 s).
  const okGame = lastInGame && fsKnownForGame && !isFullscreen();
  const okSmall = forceShowAll || (settings.smallVisible && okGame);
  const okShell = forceShowAll || (settings.shellVisible && okGame);
  if (win && okSmall !== smallShown){ smallShown = okSmall; okSmall ? showCard(win, 'small') : win.hide(); }
  if (shellWin && okShell !== shellShown){ shellShown = okShell; okShell ? showCard(shellWin, 'shell') : shellWin.hide(); }
  // Vigía en partida: si la tarjeta debería verse pero Windows la ocultó, quedó fuera de pantalla (monitores que aún no
  // estaban listos al prender el PC) o debajo del juego, se vuelve a mostrar igual que con el doble-click en la bandeja.
  if (okGame && !forceShowAll){
    if (okSmall && win && !win.isDestroyed() && (!win.isVisible() || offScreen(win))) showCard(win, 'small');
    if (okShell && shellWin && !shellWin.isDestroyed() && (!shellWin.isVisible() || offScreen(shellWin))) showCard(shellWin, 'shell');
    // cada 20 s se re-afirma "encima de todo" (el juego al tomar el foco puede quedar por sobre la tarjeta)
    if (Date.now() - topAt > 20000){ topAt = Date.now();
      [okSmall && win, okShell && shellWin].forEach(w => { if (w && !w.isDestroyed() && w.isVisible()){ w.setAlwaysOnTop(true, 'screen-saver'); w.moveTop(); } }); }
  }
}
let topAt = 0;
function offScreen(w){ const b = w.getBounds();
  return !screen.getAllDisplays().some(d => { const r = d.bounds; return b.x < r.x + r.width - 40 && b.x + 60 > r.x && b.y < r.y + r.height - 20 && b.y + 30 > r.y; }); }
// Muestra una tarjeta en partida de forma robusta: posición visible, encima de todo y al frente (sin quitarle el foco al juego).
function showCard(w, key){
  if (!w || w.isDestroyed()) return;
  if (offScreen(w)){ const d = defaults(), p = key === 'small' ? posFor('small', d.smallX, d.smallY) : posFor('shell', d.shellX, d.shellY);
    const b = w.getBounds(); w.setBounds({ x: p.x, y: p.y, width: b.width, height: b.height }); }
  w.setAlwaysOnTop(true, 'screen-saver'); w.showInactive(); w.moveTop();
}
// Mostrar todo (tarjeta de standing + popup de Blue Shells + panel de la web).
// Es a prueba de fallos: si el modo posicionar quedó pegado lo cierra, y reubica los overlays a una
// posición ON-SCREEN antes de mostrarlos (al prender el PC los monitores pueden no estar listos y
// quedar fuera de pantalla) — así Alt+X SIEMPRE los trae de vuelta, no solo el panel.
function showAll(){
  if (positioning) exitPositioning();   // rompe cualquier modo posicionar atascado
  forceShowAll = true;
  const d = defaults();
  const forceShow = (w, key, defX, defY) => {
    if (!w || w.isDestroyed()) return;
    const p = posFor(key, defX, defY); w.setPosition(p.x, p.y);
    w.setAlwaysOnTop(true, 'screen-saver'); w.showInactive(); w.moveTop();
  };
  forceShow(win, 'small', d.smallX, d.smallY);   smallShown = true;
  forceShow(shellWin, 'shell', d.shellX, d.shellY); shellShown = true;
  applyVis();
  ensureBig().then(w => { if (w.isDestroyed() || !forceShowAll) return; w.setAlwaysOnTop(true, 'screen-saver'); w.show(); w.moveTop(); w.focus(); w.webContents.send('panel-shown'); }).catch(() => {});
}
// Cerrar todo el overlay (respeta de nuevo la config: fuera de partida vuelve a ocultarse).
function hideAll(){
  forceShowAll = false;
  if (bigWin && !bigWin.isDestroyed()) bigWin.hide();
  retireWin('big', 2 * 60000);   // el panel (que carga la web entera) se cierra si no lo vuelves a abrir en 2 min
  applyVis();
}
function toggleAll(){
  if (forceShowAll || (bigWin && !bigWin.isDestroyed() && bigWin.isVisible())) return hideAll();
  showAll();
  if (isFullscreen()) warnFullscreen();   // al abrir el panel con el atajo, recuerda que en Pantalla completa no se ve
}

// ---- Modo POSICIONAR overlays: muestra la tarjeta, el popup de shells y el carrusel con un
// ejemplo, desbloqueados, para moverlos y redimensionarlos. Una barra flotante cierra/repone.
// El panel (Alt+X) NO entra: nunca aparece en partida.
let positioning = false, posWin = null;
function safeVersion(){ try { return app.getVersion(); } catch { return '0'; } }
function posWins(){ return [win, shellWin, bsWin].filter(w => w && !w.isDestroyed()); }
// Prepara una ventana para posicionar: la muestra, DESBLOQUEA el mouse (no click-through),
// la hace enfocable y la sube al frente. El orden importa: primero mostrar, luego
// setIgnoreMouseEvents(false) — si se hace estando oculta, showInactive puede re-ignorar.
function makeDraggable(w){
  if (!w || w.isDestroyed()) return;
  w.showInactive();
  w.setIgnoreMouseEvents(false);
  try { w.setFocusable(true); } catch {}
  w.setAlwaysOnTop(true, 'screen-saver');
  w.moveTop();
}
function enterPositioning(){
  if (positioning) return; positioning = true; forceShowAll = false;
  if (bigWin && !bigWin.isDestroyed()) bigWin.hide();   // el panel de la web NO entra al modo posicionar
  const d = defaults();
  // Reafirma una posición ON-SCREEN (por si la guardada quedó fuera de pantalla tras cambiar de
  // monitor) para garantizar que la tarjeta y el popup se VEAN al entrar al modo posicionar.
  if (win){
    const p = posFor('small', d.smallX, d.smallY); win.setPosition(p.x, p.y);
    win.webContents.send('position', true); smallShown = true; makeDraggable(win);
  }
  if (shellWin){
    const p = posFor('shell', d.shellX, d.shellY); shellWin.setPosition(p.x, p.y);
    shellWin.webContents.send('position', true); shellShown = true; makeDraggable(shellWin);
  }
  ensureBs().then(bw => { if (!positioning || bw.isDestroyed()) return;
    const d = defaults(), { W, H } = bsSize();
    const p = posFor('bs', Math.round(d.wa.x + (d.wa.width - W) / 2), d.wa.y + 130);
    bw.setBounds({ x: p.x, y: p.y, width: W, height: H });
    bw.webContents.send('bs-sample'); makeDraggable(bw);
  }).catch(() => {});
  if (posWin && !posWin.isDestroyed()) posWin.close();
  posWin = baseWin(440, 72, Math.round(d.wa.x + (d.wa.width - 440) / 2), d.wa.y + 16, true, true, false);
  posWin.setAlwaysOnTop(true, 'screen-saver'); posWin.loadFile(path.join(__dirname, 'position-bar.html'));
  posWin.once('ready-to-show', () => posWin.moveTop());
}
function exitPositioning(){
  if (!positioning) return; positioning = false;
  posWins().forEach(w => savePos(w));
  [win, shellWin, bsWin].forEach(w => { if (w && !w.isDestroyed()) { try { w.setFocusable(false); } catch {} } });
  if (win) win.webContents.send('position', false);
  if (shellWin) shellWin.webContents.send('position', false);
  if (bsWin && !bsWin.isDestroyed()){ bsWin.webContents.send('bs-hide'); bsWin.hide(); retireWin('bs', 60000); }
  if (posWin && !posWin.isDestroyed()) posWin.close();
  posWin = null;
  settings.onboarded = true; saveSettings();   // ya acomodó: no volver a auto-abrir el modo posicionar
  applyLock(); applyVis();
}
function applyAutoLaunch(){
  try {
    const opts = { openAtLogin: settings.autoLaunch !== false, args: [] };
    // En el .exe portable, process.execPath es una ruta temporal; usar el exe real.
    if (process.env.PORTABLE_EXECUTABLE_FILE) opts.path = process.env.PORTABLE_EXECUTABLE_FILE;
    app.setLoginItemSettings(opts);
  } catch (e) { dlog('autoLaunch: ' + e.message); }
}
// Solo las opciones del panel, y con el tipo correcto.
const UI_SETTINGS = { smallVisible: 'boolean', shellVisible: 'boolean', autoLaunch: 'boolean', alwaysOnTop: 'boolean', locked: 'boolean', opacity: 'number', volume: 'number', voiceVolume: 'number' };
ipcMain.on('setting', (_e, { key, value } = {}) => {
  if (!Object.prototype.hasOwnProperty.call(UI_SETTINGS, key) || typeof value !== UI_SETTINGS[key]) return;
  if (typeof value === 'number') value = Math.max(key === 'opacity' ? 0.3 : 0, Math.min(1, value || 0));
  settings[key] = value; saveSettings();
  if (key === 'opacity') applyOpacity();
  else if (key === 'locked') applyLock();
  else if (key === 'alwaysOnTop') applyAlwaysOnTop();
  else if (key === 'autoLaunch') applyAutoLaunch();
  else if (key === 'volume') { /* se aplica en el próximo evento de Blue Shell */ }
  else applyVis();
});
ipcMain.on('reset-pos', () => {
  const d = defaults();
  settings.pos = {};   // olvida las posiciones recordadas
  if (win){ win.setPosition(d.smallX, d.smallY); if (!smallShown){ settings.smallVisible = true; } }
  if (shellWin){ shellWin.setPosition(d.shellX, d.shellY); if (!shellShown){ settings.shellVisible = true; } }
  if (bigWin && !bigWin.isDestroyed()){ const BW=1200, BH=780; bigWin.setPosition(Math.round(d.wa.x + (d.wa.width - BW) / 2), Math.round(d.wa.y + (d.wa.height - BH) / 2)); }
  saveSettings(); applyVis();
});
ipcMain.handle('get-settings', () => Object.fromEntries(Object.keys(UI_SETTINGS).map(k => [k, settings[k]])));
ipcMain.handle('get-version', () => { try { return app.getVersion(); } catch { return '?'; } });
// Ranking para el panel (Alt+X): el mismo players.json que usa la web, ya ordenado. me = tu cuenta (se resalta).
ipcMain.handle('get-ranking', async () => { await refreshRoster();
  // ranking "1 cuenta" (mejor cuenta de cada jugador, smurfs incluidas); si falla, el público (solo mains)
  let rk = null; try { const r = await fetch(`${BACKEND}/api/overlay/ranking`); if (r.ok) rk = await r.json(); } catch {}
  if (rk && Array.isArray(rk.players) && rk.players.length) return { players: rk.players, updatedAt: rk.updatedAt, me: myRidForShells || null, site: BACKEND };
  return { players: (rosterCache && rosterCache.players) || [], updatedAt: rosterCache && rosterCache.updatedAt, me: myRidForShells || null, site: BACKEND }; });
ipcMain.on('open-site', () => { try { shell.openExternal(BACKEND); } catch {} });
ipcMain.on('open-app-folder', () => { try { shell.openPath(path.dirname(app.getPath('exe'))); } catch {} });   // carpeta donde está instalado el overlay   // "Abrir la web" → navegador del jugador
ipcMain.on('check-updates', () => checkUpdates(true));   // botón "Buscar actualizaciones" del panel
ipcMain.on('close-all', () => hideAll());   // botón ✕ del panel: solo OCULTA (sigue en la bandeja)
ipcMain.on('quit-app', () => { try { app.quit(); } catch {} });   // botón "Salir del overlay": cierra la app del todo

// ---- Identificación del overlay ----
// Se vincula una vez con la cuenta de la web: el panel muestra un código, el jugador lo confirma en /vincular con su sesión
// y el servidor entrega un token propio de este computador. Se guarda cifrado con la cuenta de Windows (safeStorage).
let ovToken = null, linkNick = null, linkPending = null, linkError = null, needLink = false;
function loadToken(){
  try { if (settings.ovt && safeStorage.isEncryptionAvailable()) ovToken = safeStorage.decryptString(Buffer.from(settings.ovt, 'base64')); } catch (e) { dlog('token: ' + e.message); }
  linkNick = ovToken ? settings.ovtNick || null : null;
}
function saveToken(t, nick){
  ovToken = t || null; linkNick = t ? nick || null : null;
  if (t && safeStorage.isEncryptionAvailable()) settings.ovt = safeStorage.encryptString(t).toString('base64'); else delete settings.ovt;
  if (linkNick) settings.ovtNick = linkNick; else delete settings.ovtNick;
  saveSettings();
}
// fetch al servidor con la identificación de este overlay (solo a la web del challenge)
function api(p, opts = {}){
  return fetch(BACKEND + p, { ...opts, headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(ovToken ? { 'X-Overlay-Token': ovToken } : {}) } });
}
const linkState = () => ({ linked: !!ovToken, nickname: linkNick, code: linkPending ? linkPending.code : null, error: linkError, needLink });
const paintLink = () => { if (bigWin && !bigWin.isDestroyed()) bigWin.webContents.send('link', linkState()); };
function setNeedLink(v){ if (needLink !== v){ needLink = v; if (v) dlog('el servidor pide vincular este overlay'); paintLink(); } }
async function linkCheck(){   // ¿el token sigue vigente? (se invalida al cambiar la contraseña o desvincular desde la web)
  if (!ovToken) return;
  try { const r = await api('/api/overlay/link/status'); if (!r.ok) return; const j = await r.json();
    if (j.linked === false){ dlog('overlay desvinculado desde la web'); saveToken(null); } else if (j.nickname && j.nickname !== linkNick) saveToken(ovToken, j.nickname);
    paintLink(); } catch {}
}
async function linkStart(){
  linkError = null;
  if (linkPending) return openLink(linkPending.code);
  try {
    const r = await api('/api/overlay/link/start', { method: 'POST', body: JSON.stringify({ riotid: myRidForShells || '' }) });
    const j = await r.json(); if (!r.ok || !/^[A-Z0-9]{8}$/.test(j.code || '')) throw new Error(j.error || 'No se pudo generar el código');
    const me = linkPending = { code: j.code, secret: j.secret, at: Date.now() }; paintLink(); openLink(j.code);
    while (linkPending === me && Date.now() - me.at < 600000){
      await sleep(3000);
      let p, s; try { p = await api('/api/overlay/link/poll', { method: 'POST', body: JSON.stringify({ code: me.code, secret: me.secret }) }); s = await p.json(); } catch { continue; }
      if (p.status === 404) break;
      if (p.ok && s.status === 'ok' && s.token){ linkPending = null; saveToken(s.token, s.nickname); needLink = false; dlog('overlay vinculado a ' + s.nickname); paintLink(); return; }
    }
    if (linkPending === me){ linkPending = null; linkError = 'El código venció. Genera otro.'; paintLink(); }
  } catch (e) { linkPending = null; linkError = String(e.message || 'Sin conexión').slice(0, 90); paintLink(); }
}
function openLink(code){ shell.openExternal(`${BACKEND}/vincular?code=${code}`).catch(() => {}); }
ipcMain.handle('link-status', () => linkState());
ipcMain.on('link-start', () => linkStart());
ipcMain.on('link-remove', async () => { try { await api('/api/overlay/link/remove', { method: 'POST', body: '{}' }); } catch {} saveToken(null); paintLink(); });

// Reporta a la nube el rango del jugador (sacado del cliente vía LCU, GRATIS) y si está en
// partida, para que el runner NO gaste llamadas a la Riot API por este jugador. Máx. 1/min.
let lastReportAt = 0;
let soloGame = null;   // SoloQ en curso { id, rid } (para avisar cuando termina)
async function notifyGameEnd(g){
  if (!g || !g.rid) return;
  try {
    const r = await api('/api/overlay/game-ended', { method: 'POST',
      body: JSON.stringify({ riotid: g.rid, gameId: g.id, queueId: 420, secret: CONFIG.reportSecret || undefined }) });
    dlog(`fin de SoloQ ${g.id} avisado → HTTP ${r.status}`);
  } catch (e) { dlog('notifyGameEnd: ' + (e && e.message)); }
  lastReportAt = 0;   // manda el rango nuevo en el próximo poll (sin esperar el minuto)
}
let lastReportedInGame = null;
async function reportToBackend(riotid, solo, inGame){
  if (!riotid) return;
  const changed = !!inGame !== lastReportedInGame;   // entró o salió de partida: se avisa al tiro (sin esperar el minuto)
  if (!changed && Date.now() - lastReportAt < 60000) return;
  lastReportAt = Date.now();
  if (changed){ dlog(`reporte al servidor: ${riotid} ${inGame ? 'EN PARTIDA' : 'fuera de partida'}`); lastReportedInGame = !!inGame; }
  // Solo mandamos "entry" si tenemos rango completo (para no ensuciar el ranking).
  let entry = null;
  if (solo && solo.tier && Number.isFinite(solo.wins) && Number.isFinite(solo.losses)){
    entry = { tier: solo.tier, rank: NO_DIV.has(solo.tier) ? '' : solo.division,
              leaguePoints: solo.leaguePoints || 0, wins: solo.wins, losses: solo.losses, hotStreak: !!solo.isHotStreak };
  }
  try {
    const r = await api('/api/overlay/report', {
      method:'POST',
      body: JSON.stringify({ riotid, entry, inGame: !!inGame, secret: CONFIG.reportSecret || undefined }),
    });
    const j = r.ok ? null : await r.json().catch(() => null); if (r.ok || (j && j.needLink)) setNeedLink(!r.ok);
  } catch (e) { dlog('report error: ' + (e && e.message)); }
}

// ---- Resultado de partidas PERSONALIZADAS → Ranked de la web ----
// La API de Riot no entrega partidas personalizadas, pero el cliente del LoL sí las tiene en su historial local.
// Al terminar una personalizada se leen el ganador y las estadísticas de los 10 (KDA, farm, oro, daño, visión,
// nivel e ítems) y se mandan al servidor: si eras parte de una sala de Ranked, el resultado se aplica al tiro.
const reportedGames = new Set(Array.isArray(settings.reportedGames) ? settings.reportedGames : []);
const END_PHASES = new Set(['WaitingForStats', 'PreEndOfGame', 'EndOfGame']);
function gameFromHistory(h){
  const ids = {}; (h.participantIdentities || []).forEach(pi => { ids[pi.participantId] = pi.player || {}; });
  const players = (h.participants || []).map(p => { const pl = ids[p.participantId] || {}, st = p.stats || {};
    return { rid: pl.gameName ? `${pl.gameName}#${pl.tagLine}` : (pl.summonerName || ''), teamId: p.teamId, championId: p.championId, win: !!st.win,
      kills: st.kills, deaths: st.deaths, assists: st.assists, cs: (st.totalMinionsKilled || 0) + (st.neutralMinionsKilled || 0), gold: st.goldEarned,
      damage: st.totalDamageDealtToChampions, vision: st.visionScore, level: st.champLevel, items: [0, 1, 2, 3, 4, 5, 6].map(i => st['item' + i]) }; });
  const teams = (h.teams || []).map(t => ({ teamId: t.teamId, win: t.win === 'Win' || t.win === true }));
  return { gameId: h.gameId, creation: h.gameCreation, duration: h.gameDuration, teams, players, src: 'history' };
}
function gameFromEog(e){
  const players = (e.teams || []).flatMap(t => (t.players || []).map(p => { const st = p.stats || {};
    return { rid: p.riotIdGameName ? `${p.riotIdGameName}#${p.riotIdTagLine}` : (p.summonerName || ''), teamId: t.teamId, championId: p.championId, championName: p.championName,
      win: !!t.isWinningTeam, kills: st.CHAMPIONS_KILLED, deaths: st.NUM_DEATHS, assists: st.ASSISTS, cs: (st.MINIONS_KILLED || 0) + (st.NEUTRAL_MINIONS_KILLED || 0),
      gold: st.GOLD_EARNED, damage: st.TOTAL_DAMAGE_DEALT_TO_CHAMPIONS, vision: st.VISION_SCORE, level: st.LEVEL != null ? st.LEVEL : p.level, items: p.items }; }));
  return { gameId: e.gameId, creation: null, duration: e.gameLength, teams: (e.teams || []).map(t => ({ teamId: t.teamId, win: !!t.isWinningTeam })), players, src: 'eog' };
}
async function reportCustomResult(creds, gameId, myRid){
  dlog(`personalizada terminada: ${gameId} (${myRid}) → leyendo resultado`);
  let eog = null, hist = null;
  for (let i = 0; i < 24 && !hist; i++){   // el historial tarda unos segundos en aparecer (hasta ~2 min)
    try { if (!eog){ const e = await lcu(creds, '/lol-end-of-game/v1/eog-stats-block'); if (e && !e.error && Array.isArray(e.teams) && String(e.gameId) === String(gameId)) eog = e; } } catch {}
    try { const h = await lcu(creds, `/lol-match-history/v1/games/${gameId}`); if (h && !h.error && Array.isArray(h.participants) && h.participants.length) hist = h; } catch {}
    if (!hist) await sleep(5000);
  }
  const game = hist ? gameFromHistory(hist) : eog ? gameFromEog(eog) : null;
  if (!game){ dlog(`personalizada ${gameId}: no se pudo leer el resultado`); return; }
  try {
    const r = await api('/api/overlay/ranked-result', { method: 'POST',
      body: JSON.stringify({ riotid: myRid, secret: CONFIG.reportSecret || undefined, game }) });
    dlog(`personalizada ${gameId}: enviada (${game.src}) → HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
  } catch (e) { dlog('ranked-result error: ' + (e && e.message)); }
}

// Puesto real en el ranking (el público viene sin smurfs, así que contar ahí daba un puesto de menos). Cada 60 s.
let realPos = null, realPosAt = 0;
async function refreshStanding(rid){
  if (!rid || Date.now() - realPosAt < 60000) return; realPosAt = Date.now();
  try { const r = await api(`/api/overlay/standing?riotid=${encodeURIComponent(rid)}`); if (r.ok){ const j = await r.json(); realPos = { rid, pos: j.pos, target: j.target || null, me: j.me || null }; } } catch {}
}

// ---- Historial privado del equipo: cuando un capitán cataloga una personalizada, el servidor la pide y el overlay de
// cualquier jugador de esa partida la sube completa (partida + línea de tiempo compacta) desde el historial del cliente.
const sentTeamGames = new Set();
function compactTimeline(t){
  if (!t || !Array.isArray(t.frames)) return null;
  const TYPES = { CHAMPION_KILL: 'K', ELITE_MONSTER_KILL: 'M', BUILDING_KILL: 'B' };
  const frames = t.frames.map(f => { const pf = f.participantFrames || {};
    return { t: Math.round((f.timestamp || 0) / 1000), p: Object.keys(pf).sort((a, b) => a - b).map(k => { const x = pf[k] || {}; return [x.totalGold || 0, x.xp || 0, x.minionsKilled || 0, x.jungleMinionsKilled || 0, x.level || 0]; }) }; });
  const events = [];
  t.frames.forEach(f => (f.events || []).forEach(e => { const y = TYPES[e.type]; if (!y) return;
    events.push({ t: Math.round((e.timestamp || 0) / 1000), y, k: e.killerId || 0, v: e.victimId || 0, a: e.assistingParticipantIds || [], tm: e.teamId || 0,
      m: e.monsterType || '', s: e.monsterSubType || e.buildingType || '', l: e.laneType || '', x: e.position ? e.position.x : null, z: e.position ? e.position.y : null }); }));
  return { frames, events };
}
// Puesta al día: personalizadas recientes que no se alcanzaron a mandar (overlay cerrado al terminar, servidor caído,
// etc.). Revisa el historial del cliente (últimos 7 días) al abrir y cada 20 min. El servidor ignora las repetidas.
async function catchUpCustoms(){
  const rid = myRidForShells, creds = getCreds(); if (!rid || !creds) return;
  try {
    const r = await lcu(creds, '/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=20');
    const games = ((r && r.games && r.games.games) || []).filter(g => g.gameType === 'CUSTOM_GAME' && Date.now() - (g.gameCreation || 0) < 7 * 864e5 && (g.gameDuration || 0) >= 180 && !reportedGames.has(String(g.gameId)));
    for (const g0 of games){
      const h = await lcu(creds, `/lol-match-history/v1/games/${g0.gameId}`); if (!h || h.error || !Array.isArray(h.participants)) continue;
      const res = await api('/api/overlay/ranked-result', { method: 'POST',
        body: JSON.stringify({ riotid: rid, secret: CONFIG.reportSecret || undefined, game: gameFromHistory(h) }) });
      dlog(`puesta al día: personalizada ${g0.gameId} → HTTP ${res.status}`);
      if (res.ok){ reportedGames.add(String(g0.gameId)); settings.reportedGames = [...reportedGames].slice(-60); saveSettings(); }
    }
  } catch (e) { dlog('catchUpCustoms: ' + (e && e.message)); }
}
async function pollTeamRequests(){
  const rid = myRidForShells; if (!rid) return;
  try {
    const r = await api(`/api/overlay/team-requests?riotid=${encodeURIComponent(rid)}`); if (!r.ok) return;
    const ids = (await r.json()).filter(id => !sentTeamGames.has(String(id))); if (!ids.length) return;
    const creds = getCreds(); if (!creds) return;
    for (const id of ids){
      const game = await lcu(creds, `/lol-match-history/v1/games/${id}`);
      if (!game || game.error || !Array.isArray(game.participants)) { dlog(`equipo: partida ${id} no está en el historial de este cliente`); continue; }
      const tl = await lcu(creds, `/lol-match-history/v1/game-timelines/${id}`);
      const res = await api('/api/overlay/team-game', { method: 'POST',
        body: JSON.stringify({ riotid: rid, gameId: id, game, timeline: tl && !tl.error ? compactTimeline(tl) : null }) });
      dlog(`equipo: partida ${id} subida → HTTP ${res.status}`);
      if (res.ok) sentTeamGames.add(String(id));
    }
  } catch (e) { dlog('pollTeamRequests: ' + (e && e.message)); }
}

async function poll(){
  const roster = loadRoster();
  const creds = getCreds();
  let payload = { connected: false, ddVer: DD && DD.ver, castigos: myCastigosForPopup() };

  try {
    if (creds){
      const me      = await lcu(creds, '/lol-summoner/v1/current-summoner');
      const gsession = await lcu(creds, '/lol-gameflow/v1/session');
      const ranked  = await lcu(creds, '/lol-ranked/v1/current-ranked-stats');
      const solo    = ranked && ranked.queues && ranked.queues.find(q => q.queueType === 'RANKED_SOLO_5x5');

      const gq = gsession && gsession.gameData && gsession.gameData.queue;
      const queueId = gq && gq.id;
      // Practice Tool: cola 0 / gameMode PRACTICETOOL. Se muestra el overlay igual que en SoloQ.
      const isPractice = (gq && (gq.gameMode === 'PRACTICETOOL' || gq.type === 'PRACTICETOOL'))
        || (gsession && gsession.gameData && gsession.gameData.gameMode === 'PRACTICETOOL');
      const phase = gsession && gsession.phase;
      const inSoloQ = (queueId === 420 || isPractice) && phase === 'InProgress';
      // Swiftplay (cola 480): las tarjetas también se muestran, para probar el overlay en esas partidas.
      // Solo afecta lo que se ve: al servidor se sigue reportando "en partida" únicamente en SoloQ.
      const isSwift = queueId === 480 || (gq && gq.gameMode === 'SWIFTPLAY') || (gsession && gsession.gameData && gsession.gameData.gameMode === 'SWIFTPLAY');
      const showCards = inSoloQ || (isSwift && phase === 'InProgress');

      const myRid = (me && !me.error) ? `${me.gameName}#${me.tagLine}` : null;
      // Solo actualiza (y persiste) con una cuenta REAL; si LoL está en login (myRid null) se
      // conserva la última conocida para seguir recibiendo shells/mensajes.
      if (myRid && myRid !== myRidForShells){ dlog('myRid = ' + myRid); myRidForShells = myRid; settings.lastRid = myRid; saveSettings(); }
      const players = roster.players || [];
      const idx = players.findIndex(p => p.rid === myRid);
      refreshStanding(myRid);
      // si la cuenta no está en el ranking público (smurf), se usan los datos que manda /api/overlay/standing
      const standing = idx >= 0 ? players[idx] : ((realPos && realPos.rid === myRid && realPos.me) || null);
      const tier = (solo && solo.tier) || (standing && standing.tier) || 'UNRANKED';

      Object.assign(payload, {
        connected: true, name: me && me.gameName,
        tier, div: (solo && !NO_DIV.has(solo.tier)) ? solo.division : '',
        lp: (solo && solo.leaguePoints) != null ? solo.leaguePoints : (standing ? standing.lp : 0),
        pos: (realPos && realPos.rid === myRid && realPos.pos) ? realPos.pos : (idx >= 0 ? idx + 1 : null), elo: HIGH.has(tier) ? 'HIGH' : 'LOW',
        session: (standing && standing.session) || { w: 0, l: 0, lp: 0 },
        torneo: { w: standing ? standing.w : 0, l: standing ? standing.l : 0 },
        recent: (standing && standing.recent) || [],
        // Objetivo: jugador justo arriba en la ladder + LP para alcanzarlo (null si es #1)
        target: (realPos && realPos.rid === myRid && realPos.pos) ? (realPos.target || null)   // puesto real: el de arriba aunque sea una smurf
          : (() => { let j = idx - 1; while (j >= 0 && absLP(players[j]) <= absLP(standing)) j--;   // a 0 LP de alguien: ya lo alcanzaste, el objetivo es el siguiente con más LP
              return idx > 0 && j >= 0 ? { name: players[j].nm, lp: absLP(players[j]) - absLP(standing) } : null; })(),
        matchup: null,
      });

      lastInGame = showCards;
      // Fin de SoloQ: el overlay avisa al servidor (solo el ID de la partida) para que la pida a Riot al tiro.
      if (queueId === 420 && phase === 'InProgress' && gsession.gameData && gsession.gameData.gameId) soloGame = { id: gsession.gameData.gameId, rid: myRid };
      else if (soloGame && phase !== 'InProgress' && phase !== 'Reconnect'){ const g = soloGame; soloGame = null; notifyGameEnd(g); }
      busyInGame = ['ChampSelect', 'GameStart', 'InProgress', 'Reconnect'].includes(phase);
      const wasInGame = inGameNow;
      inGameNow = ['GameStart', 'InProgress', 'Reconnect'].includes(phase);
      if (inGameNow && !wasInGame){ d3dAt = 0; fsKnownForGame = false; }   // partida nueva: consulta de inmediato
      if (inGameNow) checkD3DFullscreen(); else { d3dFull = false; fsKnownForGame = false; }
      await checkWindowMode(creds); afterGameFullscreen();
      reportToBackend(myRid, solo, inSoloQ);   // manda rango/estado a la nube (ahorra API)

      // ¿Terminó una partida personalizada? → manda el resultado (una vez por partida)
      const gd = gsession && gsession.gameData, gid = gd && gd.gameId;
      const isCustom = !!(gd && !isPractice && (gd.isCustomGame || (gq && (gq.isCustom === true || /CUSTOM/i.test(gq.type || '') || gq.id === 0 || gq.id === -1 || gq.id === 3130))));
      if (isCustom && gid && myRid && END_PHASES.has(phase) && !reportedGames.has(String(gid))){
        reportedGames.add(String(gid)); settings.reportedGames = [...reportedGames].slice(-40); saveSettings();
        reportCustomResult(creds, gid, myRid);
      }

      // ¿Hay jugadores del torneo en tu partida? Se detecta con la Live Client Data API
      // (local, en 127.0.0.1:2999, SIN Riot key) cruzando los 10 con el roster. Aliado/rival
      // según el equipo respecto al tuyo. Solo responde cuando ya estás dentro del juego.
      if (showCards){
        try {
          const live = await liveClient();
          const all = live && Array.isArray(live.allPlayers) ? live.allPlayers : null;
          if (all){
            const ridOf = p => normRid(p.riotId || p.summonerName || '');
            const meId = normRid((live.activePlayer && (live.activePlayer.riotId || live.activePlayer.summonerName)) || myRid || '');
            const meP = all.find(p => ridOf(p) === meId);
            const myTeam = meP ? meP.team : null;
            const rosterNick = {};
            (roster.players || []).forEach(p => { rosterNick[normRid(p.rid)] = p.nm || (p.rid || '').split('#')[0]; });
            payload.challengeInGame = all
              .filter(p => { const r = ridOf(p); return r && r !== meId && rosterNick[r] !== undefined; })
              .map(p => ({ name: rosterNick[ridOf(p)], ally: myTeam != null && p.team === myTeam }));
            // Jugadores de TORNEO que NO están en el challenge: se muestran con la abreviatura del equipo.
            payload.tourneyInGame = all
              .filter(p => { const r = ridOf(p); return r && r !== meId && tourneyMap[r] && rosterNick[r] === undefined; })
              .map(p => ({ name: (p.riotId || p.summonerName || '').split('#')[0], tag: tourneyMap[ridOf(p)].tag, team: tourneyMap[ridOf(p)].team, ally: myTeam != null && p.team === myTeam }));
            // Jugadores ETIQUETADOS (PRO / Streamer / Competitivo), sea del challenge o no.
            // + jugadores del torneo SoloBoom (y si están transmitiendo, en qué plataforma)
            const sbIn = all.filter(p => { const r = ridOf(p); return r && r !== meId && sbPlayers[sbK(r)]; });
            const gidNow = String((gsession && gsession.gameData && gsession.gameData.gameId) || '');
            if (sbIn.length && (sbLive.gid !== gidNow || Date.now() - sbLive.at > 120000)){
              sbLive.gid = gidNow; sbLive.at = Date.now();
              fetch(`${BACKEND}/api/soloboom/live?rids=` + encodeURIComponent(sbIn.map(p => ridOf(p)).join(','))).then(r => r.ok ? r.json() : {}).then(j => { sbLive.data = j || {}; }).catch(() => {});
            }
            payload.taggedInGame = all
              .filter(p => { const r = ridOf(p); return r && r !== meId && (playerTags[r] || sbPlayers[sbK(r)]); })
              .map(p => { const r = ridOf(p), sb = sbPlayers[sbK(r)], live = sb && sbLive.gid === gidNow ? sbLive.data[sbK(r)] : null;
                const tag = sb ? 'SoloBoom' + (live ? (live.platform === 'kick' ? ' · 🟢 Kick' : ' · 🟣 Twitch') : '') : (TAG_LABEL[playerTags[r]] || playerTags[r]);
                return { name: (sb && sb.n) || (p.riotId || p.summonerName || '').split('#')[0], champ: p.championName || null, tag, ally: myTeam != null && p.team === myTeam }; });   // champ: con qué campeón está en tu partida
          }
        } catch {}
      }
    } else { lastInGame = false; busyInGame = false; inGameNow = false; }
  } catch (e) { payload = { connected: false, error: String(e.message || e), castigos: [] }; lastInGame = false; busyInGame = false; inGameNow = false; }

  polledOnce = true;
  applyVis();
  [win, shellWin, bigWin].forEach(w => { if (w && !w.isDestroyed()) w.webContents.send('data', payload); });
}

// ---- Blue Shells recibidas: ruleta (fuera de partida) / notificación (en partida) ----
ipcMain.on('bs-done', () => { if (bsWin && !bsWin.isDestroyed()) bsWin.hide(); retireWin('bs', 60000); });
async function showBlueShellEvent(s){
  if (holdForFullscreen(() => showBlueShellEvent(s), 'Blue Shell ' + s.castigo)) return;
  let bsWin; try { bsWin = await ensureBs(); } catch (e) { dlog('showBlueShellEvent: no se pudo abrir la ventana'); return; }
  if (bsWin.isDestroyed()) return;
  const d = defaults();
  const mode = 'roulette';   // el carrusel ahora también aparece EN partida (antes era una notif chica)
  dlog(`showBlueShellEvent: ${s.from} → ${s.castigo} (${mode})`);
  if (mode === 'roulette'){
    // Usa el tamaño/posición que dejaste (settings.pos.bs); si no, centrado con el tamaño por defecto.
    const { W, H } = bsSize();
    const pos = posFor('bs', Math.round(d.wa.x + (d.wa.width - W) / 2), Math.round(d.wa.y + (d.wa.height - H) / 2));
    bsWin.setBounds({ x: pos.x, y: pos.y, width: W, height: H });
  } else { const W = 360, H = 110; bsWin.setBounds({ x: d.wa.x + d.wa.width - W - 16, y: d.wa.y + 140, width: W, height: H }); }
  bsWin.showInactive();
  // Click-through: el carrusel se ve pero los clicks pasan al juego/escritorio de abajo (se cierra solo).
  // Para moverlo o cambiarle el tamaño está "Posicionar overlays" (ahí sí se puede agarrar).
  bsWin.setIgnoreMouseEvents(true);
  // "Campeón aleatorio" -> icono del campeón. "Clase de campeón aleatoria" -> etiqueta en español (sin icono).
  const isChamp = s.castigo === 'Campeón aleatorio';
  const champ = extraLabel(s.castigo, s.extra);
  const champIcon = (isChamp && s.extra && DD) ? `https://ddragon.leagueoflegends.com/cdn/${DD.ver}/img/champion/${encodeURIComponent(s.extra)}.png` : null;
  bsWin.webContents.send('bs-event', { mode, castigo: s.castigo, from: s.from || 'Alguien', champ, champIcon, volume: settings.volume != null ? settings.volume : 0.8 });
  // Voz opcional adjunta a la shell: solo suena (sin UI), tras el reveal de la ruleta.
  if (s.audio) setTimeout(() => playVoice(s.audio), mode === 'roulette' ? 4300 : 500);
}
async function pollShells(){
  if (!myRidForShells){ dlog('pollShells: sin myRid (¿LoL abierto en tu cuenta registrada?)'); return; }
  try {
    const r = await api(`/api/overlay/shells?riotid=${encodeURIComponent(myRidForShells)}`);
    if (!r.ok){ dlog(`pollShells: HTTP ${r.status} rid=${myRidForShells}`); return; }
    const shells = await r.json();
    if (!Array.isArray(shells)) return;
    myShells = shells;   // alimenta el popup con tus castigos reales
    // Solo las recibidas DESPUÉS de abrir el overlay (margen de 60s por desfase de reloj) y no mostradas aún.
    const nuevas = shells
      .filter(s => !shownShellIds.has(s.id) && new Date(s.created_at).getTime() > OVERLAY_START - 60000)
      .sort((a, b) => a.id - b.id);
    if (!nuevas.length) return;
    dlog(`pollShells: rid=${myRidForShells} nuevas=${nuevas.map(s => s.id + ':' + s.castigo).join(', ')} inGame=${lastInGame}`);
    nuevas.forEach((s, i) => { shownShellIds.add(s.id); setTimeout(() => showBlueShellEvent(s), i * 12000); });
    settings.shownShellIds = [...shownShellIds].slice(-80); saveSettings();
  } catch (e) { dlog('pollShells error: ' + (e && e.message)); }
}

// ---- Mensajes del admin (texto y/o voz) -> notificación abajo-centro ----
ipcMain.on('msg-done', () => { if (msgWin && !msgWin.isDestroyed()) msgWin.hide(); retireWin('msg', 60000); });
async function showAdminMessage(m){
  if (holdForFullscreen(() => showAdminMessage(m), m.kind || 'Mensaje')) return;
  let msgWin; try { msgWin = await ensureMsg(); } catch (e) { return; }
  if (msgWin.isDestroyed()) return;
  const d = defaults();
  const MW = 460, MH = m.h || 104;
  msgWin.setBounds({ x: Math.round(d.wa.x + (d.wa.width - MW) / 2), y: d.wa.y + d.wa.height - MH - 46, width: MW, height: MH });
  msgWin.showInactive();
  msgWin.webContents.send('admin-msg', { text: m.text || '', audio: m.audio || null, who: m.who, icon: m.icon, ms: m.ms, volume: settings.voiceVolume != null ? settings.voiceVolume : 0.9 });
  dlog('admin-msg mostrado: ' + (m.text ? m.text.slice(0, 40) : '(voz)'));
}
async function pollMessages(){
  if (!myRidForShells) return;
  try {
    const r = await api(`/api/overlay/messages?riotid=${encodeURIComponent(myRidForShells)}`);
    if (!r.ok) return;
    const msgs = await r.json();
    if (!Array.isArray(msgs)) return;
    const nuevas = msgs
      .filter(m => !shownMsgIds.has(m.id) && new Date(m.created_at).getTime() > OVERLAY_START - 60000)
      .sort((a, b) => a.id - b.id);
    if (!nuevas.length) return;
    dlog(`pollMessages: nuevas=${nuevas.map(m => m.id).join(',')}`);
    nuevas.forEach((m, i) => { shownMsgIds.add(m.id); setTimeout(() => showAdminMessage(m), i * 10000); });
    settings.shownMsgIds = [...shownMsgIds].slice(-80); saveSettings();
  } catch (e) { dlog('pollMessages error: ' + (e && e.message)); }
}

if (hasLock) app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  loadToken();
  createWindows();
  createTray();
  applyOpacity(); applyAlwaysOnTop(); applyAutoLaunch(); applyLock();
  // Arranca oculto (aún no estás en partida). applyVis los mostrará al entrar a una SoloQ.
  smallShown = false; win.hide();
  shellShown = false; shellWin.hide();
  // Restaura las posiciones guardadas cuando los monitores ya están listos (al reiniciar el
  // PC la app arranca antes de que Windows reporte las pantallas → sin esto se iban al
  // default). Recién ahí se habilita el guardado, para no pisar la posición buena.
  const doRestore = () => restorePositions();
  setTimeout(() => { restorePositions(); posReady = true; }, 1500);
  screen.on('display-metrics-changed', doRestore);
  screen.on('display-added', doRestore);
  screen.on('display-removed', doRestore);
  try { DD = await loadDDragon(); } catch (e) { console.error('DDragon falló:', e.message); }
  // Atajo para mostrar/cerrar TODO el overlay. Alt+X es el principal; si otra app (o el
  // cliente de LoL) lo tiene tomado, el registro falla en silencio y el atajo "no funciona
  // en juego" — por eso probamos respaldos hasta que uno quede registrado.
  const HOTKEYS = ['Alt+X', 'Alt+Shift+X', 'Control+Shift+X', 'Control+Alt+X'];
  let activeHotkey = null;
  for (const acc of HOTKEYS){ if (globalShortcut.register(acc, () => toggleAll())){ activeHotkey = acc; break; } }
  dlog('Atajo panel registrado: ' + (activeHotkey || 'NINGUNO (todos ocupados)'));
  if (tray) tray.setToolTip('SoloQ Overlay — ' + (activeHotkey ? activeHotkey.replace('Control','Ctrl') + ' = panel' : 'sin atajo'));
  // Alt+B: probar el evento de Blue Shell recibida (ruleta si estás fuera de partida, notif si estás dentro)
  globalShortcut.register('Alt+B', () => {
    const cs = ['Sin Flash','Autofill','Campeón aleatorio','Sin pociones ni pinks','Clase de campeón aleatoria','Sin botas y sin pies veloces'];
    const castigo = cs[Math.floor(Math.random() * cs.length)];
    // extra de prueba para ver la insignia (campeón / clase)
    const extra = castigo === 'Campeón aleatorio' ? 'Yuumi' : castigo === 'Clase de campeón aleatoria' ? 'Tank' : null;
    showBlueShellEvent({ castigo, from: 'Prueba', extra });
  });
  // ---- Auto-actualización VISIBLE (electron-updater vía GitHub Releases público) ----
  // Muestra el progreso en una ventana (no en 2do plano) e instala apenas termina de bajar.
  if (app.isPackaged){
    var updDownloading = false;   // hay una actualización descargándose (sus errores sí se muestran)
    try {
      // Si ya corremos la versión que intentamos instalar, el auto-update funcionó → limpia el guard.
      if (settings.updTriedVer && settings.updTriedVer === safeVersion()){ delete settings.updTriedVer; saveSettings(); }
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.on('checking-for-update', () => { if (updManual) showUpd('Buscando actualización…', null); });
      autoUpdater.on('update-available', i => { dlog('update disponible: ' + (i && i.version)); updDownloading = true;
        if (updManual) showUpd('Actualización ' + (i && i.version ? 'v' + i.version : '') + ' — descargando…', 0); });   // en automático baja en silencio
      autoUpdater.on('update-not-available', () => { dlog('sin updates');
        if (updManual){ showUpd('Ya tienes la última versión ✓', null); setTimeout(hideUpd, 4000); } updManual = false; });
      autoUpdater.on('download-progress', p => { if (updManual) showUpd('Descargando actualización… ' + Math.round(p.percent) + '%', p.percent); });
      autoUpdater.on('update-downloaded', i => { const v = i && i.version; dlog('update descargada: ' + v); pendingVer = v; updDownloading = false;
        // Si ya intentamos auto-instalar ESTA versión y seguimos en la vieja, la instalación silenciosa no
        // funciona en esta máquina → NO reintentar en loop; ofrecer instalación manual clicable.
        if (v && settings.updTriedVer === v){ offerManualInstall(v); return; }
        updateReady = true;
        setTimeout(tryInstall, 2500); });
      autoUpdater.on('error', e => { dlog('updater error: ' + (e && e.message));
        // Sin internet / DNS caído en la revisión automática: solo queda en el registro (se reintenta en 15 min).
        const netErr = /net::ERR_|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|socket hang up|timeout|Gateway|^\s*5\d\d\b|\b50[0234]\b/i.test(String(e && e.message));   // incluye caídas de GitHub (500/502/503/504)
        const wasDownloading = updDownloading; updDownloading = false;
        if (netErr && !updManual && !wasDownloading) return;
        // Archivo bloqueado (antivirus / instalación anterior): limpia y reintenta solo en 2 min (máx. 3 por sesión), sin mostrar el error.
        if (/EPERM|EBUSY|EACCES|operation not permitted|rename/i.test(String(e && e.message))){
          updLockErr = true; hideUpd();
          if (updLockRetries < 3){ updLockRetries++; setTimeout(() => checkUpdates(false), 2 * 60 * 1000); }
          if (!updManual) return;
        }
        if (!updManual && !wasDownloading) return;   // en automático, los errores solo quedan en el registro
        // Oculta la ventana también en modo automático para que no quede "Descargando…/Actualizando…" pegado.
        showUpd('No se pudo actualizar: ' + (e && e.message ? e.message.slice(0, 50) : 'error'), null); setTimeout(hideUpd, 6000); updManual = false; });
      checkUpdates(false);
      setInterval(() => checkUpdates(false), 15 * 60 * 1000);   // revisa cada 15 min (beta: updates frecuentes)
      setInterval(tryInstall, 8000);   // si quedó una update lista y ya saliste de la partida, la instala sola
    } catch (e) { dlog('updater init: ' + (e && e.message)); }
  }
  console.log('✔ Overlay listo. Alt+X = panel · Alt+B = probar Blue Shell.');
  await refreshRoster();
  poll();
  setInterval(poll, 3000);
  setInterval(refreshRoster, 30000);
  pollShells();
  setInterval(pollShells, 12000);   // revisa Blue Shells recibidas cada 12s
  linkCheck(); setInterval(linkCheck, 30 * 60000);
  pollMessages();
  setInterval(pollMessages, 8000);  // revisa mensajes del admin cada 8s
  setInterval(pollTeamRequests, 60000);   // partidas que un capitán pidió para el historial del equipo
  setTimeout(catchUpCustoms, 60000); setInterval(catchUpCustoms, 20 * 60000);   // personalizadas que quedaron sin mandar
  // Onboarding: SOLO en la primera instalación se abre el modo posicionar una vez, para acomodar
  // los overlays. NUNCA se re-abre en actualizaciones (antes se disparaba con cada cambio de versión,
  // por eso "aparecía de la nada" al terminar una partida tras un auto-update). Quien ya lo vio en una
  // versión anterior (onboardedV) queda marcado como visto y no lo verá más.
  if (settings.onboardedV) settings.onboarded = true;   // migración de usuarios existentes
  if (!settings.onboarded){
    settings.onboarded = true; saveSettings();          // marca ANTES, para que ocurra a lo sumo una vez
    // Espera a que las posiciones estén restauradas (monitores listos) para NO abrir el modo
    // posicionar con los overlays fuera de pantalla al prender el PC.
    // Tampoco en selección de campeón ni en partida: espera a que termine (nunca sacarte del juego).
    const startOnb = () => { if (posReady && polledOnce && !busyInGame) { try { enterPositioning(); } catch (e) { dlog('onboarding: ' + (e && e.message)); } } else setTimeout(startOnb, 500); };
    setTimeout(startOnb, 3000);
  }
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
