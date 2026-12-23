const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
const $ = id => document.getElementById(id);
const CREST = t => { const n = t || 'UNRANKED'; return new URL(`assets/ranks/Season_2023_-_${n.charAt(0)+n.slice(1).toLowerCase()}.webp`, location.href).href; };
const FIXCHAMP = { FiddleSticks: 'Fiddlesticks' };   // match-v5 vs Data Dragon
const CH = (v,c) => (v && c) ? `https://ddragon.leagueoflegends.com/cdn/${v}/img/champion/${FIXCHAMP[c]||c}.png` : '';
const TIER = { GRANDMASTER:'GM', CHALLENGER:'CHALL' };

let latest = null, state = 0;   // 0 TORNEO · 1 SESIÓN · 2 ÚLTIMAS · 3 OBJETIVO (si no es #1)
function renderRight(){
  if (!latest || !latest.connected){ $('pright').innerHTML = ''; return; }
  const d = latest;
  let s = state; if (s === 3 && !d.target) s = 0;
  if (s === 0){
    const g = d.torneo || { w:0, l:0 }; const t = g.w + g.l; const wr = t ? Math.round(g.w/t*100) : 0;
    $('pright').innerHTML = `<div class="rlabel">Torneo</div><div class="rwl"><span class="w">${esc(g.w)}W</span> · <span class="l">${esc(g.l)}L</span></div><div class="rsub" style="color:var(--muted)">${wr}% WR</div>`;
  } else if (s === 1){
    const x = d.session || { w:0, l:0, lp:0 }; const col = x.lp>=0?'var(--up)':'var(--down)';
    $('pright').innerHTML = `<div class="rlabel">Sesión</div><div class="rwl"><span class="w">${esc(x.w)}W</span> · <span class="l">${esc(x.l)}L</span></div><div class="rsub" style="color:${col}">${x.lp>=0?'+':''}${esc(x.lp)} LP</div>`;
  } else if (s === 2){
    const rec = (d.recent || []).slice(0,5);
    const imgs = rec.length ? rec.map(g => `<img class="rg ${g.remake?'rmk':g.win?'win':'loss'}" title="${g.remake?'Remake':''}" src="${esc(CH(d.ddVer,g.champ))}">`).join('') : '<span style="font-size:11px;color:var(--muted)">—</span>';
    $('pright').innerHTML = `<div class="rlabel">Últimas</div><div class="recent">${imgs}</div>`;
  } else {
    const t = d.target;
    $('pright').innerHTML = `<div class="rlabel">Objetivo</div><div class="robj">${esc(t.name)}</div><div class="rsub" style="color:var(--gold)">a ${esc(t.lp)} LP</div>`;
  }
}

let positioning = false;   // en modo posicionar, ignora 'data' para que el ejemplo no se borre
ipcRenderer.on('data', (_e, d) => {
  if (positioning) return;
  latest = d;
  $('dot').classList.toggle('on', !!d.connected);
  if (!d.connected){
    $('name').textContent = 'Abre el cliente de LoL';
    $('tier').textContent=''; $('lp').textContent=''; $('pos').textContent='';
    $('crest').style.display='none'; renderRight(); return;
  }
  $('name').textContent = d.name || '—';
  $('crest').style.display = (d.tier && d.tier!=='UNRANKED') ? '' : 'none';
  if (d.tier && d.tier!=='UNRANKED') $('crest').src = CREST(d.tier);
  $('tier').textContent = (TIER[d.tier]||d.tier||'') + (d.div?' '+d.div:'');
  $('lp').textContent = `${d.lp} LP`;
  $('pos').textContent = d.pos ? `#${d.pos} ${d.elo}` : '';

  const chal = d.challengeInGame || [], cn = $('chal');
  if (chal.length){
    cn.style.display = 'flex';
    cn.innerHTML = `<span class="lbl">⚔ Del challenge:</span> ` +
      chal.map(c => `<span class="${c.ally?'ally':'enemy'}">${esc(c.name)}${c.ally?' (aliado)':' (rival)'}</span>`).join(', ');
  } else cn.style.display = 'none';

  // Jugadores de TORNEO en tu partida (con la abreviatura del equipo).
  const tour = d.tourneyInGame || [], tn = $('tour');
  if (tour.length){
    tn.style.display = 'flex';
    tn.innerHTML = `<span class="lbl">🏆 De torneo:</span> ` +
      tour.map(t => `<span class="${t.ally?'ally':'enemy'}" title="${esc(t.team)}">${esc(t.name)} <b>(${esc(t.tag||'?')})</b>${t.ally?' (aliado)':' (rival)'}</span>`).join(', ');
  } else tn.style.display = 'none';

  // Jugadores ETIQUETADOS (PRO / Streamer / Competitivo).
  const tagged = d.taggedInGame || [], gn = $('tagged');
  if (tagged.length){
    gn.style.display = 'flex';
    gn.innerHTML = `<span class="lbl">🎬 Etiquetados:</span> ` +
      tagged.map(t => `<span class="${t.ally?'ally':'enemy'}">${esc(t.name)}${t.champ ? ' · ' + esc(t.champ) : ''} <b>(${esc(t.tag)})</b>${t.ally?' (aliado)':' (rival)'}</span>`).join(', ');
  } else gn.style.display = 'none';

  renderRight();
});
setInterval(() => { const n = (latest && latest.target) ? 4 : 3; state = (state+1)%n; renderRight(); }, 3000);

const card = $('drag');
new ResizeObserver(() => ipcRenderer.send('resize', Math.ceil(card.getBoundingClientRect().height) + 4)).observe(card);
let dragging = false;
card.addEventListener('mousedown', e => { dragging=true; ipcRenderer.send('drag-start',{mx:e.screenX,my:e.screenY}); e.preventDefault(); });
// Si se soltó el mouse FUERA de la ventana no llega el mouseup: sin botón apretado, el arrastre termina (si no, la ventana seguía al cursor).
window.addEventListener('mousemove', e => { if(!dragging) return; if(!(e.buttons & 1)){ dragging=false; ipcRenderer.send('drag-end'); return; } ipcRenderer.send('drag-move',{mx:e.screenX,my:e.screenY}); });
window.addEventListener('mouseup', () => { if(dragging){ dragging=false; ipcRenderer.send('drag-end'); } });

// ---- Modo posicionar: muestra un ejemplo y activa el grip de redimensionar (zoom) ----
ipcRenderer.on('position', (_e, on) => {
  positioning = !!on;
  document.body.classList.toggle('positioning', !!on);
  if (on){
    $('dot').classList.add('on');
    $('crest').style.display = '';
    $('name').textContent = 'Tu nick';
    $('tier').textContent = 'Diamante II'; $('lp').textContent = '45 LP';
    $('pos').textContent = '#12 en el ranking';
    $('pright').innerHTML = '<div class="rlabel">Torneo</div><div class="rwl"><span class="w">12W</span> · <span class="l">3L</span></div><div class="rsub" style="color:var(--muted)">80% WR</div>';
    try { $('crest').src = CREST('DIAMOND'); $('crest').style.visibility = 'visible'; } catch(e){}
    ['chal','tour','tagged'].forEach(id => { const e2=$(id); if(e2) e2.style.display='none'; });
  }
});
const posgrip = $('posgrip');
if (posgrip){ let sy=0;
  const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); };
  // sin botón apretado (se soltó fuera de la ventana) = fin del redimensionado; si no, seguía agrandándose al pasar el mouse
  const mv = e => { if (!(e.buttons & 1)) return up(); const dz = (e.screenY - sy)/260; sy = e.screenY; if (dz) ipcRenderer.send('zoom-delta', dz); };
  posgrip.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); sy=e.screenY;
    document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up); });
}
