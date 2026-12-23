const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
let a = null;
ipcRenderer.on('play-audio', (_e, m) => {
  try {
    if (a){ try { a.pause(); } catch(e){} }
    a = new Audio(m.audio);
    a.volume = (m.volume != null) ? Math.max(0, Math.min(1, m.volume)) : 0.9;
    a.play().catch(()=>{});
  } catch(e){}
});
