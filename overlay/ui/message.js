const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
let audio = null;
function done(){ clearTimeout(window._t); if (audio){ try{ audio.pause(); }catch(e){} audio=null; } ipcRenderer.send('msg-done'); }
ipcRenderer.on('admin-msg', (_e, m) => {
  document.getElementById('msg').textContent = m.text || (m.audio ? '🎤 Mensaje de voz' : '');
  const card = document.getElementById('card'), spk = document.getElementById('spk');
  document.getElementById('who').textContent = m.who || 'Mensaje del admin';   // también se usa para avisos del overlay
  spk.textContent = m.icon || '🔊';
  card.classList.remove('in'); void card.offsetWidth; card.classList.add('in');
  if (audio){ try{ audio.pause(); }catch(e){} audio=null; }
  spk.classList.remove('playing');
  let closeMs = m.ms || (m.text ? 7000 : 6000);
  if (m.audio){
    try {
      audio = new Audio(m.audio); audio.volume = (m.volume!=null) ? Math.max(0,Math.min(1,m.volume)) : 0.9;
      spk.classList.add('playing');
      audio.play().catch(()=>{});
      audio.onended = () => { spk.classList.remove('playing'); setTimeout(done, 2500); };
      closeMs = 30000;   // respaldo por si el audio no dispara 'ended'
    } catch(e){}
  }
  clearTimeout(window._t); window._t = setTimeout(done, closeMs);
});
