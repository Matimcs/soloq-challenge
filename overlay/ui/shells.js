const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
const $ = id => document.getElementById(id);
let castigos = [], idx = 0, me = 'tú';

function render(){
  const body = $('body');
  if (!castigos.length){
    body.innerHTML = `<div class="cast-ic empty">–</div><div class="cast-txt"><div class="lb">Estado</div><div class="val ok">Sin castigo actual</div></div>`;
    return;
  }
  const n = castigos.length, cur = idx % n, c = castigos[cur];
  const hd = n > 1 ? `CASTIGO ACTUAL ${cur + 1}/${n}` : 'CASTIGO ACTUAL';
  const img = c.img
    ? `<img class="cast-img" src="${esc(c.img)}" data-err="none">`
    : `<div class="cast-ic empty">?</div>`;
  const rcv = ((c.to || me) + '').split('#')[0];
  const snd = c.from ? c.from.split('#')[0] : null;
  const arrow = snd
    ? `<div class="cast-arrow"><span class="from">${esc(snd)}</span><span class="ar">→</span><span class="to">${esc(rcv)}</span></div>`
    : `<div class="cast-arrow"><span class="to">${esc(rcv)}</span></div>`;
  body.innerHTML = `${img}<div class="cast-txt"><div class="cast-hd">${hd}</div>${arrow}<div class="cast-name"><span class="cast-name-inner">${esc(c.name)}</span></div></div>`;
  // marquee del nombre si no cabe
  const cont = body.querySelector('.cast-name'), inner = body.querySelector('.cast-name-inner');
  if (cont && inner){
    const over = inner.scrollWidth - cont.clientWidth;
    if (over > 2){
      inner.style.setProperty('--shift', `-${over}px`);
      inner.style.animationDuration = Math.max(5, over / 16 + 4) + 's';
      inner.classList.add('scroll');
    }
  }
}

let positioning = false;   // en modo posicionar, ignora 'data' para que el ejemplo no se borre
ipcRenderer.on('data', (_e, d) => {
  if (positioning) return;
  me = (d && d.name) || 'tú';
  const next = (d && d.castigos) || [];
  if (JSON.stringify(next.map(c=>c.name)) !== JSON.stringify(castigos.map(c=>c.name))) idx = 0;
  castigos = next;
  render();
});

// rota entre castigos cada 3s si hay más de uno
setInterval(() => { if (castigos.length > 1){ idx = (idx + 1) % castigos.length; render(); } }, 5000);

const wrap = $('drag');
new ResizeObserver(() => ipcRenderer.send('resize', Math.ceil(wrap.getBoundingClientRect().height) + 26)).observe(wrap);
let dragging = false;
wrap.addEventListener('mousedown', e => { dragging=true; ipcRenderer.send('drag-start',{mx:e.screenX,my:e.screenY}); e.preventDefault(); });
// Si se soltó el mouse FUERA de la ventana no llega el mouseup: sin botón apretado, el arrastre termina (si no, la ventana seguía al cursor).
window.addEventListener('mousemove', e => { if(!dragging) return; if(!(e.buttons & 1)){ dragging=false; ipcRenderer.send('drag-end'); return; } ipcRenderer.send('drag-move',{mx:e.screenX,my:e.screenY}); });
window.addEventListener('mouseup', () => { if(dragging){ dragging=false; ipcRenderer.send('drag-end'); } });

// ---- Modo posicionar: ejemplo + grip de redimensionar ----
ipcRenderer.on('position', (_e, on) => {
  positioning = !!on;
  document.body.classList.toggle('positioning', !!on);
  if (on){ castigos = [{ name:'Sin Flash', from:'Un admin', to:'tú', img:null }]; idx = 0; render(); }
});
const posgrip = $('posgrip');
if (posgrip){ let sy=0;
  const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); };
  // sin botón apretado (se soltó fuera de la ventana) = fin del redimensionado; si no, seguía agrandándose al pasar el mouse
  const mv = e => { if (!(e.buttons & 1)) return up(); const dz = (e.screenY - sy)/260; sy = e.screenY; if (dz) ipcRenderer.send('zoom-delta', dz); };
  posgrip.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); sy=e.screenY;
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up); });
}

render();
