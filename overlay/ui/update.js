const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
let clickable = false;
ipcRenderer.on('upd', (_e, d) => {
  document.getElementById('s').textContent = d.text || '';
  const bw = document.getElementById('barwrap'), b = document.getElementById('bar');
  if (d.pct != null){ bw.style.display = 'block'; b.style.width = Math.max(0, Math.min(100, d.pct)) + '%'; }
  else { bw.style.display = 'none'; }
  clickable = !!d.clickable;
  document.body.classList.toggle('clickable', clickable);
});
// Fallback de instalación manual: si la tarjeta está en modo clicable, un clic abre el instalador.
document.querySelector('.card').addEventListener('click', () => { if (clickable) ipcRenderer.send('upd-install'); });
