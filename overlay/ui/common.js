// Común a todas las ventanas del overlay.
// esc: todo texto que venga de la red pasa por aquí antes de ir a innerHTML.
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
// Imagen que no carga: se oculta (antes era onerror="…" en cada <img>, pero la política de seguridad no permite código dentro del HTML).
document.addEventListener('error', e => { const t = e.target; if (t && t.tagName === 'IMG'){ if (t.dataset.err === 'none') t.style.display = 'none'; else t.style.visibility = 'hidden'; } }, true);
document.addEventListener('load', e => { const t = e.target; if (t && t.tagName === 'IMG') t.style.visibility = ''; }, true);
