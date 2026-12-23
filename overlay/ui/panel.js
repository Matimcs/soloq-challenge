const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
const $ = id => document.getElementById(id);
const settingsEl = $('settings');
ipcRenderer.invoke('get-version').then(v => { const el = $('s-version'); if (el) el.textContent = 'v' + v; }).catch(() => {});
async function openSettings(){
  const s = await ipcRenderer.invoke('get-settings');
  $('s-small').checked=!!s.smallVisible; $('s-shell').checked=!!s.shellVisible;
  $('s-aot').checked=!!s.alwaysOnTop;
  $('s-lock').checked = s.locked !== false;
  $('s-autostart').checked = s.autoLaunch !== false;
  const op=Math.round((s.opacity!=null?s.opacity:1)*100); $('s-op').value=op; $('s-op-val').textContent=op+'%';
  const vol=Math.round((s.volume!=null?s.volume:0.8)*100); $('s-vol').value=vol; $('s-vol-val').textContent=vol+'%';
  const vvol=Math.round((s.voiceVolume!=null?s.voiceVolume:0.9)*100); $('s-vvol').value=vvol; $('s-vvol-val').textContent=vvol+'%';
  settingsEl.style.display='flex';
}
const set = (k,v) => ipcRenderer.send('setting',{key:k,value:v});
// ---- Vincular con la cuenta de la web ----
const pretty = c => c.slice(0, 4) + '-' + c.slice(4);
function paintLink(s){
  const st = s || {}; $('lk').style.display = st.linked ? 'none' : 'flex';
  $('s-link').textContent = st.linked ? '🔗 Vinculado a ' + (st.nickname || 'tu cuenta') + ' — desvincular' : '🔗 Vincular con mi cuenta'; $('s-link').dataset.on = st.linked ? '1' : '';
  $('lk-btn').textContent = st.code ? 'Abrir de nuevo' : 'Vincular';
  $('lk-t').textContent = st.code ? 'Confirma este código en la web:' : st.error || (st.needLink ? 'Este overlay no está vinculado y tu cuenta sí: vincúlalo para recibir mensajes.' : 'Vincula el overlay con tu cuenta (solo una vez).');
  $('lk-c').textContent = st.code ? pretty(st.code) : '';
}
ipcRenderer.on('link', (_e, s) => paintLink(s));
ipcRenderer.invoke('link-status').then(paintLink).catch(() => {});
$('lk-btn').addEventListener('click', () => ipcRenderer.send('link-start'));
$('s-link').addEventListener('click', () => { if (!$('s-link').dataset.on) return ipcRenderer.send('link-start');
  if (confirm('¿Desvincular este overlay de tu cuenta?')) ipcRenderer.send('link-remove'); });
$('gear').addEventListener('click', () => settingsEl.style.display==='flex' ? settingsEl.style.display='none' : openSettings());
$('close-all').addEventListener('click', () => ipcRenderer.send('close-all'));   // solo OCULTA el overlay
$('s-close').addEventListener('click', () => settingsEl.style.display='none');
// Cuando el panel tiene el foco, el atajo GLOBAL Alt+X no siempre llega (Windows toma el Alt
// para la ventana enfocada), así que el 2º Alt+X "no cerraba". Aquí lo escuchamos localmente:
// Alt+X o Escape ocultan el panel aunque esté enfocado.
window.addEventListener('keydown', e => {
  if (e.key === 'Escape' || (e.altKey && (e.key === 'x' || e.key === 'X'))){
    e.preventDefault();
    if (settingsEl.style.display === 'flex') { settingsEl.style.display = 'none'; return; }
    ipcRenderer.send('close-all');
  }
});
$('s-quit').addEventListener('click', () => { if (confirm('¿Cerrar el overlay por completo? Dejará de trackear hasta que lo vuelvas a abrir.')) ipcRenderer.send('quit-app'); });
$('s-small').addEventListener('change', e => set('smallVisible', e.target.checked));
$('s-shell').addEventListener('change', e => set('shellVisible', e.target.checked));
$('s-autostart').addEventListener('change', e => set('autoLaunch', e.target.checked));
$('s-aot').addEventListener('change', e => set('alwaysOnTop', e.target.checked));
$('s-lock').addEventListener('change', e => set('locked', e.target.checked));
$('s-op').addEventListener('input', e => { const v=+e.target.value; $('s-op-val').textContent=v+'%'; set('opacity', v/100); });
$('s-vol').addEventListener('input', e => { const v=+e.target.value; $('s-vol-val').textContent=v+'%'; set('volume', v/100); });
$('s-vvol').addEventListener('input', e => { const v=+e.target.value; $('s-vvol-val').textContent=v+'%'; set('voiceVolume', v/100); });
$('s-reset').addEventListener('click', () => ipcRenderer.send('reset-pos'));
$('s-defaults').addEventListener('click', async () => { if (!confirm('¿Restablecer todas las opciones, posiciones y tamaños a los valores por defecto?')) return; await ipcRenderer.invoke('reset-defaults'); openSettings(); });
$('s-folder').addEventListener('click', () => ipcRenderer.send('open-app-folder'));
$('s-position').addEventListener('click', () => { settingsEl.style.display='none'; ipcRenderer.send('enter-positioning'); });
$('s-update').addEventListener('click', () => {
  ipcRenderer.send('check-updates');
  const b = $('s-update'), t = b.textContent; b.textContent = 'Buscando…'; b.disabled = true;
  setTimeout(() => { b.textContent = t; b.disabled = false; }, 5000);
});

// ---- Ranking ----
const TIER = { IRON:'Hierro', BRONZE:'Bronce', SILVER:'Plata', GOLD:'Oro', PLATINUM:'Platino', EMERALD:'Esmeralda', DIAMOND:'Diamante', MASTER:'Maestro', GRANDMASTER:'Gran Maestro', CHALLENGER:'Challenger', UNRANKED:'Sin rango' };
const CREST = t => `assets/ranks/Season_2023_-_${t.charAt(0) + t.slice(1).toLowerCase()}.webp`;
const norm = s => String(s || '').toLowerCase().replace(/\s+/g, '');
async function loadRanking(){
  let d; try { d = await ipcRenderer.invoke('get-ranking'); } catch (e) { return; }
  const ps = (d && d.players) || [], me = norm(d && d.me);
  if (!ps.length){ $('rk').innerHTML = '<div class="empty">No se pudo cargar el ranking. Revisa tu conexión.</div>'; return; }
  $('rk').innerHTML = ps.map((p, i) => {
    const t = p.tier || 'UNRANKED', ranked = t !== 'UNRANKED', g = (p.w || 0) + (p.l || 0), wr = g ? Math.round(p.w / g * 100) : null;
    const form = (p.form || []).slice(-10).map(w => `<i class="${w ? 'w' : ''}"></i>`).join('');
    return `<div class="row${norm(p.rid) === me ? ' me' : ''}">
      <div class="pos">${i + 1}</div>
      ${ranked ? `<img class="crest" src="${esc(CREST(t))}" alt="">` : '<span></span>'}
      <div style="min-width:0"><div class="nm">${esc(p.nm || (p.rid || '').split('#')[0])}${p.inGame ? '<span class="live">EN PARTIDA</span>' : ''}</div>
        <div class="sub"><b>${esc(TIER[t] || t)}${p.div ? ' ' + esc(p.div) : ''}</b>${ranked ? ' · ' + esc(p.lp || 0) + ' LP' : ''}</div></div>
      <div class="wr">${wr != null ? wr + '% WR' : '—'}<small>${esc(p.w || 0)}V ${esc(p.l || 0)}D</small>${form ? `<div class="form">${form}</div>` : ''}</div>
    </div>`; }).join('');
  $('rk-upd').textContent = 'Actualizado ' + new Date().toLocaleTimeString('es-CL', { hour:'2-digit', minute:'2-digit' });
  if (!scrolled){ scrolled = true; const m = $('rk').querySelector('.row.me'); if (m) m.scrollIntoView({ block:'center' }); else $('rk').scrollTop = 0; }   // al abrir: arriba, o centrado en tu fila
}
let scrolled = false;
ipcRenderer.on('panel-shown', () => { scrolled = false; loadRanking(); });
$('open-site').addEventListener('click', () => ipcRenderer.send('open-site'));
loadRanking();
setInterval(() => { if (document.visibilityState === 'visible') loadRanking(); }, 30000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadRanking(); });

const head = $('head'); let dragging=false;
head.addEventListener('mousedown', e => { dragging=true; ipcRenderer.send('drag-start',{mx:e.screenX,my:e.screenY}); e.preventDefault(); });
// Si se soltó el mouse FUERA de la ventana no llega el mouseup: sin botón apretado, el arrastre termina (si no, la ventana seguía al cursor).
window.addEventListener('mousemove', e => { if(!dragging) return; if(!(e.buttons & 1)){ dragging=false; ipcRenderer.send('drag-end'); return; } ipcRenderer.send('drag-move',{mx:e.screenX,my:e.screenY}); });
window.addEventListener('mouseup', () => { if(dragging){ dragging=false; ipcRenderer.send('drag-end'); } });
