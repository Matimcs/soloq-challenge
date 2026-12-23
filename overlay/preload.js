// Puente entre las ventanas y el programa. Las ventanas NO tienen acceso al sistema (sin Node, aisladas y en sandbox):
// solo pueden usar estos mensajes. Para agregar uno nuevo hay que sumarlo aquí.
const { contextBridge, ipcRenderer } = require('electron');
const SEND = new Set(['drag-start', 'drag-move', 'drag-end', 'resize', 'bs-resize', 'bs-resize-end', 'enter-positioning', 'pos-done', 'pos-reset', 'zoom-delta',
  'setting', 'reset-pos', 'open-site', 'open-app-folder', 'check-updates', 'close-all', 'quit-app', 'bs-done', 'msg-done', 'upd-install', 'link-start', 'link-remove']);
const INVOKE = new Set(['get-settings', 'get-version', 'get-ranking', 'reset-defaults', 'link-status']);
const ON = new Set(['data', 'position', 'panel-shown', 'bs-event', 'bs-hide', 'bs-sample', 'admin-msg', 'play-audio', 'upd', 'link']);
contextBridge.exposeInMainWorld('sqc', {
  send: (ch, arg) => { if (SEND.has(ch)) ipcRenderer.send(ch, arg); },
  invoke: ch => INVOKE.has(ch) ? ipcRenderer.invoke(ch) : Promise.reject(new Error('canal no permitido')),
  on: (ch, fn) => { if (ON.has(ch)) ipcRenderer.on(ch, (_e, arg) => fn(null, arg)); },   // no se entrega el evento real
});
