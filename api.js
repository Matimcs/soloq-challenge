/* Helper de API compartido. Guarda el JWT y hace las llamadas al backend. */
window.SQC = (function(){
  // Aviso legal al pie de cada página (lo piden las reglas de Riot para competencias y proyectos de la comunidad).
  // No se agrega dentro de iframes (p. ej. Equipo dentro de Herramientas) para no duplicarlo.
  (function addLegal(){
    if (window.top !== window || document.getElementById('sqc-legal')) return;
    const put = () => { if (document.getElementById('sqc-legal')) return; const f = document.createElement('footer'); f.id = 'sqc-legal';
      f.style.cssText = 'max-width:900px;margin:40px auto 24px;padding:16px 16px 0;border-top:1px solid rgba(255,255,255,.08);font-size:11.5px;line-height:1.55;color:rgba(255,255,255,.45);text-align:center';
      f.innerHTML = 'SoloQ Challenge es una competencia comunitaria independiente: <b>no es un evento oficial de Riot Games</b> y no está respaldada ni patrocinada por Riot Games, ni refleja las opiniones de Riot Games o de quienes participan oficialmente en la producción o gestión de sus propiedades. Riot Games, League of Legends y todas las propiedades asociadas son marcas comerciales o marcas registradas de Riot Games, Inc.';
      document.body.appendChild(f); };
    if (document.body) put(); else document.addEventListener('DOMContentLoaded', put);
  })();
  // Ranked interno: por ahora SOLO para jugadores de la organización (el link se oculta al resto).
  // Lo mismo para todo lo marcado con .sqc-org-only (Blue Shells y MMR estimado, por ahora).
  try { const st = document.createElement('style'); st.textContent = 'html:not(.sqc-org) .sqc-org-only{ display:none !important; }'; (document.head || document.documentElement).appendChild(st); } catch (e) {}
  // Pinta "org" al instante con la sesión guardada (sin esperar a la API); mountNav lo confirma después.
  try { const u = JSON.parse(localStorage.getItem('sqc_user') || 'null'); if (localStorage.getItem('sqc_token') && u && u.external !== true) document.documentElement.classList.add('sqc-org'); } catch (e) {}
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  const TOKEN_KEY = 'sqc_token';
  const token = () => localStorage.getItem(TOKEN_KEY);
  const setToken = t => localStorage.setItem(TOKEN_KEY, t);
  const clearToken = () => { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem('sqc_admin'); localStorage.removeItem('sqc_user'); localStorage.removeItem('sqc_me'); };

  async function api(path, { method = 'GET', body } = {}){
    const res = await fetch('/api' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token() ? { Authorization: 'Bearer ' + token() } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null; try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error((data && data.error) || ('Error ' + res.status));
    return data;
  }
  // Devuelve el usuario actual (o null si no hay sesión válida)
  // La sesión SOLO se borra si el servidor dice que es inválida (401: contraseña cambiada, cuenta borrada).
  // Si no hay internet o el servidor está reiniciando/despertando, se reintenta y la sesión se conserva.
  async function me(){
    if (!token()) return null;
    for (let i = 0; i < 3; i++){
      try {
        const res = await fetch('/api/me', { headers: { Authorization: 'Bearer ' + token() } });
        if (res.status === 401){ clearToken(); return null; }
        if (res.ok){
          const d = await res.json();
          if (d && d.token) setToken(d.token);   // renovación automática: la sesión no vence mientras se use
          if (d && d.user){ try { localStorage.setItem('sqc_me', JSON.stringify(d.user)); } catch (e) {} return d.user; }
        }
      } catch (e) {}
      if (i < 2) await new Promise(r => setTimeout(r, 1500 * (i + 1)));   // reintenta (no espera tras el último)
    }
    try { return JSON.parse(localStorage.getItem('sqc_me') || 'null'); } catch (e) { return null; }   // sin respuesta: el último perfil conocido
  }
  function logout(){ clearToken(); }

  // Pinta la navbar según la sesión: revela Blue Shells/Tickets/Admin y
  // convierte "Iniciar sesión" en la píldora de usuario (avatar + nickname).
  function paintNav(user){
    const g = id => document.getElementById(id);
    const acc = g('nav-account'), logout = g('logout');
    document.documentElement.classList.toggle('sqc-logged', !!user);   // publicidad y demás cosas solo con sesión
    document.documentElement.classList.toggle('sqc-org', !!(user && !user.external));   // jugador de la org (ve Ranked)
    if (user){
      // Blue Shells y Tickets ocultos por ahora (se re-activan quitando este comentario):
      // ['nav-blueshell','nav-ticket'].forEach(id => { const e = g(id); if (e) e.style.display = ''; });
      // Botón "Descargar app" (overlay): por ahora solo jugadores de la organización (no externos) — se inyecta en la navbar.
      const nr = document.querySelector('.nav-right');
      if (nr && !user.external && !g('nav-download')){
        const dl = document.createElement('a');
        dl.id = 'nav-download'; dl.className = 'download-pill';
        dl.href = 'descargar.html';
        dl.title = 'Descargar el overlay de escritorio';
        dl.textContent = '⬇ Descargar app';
        nr.insertBefore(dl, nr.firstChild);
      }
      if (user.isAdmin){ const a = g('nav-admin'); if (a) a.style.display = ''; localStorage.setItem('sqc_admin','1'); }
      else localStorage.removeItem('sqc_admin');
      // Cachea el perfil para pintar la píldora al instante en la próxima página (sin flash).
      localStorage.setItem('sqc_user', JSON.stringify({ nickname:user.nickname, avatar:user.avatar || null, isAdmin: !!user.isAdmin, external: !!user.external }));
      if (acc){
        acc.className = 'user-pill'; acc.href = 'perfil.html';
        acc.innerHTML = (user.avatar
          ? '<img class="uava" src="' + esc(user.avatar) + '">'
          : '<span class="uava">' + esc((user.nickname || '?').slice(0,1).toUpperCase()) + '</span>')
          + '<span>' + esc(user.nickname) + '</span>';
      }
      if (logout){ logout.style.display = ''; logout.onclick = () => { clearToken(); location.href = 'index.html'; }; }
    } else {
      if (acc){ acc.className = 'login-pill'; acc.href = 'cuenta.html'; acc.textContent = 'Iniciar sesión'; }
      if (logout) logout.style.display = 'none';
      const dl = g('nav-download'); if (dl) dl.remove();
      localStorage.removeItem('sqc_user');
    }
  }
  // Para páginas públicas: obtiene la sesión y pinta la navbar sola.
  async function mountNav(){ try { paintNav(await me()); } catch { paintNav(null); } navBadges(); }
  // Revelado optimista e inmediato (sin esperar la API) para evitar el parpadeo:
  // si hay token, muestra Blue Shells/Tickets ya; Admin si el flag está guardado.
  function preNav(){
    if (!token()) return;
    try { const u = JSON.parse(localStorage.getItem('sqc_user') || 'null'); if (u) paintNav(u); } catch {}
  }

  // Badges rojos de la navbar (Live Games = partidas en vivo; Encuentros = nuevos sin ver).
  function setBadge(id, n){ const el = document.getElementById(id); if (!el) return; el.textContent = n > 99 ? '99+' : n; el.style.display = n > 0 ? '' : 'none'; }
  async function navBadges(data){
    let live = 0, ends = [], recSig, recEnd;
    if (data){ live = Array.isArray(data.liveGames) ? data.liveGames.length : 0; ends = Array.isArray(data.encounters) ? data.encounters.map(e => e.end || 0) : []; }
    else { try { const r = await fetch('/api/nav-counts'); if (r.ok){ const d = await r.json(); live = d.live || 0; ends = d.encEnds || []; recSig = d.recSig; recEnd = d.recEnd; } } catch {} }
    let seen = 0; try { seen = Number(localStorage.getItem('sqc_enc_lastseen') || 0) || 0; } catch {}
    setBadge('nav-live-count', live);
    setBadge('nav-enc-count', ends.filter(t => t > seen).length);
    if (recSig !== undefined) updateRecBadge(recSig, recEnd);   // solo cuando vino de /api/nav-counts
  }
  // Badge de récords nuevos en el link "Estadísticas": cuenta las categorías cuyo top-5 cambió desde
  // la última vez que viste los récords Y cuya partida más reciente es posterior a esa visita. Sin la
  // fecha, cualquier recálculo que reordenara partidas antiguas (p.ej. tras un deploy) avisaba en falso.
  function updateRecBadge(recSig, recEnd){
    if (!recSig || Object.keys(recSig).length === 0) return;   // aún no se han calculado los récords
    const sigStr = JSON.stringify(recSig);
    let seen = '', at = 0;
    try { seen = localStorage.getItem('sqc_rec_seen2') || ''; at = Number(localStorage.getItem('sqc_rec_seen_at')) || 0; } catch {}
    if (!seen && sigStr){ try { localStorage.setItem('sqc_rec_seen2', sigStr); } catch {} seen = sigStr; }   // 1ra vez: guarda sin avisar
    if (!at){ at = Date.now(); try { localStorage.setItem('sqc_rec_seen_at', String(at)); } catch {} }
    let n = 0;
    if (sigStr && seen && sigStr !== seen && recEnd){ try { const old = JSON.parse(seen); for (const k in recSig){ if (recSig[k] !== old[k] && (recEnd[k] || 0) > at) n++; } } catch { n = 0; } }
    document.querySelectorAll('a[href="estadisticas.html"]').forEach(link => {
      let b = link.querySelector('.nav-rec-badge');
      if (n > 0){ if (!b){ b = document.createElement('span'); b.className = 'nav-badge nav-rec-badge'; link.appendChild(b); } b.textContent = n > 9 ? '9+' : String(n); b.style.display = ''; }
      else if (b){ b.style.display = 'none'; }
    });
  }

  return { api, token, setToken, clearToken, me, logout, paintNav, mountNav, preNav, navBadges };
})();

/* Colas (5v5 y Ranked): si estás buscando partida y te vas a otra página del sitio, esta página sigue la
   cola (así no te saca por inactivo) y, si sale partida por aceptar, te lleva a la página de la cola. */
(function(){
  const path = location.pathname.toLowerCase();
  const onRanked = /\/ranked(\.html)?$/.test(path), onTools = /\/herramientas(\.html)?$/.test(path) && !onRanked;
  if (/\/draft(\.html)?$/.test(path) || /\/equipo(\.html)?$/.test(path) && window.top !== window) return;
  const flag = k => { try { return localStorage.getItem(k) === '1'; } catch (e) { return false; } };
  const clear = k => { try { localStorage.removeItem(k); } catch (e) {} };
  async function tick(){
    if (!window.SQC || !SQC.token || !SQC.token()) return;
    if (!onTools && flag('sqc_fvq_on')){
      try { const s = await SQC.api('/5v5/queue');
        if (s.pending && !s.pending.iAccepted) { location.href = 'herramientas.html#fv'; return; }
        if (!s.inQueue && !s.pending) clear('sqc_fvq_on'); } catch (e) {}
    }
    if (!onRanked && flag('sqc_rkq_on')){
      try { const s = await SQC.api('/ranked/state');
        if (s.pending && !s.pending.iAccepted) { location.href = 'ranked.html'; return; }
        if (s.me && !(s.queue && s.queue.inQueue) && !s.pending) clear('sqc_rkq_on'); } catch (e) {}
    }
  }
  setInterval(tick, 2500); setTimeout(tick, 800);
})();
