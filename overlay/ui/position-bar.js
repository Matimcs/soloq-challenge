const ipcRenderer = window.sqc;   // puente seguro (preload.js): solo los canales permitidos
document.getElementById('done').addEventListener('click', () => ipcRenderer.send('pos-done'));
document.getElementById('reset').addEventListener('click', () => ipcRenderer.send('pos-reset'));
