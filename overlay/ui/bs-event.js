const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
const $ = id => document.getElementById(id);
const SLUG = { 'Sin tus 3 campeones más jugados':'sin-3-campeones','Una partida con Yuumi':'yuumi','Campeón aleatorio':'campeon-aleatorio','Sin Flash':'sin-flash','Autofill':'autofill','Sin botas y sin pies veloces':'sin-botas','Hechizos cambiados':'hechizos-cambiados','Sin pociones ni pinks':'sin-pociones','Sin objetos completos hasta min 15':'sin-objetos-min15','Reverse':'reverse','Clase de campeón aleatoria':'clase-campeon' };
const AUDIO = 'assets/Roulette Sound.mp3';
// Quién te la lanzó (si es un rebote, a quién se la tiraste tú)
const escH = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]));
function shellTitle(from){ const m = /rebote \((.+)\)/.exec(from || '');
  return m ? '↩️ Tu Blue Shell a <b style="color:#ffd24a">' + escH(m[1]) + '</b> rebotó' : '🛡 <b style="color:#ffd24a">' + escH(from) + '</b> te lanzó una Blue Shell'; }
const IMG = 'assets/shells/';

// Muestra/oculta el grip de redimensionar (solo en modo ruleta).
function setChrome(on){ $('grip').style.display = on ? 'block' : 'none'; }
// Modo posicionar: preview estático del carrusel (para moverlo/redimensionarlo), sin sonido ni ruleta.
ipcRenderer.on('bs-sample', () => { try { cleanupRoulette(); } catch(e){} setChrome(true); const p=$('possample'); if(p) p.style.display='flex'; });
ipcRenderer.on('bs-hide',   () => { const p=$('possample'); if(p) p.style.display='none'; try { cleanupRoulette(); } catch(e){} });
// Borra CUALQUIER ruleta que haya quedado en el DOM (el auto-cierre por timeout no la quitaba)
// y detiene su audio, para que la siguiente Blue Shell no se dibuje encima de la anterior.
let curAudio = null;
function cleanupRoulette(){
  document.querySelectorAll('.sqcr-overlay').forEach(el => el.remove());
  $('notif').style.display = 'none';
  if (curAudio){ try { curAudio.pause(); } catch(e){} curAudio = null; }
}
const done = () => { cleanupRoulette(); setChrome(false); ipcRenderer.send('bs-done'); };

// Escala la ruleta para que ocupe la ventana (mantiene proporción y queda centrada).
function fitBox(){
  const box = document.querySelector('.sqcr-box'); if (!box) return;
  box.style.transform = 'none';                      // resetea para medir el tamaño natural
  const bw = box.offsetWidth || 520, bh = box.offsetHeight || 130;
  const s = Math.min(window.innerWidth / (bw + 16), window.innerHeight / (bh + 16));
  box.style.transformOrigin = 'center center';
  box.style.transform = 'scale(' + Math.max(0.2, Math.min(2.5, s)) + ')';
}
window.addEventListener('resize', fitBox);

// ---- Mover: se arrastra la propia ruleta (sin barra). Distingue click (cerrar) de arrastre (mover). ----
let dg = null;              // { sx, sy, moved } mientras se arrastra
let rz = null;             // { x, y, w, h } mientras se redimensiona
let swallowClick = false;  // si venías arrastrando, no dejes que el click cierre la ruleta
document.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  if (e.target.closest('#grip')) return;         // el grip maneja su propio resize
  // Arrastrable desde la ruleta real (.sqcr-box) o desde el preview del modo posicionar (#possample).
  if (!e.target.closest('.sqcr-box') && !e.target.closest('#possample')) return;
  dg = { sx:e.screenX, sy:e.screenY, moved:false };
  ipcRenderer.send('drag-start', { mx:e.screenX, my:e.screenY });
});
// ---- Redimensionar (grip esquina) ----
$('grip').addEventListener('mousedown', e => { rz = { x:e.screenX, y:e.screenY, w:window.innerWidth, h:window.innerHeight }; e.preventDefault(); e.stopPropagation(); });
const endPointer = () => {
  if (dg){ ipcRenderer.send('drag-end'); if (dg.moved){ swallowClick = true; setTimeout(() => { swallowClick = false; }, 60); } dg = null; }
  if (rz){ rz = null; ipcRenderer.send('bs-resize-end'); }
};
window.addEventListener('mousemove', e => {
  // Se soltó el mouse FUERA de la ventana (no llegó el mouseup): termina. Antes la ventana seguía
  // agrandándose/moviéndose cada vez que pasaba el mouse, hasta cubrir la pantalla.
  if ((dg || rz) && !(e.buttons & 1)) return endPointer();
  if (dg){
    if (!dg.moved && Math.abs(e.screenX - dg.sx) + Math.abs(e.screenY - dg.sy) > 4) dg.moved = true;
    if (dg.moved) ipcRenderer.send('drag-move', { mx:e.screenX, my:e.screenY });
  } else if (rz){
    ipcRenderer.send('bs-resize', { w: rz.w + (e.screenX - rz.x), h: rz.h + (e.screenY - rz.y) });
  }
});
window.addEventListener('mouseup', endPointer);
// Bloquea el click de cierre si el mouseup venía de un arrastre (fase de captura, antes que el overlay).
window.addEventListener('click', e => { if (swallowClick){ swallowClick = false; e.stopPropagation(); e.preventDefault(); } }, true);

ipcRenderer.on('bs-event', (_e, ev) => {
  cleanupRoulette();   // borra cualquier ruleta/notif anterior que haya quedado
  setChrome(false);
  const from = ev.from || 'Alguien', castigo = ev.castigo || 'Reverse';
  const audio = new Audio(AUDIO); audio.preload = 'auto'; curAudio = audio;
  audio.volume = (ev.volume != null) ? Math.max(0, Math.min(1, ev.volume)) : 0.8;
  if (ev.mode === 'roulette'){
    // Fuera de partida: precarga TODO (círculo de carga) y arranca audio+ruleta juntos.
    SQCRoulette.loading(true);
    Promise.all([ SQCRoulette.waitAudio(audio), SQCRoulette.preloadImages(IMG) ]).then(() => {
      SQCRoulette.loading(false);
      try { audio.currentTime = 0; audio.play().catch(()=>{}); } catch(e){}
      SQCRoulette.show({ castigo, imgBase: IMG, audioUrl: AUDIO, audio, champIcon: ev.champIcon, champName: ev.champ,
        title: shellTitle(from), subtitle: 'De ' + from + ' para ti', onDone: done });
      setChrome(false);   // sin grip: la ventana es click-through (se mueve en "Posicionar overlays")
      // Re-escala en varios momentos (el layout/imagenes tardan un frame) para que no salga cortada.
      [0, 120, 300, 700].forEach(t => setTimeout(fitBox, t));
      document.querySelectorAll('.sqcr-box img').forEach(img => { if (!img.complete) img.addEventListener('load', fitBox, { once: true }); });
      setTimeout(done, 9000);   // auto-cierre de respaldo
    });
  } else {
    // En partida: notificación pequeña en la esquina (sin ruleta, sin mover/resize).
    SQCRoulette.waitAudio(audio).then(() => {
      try { audio.currentTime = 0; audio.play().catch(()=>{}); } catch(e){}
      setTimeout(() => {
        $('ni').src = IMG + (SLUG[castigo] || 'reverse') + '.png';
        $('nt').innerHTML = '🛡 <b>' + escH(from) + '</b> te lanzó una Blue Shell';
        $('nc').textContent = castigo + (ev.champ ? ' — ' + ev.champ : '');
        $('notif').style.display = 'flex';
      }, 4140);
      setTimeout(done, 4140 + 7000);   // se cierra sola ~7s después de aparecer
    });
  }
});
