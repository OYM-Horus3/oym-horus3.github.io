// O&M Horus III · Control de mantenimiento de la PFV Horus III
// Autor y desarrollador: Mariano De Jesús Rodríguez Cartajena (Subgerente de O&M, Horus Energy · Grupo Onyx)
// © 2026 Mariano De Jesús Rodríguez Cartajena. Ver README.md (Autoría y derechos de autor).
import { createClient } from './vendor/supabase.mjs'; // supabase-js 2.120.0 (incluida en la app para funcionar sin internet)
import { SUPABASE_URL, SUPABASE_KEY, APP_VERSION, BUCKET, VAPID_PUBLIC, CONTRATO_S01 } from './config.js';
import { kv, outbox, fotos, borrarTodo } from './local.js';
import { esc, uuid, hoyGT, semanaISO, lunesISO, semanaContrato, rangoSemana, fechaHora, comprimir, ubicacion, toast as toastBase } from './util.js';

// 0.24.1 · si el servidor responde 401 (sesión vencida o invalidada), se renueva la sesión una vez y se reintenta;
// si no se puede, se pide ingresar de nuevo en lugar de enviar la acción como anónimo
let _sesionPerdida = false;
// tras cerrarse la sesión no se muestra el error técnico del servidor (ya se pidió ingresar de nuevo)
const toast = (m, t) => { if (_sesionPerdida && /permission denied|JWT|401|not authorized/i.test(String(m))) return; return toastBase(m, t); };
async function fetchConSesion(input, init = {}) {
  const r = await fetch(input, init);
  const url = typeof input === 'string' ? input : input.url;
  if (r.status === 401 && /\/(rest|storage)\/v1\//.test(url) && S.user && !_sesionPerdida) {
    const { data, error } = await sb.auth.refreshSession();
    if (!error && data?.session && data.session.user.id === S.user.id) {
      const h = new Headers(init.headers || {}); h.set('Authorization', 'Bearer ' + data.session.access_token);
      return fetch(input, { ...init, headers: h });
    }
    sesionPerdida();
  }
  return r;
}
function sesionPerdida() {
  if (_sesionPerdida) return;
  _sesionPerdida = true; S.user = null; S.yo = null;
  sb.auth.signOut({ scope: 'local' }).catch(() => {});
  vistaLogin('Su sesión se cerró. Ingrese de nuevo: los registros que no se han subido se conservan en este equipo.');
}
const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true }, global: { fetch: fetchConSesion } });
const $app = document.getElementById('app');

// ------------------------------------------------------------------ estado
const S = {
  user: null, yo: null,
  tareas: new Map(), checklists: new Map(), equipos: new Map(),
  prog: [], rechazadas: [], avisos: [], matrices: new Map(), areas: new Map(), personas: new Map(), correctivos: [], porAprobar: 0,
  pendientes: 0, sincronizando: false, ultimaSync: null,
  semana: semanaISO(),
  borrador: null,          // registro en edición
};
const online = () => navigator.onLine;

// ------------------------------------------------------------------ caché
async function guardarCache() {
  await kv.set('cache', {
    yo: S.yo, tareas: [...S.tareas.values()], checklists: [...S.checklists.values()],
    equipos: [...S.equipos.values()], prog: S.prog, rechazadas: S.rechazadas, avisos: S.avisos,
    semana: S.semana, ultimaSync: S.ultimaSync,
    personas: [...S.personas.values()], correctivos: S.correctivos, porAprobar: S.porAprobar,
    matrices: [...S.matrices], areas: [...S.areas.values()],
  });
}
async function leerCache() {
  const c = await kv.get('cache');
  if (!c) return false;
  S.yo = c.yo; S.prog = c.prog || []; S.rechazadas = c.rechazadas || []; S.avisos = c.avisos || [];
  S.tareas = new Map((c.tareas || []).map(t => [t.id, t]));
  S.checklists = new Map((c.checklists || []).map(x => [x.id, x]));
  S.equipos = new Map((c.equipos || []).map(e => [e.id, e]));
  S.ultimaSync = c.ultimaSync;
  S.personas = new Map((c.personas || []).map(x => [x.id, x]));
  S.correctivos = c.correctivos || []; S.porAprobar = c.porAprobar || 0;
  S.matrices = new Map(c.matrices || []); S.areas = new Map((c.areas || []).map(x => [x.id, x]));
  return !!S.yo;
}

// ------------------------------------------------------------------ descarga de datos
async function descargar() {
  if (!online() || !S.user) return;
  const { data: yo, error: e1 } = await sb.from('personas').select('*').eq('auth_id', S.user.id).maybeSingle();
  if (e1) throw e1;
  if (!yo) throw new Error('Su acceso no está activo (dado de baja, vencido o sin persona asignada). Consulte al administrador de la app.');
  S.yo = yo;
  S.semana = semanaISO();
  const { anio, semana } = S.semana;
  const [t, c, i, e, p, r, a, pe, co, pa, mx, ar] = await Promise.all([
    sb.from('tareas_plan').select('id,codigo,seccion,actividad,frecuencia,veces_semana,area_id,responsable_texto,asignacion,tipo_equipo,checklist_id,acepta_captura,cubierta_por,ruta,semanas,duracion_semanas,foto_dias').eq('activo', true),
    sb.from('checklists').select('id,codigo,nombre,tipo_equipo,notas,version,activo'),   // también las versiones anteriores, para el historial
    sb.from('checklist_items').select('*').order('numero'),
    sb.from('equipos').select('id,codigo,tipo,ubicacion_id,grupo').eq('activo', true),
    sb.from('programacion').select('*')
      .or(`and(anio.eq.${anio},semana_iso.eq.${semana}),estado.eq.Atrasada,and(estado.eq.Pendiente,fin_ventana.gt.${finSemanaActual()},or(anio.lt.${anio},and(anio.eq.${anio},semana_iso.lt.${semana})))`).limit(5000),   // + ventanas de varias semanas que siguen abiertas
    sb.from('ejecuciones').select('id,programacion_id,resultado,observaciones,motivo_rechazo,aprobado_en,fin')
      .eq('persona_id', yo.id).eq('estado_aprob', 'Rechazada'),
    sb.from('notificaciones').select('*').order('creada_en', { ascending: false }).limit(50),
    sb.from('personas').select('id,codigo,nombre,apellido,puesto,rol,area_id,activo').eq('activo', true).order('nombre'),
    sb.from('correctivos').select('*, correctivo_equipos(equipo_id)').order('abierto_en', { ascending: false }).limit(300),
    sb.from('ejecuciones').select('id', { count: 'exact', head: true }).eq('estado_aprob', 'Pendiente').neq('persona_id', yo.id),
    sb.from('matrices').select('codigo,nombre').order('orden'),
    sb.from('areas').select('id,nombre,jefatura_id,supervisor_id'),
  ]);
  for (const x of [t, c, i, e, p, r, a, pe, co, pa, mx, ar]) if (x.error) throw x.error;
  S.matrices = new Map(mx.data.map(x => [x.codigo, x.nombre]));
  S.areas = new Map(ar.data.map(x => [x.id, x]));
  S.personas = new Map(pe.data.map(x => [x.id, x]));
  S.correctivos = co.data;
  S.porAprobar = ['tecnico', 'monitoreo'].includes(yo.rol) ? 0 : (pa.count || 0);
  S.tareas = new Map(t.data.map(x => [x.id, x]));
  const items = new Map();
  for (const it of i.data) { if (!items.has(it.checklist_id)) items.set(it.checklist_id, []); items.get(it.checklist_id).push(it); }
  for (const l of items.values()) for (const it of l) it.cubre = l.filter(x => x.igual_a === it.id).map(x => x.tarea_codigo);   // tareas del plan iguales a este punto
  S.checklists = new Map(c.data.map(x => [x.id, { ...x, items: items.get(x.id) || [] }]));
  S.equipos = new Map(e.data.map(x => [x.id, x]));
  // conserva el estado local de lo que aún no sube
  const enCola = new Set((await outbox.all()).map(o => o.programacion_id));
  S.prog = p.data.map(x => enCola.has(x.id) ? { ...x, estado: 'Ejecutada', _local: true } : x);
  S.rechazadas = r.data; S.avisos = a.data;
  S.ultimaSync = new Date().toISOString();
  await guardarCache();
}

// ------------------------------------------------------------------ sincronización
async function contarPendientes() { S.pendientes = (await outbox.all()).length; pintarBarra(); }

async function subirFoto(item, fid) {
  const f = await fotos.get(fid);
  if (!f || f.subida) return f;
  const ruta = `${item.anio}/S${String(item.semana).padStart(2, '0')}/${item.ejecucion_id}/${fid}.${f.tipoArchivo === 'png' ? 'png' : 'jpg'}`;
  const { error } = await sb.storage.from(BUCKET).upload(ruta, f.blob, { contentType: f.tipoArchivo === 'png' ? 'image/png' : 'image/jpeg', upsert: false });
  if (error && !/exists|Duplicate|409/i.test(error.message + (error.statusCode || ''))) throw error;
  f.subida = true; f.ruta = ruta;
  await fotos.put(f);
  return f;
}

async function sincronizar() {
  if (S.sincronizando || !online() || !S.yo) return;
  S.sincronizando = true; pintarBarra();
  let ok = 0, fallos = 0;
  try {
    const cola = (await outbox.all()).sort((a, b) => a.creado.localeCompare(b.creado));
    for (const item of cola) {
      if (item.persona && item.persona !== S.yo.id) continue;   // es de otra persona que usó este equipo: espera a que ella ingrese
      try {
        const subidas = [];
        for (const fid of item.fotos) subidas.push(await subirFoto(item, fid));
        let firmaRuta = null;
        if (item.firma) firmaRuta = (await subirFoto(item, item.firma)).ruta;

        if (item.tipo === 'ejecucion') {
          const { error } = await sb.from('ejecuciones').upsert({
            id: item.ejecucion_id, programacion_id: item.programacion_id, persona_id: S.yo.id,
            inicio: item.inicio, fin: item.fin, resultado: item.resultado, observaciones: item.observaciones || null,
            lat: item.gps?.lat ?? null, lon: item.gps?.lon ?? null, precision_m: item.gps?.precision ?? null,
            firma_ruta: firmaRuta,
          }, { onConflict: 'id' });
          if (error) throw error;
          if (item.respuestas?.length) {
            const { error: e2 } = await sb.from('checklist_respuestas').upsert(
              item.respuestas.map(r => ({ ejecucion_id: item.ejecucion_id, item_id: r.item_id, marca: r.marca ?? null,
                valor_numero: r.valor_numero ?? null, valor_texto: r.valor_texto ?? null, no_aplica: !!r.no_aplica })),
              { onConflict: 'ejecucion_id,item_id' });
            if (e2) throw e2;
          }
        } else if (item.tipo === 'correccion') {
          const { error } = await sb.from('ejecuciones')
            .update({ observaciones: item.observaciones, estado_aprob: 'Pendiente', ...(item.resultado ? { resultado: item.resultado } : {}) }).eq('id', item.ejecucion_id);
          if (error) throw error;
        }
        const evid = subidas.map(f => ({ id: f.id, ejecucion_id: item.ejecucion_id, ruta: f.ruta, tipo: f.tipo,
          tomada_en: f.tomada_en, lat: f.gps?.lat ?? null, lon: f.gps?.lon ?? null, subida_por: S.yo.id }));
        if (evid.length) {
          const { error: e3 } = await sb.from('evidencias').upsert(evid, { onConflict: 'id', ignoreDuplicates: true });
          if (e3) throw e3;
        }
        await outbox.del(item.id);
        for (const fid of [...item.fotos, item.firma].filter(Boolean)) await fotos.del(fid);
        ok++;
      } catch (err) {
        fallos++;
        item.error = err.message || String(err); item.intentos = (item.intentos || 0) + 1;
        await outbox.put(item);
      }
    }
    if (ok) await descargar();
  } catch (err) {
    console.warn(err);
  } finally {
    S.sincronizando = false;
    await contarPendientes();
    if (ok) toast(`${ok} registro${ok > 1 ? 's' : ''} sincronizado${ok > 1 ? 's' : ''}`, 'ok');
    if (fallos) toast(`${fallos} registro${fallos > 1 ? 's' : ''} no se pudo subir; se reintentará`, 'error');
    render();
  }
}

// ------------------------------------------------------------------ reglas de presentación
const tarea = p => S.tareas.get(p.tarea_id) || {};
const equipo = p => p.equipo_id ? S.equipos.get(p.equipo_id) : null;
const esGestor = () => S.yo && (['supervisor', 'jefatura'].includes(S.yo.rol) || S.yo.es_admin);
const esMonitoreo = () => S.yo?.rol === 'monitoreo';

function visibleParaMi(p) {
  const t = tarea(p);
  if (!t.id || t.cubierta_por) return false;
  if (p.asignado_a === S.yo.id) return true;
  if (p.asignado_a) return false;
  if (S.yo.es_admin || soySupOp()) return true;   // administración y Sup. Operación ven las tareas sin asignar de todas las áreas
  if (t.area_id === S.yo.area_id) return t.asignacion === 'libre' || esGestor();
  return false;
}

function grupos() {
  const vis = S.prog.filter(visibleParaMi);
  const g = new Map();
  for (const p of vis) {
    const t = tarea(p);
    const k = `${p.tarea_id}|${p.anio}|${p.semana_iso}`;
    if (!g.has(k)) g.set(k, { key: k, tarea: t, anio: p.anio, semana: p.semana_iso, filas: [] });
    g.get(k).filas.push(p);
  }
  return [...g.values()].map(x => {
    x.hechas = x.filas.filter(f => f.estado === 'Ejecutada').length;
    x.total = x.filas.length;
    x.atrasada = x.filas.some(f => f.estado === 'Atrasada');
    x.fin = x.filas.reduce((m, f) => f.fin_ventana && f.fin_ventana > m ? f.fin_ventana : m, '');
    x.porEquipo = !!x.filas[0].equipo_id;
    x.mia = x.filas.some(f => f.asignado_a === S.yo.id);
    return x;
  }).sort((a, b) => (b.atrasada - a.atrasada) || ((a.hechas === a.total) - (b.hechas === b.total)) || a.tarea.codigo.localeCompare(b.tarea.codigo, 'es', { numeric: true }));
}

// ------------------------------------------------------------------ pantallas
function pintarBarra() {
  const b = document.getElementById('estado');
  if (!b) return;
  const net = online() ? '<span class="dot on"></span>En línea' : '<span class="dot off"></span>Sin conexión';
  const pend = S.pendientes ? ` · <b>${S.pendientes}</b> pendiente${S.pendientes > 1 ? 's' : ''} de sincronizar` : '';
  b.innerHTML = `${net}${pend}${S.sincronizando ? ' · sincronizando…' : ''}`;
  const nb = document.querySelector('[data-badge=pend]');
  if (nb) nb.textContent = S.pendientes || '';
  const na = document.querySelector('[data-badge=avisos]');
  if (na) na.textContent = S.avisos.filter(a => !a.leida).length || '';
}

const esPC = () => window.matchMedia('(min-width: 1024px)').matches;
let _pcAntes = null;
window.addEventListener('resize', () => { const v = esPC(); if (_pcAntes !== null && v !== _pcAntes) render(); _pcAntes = v; });
function pestanasPC() {
  const h = location.hash;
  const l = (ruta, ico, txt) => `<a href="#/${ruta}" class="${h.startsWith('#/' + ruta) && !h.startsWith('#/' + ruta + '-') ? 'act' : ''}">${ico}<span>${txt}</span></a>`;
  const extra = [];
  if (esGestor() && !esJefatura()) extra.push(l('tablero', '📊', 'Tablero'));
  extra.push(l('ejecutadas', '✅', 'Ejecutadas'));
  if (esGestor() || esMonitoreo()) extra.push(l('informe', '📄', 'Informe garantías'));
  if (!esMonitoreo()) extra.push(l('sso', '🦺', 'Seguridad SSO'));
  if (S.yo?.es_admin) extra.push(l('usuarios', '👥', 'Usuarios'), l('tareas-area', '🗂', 'Áreas de tareas'));
  return `<div class="pc-marca"><img src="icons/logo-horus.png" alt="Horus"><span>O&amp;M Horus III</span></div>
    ${pestanas().replace(/<a href="#\/mas"[\s\S]*?<\/a>/, '')}<div class="pc-sep">Consultas</div>${extra.join('')}
    <div class="pc-sep"></div>${l('avisos', '🔔', 'Avisos')}${l('mas', '☰', 'Más')}`;
}
function marco(titulo, cuerpo, { atras } = {}) {
  document.body.classList.toggle('pc', esPC()); _pcAntes = esPC();
  const { anio, semana, lunes } = S.semana;
  $app.innerHTML = `
  <header class="top">
    ${atras ? `<a class="back" href="${atras}" aria-label="Volver">‹</a>` : '<img src="icons/logo-horus.png" alt="Horus" class="logo">'}
    <div class="ttl"><div class="t1">${esc(titulo)}</div>
      <div class="t2">S${semana} · ${rangoSemana(lunes)} · S${String(semanaContrato(lunes)).padStart(2, '0')} contrato</div></div>
    <a href="#/avisos" class="bell" aria-label="Avisos">🔔<i data-badge="avisos"></i></a>
  </header>
  <div id="estado" class="estado"></div>
  <main>${cuerpo}</main>
  <nav class="tabs">${esPC() ? pestanasPC() : pestanas()}</nav>`;
  pintarBarra();
}

function pestanas() {
  const h = location.hash || (esJefatura() || esMonitoreo() ? '#/tablero' : '#/semana');
  const tab = (ruta, ico, txt, badge = '') => `<a href="#/${ruta}" class="${h.startsWith('#/' + ruta) || (ruta === 'semana' && (h === '' || h.startsWith('#/visita') || h.startsWith('#/tarea'))) ? 'act' : ''}">${ico}<span>${txt}</span>${badge}</a>`;
  const abiertos = misCorrectivos().filter(c => ['Abierto', 'En proceso'].includes(c.estado) || puedeAprobarCorr(c)).length;
  if (esMonitoreo()) return tab('tablero', '📊', 'Tablero') + tab('ejecutadas', '✅', 'Ejecutadas') + tab('informe', '📄', 'Informe') + tab('mas', '☰', 'Más');
  if (esJefatura()) return tab('tablero', '📊', 'Tablero') + tab('planificar', '🗓', 'Planificar')
    + tab('aprobar', '✔', 'Aprobar', S.porAprobar ? `<i>${S.porAprobar}</i>` : '')
    + tab('correctivos', '🔧', 'Órdenes', abiertos ? `<i>${abiertos}</i>` : '') + tab('mas', '☰', 'Más', '<i data-badge="pend"></i>');
  if (esGestor()) return tab('semana', '📋', 'Mi semana') + tab('planificar', '🗓', 'Planificar')
    + tab('aprobar', '✔', 'Aprobar', S.porAprobar ? `<i>${S.porAprobar}</i>` : '')
    + tab('correctivos', '🔧', 'Órdenes', abiertos ? `<i>${abiertos}</i>` : '') + tab('mas', '☰', 'Más', '<i data-badge="pend"></i>');
  return tab('semana', '📋', 'Mi semana') + tab('correctivos', '🔧', 'Órdenes', abiertos ? `<i>${abiertos}</i>` : '')
    + tab('rechazados', '↩', 'Rechazados', S.rechazadas.length ? `<i>${S.rechazadas.length}</i>` : '')
    + tab('pendientes', '⟳', 'Sincronizar', '<i data-badge="pend"></i>') + tab('mas', '☰', 'Más');
}

function vistaLogin(msg = '') {
  $app.innerHTML = `
  <div class="login">
    <img src="icons/logo-horus.png" alt="Horus energy" class="logo-big">
    <h1>O&amp;M Horus III</h1>
    <p class="sub">Control de mantenimiento</p>
    <form id="flogin">
      <label>Correo<input type="email" name="email" autocomplete="username" required></label>
      <label>Contraseña<input type="password" name="pass" autocomplete="current-password" required></label>
      ${msg ? `<p class="err">${esc(msg)}</p>` : ''}
      <button class="btn primary big" type="submit">Entrar</button>
    </form>
    <img src="icons/logo-onyx.png" alt="Grupo Onyx" class="logo-pie">
    <p class="nota-login">En computadoras compartidas use una ventana de incógnito o su propio perfil de Chrome.</p>
    <p class="ver">v${APP_VERSION}</p>
    <p class="autor">${AUTORIA.linea}</p>
  </div>`;
  document.getElementById('flogin').onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    if (!online()) return vistaLogin('Necesita conexión para iniciar sesión la primera vez.');
    ev.target.querySelector('button').disabled = true;
    const { data, error } = await sb.auth.signInWithPassword({ email: f.get('email').trim(), password: f.get('pass') });
    if (error) return vistaLogin(error.message === 'Invalid login credentials' ? 'Correo o contraseña incorrectos.' : error.message);
    S.user = data.user; _sesionPerdida = false;
    await iniciarSesion();
  };
}

// Matriz raíz y departamento de cada actividad
const NOMBRE_CORTO = { '1': 'Campo fotovoltaico', '2': 'Centro de transformación CHINT', '0': 'Supervisión diaria' };
const nombreMatriz = c => (c.length === 1 && NOMBRE_CORTO[c]) || S.matrices.get(c) || '';
const depto = t => t.area_id ? (S.areas.get(t.area_id)?.nombre || t.area_id) : (t.responsable_texto || 'Por definir');
function rutaLinea(t) {
  const r = t.ruta || []; if (!r.length) return '';
  return `<div class="ruta">${r.map((c, i) => i === r.length - 1 ? `<b>${esc(c)} ${esc(nombreMatriz(c))}</b>` : `${esc(c)} ${esc(nombreMatriz(c))}`).join('<span class="sep">›</span>')}</div>`;
}
function rutaBloque(t) {
  const r = t.ruta || []; if (!r.length) return '';
  return `<div class="miga">${r.map((c, i) => `<div style="padding-left:${i * 12}px" class="${i === r.length - 1 ? 'ult' : ''}">${esc(c)} · ${esc(S.matrices.get(c) || nombreMatriz(c))}</div>`).join('')}</div>`;
}
const etiquetaDepto = t => `<span class="dep">${esc(depto(t))}</span>`;

function tarjeta(g) {
  const t = g.tarea;
  const hecho = g.hechas === g.total;
  const prog = g.total > 1 ? `<span class="cnt">${g.hechas}/${g.total}</span>` : '';
  const href = g.porEquipo ? `#/visita/${encodeURIComponent(g.key)}` : `#/tarea/${(g.filas.find(f => f.estado !== 'Ejecutada') || g.filas[0]).id}`;
  const est = hecho ? '<span class="tag ok">Ejecutada</span>' : g.atrasada ? '<span class="tag late">Atrasada</span>'
    : g.mia ? '<span class="tag mine">Asignada a mí</span>' : t.asignacion === 'libre' ? '<span class="tag free">Libre</span>' : '<span class="tag">Sin asignar</span>';
  return `<a class="card ${hecho ? 'done' : ''}" href="${href}">
    <div class="row1"><b>${esc(t.codigo)}</b>${etiquetaDepto(t)}${est}${prog}</div>
    ${rutaLinea(t)}
    <div class="act">${esc(t.actividad)}</div>
    <div class="meta">${esc(t.frecuencia)}${g.semana !== S.semana.semana ? ` · de S${g.semana}` : ''}${!hecho && g.fin && g.fin > finSemanaActual() ? ` · ventana hasta el ${dmy(g.fin)}` : ''}</div></a>`;
}

function vistaSemana() {
  const todos = grupos();
  // Si en Mi semana hay tareas de más de un área, se puede elegir cuál ver
  const orden = ['MANTO', 'LAB', 'OPER', 'CAMPO', 'SSO', 'DOC'];
  const areasSem = [...new Set(todos.map(g => g.tarea.area_id || '_sin'))].sort((x, y) => orden.indexOf(x) - orden.indexOf(y));
  if (S.filtroArea && !areasSem.includes(S.filtroArea)) S.filtroArea = '';
  const chips = areasSem.length > 1 ? `<div class="chips area"><button type="button" data-act="filtro-area" data-val="" class="${!S.filtroArea ? 'on' : ''}">Todas (${todos.length})</button>${areasSem.map(id => `<button type="button" data-act="filtro-area" data-val="${id}" class="${S.filtroArea === id ? 'on' : ''}">${esc(id !== '_sin' ? (S.areas.get(id)?.nombre || id) : 'Sin área')} (${todos.filter(g => (g.tarea.area_id || '_sin') === id).length})</button>`).join('')}</div>` : '';
  const gs = todos.filter(g => !S.filtroArea || (g.tarea.area_id || '_sin') === S.filtroArea);
  const pend = gs.filter(g => g.hechas < g.total), hechas = gs.filter(g => g.hechas === g.total);
  const vacio = !gs.length ? `<p class="vacio">No hay tareas para usted esta semana.${esGestor() ? '<br>Si la semana no se ha generado, la jefatura puede generarla.' : ''}</p>` : '';
  marco(`Hola, ${S.yo.nombre}`, `
    ${avisoPush()}
    ${chips}
    ${vacio}
    ${pend.length ? `<h2>Por hacer (${pend.length})</h2>${pend.map(tarjeta).join('')}` : ''}
    ${hechas.length ? `<details class="hechas"><summary>Ejecutadas (${hechas.length})</summary>${hechas.map(tarjeta).join('')}</details>` : ''}
    <p class="pie">Actualizado ${S.ultimaSync ? fechaHora(S.ultimaSync) : '—'} · <a href="#" data-act="refrescar">Actualizar</a></p>`);
}

function vistaVisita(key) {
  const g = grupos().find(x => x.key === key);
  if (!g) return irA('#/semana');
  const filtro = S._filtroVisita || '';
  const filas = g.filas.map(p => ({ p, e: equipo(p) }))
    .filter(x => !filtro || (x.e?.codigo || '').toLowerCase().includes(filtro.toLowerCase()))
    .sort((a, b) => (a.p.estado === 'Ejecutada') - (b.p.estado === 'Ejecutada') || (a.e?.codigo || '').localeCompare(b.e?.codigo || '', 'es', { numeric: true }));
  marco(g.tarea.codigo, `
    ${rutaBloque(g.tarea)}
    <p class="act">${esc(g.tarea.actividad)}</p>
    <p class="meta">Departamento: ${etiquetaDepto(g.tarea)}</p>
    <div class="barra"><div style="width:${Math.round(100 * g.hechas / g.total)}%"></div></div>
    <p class="meta">${g.hechas} de ${g.total} equipos · ${esc((g.filas[0].frecuencias || []).join(', '))}</p>
    <input class="buscar" type="search" placeholder="Buscar equipo (ej. Inv 1.05, TR1-020)" value="${esc(filtro)}" data-act="filtro-visita">
    <div class="lista">${filas.map(({ p, e }) => `
      <a class="item ${p.estado === 'Ejecutada' ? 'done' : ''}" href="#/tarea/${p.id}">
        <b>${esc(e?.codigo || '—')}${e?.revisar_desde && p.estado !== 'Ejecutada' ? ' <span class="tag late" title="' + esc(e.revisar_motivo || '') + '">⚠ Revisar</span>' : ''}</b><span>${esc(e?.ubicacion_id || e?.grupo || '')}</span>
        <span class="tag ${p.estado === 'Ejecutada' ? 'ok' : p.estado === 'Atrasada' ? 'late' : ''}">${esc(p._local ? 'Por sincronizar' : p.estado)}</span></a>`).join('')}
    </div>`, { atras: '#/semana' });
}

// Periodo de cada frecuencia (en días aprox.). Una visita incluye los puntos de su frecuencia
// o más frecuentes: la anual lleva todo; la trimestral, trimestrales, mensuales, continuos…
const PERIODO_FREC = { 'Continuo': 0, 'Diario': 1, '3 veces por semana': 2, '2 veces por semana': 3, 'Semanal': 7, 'Quincenal': 15,
  'Mensual': 30, 'Bimestral': 60, 'Trimestral': 91, 'Cuatrimestral': 120, 'Semestral': 182, 'Anual': 365, '2 Años': 730, '3 Años': 1095, '5 Años': 1825 };
const periodoFrec = f => PERIODO_FREC[Object.keys(PERIODO_FREC).find(k => k.toLowerCase() === String(f || '').trim().toLowerCase())];
function puntosDeVisita(items, frecuencias) {
  const tope = Math.max(...(frecuencias || []).map(periodoFrec).filter(x => x != null));
  if (!isFinite(tope)) return items;                       // visita sin frecuencia conocida: todos
  const its = items.filter(i => { const d = periodoFrec(i.frecuencia); return d == null || d <= tope; });   // "Por trabajo" y sin frecuencia: siempre
  return its.length ? its : items;
}
// una tarea del plan igual a un punto aprobado que ya está en la visita no se muestra: se llena sola con ese resultado
const sinIguales = items => items.filter(i => !(i.igual_a && items.some(x => x.id === i.igual_a)));
function itemsAplicables(chk, p) { return sinIguales(itemsAplicablesTodos(chk, p)); }
function itemsAplicablesTodos(chk, p) {
  const apr = chk.items.filter(i => !i.tarea_codigo), plan = chk.items.filter(i => i.tarea_codigo);
  if (!plan.length) return puntosDeVisita(chk.items, p.frecuencias);
  return [...(apr.length ? puntosDeVisita(apr, p.frecuencias) : []), ...plan.filter(i => !p.tareas || p.tareas.includes(i.tarea_codigo))];
}
// títulos de bloque entre los puntos (conjuntos)
const conBloques = (items, html) => { let b = null; return items.map(i => { const h = i.bloque && i.bloque !== b ? `<h3 class="bloque-t">${esc(i.bloque)}</h3>` : ''; b = i.bloque || b; return h + html(i); }).join(''); };
const numPunto = i => i.tarea_codigo || i.numero;
const cubreHtml = i => i.cubre?.length ? `<div class="cubre">También cubre ${i.cubre.map(esc).join(', ')}</div>` : '';
const fotoObligatoria = t => !t.foto_dias || t.foto_dias.includes(((new Date().getDay() + 6) % 7) + 1);
const finSemanaActual = () => { const d = new Date(), w = (d.getDay() + 6) % 7; return new Date(d.getFullYear(), d.getMonth(), d.getDate() - w + 6).toISOString().slice(0, 10); };

function campoItem(i, r = {}) {
  r = r || {};
  if (i.fijo_na) return `<div class="ck" id="ck-${i.id}"><div class="ckq"><span class="n">${esc(numPunto(i))}</span>${esc(i.actividad)}</div><div class="na-fijo">N/A · no aplica en Horus III</div></div>`;
  const nc = r.nc && !r.no_aplica ? ' nc' : '', na = !!r.no_aplica;
  const bNA = `<button type="button" class="na ${na ? 'on' : ''}" data-act="ck-na" data-item="${i.id}">N/A</button>`;
  let ctrl = '';
  if (i.tipo_dato === 'marca') {
    ctrl = `<div class="seg" data-item="${i.id}" data-campo="marca">
      <button type="button" class="${!na && r.marca === true ? 'on ok' : ''}" data-val="true">Completo</button>
      <button type="button" class="${!na && r.marca === false ? 'on bad' : ''}" data-val="false">Incompleto</button>${bNA}</div>`;
  } else if (i.tipo_dato === 'numero') {
    const crit = [i.criterio_min != null ? `≥ ${i.criterio_min}` : '', i.criterio_max != null ? `≤ ${i.criterio_max}` : ''].filter(Boolean).join(' y ');
    ctrl = `<div class="num"><input type="number" inputmode="decimal" step="any" data-item="${i.id}" data-campo="valor_numero" value="${na ? '' : r.valor_numero ?? ''}" ${na ? 'disabled placeholder="No aplica"' : ''}>
      <span>${esc(i.unidad || '')}</span><div class="seg na1">${bNA}</div>${crit ? `<small>Criterio: ${esc(crit)} ${esc(i.unidad || '')}</small>` : ''}</div>`;
  } else if (i.tipo_dato === 'opcion') {
    ctrl = `<div class="seg" data-item="${i.id}" data-campo="valor_texto">${(i.opciones || []).map(o =>
      `<button type="button" class="${!na && r.valor_texto === o ? 'on' : ''}" data-val="${esc(o)}">${esc(o)}</button>`).join('')}${bNA}</div>`;
  } else {
    ctrl = `<div class="num"><input type="text" data-item="${i.id}" data-campo="valor_texto" value="${na ? '' : esc(r.valor_texto ?? '')}" placeholder="${na ? 'No aplica' : esc(i.etiqueta || '')}" ${na ? 'disabled' : ''}><div class="seg na1">${bNA}</div></div>`;
  }
  return `<div class="ck${nc}" id="ck-${i.id}"><div class="ckq"><span class="n">${esc(numPunto(i))}</span>${esc(i.actividad)}${cubreHtml(i)}</div>${ctrl}</div>`;
}

function puntoLleno(i, r) {
  if (i.fijo_na) return true;
  if (!r) return false;
  if (r.no_aplica) return true;
  if (i.tipo_dato === 'marca') return r.marca === true || r.marca === false;
  if (i.tipo_dato === 'numero') return r.valor_numero !== undefined && r.valor_numero !== null && String(r.valor_numero).trim() !== '';
  return r.valor_texto !== undefined && r.valor_texto !== null && String(r.valor_texto).trim() !== '';
}

function evaluarNC(i, r) {
  if (i.tipo_dato === 'numero' && r.valor_numero !== undefined && r.valor_numero !== null && r.valor_numero !== '') {
    const v = Number(r.valor_numero);
    return (i.criterio_min != null && v < i.criterio_min) || (i.criterio_max != null && v > i.criterio_max);
  }
  return false;
}

async function vistaTarea(id) {
  const p = S.prog.find(x => x.id === id);
  if (!p) return irA('#/semana');
  const t = tarea(p), e = equipo(p);
  const chk = t.checklist_id ? S.checklists.get(t.checklist_id) : null;
  if (!S.borrador || S.borrador.programacion_id !== id) {
    S.borrador = { programacion_id: id, inicio: new Date().toISOString(), resultado: null, observaciones: '', fotos: [], respuestas: {}, firma: null };
  }
  const B = S.borrador;
  const hecho = p.estado === 'Ejecutada';
  const items = chk ? itemsAplicables(chk, p) : [];
  const fotosHtml = (await Promise.all(B.fotos.map(async fid => {
    const f = await fotos.get(fid);
    return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="quitar-foto" data-id="${fid}">✕</button></div>` : '';
  }))).join('');
  const puedeTomar = !p.asignado_a && t.asignacion === 'libre' && !hecho;
  const respArea = t.area_id && S.areas.get(t.area_id);
  const jefeArea = respArea ? (respArea.supervisor_id || respArea.jefatura_id) : null;
  marco(t.codigo + (e ? ' · ' + e.codigo : ''), `
    ${e?.revisar_desde && p.estado !== 'Ejecutada' ? `<p class="aviso">⚠ Equipo con falla repetida (${esc(e.revisar_motivo || '')}). Revíselo con atención en este mantenimiento y anote lo encontrado en observaciones.</p>` : ''}
    ${rutaBloque(t)}
    <p class="act">${esc(t.actividad)}</p>
    <p class="meta">Departamento: ${etiquetaDepto(t)}${jefeArea && S.personas.get(jefeArea) ? ` · Responsable del área: ${esc(nombre(jefeArea))}` : ''}</p>
    <p class="meta">${esc(t.frecuencia)}${t.veces_semana > 1 ? ` · registro ${p.repeticion} de ${t.veces_semana}` : ''}${p.asignado_a === S.yo.id ? ' · asignada a usted' : ''}${p.fin_ventana && p.fin_ventana > finSemanaActual() ? ` · disponible hasta el ${dmy(p.fin_ventana)}` : ''}</p>
    ${hecho ? `<div class="aviso ok">Esta tarea ya está registrada${p._local ? ' (pendiente de sincronizar)' : ''}.</div>` : `
    ${puedeTomar ? `<button class="btn" data-act="tomar" data-id="${p.id}">Tomar esta tarea</button>` : ''}
    ${chk ? `<h2>${esc(chk.nombre)}${chk.version ? ` <small>(v${esc(chk.version)})</small>` : ""}</h2>
      ${chk.notas ? `<details class="notas"><summary>Notas de seguridad e instrucciones</summary><p>${esc(chk.notas)}</p></details>` : ''}
      <div id="items">${conBloques(items, i => campoItem(i, B.respuestas[i.id]))}</div>` : ''}
    <h2>Resultado</h2>
    <div class="seg big" data-campo="resultado">
      ${['OK', 'No OK', 'N/A'].map(v => `<button type="button" class="${B.resultado === v ? 'on ' + (v === 'OK' ? 'ok' : v === 'No OK' ? 'bad' : '') : ''}" data-val="${v}">${v}</button>`).join('')}
    </div>
    ${B.resultado === 'No OK' ? '<p class="nota">Se abrirá un aviso correctivo al sincronizar.</p>' : ''}
    <label class="lbl">Observaciones<textarea data-campo="observaciones" rows="3" placeholder="Hallazgos, repuestos, mediciones…">${esc(B.observaciones)}</textarea></label>
    <h2>Evidencia <small>(${fotoObligatoria(t) ? 'mínimo 1 foto' : 'foto opcional hoy: obligatoria los viernes'})</small></h2>
    <div class="fotos">${fotosHtml}
      <label class="add">📷<span>Tomar foto</span><input type="file" accept="image/*" capture="environment" data-act="foto" hidden></label>
      ${t.acepta_captura ? '<label class="add">🖥️<span>Subir captura</span><input type="file" accept="image/*" data-act="captura" hidden></label>' : ''}
    </div>
    ${chk ? `<h2>Firma del técnico</h2><canvas id="firma" width="600" height="180"></canvas>
      <button type="button" class="link" data-act="borrar-firma">Borrar firma</button>` : ''}
    <button class="btn primary big" data-act="guardar">Guardar registro</button>
    <p class="nota">Se guarda en el teléfono y se sube solo cuando haya señal.</p>`}
  `, { atras: p.equipo_id ? `#/visita/${encodeURIComponent(`${p.tarea_id}|${p.anio}|${p.semana_iso}`)}` : '#/semana' });
  if (chk && !hecho) iniciarFirma();
}

let firmaTrazos = false;
function iniciarFirma() {
  const c = document.getElementById('firma');
  if (!c) return;
  const x = c.getContext('2d');
  x.lineWidth = 3; x.lineCap = 'round'; x.strokeStyle = '#0D2D92';
  if (S.borrador.firmaImg) { const im = new Image(); im.onload = () => x.drawImage(im, 0, 0); im.src = S.borrador.firmaImg; }
  let dib = false;
  const pos = ev => { const r = c.getBoundingClientRect(); return [(ev.clientX - r.left) * c.width / r.width, (ev.clientY - r.top) * c.height / r.height]; };
  c.onpointerdown = ev => { dib = true; c.setPointerCapture(ev.pointerId); x.beginPath(); x.moveTo(...pos(ev)); };
  c.onpointermove = ev => { if (!dib) return; x.lineTo(...pos(ev)); x.stroke(); firmaTrazos = true; };
  c.onpointerup = () => { dib = false; S.borrador.firmaImg = c.toDataURL('image/png'); };
}

async function guardarRegistro() {
  const B = S.borrador;
  const p = S.prog.find(x => x.id === B.programacion_id);
  const t = tarea(p);
  const chk = t.checklist_id ? S.checklists.get(t.checklist_id) : null;
  if (chk) {
    itemsAplicables(chk, p).filter(i => i.fijo_na).forEach(i => { B.respuestas[i.id] = { no_aplica: true }; });
    const faltan = itemsAplicables(chk, p).filter(i => !puntoLleno(i, B.respuestas[i.id]));
    if (faltan.length) {
      document.querySelectorAll('.ck.falta').forEach(x => x.classList.remove('falta'));
      faltan.forEach(i => document.getElementById('ck-' + i.id)?.classList.add('falta'));
      document.getElementById('ck-' + faltan[0].id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return toast(`Faltan ${faltan.length} punto${faltan.length > 1 ? 's' : ''} del checklist: llénelos o marque N/A`, 'error');
    }
  }
  if (!B.resultado) return toast('Seleccione el resultado: OK, No OK o N/A', 'error');
  if (!B.fotos.length && fotoObligatoria(t)) return toast('Agregue al menos 1 foto de evidencia', 'error');
  if (chk) {
    if (!B.firmaImg) return toast('Falta la firma del técnico', 'error');
  }
  const ejecucion_id = uuid();
  let firma = null;
  if (B.firmaImg) {
    firma = uuid();
    const blob = await (await fetch(B.firmaImg)).blob();
    await fotos.put({ id: firma, blob, tipo: 'foto', tipoArchivo: 'png', tomada_en: new Date().toISOString() });
  }
  const gps = await ubicacion(4000);
  await outbox.put({
    id: uuid(), tipo: 'ejecucion', creado: new Date().toISOString(), persona: S.yo.id,
    ejecucion_id, programacion_id: p.id, anio: p.anio, semana: p.semana_iso,
    inicio: B.inicio, fin: new Date().toISOString(), resultado: B.resultado, observaciones: B.observaciones,
    gps, fotos: B.fotos, firma,
    respuestas: Object.entries(B.respuestas).map(([item_id, r]) => r.no_aplica ? { item_id: Number(item_id), no_aplica: true } : ({ item_id: Number(item_id), marca: r.marca, valor_numero: r.valor_numero === '' ? null : r.valor_numero, valor_texto: r.valor_texto === '' ? null : r.valor_texto })),
  });
  p.estado = 'Ejecutada'; p._local = true; p.asignado_a = p.asignado_a || S.yo.id;
  S.borrador = null;
  await guardarCache();
  await contarPendientes();
  toast('Registro guardado', 'ok');
  history.back();
  sincronizar();
}

function vistaPendientes() {
  outbox.all().then(cola => {
    marco('Sincronización', `
      <p>${online() ? 'Hay conexión.' : 'Sin conexión: los registros se suben solos al volver la señal.'}</p>
      ${cola.length ? cola.map(o => {
        const p = S.prog.find(x => x.id === o.programacion_id);
        const t = p ? tarea(p) : {};
        const e = p ? equipo(p) : null;
        return `<div class="card"><div class="row1"><b>${esc(t.codigo || '')}</b>${e ? ` · ${esc(e.codigo)}` : ''}<span class="tag">${o.tipo === 'correccion' ? 'Corrección' : esc(o.resultado)}</span></div>
          <div class="meta">${fechaHora(o.fin || o.creado)} · ${o.fotos.length} foto${o.fotos.length !== 1 ? 's' : ''}</div>
          ${o.error ? `<div class="err">Último intento: ${esc(o.error)}</div>` : ''}</div>`;
      }).join('') : '<p class="vacio">Todo está sincronizado. ✔</p>'}
      ${cola.length && online() ? '<button class="btn primary big" data-act="sincronizar">Sincronizar ahora</button>' : ''}`);
  });
}

function vistaRechazados() {
  marco('Registros rechazados', S.rechazadas.length ? S.rechazadas.map(r => {
    const p = S.prog.find(x => x.id === r.programacion_id);
    const t = p ? tarea(p) : {};
    return `<a class="card" href="#/corregir/${r.id}"><div class="row1"><b>${esc(t.codigo || 'Tarea')}</b><span class="tag late">Rechazado</span></div>
      <div class="act">${esc(t.actividad || '')}</div><div class="err">Motivo: ${esc(r.motivo_rechazo)}</div></a>`;
  }).join('') : '<p class="vacio">No tiene registros rechazados.</p>');
}

async function vistaCorregir(id) {
  const r = S.rechazadas.find(x => x.id === id);
  if (!r) return irA('#/rechazados');
  if (!S.borrador || S.borrador.correccion !== id) S.borrador = { correccion: id, observaciones: r.observaciones || '', fotos: [], resultado: r.resultado };
  const B = S.borrador;
  const cambiaANoOk = B.resultado === 'No OK' && r.resultado !== 'No OK';
  const ths = (await Promise.all(B.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="quitar-foto" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  marco('Corregir registro', `
    <div class="aviso late">Motivo del rechazo: ${esc(r.motivo_rechazo)}</div>
    <h2>Resultado</h2>
    <div class="seg big" data-campo="resultado">
      ${['OK', 'No OK', 'N/A'].map(v => `<button type="button" class="${B.resultado === v ? 'on ' + (v === 'OK' ? 'ok' : v === 'No OK' ? 'bad' : '') : ''}" data-val="${v}">${v}</button>`).join('')}
    </div>
    ${B.resultado !== r.resultado ? `<p class="nota">Resultado anterior: ${esc(r.resultado)}.${cambiaANoOk ? ' Al reenviar se abrirá un aviso correctivo automáticamente; describa la falla en las observaciones.' : ''}</p>` : ''}
    <label class="lbl">Observaciones<textarea data-campo="observaciones" rows="4">${esc(B.observaciones)}</textarea></label>
    <h2>Fotos adicionales</h2>
    <div class="fotos">${ths}<label class="add">📷<span>Tomar foto</span><input type="file" accept="image/*" capture="environment" data-act="foto" hidden></label></div>
    <button class="btn primary big" data-act="enviar-correccion">Reenviar a aprobación</button>`, { atras: '#/rechazados' });
}

async function enviarCorreccion() {
  const B = S.borrador;
  const r = S.rechazadas.find(x => x.id === B.correccion);
  const res = B.resultado || r.resultado;
  if (res === 'No OK' && (B.observaciones || '').replace(/[\s\p{P}]/gu, '').length < 10)
    return toast('Con No OK describa la falla en las observaciones (mínimo 10 caracteres): ese texto abre el correctivo', 'error');
  const p = S.prog.find(x => x.id === r.programacion_id) || {};
  await outbox.put({ id: uuid(), tipo: 'correccion', creado: new Date().toISOString(), persona: S.yo.id, ejecucion_id: r.id,
    programacion_id: r.programacion_id, anio: p.anio || S.semana.anio, semana: p.semana_iso || S.semana.semana,
    observaciones: B.observaciones, fotos: B.fotos, firma: null, resultado: res });
  S.rechazadas = S.rechazadas.filter(x => x.id !== r.id);
  S.borrador = null;
  await guardarCache(); await contarPendientes();
  toast('Corrección guardada', 'ok');
  irA('#/rechazados');
  sincronizar();
}

function vistaAvisos() {
  marco('Avisos', S.avisos.length ? S.avisos.map(a => `
    <div class="card ${a.leida ? 'done' : ''}" data-act="leer-aviso" data-id="${a.id}">
      <div class="row1"><b>${esc({ asignada: 'Tarea asignada', rechazada: 'Registro rechazado', por_aprobar: 'Por aprobar', correctivo: 'Correctivo', resumen: 'Resumen del día', sso: 'Seguridad SSO', corregido: 'Registro corregido' }[a.tipo] || a.tipo)}</b><span class="meta">${fechaHora(a.creada_en)}</span></div>
      <div class="act">${esc(a.mensaje)}</div></div>`).join('') : '<p class="vacio">No tiene avisos.</p>');
}

function vistaMas() {
  marco('Más', `
    <div class="card"><b>${esc(S.yo.nombre)} ${esc(S.yo.apellido)}</b><div class="meta">${esc(S.yo.puesto)} · ${esc(ROLES[S.yo.rol] || S.yo.rol)}${esMonitoreo() ? '' : ' · ' + esc(S.areas.get(S.yo.area_id)?.nombre || S.yo.area_id)}${S.yo.es_admin ? ' · Administrador' : ''}${S.yo.es_sso ? ' · SSO' : ''}${S.yo.es_scada ? ' · Operador SCADA' : ''}</div></div>
    ${{ granted: '<p class="aviso ok">🔔 Notificaciones activadas en este celular</p>', denied: '<p class="aviso late">Notificaciones bloqueadas. Actívelas en Ajustes del teléfono → Aplicaciones → O&M Horus III (o Chrome) → Notificaciones.</p>', no: '' }[pushEstado()] ?? '<button class="btn primary" data-act="activar-push">Activar notificaciones</button>'}
    ${esGestor() || esMonitoreo() ? '<a class="btn primary" href="#/informe">📄 Informe semanal para garantías</a>' : ''}
    <a class="btn" href="#/ejecutadas">✅ Actividades ejecutadas</a>
    ${!esMonitoreo() ? `<a class="btn" href="#/sso">🦺 Seguridad SSO${soySSO() ? ' (registrar y consultar)' : ''}</a>` : ''}
    ${S.yo.es_admin ? '<h2>Administración</h2><a class="btn" href="#/usuarios">👥 Usuarios y contraseñas</a><a class="btn" href="#/tareas-area">🗂 Áreas de las tareas</a>' : ''}
    ${esJefatura() ? '<a class="btn" href="#/semana">📋 Mi semana (mis tareas)</a>' : esGestor() ? '<a class="btn" href="#/tablero">📊 Tablero de indicadores</a>' : ''}
    ${esMonitoreo() ? `<p class="meta">Acceso de consulta${S.yo.monitoreo_area ? ' · ' + esc(S.areas.get(S.yo.monitoreo_area)?.nombre || '') : ' · todas las áreas'}${S.yo.acceso_hasta ? ' · vigente hasta ' + S.yo.acceso_hasta.split('-').reverse().join('/') : ''}</p>` : `<a class="btn" href="#/pendientes">Sincronización${S.pendientes ? ` (${S.pendientes} pendientes)` : ''}</a>
    <a class="btn" href="#/rechazados">Mis registros rechazados${S.rechazadas.length ? ` (${S.rechazadas.length})` : ''}</a>`}
    <a class="btn" href="#/acerca">ℹ️ Acerca de la aplicación</a>
    <button class="btn" data-act="refrescar">Actualizar datos</button>
    <button class="btn" data-act="salir">Cerrar sesión</button>
    <p class="pie">O&amp;M Horus III v${APP_VERSION} · ${AUTORIA.linea}</p>`);
}

// ------------------------------------------------------------------ AUTORÍA Y ACERCA DE (0.23)
const AUTORIA = {
  autor: 'Mariano De Jesús Rodríguez Cartajena',
  corto: 'Mariano Rodríguez',
  puesto: 'Subgerente de Operación y Mantenimiento',
  planta: 'PFV Horus III · Horus Energy · Grupo Onyx',
  inicio: '2026',
  linea: 'Desarrollado por Mariano Rodríguez · © 2026'
};
// historial de versiones publicadas (lo que la app ha ido sumando)
const CAMBIOS = [
  ['0.27.0', '28/12/2026', 'Técnicos de apoyo en las órdenes de trabajo (además del responsable)'],
  ['0.26.0', '28/12/2026', 'Diagnóstico y plan de acción en la orden e informe previo del correctivo en PDF y Word'],
  ['0.25.0', '28/12/2026', 'Registro rechazado: el técnico puede cambiar el resultado; con No OK se abre el correctivo'],
  ['0.24.1', '28/12/2026', 'Sesión vencida o cambio de cuenta en el mismo navegador: aviso claro y nuevo ingreso'],
  ['0.24.0', '28/12/2026', 'Carga por técnico: lo asignado a cada persona, atrasadas y órdenes abiertas'],
  ['0.23.0', '25/12/2026', 'Autoría de la aplicación y pantalla «Acerca de»'],
  ['0.22.0', '17/12/2026', 'Ejecución por conjuntos, ventanas de varias semanas, puntos iguales checklist–plan y anexo por bloques'],
  ['0.21.0', '16/12/2026', 'Cancelar órdenes (administrador), equipos nuevos y renumeración del cronograma'],
  ['0.20.0', '15/12/2026', 'Checklists aprobados por la empresa garante y puntos según la frecuencia de la visita'],
  ['0.19.0', '15/12/2026', 'Anexo de checklist en PDF y responsable en el nombre de las fotos'],
  ['0.18.0', '15/12/2026', 'Checklist completo obligatorio con N/A por punto; comentario de cierre mínimo'],
  ['0.17.0', '15/12/2026', 'Corrección del checklist por el administrador'],
  ['0.16.0', '13/12/2026', 'Confiabilidad: MTTR, MTBF, disponibilidad y equipos con falla repetida'],
  ['0.15.0', '13/12/2026', 'Vista para computadora y tablero Kanban de órdenes'],
  ['0.14.0', '13/12/2026', 'Tablero de órdenes de trabajo, aprobación de correctivos SCADA, repuestos y notas'],
  ['0.13.0', '12/12/2026', 'Correctivos desde el SCADA, resuelto remoto e informe de fallas'],
  ['0.12.0', '12/12/2026', 'Roles Monitoreo y SSO, observaciones de seguridad e informe SSO'],
  ['0.11.0', '12/12/2026', 'Administración de usuarios y áreas de las tareas'],
  ['0.10.0', '12/12/2026', 'Evidencia adicional, reactivar al técnico y filtro por área'],
  ['0.1 – 0.9', '2026', 'Cronograma anual, Mi semana, registro con fotos y checklist, aprobación, informe semanal de garantía y funcionamiento sin señal']
];
function vistaAcerca() {
  marco('Acerca de', `
    <div class="card acerca">
      <img src="icons/logo-horus.png" alt="Horus energy" class="logo-acerca">
      <h2>O&amp;M Horus III</h2>
      <p class="meta">Control de mantenimiento preventivo y correctivo · versión de desarrollo ${APP_VERSION}</p>
      <p><b>Autor y desarrollador</b><br>${esc(AUTORIA.autor)}<br><span class="meta">${esc(AUTORIA.puesto)} · ${esc(AUTORIA.planta)}</span></p>
      <p class="meta">Diseño, programación y puesta en marcha: ${esc(AUTORIA.corto)}, desde ${AUTORIA.inicio}.</p>
    </div>
    <h2>Historial de versiones</h2>
    <div class="cambios">${CAMBIOS.map(([v, f, t]) => `<div class="cambio"><b>v${esc(v)}</b> <span class="meta">${esc(f)}</span><div>${esc(t)}</div></div>`).join('')}</div>`, { atras: '#/mas' });
}

// ================================================================== SUPERVISIÓN (paso 4A)
const nombre = id => { const p = S.personas.get(id); return p ? `${p.nombre} ${p.apellido}` : '—'; };
const gestionaArea = area => S.yo.es_admin || soySupOp() || (esGestor() && area === S.yo.area_id) || (!area && S.yo.rol === 'jefatura' && S.yo.area_id === 'MANTO');
const esApoyo = (c, id = S.yo?.id) => !!id && (c.apoyo || []).includes(id);
const apoyoTxt = c => (c.apoyo || []).map(nombre).filter(Boolean).join(', ');
function misCorrectivos() {
  if (!S.yo) return [];
  return S.correctivos.filter(c => gestionaCorr(c.area_id) || c.responsable_id === S.yo.id || esApoyo(c) || c.abierto_por === S.yo.id);
}
const necesitaRed = titulo => { marco(titulo, '<p class="vacio">Esta pantalla necesita conexión a internet.</p>'); };
async function urlsFirmadas(rutas) {
  if (!rutas.length) return {};
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(rutas, 3600);
  if (error) return {};
  return Object.fromEntries((data || []).map(d => [d.path, d.signedUrl]));
}
async function progPorIds(ids) {
  const falt = [...new Set(ids)].filter(id => !S.prog.some(p => p.id === id));
  if (falt.length) {
    const { data } = await sb.from('programacion').select('*').in('id', falt);
    for (const p of data || []) S.prog.push(p);
  }
}

// ---------------- Aprobar
S.selAprob = new Set();
async function vistaAprobar() {
  S._volver = null;
  if (!online()) return necesitaRed('Aprobar');
  marco('Aprobar', '<div class="cargando">Cargando registros…</div>');
  const { data, error } = await sb.from('ejecuciones')
    .select('id,programacion_id,persona_id,resultado,observaciones,fin,lat,lon,evidencias(id,ruta,tipo),checklist_respuestas(item_id,conforme)')
    .eq('estado_aprob', 'Pendiente').neq('persona_id', S.yo.id).order('fin', { ascending: false }).limit(300);
  if (error) return marco('Aprobar', `<p class="err">${esc(error.message)}</p>`);
  await progPorIds(data.map(e => e.programacion_id));
  const todasAprob = data.filter(e => { const p = S.prog.find(x => x.id === e.programacion_id); return p && gestionaArea(tarea(p).area_id); });
  S.porAprobar = todasAprob.length;
  const lista = todasAprob.filter(e => enArea(tarea(S.prog.find(x => x.id === e.programacion_id)).area_id));
  S._aprob = lista;
  const urls = await urlsFirmadas(lista.flatMap(e => (e.evidencias || []).filter(v => v.tipo !== 'firma').slice(0, 3).map(v => v.ruta)));
  marco('Aprobar', chipsArea() + (lista.length ? `
    <div class="acciones">
      <button class="btn" data-act="sel-todas">${S.selAprob.size === lista.length ? 'Quitar selección' : 'Seleccionar todas'}</button>
      <button class="btn primary" data-act="aprobar-sel" ${S.selAprob.size ? '' : 'disabled'}>Aprobar (${S.selAprob.size})</button>
    </div>
    ${lista.map(e => {
      const p = S.prog.find(x => x.id === e.programacion_id), t = tarea(p), q = equipo(p);
      const nc = (e.checklist_respuestas || []).filter(r => r.conforme === false).length;
      return `<div class="card aprob ${S.selAprob.has(e.id) ? 'sel' : ''}">
        <label class="chk"><input type="checkbox" data-act="sel-aprob" data-id="${e.id}" ${S.selAprob.has(e.id) ? 'checked' : ''}></label>
        <a href="#/ejecucion/${e.id}" class="cuerpo">
          <div class="row1"><b>${esc(t.codigo)}</b>${q ? `<span>${esc(q.codigo)}</span>` : ''}
            <span class="tag ${e.resultado === 'OK' ? 'ok' : e.resultado === 'No OK' ? 'late' : ''}">${esc(e.resultado)}</span>${nc ? `<span class="tag late">${nc} NC</span>` : ''}</div>
          <div class="meta">${esc(nombre(e.persona_id))} · ${fechaHora(e.fin)}</div>
          <div class="mini">${(e.evidencias || []).slice(0, 3).map(v => urls[v.ruta] ? `<img src="${urls[v.ruta]}" alt="" loading="lazy">` : '').join('')}</div>
        </a></div>`;
    }).join('')}` : '<p class="vacio">No hay registros por aprobar. ✔</p>'));
}

async function vistaEjecucion(id) {
  if (!online()) return necesitaRed('Registro');
  const { data: e, error } = await sb.from('ejecuciones')
    .select('*,evidencias(id,ruta,tipo,tomada_en,agregada,subida_por,creado_en),checklist_respuestas(item_id,marca,valor_numero,valor_texto,no_aplica,conforme)').eq('id', id).maybeSingle();
  if (error || !e) return marco('Registro', `<p class="err">${esc(error?.message || 'No encontrado')}</p>`);
  await progPorIds([e.programacion_id]);
  const p = S.prog.find(x => x.id === e.programacion_id), t = tarea(p), q = equipo(p);
  let bq = null;
  const chkId = e.checklist_id || t.checklist_id;          // el checklist con que se hizo el registro
  const chk = chkId ? S.checklists.get(chkId) : null;
  const urls = await urlsFirmadas([...(e.evidencias || []).map(v => v.ruta), e.firma_ruta].filter(Boolean));
  const resp = new Map((e.checklist_respuestas || []).map(r => [r.item_id, r]));
  const valor = (i, r) => !r ? '<span class="meta">Sin dato</span>' : r.no_aplica ? 'N/A' : i.tipo_dato === 'marca' ? (r.marca ? 'Completo' : 'Incompleto')
    : i.tipo_dato === 'numero' ? `${r.valor_numero ?? '—'} ${esc(i.unidad || '')}` : esc(r.valor_texto ?? '—');
  const puede = e.estado_aprob === 'Pendiente' && e.persona_id !== S.yo.id && gestionaArea(t.area_id) && !e.anulada;
  const gestor = gestionaArea(t.area_id) || esJefatura();
  const tecnicoConUsuario = S.personas.has(e.persona_id) && !e.anulada;
  if (!S.extra || S.extra.ej !== e.id) S.extra = { ej: e.id, fotos: [], modo: 'corregir' };
  const X = S.extra;
  const thsX = (await Promise.all(X.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="ex-quitar" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  marco(t.codigo + (q ? ' · ' + q.codigo : ''), `
    <p class="act">${esc(t.actividad)}</p>
    ${e.anulada ? `<p class="aviso late">Registro reemplazado: reactivado por ${esc(nombre(e.reactivada_por))} el ${fechaHora(e.reactivada_en)} para volver a ejecutar. Motivo: ${esc(e.motivo_reactivacion || '')}</p>` : ''}
    ${!e.anulada && e.reactivada_en ? `<p class="aviso">Reactivado para corregir por ${esc(nombre(e.reactivada_por))} el ${fechaHora(e.reactivada_en)}: ${esc(e.motivo_reactivacion || '')}</p>` : ''}
    <p class="meta">${esc(e.responsable_texto || nombre(e.persona_id))} · ${fechaHora(e.fin)} · Estado: <b>${esc(e.estado_aprob)}</b>${e.historica ? ' · Historial' : ''}${e.registro_tardio ? ' · Registro tardío' : ''}</p>
    <div class="row1"><span class="tag ${e.resultado === 'OK' ? 'ok' : 'late'}">${esc(e.resultado)}</span>
      ${e.lat ? `<a href="https://maps.google.com/?q=${e.lat},${e.lon}" target="_blank" rel="noopener">Ver ubicación GPS</a>` : '<span class="meta">Sin GPS</span>'}</div>
    ${e.revision_formato && e.estado_aprob === 'Pendiente' ? `<p class="aviso">🔄 Registro pasado al formato de conjuntos: revise y complete las tareas del plan (Corregir checklist) antes de aprobarlo.</p>` : ''}
    ${e.corregido_en ? `<p class="aviso">Checklist corregido por ${esc(nombre(e.corregido_por))} el ${fechaHora(e.corregido_en)}: ${esc(e.motivo_correccion || '')}</p>` : ''}
    ${e.observaciones ? `<p>${esc(e.observaciones)}</p>` : ''}
    ${S.yo.es_admin || soySupOp() || (S.yo.rol === 'jefatura' && gestionaArea(t.area_id)) ? `<details class="bloque"><summary>✏ Editar observaciones</summary>
      <textarea id="ej-obs" rows="3">${esc(e.observaciones || '')}</textarea>
      <button class="btn" data-act="ej-editar-obs" data-id="${e.id}">Guardar observaciones</button>
      <p class="meta">El cambio queda en la bitácora con el texto anterior.</p></details>` : ''}
    <h2>Evidencia</h2>
    <div class="galeria">${(e.evidencias || []).map(v => urls[v.ruta] ? `<a href="${urls[v.ruta]}" target="_blank" rel="noopener" class="${v.agregada ? 'agregada' : ''}"><img src="${urls[v.ruta]}" alt="">${v.agregada ? `<small>Agregada por ${esc(nombre(v.subida_por))} · ${fechaHora(v.creado_en)}</small>` : ''}</a>` : '').join('') || '<p class="meta">Sin fotos</p>'}</div>
    ${gestor ? `<details class="bloque" ${X.fotos.length ? 'open' : ''}><summary>📷 Agregar evidencia</summary>
      <div class="fotos">${thsX}
        <label class="add">📷<span>Cámara</span><input type="file" accept="image/*" capture="environment" data-act="ex-foto" hidden></label>
        <label class="add">🖼<span>Archivo / galería</span><input type="file" accept="image/*" multiple data-act="ex-foto" hidden></label></div>
      ${X.fotos.length ? `<button class="btn primary" data-act="ex-guardar" data-id="${e.id}">Guardar ${X.fotos.length} foto${X.fotos.length > 1 ? 's' : ''}</button>` : ''}
    </details>` : ''}
    ${chk ? `<h2>${esc(chk.nombre)}${chk.version ? ` <small>(v${esc(chk.version)})</small>` : ""}</h2><table class="tabla">${itemsRegistro(chk, p, resp).map(i => { const r = resp.get(i.id);
      return `${i.bloque && i.bloque !== bq ? `<tr class="bq"><td colspan="3">${esc(bq = i.bloque)}</td></tr>` : ''}<tr class="${r?.conforme === false ? 'nc' : ''}"><td>${esc(numPunto(i))}</td><td>${esc(i.actividad)}${i.igual_a ? ` <span class="meta">(igual al punto ${esc(chk.items.find(x => x.id === i.igual_a)?.numero ?? '')})</span>` : ''}</td><td>${i.fijo_na && !r ? 'N/A' : valor(i, r)}</td></tr>`; }).join('')}</table>` : ''}
    ${S.yo.es_admin && chk && !e.anulada ? bloqueCorreccion(e, t, chk, resp, p) : ''}
    ${e.firma_ruta && urls[e.firma_ruta] ? `<h2>Firma</h2><img class="firma" src="${urls[e.firma_ruta]}" alt="Firma">` : ''}
    ${puede ? `
      <button class="btn primary big" data-act="aprobar-una" data-id="${e.id}">Aprobar</button>
      <label class="lbl">Motivo de rechazo<textarea id="motivo" rows="2" placeholder="Ej.: falta foto de la placa del equipo"></textarea></label>
      <button class="btn danger" data-act="rechazar" data-id="${e.id}">Rechazar y devolver al técnico</button>` : ''}
    ${gestor && !puede && !e.anulada ? (tecnicoConUsuario ? `<details class="bloque"><summary>↩ Reactivar al técnico (${esc(nombre(e.persona_id))})</summary>
      <div class="seg">${[['corregir', 'Devolver para corregir'], ['repetir', 'Volver a ejecutar completa']].map(([v, l]) => `<button type="button" data-act="ex-modo" data-val="${v}" class="${X.modo === v ? 'on' : ''}">${l}</button>`).join('')}</div>
      <p class="meta">${X.modo === 'corregir' ? 'El mismo registro vuelve al técnico; corrige observaciones o agrega fotos y lo reenvía a aprobación.' : 'Este registro queda como antecedente y la tarea vuelve a estar pendiente para que el técnico la ejecute completa de nuevo (checklist, fotos y firma).'}</p>
      <label class="lbl">Motivo<textarea id="ex-motivo" rows="2" placeholder="Ej.: la medición de aislamiento quedó incompleta"></textarea></label>
      <button class="btn danger" data-act="ex-reactivar" data-id="${e.id}">Reactivar</button></details>`
      : `<p class="meta">Este registro no tiene un técnico con usuario en la app (historial o cuadrilla); solo se le pueden agregar fotos.</p>`) : ''}
  `, { atras: S._volver || '#/aprobar' });
}

// ---------------- Corrección del checklist por el administrador (0.17)
function itemsRegistro(chk, p, resp) {   // puntos que aplicaban + los que tengan respuesta
  const ap = new Set((p ? itemsAplicablesTodos(chk, p) : []).map(i => i.id));
  return chk.items.filter(i => ap.has(i.id) || resp.has(i.id));
}
function bloqueCorreccion(e, t, chk, resp, p) {
  const X = S.extra;
  if (!X.cc) X.cc = { vals: {}, res: e.resultado, motivo: '', abierto: false };
  const C = X.cc;
  C.resp = resp;
  const items = sinIguales(itemsRegistro(chk, p, resp));
  const val = i => C.vals[i.id] ?? resp.get(i.id) ?? {};
  const ctrl = i => {
    const r = val(i), na = !!r.no_aplica;
    const bNA = `<button type="button" data-act="cc-na" data-item="${i.id}" class="na ${na ? 'on' : ''}">N/A</button>`;
    if (i.tipo_dato === 'marca') return `<div class="seg">${[['true', 'Completo', 'ok'], ['false', 'Incompleto', 'bad']].map(([v, l, k]) =>
      `<button type="button" data-act="cc-val" data-item="${i.id}" data-campo="marca" data-val="${v}" class="${!na && String(r.marca) === v ? 'on ' + k : ''}">${l}</button>`).join('')}${bNA}</div>`;
    if (i.tipo_dato === 'numero') {
      const crit = [i.criterio_min != null ? `≥ ${i.criterio_min}` : '', i.criterio_max != null ? `≤ ${i.criterio_max}` : ''].filter(Boolean).join(' y ');
      return `<div class="num"><input type="number" inputmode="decimal" step="any" data-cc-item="${i.id}" value="${na ? '' : r.valor_numero ?? ''}" ${na ? 'disabled placeholder="No aplica"' : ''}><span>${esc(i.unidad || '')}</span><div class="seg na1">${bNA}</div>${crit ? `<small>Criterio: ${esc(crit)} ${esc(i.unidad || '')}</small>` : ''}</div>`;
    }
    if (i.tipo_dato === 'opcion') return `<div class="seg">${(i.opciones || []).map(o =>
      `<button type="button" data-act="cc-val" data-item="${i.id}" data-campo="valor_texto" data-val="${esc(o)}" class="${!na && r.valor_texto === o ? 'on' : ''}">${esc(o)}</button>`).join('')}${bNA}</div>`;
    return `<div class="num"><input type="text" data-cc-item="${i.id}" value="${na ? '' : esc(r.valor_texto ?? '')}" ${na ? 'disabled placeholder="No aplica"' : ''}><div class="seg na1">${bNA}</div></div>`;
  };
  return `<details class="bloque" id="cc-bloque" ${C.abierto ? 'open' : ''}><summary>🛠 Corregir checklist (administrador)</summary>
    <p class="meta">Cambie solo lo que esté mal. El registro no se repite ni cambia su aprobación; el antes y el después quedan en la bitácora y se avisa al técnico. Si un valor queda fuera de criterio o el resultado pasa a No OK se abre el correctivo como en un registro normal.</p>
    ${conBloques(items.filter(i => !i.fijo_na), i => `<div class="ck"><div class="ckq"><span class="n">${esc(numPunto(i))}</span>${esc(i.actividad)}${cubreHtml(i)}</div>${ctrl(i)}</div>`)}
    <label class="lbl">Resultado</label>
    <div class="seg">${['OK', 'No OK', 'N/A'].map(v => `<button type="button" data-act="cc-res" data-val="${v}" class="${C.res === v ? 'on ' + (v === 'OK' ? 'ok' : v === 'No OK' ? 'bad' : '') : ''}">${v}</button>`).join('')}</div>
    <label class="lbl">Motivo de la corrección<textarea id="cc-motivo" rows="2" placeholder="Ej.: el técnico digitó 45 en lugar de 4.5">${esc(C.motivo)}</textarea></label>
    <button class="btn primary" data-act="cc-guardar" data-id="${e.id}">Guardar corrección</button></details>`;
}
function ccLeer() {   // guarda lo escrito antes de volver a dibujar
  const C = S.extra?.cc; if (!C) return;
  C.abierto = !!document.getElementById('cc-bloque')?.open;
  const m = document.getElementById('cc-motivo'); if (m) C.motivo = m.value;
  document.querySelectorAll('[data-cc-item]:not([disabled])').forEach(el => {
    const id = el.dataset.ccItem, campo = el.type === 'number' ? 'valor_numero' : 'valor_texto';
    C.vals[id] = { ...(C.vals[id] || {}), [campo]: el.value };
  });
}
document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="cc-"]'); if (!a || !S.extra?.cc) return;
  ev.preventDefault();
  const C = S.extra.cc; ccLeer();
  if (a.dataset.act === 'cc-val') {
    const v = a.dataset.campo === 'marca' ? a.dataset.val === 'true' : a.dataset.val;
    C.vals[a.dataset.item] = { ...(C.vals[a.dataset.item] || {}), [a.dataset.campo]: v, no_aplica: false }; return render();
  }
  if (a.dataset.act === 'cc-na') {
    const id = a.dataset.item, act = !!(C.vals[id] ?? C.resp?.get(Number(id)) ?? {}).no_aplica;
    C.vals[id] = act ? { no_aplica: false } : { no_aplica: true }; return render();
  }
  if (a.dataset.act === 'cc-res') { C.res = a.dataset.val; return render(); }
  if (a.dataset.act === 'cc-guardar') {
    if (!C.motivo.trim()) return toast('Escriba el motivo de la corrección', 'error');
    const cambios = Object.entries(C.vals).map(([id, v]) => ({ item_id: Number(id), ...v }));
    if (!online()) return toast('Necesita conexión para guardar la corrección', 'error');
    if (!confirm('¿Guardar la corrección del checklist? Se avisará al técnico.')) return;
    a.disabled = true;
    const { data, error } = await sb.rpc('ejecucion_corregir', { p_id: a.dataset.id, p_cambios: cambios, p_resultado: C.res, p_motivo: C.motivo.trim() });
    a.disabled = false;
    if (error) return toast(error.message, 'error');
    S.extra = null; toast(`Corrección guardada (${data} cambio${data === 1 ? '' : 's'})`, 'ok'); render();
  }
});

// ---------------- Planificar
function gruposPlan() {
  const filas = progPlan().filter(p => visibleEnPlan(p) && p.estado !== 'Ejecutada');
  const g = new Map();
  for (const p of filas) {
    const k = `${p.tarea_id}|${p.anio}|${p.semana_iso}`;
    if (!g.has(k)) g.set(k, { key: k, tarea: tarea(p), semana: p.semana_iso, filas: [] });
    g.get(k).filas.push(p);
  }
  return [...g.values()].map(x => ({ ...x, sinAsignar: x.filas.filter(f => !f.asignado_a).length }))
    .sort((a, b) => (b.sinAsignar > 0) - (a.sinAsignar > 0) || a.tarea.codigo.localeCompare(b.tarea.codigo, 'es', { numeric: true }));
}
S.filtroMatriz = '';
function vistaPlanificar(cab = '') {
  const todos = gruposPlan();
  const raices = [...new Set(todos.map(g => (g.tarea.ruta || [])[0]).filter(Boolean))].sort();
  const gs = S.filtroMatriz ? todos.filter(g => (g.tarea.ruta || [])[0] === S.filtroMatriz) : todos;
  const chips = raices.length > 1 ? `<div class="chips"><button type="button" data-act="filtro-matriz" data-val="" class="${!S.filtroMatriz ? 'on' : ''}">Todas</button>${raices.map(r => `<button type="button" data-act="filtro-matriz" data-val="${esc(r)}" class="${S.filtroMatriz === r ? 'on' : ''}">${esc(r)} ${esc(nombreMatriz(r))}</button>`).join('')}</div>` : '';
  const sin = gs.filter(g => g.sinAsignar && g.tarea.asignacion === 'asignada');
  const resto = gs.filter(g => !(g.sinAsignar && g.tarea.asignacion === 'asignada'));
  const fila = g => {
    const asig = [...new Set(g.filas.map(f => f.asignado_a).filter(Boolean))].map(nombre);
    return `<a class="card" href="#/asignar/${encodeURIComponent(g.key)}">
      <div class="row1"><b>${esc(g.tarea.codigo)}</b>${etiquetaDepto(g.tarea)}${g.filas.length > 1 ? `<span class="cnt">${g.filas.length - g.sinAsignar}/${g.filas.length} asignadas</span>` : ''}
        ${g.filas.some(f => f.estado === 'Atrasada') ? '<span class="tag late">Atrasada</span>' : ''}${g.filas.some(f => f.estado === 'Reprogramada') ? '<span class="tag">Reprogramada</span>' : ''}</div>
      ${rutaLinea(g.tarea)}
      <div class="act">${esc(g.tarea.actividad)}</div>
      <div class="meta">${esc(g.tarea.frecuencia)} · ${esc(g.tarea.area_id || g.tarea.responsable_texto || '')}${asig.length ? ' · ' + esc(asig.join(', ')) : g.tarea.asignacion === 'libre' ? ' · libre para el área' : ''}</div></a>`;
  };
  marco('Planificar', `${cab}${!S.planSem ? '<a class="btn" href="#/carga">👥 Carga por técnico</a>' : ''}${chips}
    ${sin.length ? `<h2>Por asignar (${sin.length})</h2>${sin.map(fila).join('')}` : '<p class="aviso ok">Todas las tareas que requieren asignación ya tienen responsable.</p>'}
    ${resto.length ? `<details class="hechas"><summary>Otras tareas pendientes (${resto.length})</summary>${resto.map(fila).join('')}</details>` : ''}`);
}

// ------------------------------------------------------------------ CARGA POR TÉCNICO (0.24)
const corrAbiertoDe = c => ['Abierto', 'En proceso'].includes(c.estado);
function cargaPorTecnico() {
  const filas = S.prog.filter(p => p.asignado_a && p.estado !== 'Ejecutada' && visibleEnPlan(p));
  const corr = S.correctivos.filter(c => c.responsable_id && corrAbiertoDe(c) && gestionaCorr(c.area_id));
  const M = new Map();
  const de = id => { if (!M.has(id)) M.set(id, { id, semana: [], atrasadas: [], ordenes: [] }); return M.get(id); };
  for (const p of S.personas.values()) if (p.rol !== 'monitoreo' && p.id !== S.yo.id && p.area_id && gestionaArea(p.area_id)) de(p.id);
  for (const p of filas) (p.estado === 'Atrasada' ? de(p.asignado_a).atrasadas : de(p.asignado_a).semana).push(p);
  for (const c of corr) de(c.responsable_id).ordenes.push(c);
  for (const c of S.correctivos.filter(c => c.apoyo?.length && corrAbiertoDe(c) && gestionaCorr(c.area_id))) for (const x of c.apoyo) de(x).ordenes.push(c);
  return [...M.values()].filter(x => S.personas.has(x.id))
    .sort((a, b) => (b.semana.length + b.atrasadas.length + b.ordenes.length) - (a.semana.length + a.atrasadas.length + a.ordenes.length) || nombre(a.id).localeCompare(nombre(b.id), 'es'));
}
const tieneCarga = x => x.semana.length + x.atrasadas.length + x.ordenes.length > 0;
function vistaCarga() {
  const L = cargaPorTecnico();
  const sinAsig = S.prog.filter(p => !p.asignado_a && p.estado !== 'Ejecutada' && visibleEnPlan(p) && tarea(p).asignacion === 'asignada').length;
  const n = (v, cls = '') => `<td class="${v && cls ? cls : ''}">${v || '–'}</td>`;
  marco('Carga por técnico', `
    <p class="meta">Pendiente asignado en ${esc(etiquetaSem(semActual()))}, ventanas abiertas, atrasadas y órdenes de trabajo abiertas. Toque un nombre para ver el detalle.</p>
    ${sinAsig ? `<p class="aviso">${sinAsig} registro${sinAsig > 1 ? 's' : ''} de tareas que requieren responsable siguen sin asignar · <a href="#/planificar">Asignar</a></p>` : ''}
    ${L.length ? `<div class="scroll"><table class="tabla t2 carga"><tr><th>Técnico</th><th>Semana</th><th>Atrasadas</th><th>Órdenes</th><th>Total</th></tr>
      ${L.filter(tieneCarga).map(x => { const p = S.personas.get(x.id), tot = x.semana.length + x.atrasadas.length + x.ordenes.length;
        return `<tr data-href="#/carga/${x.id}"><td><a href="#/carga/${x.id}">${esc(p.nombre)} ${esc(p.apellido)}</a><br><small>${esc(p.puesto || '')}${p.area_id ? ' · ' + esc(S.areas.get(p.area_id)?.nombre || p.area_id) : ''}</small></td>
          ${n(x.semana.length)}${n(x.atrasadas.length, 'rojo')}${n(x.ordenes.length)}<td><b>${tot || '–'}</b></td></tr>`; }).join('')}</table></div>
      ${L.some(x => !tieneCarga(x)) ? `<details class="hechas"><summary>Sin tareas asignadas (${L.filter(x => !tieneCarga(x)).length})</summary>${L.filter(x => !tieneCarga(x)).map(x => { const p = S.personas.get(x.id); return `<div class="card"><b>${esc(p.nombre)} ${esc(p.apellido)}</b><div class="meta">${esc(p.puesto || '')}</div></div>`; }).join('')}</details>` : ''}`
      : '<p class="vacio">No hay personal de sus áreas con tareas asignadas.</p>'}`, { atras: '#/planificar' });
}
function vistaCargaPersona(id) {
  const x = cargaPorTecnico().find(y => y.id === id), p = S.personas.get(id);
  if (!x || !p) return irA('#/carga');
  const grupos = filas => { const g = new Map();
    for (const f of filas) { const k = `${f.tarea_id}|${f.anio}|${f.semana_iso}`; if (!g.has(k)) g.set(k, { k, t: tarea(f), filas: [] }); g.get(k).filas.push(f); }
    return [...g.values()].sort((a, b) => a.t.codigo.localeCompare(b.t.codigo, 'es', { numeric: true })); };
  const tarjeta = (g, atr) => { const eqs = g.filas.map(f => equipo(f)?.codigo).filter(Boolean);
    const fin = g.filas.reduce((m, f) => f.fin_ventana > m ? f.fin_ventana : m, '');
    return `<a class="card" href="#/asignar/${encodeURIComponent(g.k)}">
      <div class="row1"><b>${esc(g.t.codigo)}</b>${etiquetaDepto(g.t)}${g.filas.length > 1 ? `<span class="cnt">${g.filas.length} registros</span>` : ''}${atr ? `<span class="tag late">Atrasada · S${g.filas[0].semana_iso}</span>` : ''}</div>
      <div class="act">${esc(g.t.actividad)}</div>
      <div class="meta">${esc(g.t.frecuencia)}${eqs.length ? ' · ' + esc(eqs.length > 4 ? eqs.slice(0, 4).join(', ') + ` +${eqs.length - 4}` : eqs.join(', ')) : ''}${fin && fin > finSemanaActual() ? ` · hasta el ${dmy(fin)}` : ''} · tocar para reasignar</div></a>`; };
  const A = grupos(x.atrasadas), W = grupos(x.semana);
  marco(`${p.nombre} ${p.apellido}`, `
    <p class="meta">${esc(p.puesto || '')}${p.area_id ? ' · ' + esc(S.areas.get(p.area_id)?.nombre || p.area_id) : ''}</p>
    <div class="tiles"><div class="tile"><b>${x.semana.length}</b><span>Semana</span></div><div class="tile ${x.atrasadas.length ? 'bad' : ''}"><b>${x.atrasadas.length}</b><span>Atrasadas</span></div><div class="tile ${x.ordenes.length ? 'med' : ''}"><b>${x.ordenes.length}</b><span>Órdenes abiertas</span></div></div>
    ${A.length ? `<h2>Atrasadas (${x.atrasadas.length})</h2>${A.map(g => tarjeta(g, true)).join('')}` : ''}
    <h2>Esta semana y ventanas abiertas (${x.semana.length})</h2>${W.map(g => tarjeta(g, false)).join('') || '<p class="vacio">Sin tareas preventivas pendientes.</p>'}
    <h2>Órdenes de trabajo abiertas (${x.ordenes.length})</h2>
    ${x.ordenes.map(c => `<a class="card" href="#/correctivo/${c.id}"><div class="row1"><b>${esc(c.numero)}</b><span class="tag">${esc(c.estado)}</span><span class="tag">${esc(c.prioridad)}</span></div>
      <div class="act">${esc(c.descripcion || '')}</div><div class="meta">${esc(etiquetaEquipos(c))} · abierta el ${dmy(c.abierto_en.slice(0, 10))}</div></a>`).join('') || '<p class="vacio">Sin órdenes abiertas.</p>'}`, { atras: '#/carga' });
}

function vistaAsignar(key) {
  const g = gruposPlan().find(x => x.key === key);
  if (!g) return irA('#/planificar');
  const { lunes } = semVista();
  const dias = [...Array(7)].map((_, i) => new Date(lunes.getTime() + i * 864e5));
  const DIAS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const area = g.tarea.area_id;
  const gente = [...S.personas.values()].filter(p => S.yo.es_admin || !area || p.area_id === area || (area === 'CAMPO' && p.puesto === 'Mecánico'))
    .sort((a, b) => a.nombre.localeCompare(b.nombre));
  const porEq = !!g.filas[0].equipo_id;
  S._asig = S._asig?.key === key ? S._asig : { key, sel: new Set(g.filas.filter(f => !f.asignado_a).map(f => f.id)) };
  marco(g.tarea.codigo, `
    ${rutaBloque(g.tarea)}
    <p class="act">${esc(g.tarea.actividad)}</p>
    <p class="meta">Departamento: ${etiquetaDepto(g.tarea)}</p>
    <p class="meta">${esc(g.tarea.frecuencia)} · ${g.filas.length} registro${g.filas.length > 1 ? 's' : ''} pendiente${g.filas.length > 1 ? 's' : ''}</p>
    <label class="lbl">Asignar a<select id="a-persona"><option value="">— Elegir persona —</option>
      ${gente.map(p => `<option value="${p.id}">${esc(p.nombre)} ${esc(p.apellido)} · ${esc(p.puesto)}</option>`).join('')}</select></label>
    <label class="lbl">Día<select id="a-dia"><option value="">Cualquier día de la semana</option>
      ${dias.map((d, i) => `<option value="${d.toISOString().slice(0, 10)}">${DIAS[i]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}</option>`).join('')}</select></label>
    <label class="lbl">Horario<select id="a-horario"><option value="">Sin horario</option><option>Mañana</option><option>Tarde</option><option>Turno completo</option></select></label>
    ${porEq ? `<h2>Equipos (${S._asig.sel.size} seleccionados)</h2>
      <div class="acciones"><button class="btn" data-act="asig-todos">Todos</button><button class="btn" data-act="asig-ninguno">Ninguno</button></div>
      <div class="lista">${g.filas.map(f => ({ f, e: equipo(f) })).sort((a, b) => (a.e?.codigo || '').localeCompare(b.e?.codigo || '', 'es', { numeric: true }))
        .map(({ f, e }) => `<label class="item"><input type="checkbox" data-act="asig-sel" data-id="${f.id}" ${S._asig.sel.has(f.id) ? 'checked' : ''}>
          <b>${esc(e?.codigo || '')}</b><span>${f.asignado_a ? esc(nombre(f.asignado_a)) : 'Sin asignar'}</span></label>`).join('')}</div>` : ''}
    <button class="btn primary big" data-act="asignar" data-key="${esc(key)}">Asignar</button>
    <h2>Otras acciones</h2>
    <label class="lbl">Nota (motivo)<textarea id="a-nota" rows="2" placeholder="Ej.: lluvia, falta de repuesto, corte programado"></textarea></label>
    <div class="acciones"><button class="btn" data-act="reprogramar" data-key="${esc(key)}">Reprogramar</button>
      <button class="btn danger" data-act="no-ejecutada" data-key="${esc(key)}">No ejecutada</button></div>
  `, { atras: '#/planificar' });
}

async function actualizarProg(ids, cambios, ok) {
  if (!online()) return toast('Necesita conexión', 'error');
  if (!ids.length) return toast('No hay registros seleccionados', 'error');
  for (let i = 0; i < ids.length; i += 100) {
    const { error } = await sb.from('programacion').update(cambios).in('id', ids.slice(i, i + 100));
    if (error) return toast(error.message, 'error');
  }
  for (const p of [...S.prog, ...(S._progSem?.filas || [])]) if (ids.includes(p.id)) Object.assign(p, cambios);
  await guardarCache();
  toast(ok, 'ok');
  S._asig = null;
  irA('#/planificar');
}

// ---------------- Correctivos (la lista es el tablero de órdenes de trabajo, más abajo)

async function vistaCorrectivo(id) {
  const c = S.correctivos.find(x => x.id === id);
  if (!c) return irA('#/correctivos');
  const q = c.equipo_id ? S.equipos.get(c.equipo_id) : null;
  const gestor = gestionaArea(c.area_id);
  const puedeCerrar = ['Abierto', 'En proceso'].includes(c.estado) && (gestor || c.responsable_id === S.yo.id || (c.origen === 'scada' && gestionaCorr(c.area_id)));
  const soloEjecuta = c.origen === 'scada' && !gestionaCorr(c.area_id);
  const ot = await htmlOTDetalle(c);
  let evid = [];
  if (online()) {
    const { data } = await sb.from('evidencias').select('id,ruta').or(`correctivo_id.eq.${c.id}${c.origen_ejecucion_id ? `,ejecucion_id.eq.${c.origen_ejecucion_id}` : ''}`);
    evid = data || [];
  }
  const urls = await urlsFirmadas(evid.map(v => v.ruta));
  if (!S.borrador || S.borrador.correctivo !== id) S.borrador = { correctivo: id, fotos: [], observaciones: '' };
  const ths = (await Promise.all(S.borrador.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="quitar-foto" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  const gente = [...S.personas.values()].filter(p => S.yo.es_admin || !c.area_id || p.area_id === c.area_id);
  const remoto = await htmlResolverRemoto(c);
  const det = `
    <div class="row1"><span class="tag">${esc(c.estado)}</span><span class="tag ${c.prioridad === 'Alta' ? 'late' : ''}">Prioridad ${esc(c.prioridad)}</span>${c.origen !== 'scada' && q ? `<b>${esc(q.codigo)}</b>` : ''}</div>
    <p class="act">${esc(c.descripcion)}</p>
    <p class="meta">Abierto ${fechaHora(c.abierto_en)} por ${esc(nombre(c.abierto_por))}${c.cerrado_en ? ` · Cerrado ${fechaHora(c.cerrado_en)}` : ''}</p>
    <p class="meta">Responsable: <b>${esc(responsableCorr(c))}</b>${c.apoyo?.length ? ` · Apoyo: <b>${esc(apoyoTxt(c))}</b>` : ''}${esApoyo(c) ? ' <span class="tag">Usted es apoyo</span>' : ''}</p>
    ${htmlScadaDetalle(c)}
    ${c.origen_ejecucion_id && esGestor() ? `<a href="#/ejecucion/${c.origen_ejecucion_id}">Ver registro de origen</a>` : ''}
    ${c.cierre_observaciones ? `<p><b>Cierre:</b> ${esc(c.cierre_observaciones)}</p>` : ''}
    <div class="galeria">${evid.map(v => urls[v.ruta] ? `<a href="${urls[v.ruta]}" target="_blank" rel="noopener"><img src="${urls[v.ruta]}" alt=""></a>` : '').join('')}</div>
    ${htmlPlanOT(c)}
    ${ot}
    ${gestor && ['Abierto', 'En proceso'].includes(c.estado) ? `
      <h2>Gestión</h2>
      <label class="lbl">Prioridad</label>
      <div class="seg">${['Alta', 'Media', 'Baja'].map(v => `<button type="button" data-act="corr-campo" data-campo="prioridad" data-val="${v}" class="${c.prioridad === v ? 'on' : ''}">${v}</button>`).join('')}</div>
      <label class="lbl">Responsable<select data-act="corr-resp"><option value="">— Sin responsable —</option>
        ${gente.map(p => `<option value="${p.id}" ${p.id === c.responsable_id ? 'selected' : ''}>${esc(p.nombre)} ${esc(p.apellido)}</option>`).join('')}</select></label>
      ${htmlApoyoOT(c)}
      ${c.estado === 'Abierto' ? '<button class="btn" data-act="corr-campo" data-campo="estado" data-val="En proceso">Pasar a "En proceso"</button>' : ''}` : ''}
    ${puedeCerrar ? `
      <h2>${soloEjecuta ? 'Marcar como ejecutado' : 'Cerrar correctivo'}</h2>
      <label class="lbl">Trabajo realizado <small>(obligatorio, mínimo 10 caracteres)</small><textarea data-campo="observaciones" rows="3" placeholder="Qué se hizo, repuestos usados…">${esc(S.borrador.observaciones)}</textarea></label>
      ${c.origen === 'scada' ? `<label class="lbl">Hora de restablecimiento del equipo<input type="datetime-local" class="sel" id="corr-rest" value="${S.borrador.rest || aLocalGT(Date.now())}"></label>` : ''}
      <label class="lbl">Horas-hombre <small>(opcional)</small><input type="number" class="sel" id="corr-horas" min="0" step="0.5" value="${S.borrador.horas ?? ''}" placeholder="Ej.: 2.5"></label>
      <div class="fotos">${ths}<label class="add">📷<span>Foto de cierre</span><input type="file" accept="image/*" capture="environment" data-act="foto" hidden></label></div>
      <button class="btn primary big" data-act="cerrar-corr" data-id="${c.id}">${soloEjecuta ? 'Marcar como ejecutado (pasa a aprobación)' : 'Cerrar correctivo'}</button>` : ''}
    ${remoto}
  `;
  if (esPC() && S.otVista !== 'kanban') return marco('Órdenes de trabajo', `<div class="ot-split"><div class="ot-izq">${htmlBoard(c.id)}</div><div class="ot-panel"><div class="ot-panel-tit"><b>${esc(c.numero)}</b><a href="#/correctivos" class="mini">✕</a></div>${det}</div></div>`);
  marco(c.numero, det, { atras: '#/correctivos' });
}

async function actualizarCorrectivo(id, cambios) {
  if (!online()) return toast('Necesita conexión', 'error');
  const { error } = await sb.from('correctivos').update(cambios).eq('id', id);
  if (error) return toast(error.message, 'error');
  Object.assign(S.correctivos.find(x => x.id === id), cambios);
  await guardarCache(); toast('Correctivo actualizado', 'ok'); render();
}

const comentarioValido = t => String(t || '').replace(/[\s\p{P}]/gu, '').length >= 10;
async function cerrarCorrectivo(id) {
  if (!online()) return toast('Necesita conexión para cerrar el correctivo', 'error');
  const B = S.borrador;
  const ta = document.querySelector('textarea[data-campo=observaciones]');
  if (ta) B.observaciones = ta.value;                 // lo que está escrito en pantalla, no lo guardado
  B.observaciones = B.observaciones.trim();
  if (!comentarioValido(B.observaciones)) { ta?.focus(); return toast('Describa el trabajo realizado (mínimo 10 caracteres)', 'error'); }
  if (!B.fotos.length) return toast('Agregue al menos una foto de cierre', 'error');
  const anio = new Date().getUTCFullYear();
  for (const fid of B.fotos) {
    const f = await fotos.get(fid);
    const ruta = `correctivos/${anio}/${id}/${fid}.jpg`;
    const { error } = await sb.storage.from(BUCKET).upload(ruta, f.blob, { contentType: 'image/jpeg' });
    if (error && !/exists|Duplicate/i.test(error.message)) return toast(error.message, 'error');
    const { error: e2 } = await sb.from('evidencias').upsert({ id: fid, correctivo_id: id, ruta, tipo: 'foto', tomada_en: f.tomada_en,
      lat: f.gps?.lat ?? null, lon: f.gps?.lon ?? null, subida_por: S.yo.id }, { onConflict: 'id', ignoreDuplicates: true });
    if (e2) return toast(e2.message, 'error');
  }
  const cc = S.correctivos.find(x => x.id === id), rest = document.getElementById('corr-rest')?.value;
  if (cc?.origen === 'scada' && !rest) return toast('Indique la hora de restablecimiento', 'error');
  const hh = document.getElementById('corr-horas')?.value; const horas = hh === '' || hh == null ? null : Number(hh);
  const soloEjecuta = cc?.origen === 'scada' && !gestionaCorr(cc.area_id);
  const { error } = soloEjecuta
    ? await sb.rpc('correctivo_ejecutar', { p_id: id, p_obs: B.observaciones, p_restablecido: deLocalGT(rest), p_horas: horas, p_fotos: [] })
    : await sb.rpc('cerrar_correctivo', { p_id: id, p_obs: B.observaciones, p_horas: horas, ...(cc?.origen === 'scada' ? { p_restablecido: deLocalGT(rest) } : {}) });
  if (error) return toast(error.message, 'error');
  for (const fid of B.fotos) await fotos.del(fid);
  Object.assign(S.correctivos.find(x => x.id === id), { estado: 'Cerrado', cierre_observaciones: B.observaciones, cerrado_en: new Date().toISOString(), ...(cc?.origen === 'scada' ? { restablecido_en: deLocalGT(rest) } : {}) });
  S.borrador = null; await descargar();
  toast(soloEjecuta ? 'Marcado como ejecutado; quedó por aprobar' : 'Correctivo cerrado', 'ok'); irA('#/correctivos');
}

document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act]');
  if (!a) return;
  const act = a.dataset.act;
  if (act === 'sel-aprob') { a.checked ? S.selAprob.add(a.dataset.id) : S.selAprob.delete(a.dataset.id); a.closest('.card').classList.toggle('sel', a.checked);
    const b = document.querySelector('[data-act=aprobar-sel]'); b.textContent = `Aprobar (${S.selAprob.size})`; b.disabled = !S.selAprob.size; return; }
  if (act === 'sel-todas') { if (S.selAprob.size === S._aprob.length) S.selAprob.clear(); else S._aprob.forEach(e => S.selAprob.add(e.id)); return render(); }
  if (act === 'aprobar-sel' || act === 'aprobar-una') {
    const ids = act === 'aprobar-una' ? [a.dataset.id] : [...S.selAprob];
    a.disabled = true;
    const { data, error } = await sb.rpc('aprobar', { p_ids: ids });
    if (error) { a.disabled = false; return toast(error.message, 'error'); }
    toast(`${data} registro${data === 1 ? '' : 's'} aprobado${data === 1 ? '' : 's'}`, 'ok');
    S.selAprob.clear();
    return irA('#/aprobar');
  }
  if (act === 'rechazar') {
    const motivo = document.getElementById('motivo').value.trim();
    if (!motivo) return toast('Escriba el motivo del rechazo', 'error');
    const { error } = await sb.rpc('rechazar', { p_id: a.dataset.id, p_motivo: motivo });
    if (error) return toast(error.message, 'error');
    toast('Registro devuelto al técnico', 'ok'); return irA('#/aprobar');
  }
  if (act === 'asig-sel') { a.checked ? S._asig.sel.add(a.dataset.id) : S._asig.sel.delete(a.dataset.id); return; }
  if (act === 'asig-todos' || act === 'asig-ninguno') {
    const g = gruposPlan().find(x => x.key === S._asig.key);
    S._asig.sel = new Set(act === 'asig-todos' ? g.filas.map(f => f.id) : []); return render();
  }
  if (act === 'asignar' || act === 'reprogramar' || act === 'no-ejecutada') {
    const g = gruposPlan().find(x => x.key === a.dataset.key);
    const ids = g.filas[0].equipo_id ? [...S._asig.sel] : g.filas.map(f => f.id);
    const dia = document.getElementById('a-dia').value || null, hor = document.getElementById('a-horario').value || null;
    const nota = document.getElementById('a-nota').value.trim() || null;
    if (act === 'asignar') {
      const per = document.getElementById('a-persona').value;
      if (!per) return toast('Elija a quién asignar', 'error');
      return actualizarProg(ids, { asignado_a: per, fecha_programada: dia, horario: hor }, 'Tarea asignada');
    }
    if (!nota) return toast('Escriba la nota con el motivo', 'error');
    if (act === 'reprogramar') {
      if (!dia) return toast('Elija el nuevo día', 'error');
      return actualizarProg(ids, { estado: 'Reprogramada', fecha_programada: dia, horario: hor, nota }, 'Tarea reprogramada');
    }
    if (!confirm('¿Marcar como No ejecutada? Contará como incumplimiento.')) return;
    return actualizarProg(ids, { estado: 'No ejecutada', nota }, 'Marcada como No ejecutada');
  }
  if (act === 'filtro-corr') { S.filtroCorr = a.dataset.val; return render(); }
  if (act === 'filtro-matriz') { S.filtroMatriz = a.dataset.val; return render(); }
  if (act === 'corr-campo') return actualizarCorrectivo(location.hash.split('/')[2], { [a.dataset.campo]: a.dataset.val });
  if (act === 'cerrar-corr') { a.disabled = true; await cerrarCorrectivo(a.dataset.id); a.disabled = false; }
});
document.addEventListener('change', ev => {
  if (ev.target.dataset.act === 'corr-resp') actualizarCorrectivo(location.hash.split('/')[2], { responsable_id: ev.target.value || null });
});

// ------------------------------------------------------------------ eventos
async function agregarFoto(file, tipo) {
  if (!file) return;
  const [blob, gps] = await Promise.all([comprimir(file), ubicacion(4000)]);
  const id = uuid();
  await fotos.put({ id, blob, tipo, tipoArchivo: 'jpg', tomada_en: new Date().toISOString(), gps });
  S.borrador.fotos.push(id);
  render();
}

document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act], .seg button');
  if (!a) return;
  const seg = a.closest('.seg');
  if (seg && a.tagName === 'BUTTON' && !a.dataset.act && S.borrador) {
    ev.preventDefault();
    const campo = seg.dataset.campo, item = seg.dataset.item;
    let val = a.dataset.val;
    if (campo === 'marca') val = val === 'true';
    if (item) { S.borrador.respuestas[item] = { ...(S.borrador.respuestas[item] || {}), [campo]: val, no_aplica: false }; }
    else S.borrador[campo] = val;
    return render();
  }
  const act = a.dataset.act;
  if (act === 'ck-na' && S.borrador?.respuestas) {
    ev.preventDefault();
    const i = a.dataset.item, r = S.borrador.respuestas[i] || {};
    S.borrador.respuestas[i] = r.no_aplica ? {} : { no_aplica: true };
    return render();
  }
  if (act === 'guardar') { ev.preventDefault(); a.disabled = true; await guardarRegistro(); a.disabled = false; }
  if (act === 'enviar-correccion') { ev.preventDefault(); if (!S.borrador.fotos.length && !S.borrador.observaciones) return toast('Agregue una foto u observación', 'error'); await enviarCorreccion(); }
  if (act === 'quitar-foto') { S.borrador.fotos = S.borrador.fotos.filter(f => f !== a.dataset.id); await fotos.del(a.dataset.id); render(); }
  if (act === 'borrar-firma') { S.borrador.firmaImg = null; render(); }
  if (act === 'sincronizar') sincronizar();
  if (act === 'refrescar') { ev.preventDefault(); try { await descargar(); toast('Datos actualizados', 'ok'); } catch (e) { toast(e.message, 'error'); } render(); }
  if (act === 'tomar') {
    if (!online()) return toast('Necesita conexión para tomar la tarea', 'error');
    const { error } = await sb.rpc('tomar_tarea', { p_prog: a.dataset.id });
    if (error) return toast(error.message, 'error');
    const p = S.prog.find(x => x.id === a.dataset.id); if (p) p.asignado_a = S.yo.id;
    toast('Tarea tomada', 'ok'); render();
  }
  if (act === 'leer-aviso') {
    const n = S.avisos.find(x => x.id === a.dataset.id);
    if (n && !n.leida) { n.leida = true; sb.from('notificaciones').update({ leida: true }).eq('id', n.id).then(() => {}); guardarCache(); }
    if (n?.enlace?.startsWith('/semana')) return irA('#/semana');
    if (n?.enlace?.startsWith('/sso') || n?.enlace?.startsWith('/ejecucion') || n?.enlace?.startsWith('/correctivo/')) return irA('#' + n.enlace);
    if (n?.enlace?.startsWith('/correctivos/')) return irA('#/correctivo/' + n.enlace.split('/')[2]);
    if (n?.tipo === 'rechazada') return irA('#/rechazados');
    render();
  }
  if (act === 'activar-push') {
    const ok = await registrarPush(true);
    toast(ok ? 'Notificaciones activadas' : Notification.permission === 'denied' ? 'Permiso denegado en el teléfono' : 'No se pudieron activar', ok ? 'ok' : 'error');
    return render();
  }
  if (act === 'salir') {
    S._saliendo = true;
    if (S.pendientes && !confirm('Hay registros sin sincronizar; si cierra sesión se perderán. ¿Cerrar de todos modos?')) { S._saliendo = false; return; }
    await quitarPush();
    await sb.auth.signOut(); await borrarTodo(); location.hash = ''; location.reload();
  }
});

document.addEventListener('input', ev => {
  const el = ev.target;
  if (!S.borrador) return;
  if (el.dataset.act === 'filtro-visita') { S._filtroVisita = el.value; return; }
  if (el.dataset.item) {
    const i = el.dataset.item;
    S.borrador.respuestas[i] = { ...(S.borrador.respuestas[i] || {}), [el.dataset.campo]: el.value, no_aplica: false };
    document.getElementById('ck-' + i)?.classList.remove('falta');
    const p = S.prog.find(x => x.id === S.borrador.programacion_id);
    const it = S.checklists.get(tarea(p).checklist_id)?.items.find(x => String(x.id) === i);
    if (it) {
      const nc = evaluarNC(it, S.borrador.respuestas[i]);
      S.borrador.respuestas[i].nc = nc;
      document.getElementById('ck-' + i)?.classList.toggle('nc', nc);
      if (nc) toast(`Fuera de criterio: se abrirá un correctivo`, 'error');
    }
  } else if (el.dataset.campo === 'observaciones') S.borrador.observaciones = el.value;
});
document.addEventListener('change', async ev => {
  const el = ev.target;
  if (el.dataset.act === 'filtro-visita') { S._filtroVisita = el.value; return render(); }
  if (el.dataset.act === 'foto' || el.dataset.act === 'captura') {
    await agregarFoto(el.files[0], el.dataset.act === 'captura' ? 'captura' : 'foto');
  }
});
document.addEventListener('keyup', ev => { if (ev.target.dataset?.act === 'filtro-visita' && ev.key === 'Enter') render(); });


// ------------------------------------------------------------------ TABLERO (paso 5A)
const esJefatura = () => S.yo && (S.yo.rol === 'jefatura' || S.yo.es_admin);
const veTodasAreas = () => esJefatura() || soySupOp() || soyScada() || (esMonitoreo() && !S.yo.monitoreo_area);
S.periodo = { tipo: 'mes', ref: null };
const MESES_L = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const iso = d => d.toISOString().slice(0, 10);
function rangoPeriodo() {
  const P = S.periodo, hoy = hoyGT();
  if (!P.ref) P.ref = new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), hoy.getUTCDate()));
  const r = P.ref;
  if (P.tipo === 'semana') {
    const { anio, semana, lunes } = semanaISO(r);
    // la semana pertenece al mes de su jueves: el rango del jueves basta
    const jue = new Date(lunes.getTime() + 3 * 864e5);
    return { desde: iso(jue), hasta: iso(jue), titulo: `S${semana} · ${rangoSemana(lunes)} · S${String(semanaContrato(lunes)).padStart(2, '0')} contrato`, anio };
  }
  if (P.tipo === 'mes') {
    const d = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth(), 1)), h = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0));
    return { desde: iso(d), hasta: iso(h), titulo: `${MESES_L[r.getUTCMonth()][0].toUpperCase() + MESES_L[r.getUTCMonth()].slice(1)} ${r.getUTCFullYear()}` };
  }
  return { desde: `${r.getUTCFullYear()}-01-01`, hasta: `${r.getUTCFullYear()}-12-31`, titulo: `Año ${r.getUTCFullYear()}` };
}
function moverPeriodo(paso) {
  const P = S.periodo, r = P.ref;
  if (P.tipo === 'semana') P.ref = new Date(r.getTime() + paso * 7 * 864e5);
  else if (P.tipo === 'mes') P.ref = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + paso, 15));
  else P.ref = new Date(Date.UTC(r.getUTCFullYear() + paso, 6, 1));
}
const color = pct => pct >= 90 ? 'ok' : pct >= 75 ? 'med' : 'bad';
const barra = (lbl, pct, extra = '') => `<div class="hbar"><span class="l">${esc(lbl)}</span>
  <span class="b"><i class="${color(pct)}" style="width:${Math.max(0, Math.min(100, pct))}%"></i></span><b>${pct}%</b>${extra}</div>`;

async function vistaTablero() {
  const R = rangoPeriodo();
  const cab = `<div class="seg filtro">${['semana', 'mes', 'año'].map(t => `<button type="button" data-act="per-tipo" data-val="${t}" class="${S.periodo.tipo === (t === 'año' ? 'anio' : t) ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
    <div class="periodo"><button class="ic" data-act="per-mover" data-val="-1">‹</button><b>${esc(R.titulo)}</b><button class="ic" data-act="per-mover" data-val="1">›</button></div>${chipsArea()}`;
  if (!online()) return marco('Tablero', cab + '<p class="vacio">El tablero necesita conexión a internet.</p>');
  marco('Tablero', cab + '<div class="cargando">Calculando indicadores…</div>');
  const [{ data: T, error }, { data: CF }] = await Promise.all([
    sb.rpc('tablero', { p_desde: R.desde, p_hasta: R.hasta, p_area: S.filtroArea || null }),
    sb.rpc('confiabilidad', { p_desde: R.desde, p_hasta: R.hasta, p_area: S.filtroArea || null })]);
  if ((location.hash || (esJefatura() ? '#/tablero' : '#/semana')) !== '#/tablero') return;
  if (error) return marco('Tablero', cab + `<p class="err">${esc(error.message)}</p>`);
  S._tablero = T; if (T) T.conf = CF || null; T.area = S.filtroArea ? (S.areas.get(S.filtroArea)?.nombre || S.filtroArea) : '';
  const C = T.cumplimiento, K = T.correctivos;
  const porAprobar = T.aprobaciones.reduce((a, x) => a + x.registros, 0);
  const tile = (v, l, cls = '') => `<div class="tile ${cls}"><b>${v}</b><span>${l}</span></div>`;
  marco('Tablero', cab + `
    <div class="kpi ${color(C.pct)}"><div class="big">${C.pct}%</div><div>Cumplimiento del preventivo<br><small>${C.tareas} tareas · ${C.ejecutados} de ${C.registros} registros ejecutados</small></div></div>
    <div class="tiles">
      ${tile(C.atrasados, 'Atrasados', C.atrasados ? 'bad' : '')}${tile(C.reprogramados, 'Reprogramados')}${tile(C.no_ejecutados, 'No ejecutados', C.no_ejecutados ? 'bad' : '')}
      ${tile(K.abiertos + K.en_proceso, 'Correctivos abiertos', K.abiertos ? 'med' : '')}${tile(K.cerrados, 'Correctivos cerrados')}${tile(porAprobar, 'Por aprobar', porAprobar ? 'med' : '')}
    </div>
    ${T.por_semana.length > 1 ? `<h2>Cumplimiento por semana</h2><div class="vbars">${T.por_semana.map(s => `<div class="vb" title="${s.pct}%"><i class="${color(s.pct)}" style="height:${s.pct}%"></i><small>${s.pct}</small><span>S${s.semana}</span></div>`).join('')}</div>` : ''}

    <h2>Cumplimiento por área</h2>
    ${T.por_area.map(a => barra(a.nombre, a.pct, `<small>${a.tareas} tareas</small>`)).join('') || '<p class="meta">Sin datos</p>'}

    ${(T.por_matriz || []).length ? `<h2>Cumplimiento por matriz</h2>${T.por_matriz.map(m => barra(`${m.raiz} ${nombreMatriz(m.raiz) || m.nombre}`, m.pct, `<small>${m.tareas} tareas</small>`)).join('')}` : ''}

    <h2>Cumplimiento por técnico</h2>
    ${T.por_tecnico.length ? `<div class="scroll"><table class="tabla t2"><tr><th>Persona</th><th>Ejec.</th><th>Aprob.</th><th>Rech.</th><th>No OK</th><th>Asig. pend.</th><th>Reprog.</th></tr>
      ${T.por_tecnico.map(p => `<tr><td>${esc(p.persona)}<br><small>${esc(p.puesto || '')}</small></td><td>${p.ejecutadas}</td><td>${p.aprobadas}</td><td class="${p.rechazadas ? 'rojo' : ''}">${p.rechazadas}</td><td>${p.no_ok}</td><td class="${p.pendientes_asignadas ? 'rojo' : ''}">${p.pendientes_asignadas}</td><td>${p.reprogramadas}</td></tr>`).join('')}</table></div>` : '<p class="meta">Sin registros en el periodo</p>'}

    <h2>Atrasadas y reprogramadas (${T.atrasadas.length})</h2>
    ${T.atrasadas.length ? `<table class="tabla t2"><tr><th>Tarea</th><th>Área</th><th>Sem.</th><th>Pend.</th><th>Días</th></tr>
      ${T.atrasadas.slice(0, 25).map(a => `<tr><td>${esc(a.codigo)}</td><td>${esc(a.area)}</td><td>S${a.semana}</td><td>${a.pendientes}/${a.total}</td><td class="${a.dias > 7 ? 'rojo' : ''}">${a.dias}</td></tr>`).join('')}</table>
      ${T.atrasadas.length > 25 ? `<p class="meta">… y ${T.atrasadas.length - 25} más</p>` : ''}` : '<p class="aviso ok">Nada atrasado ✔</p>'}

    <h2>Correctivos</h2>
    <div class="tiles">${tile(K.abiertos, 'Abiertos', K.abiertos ? 'med' : '')}${tile(K.en_proceso, 'En proceso')}${tile(K.cerrados, 'Cerrados')}${tile(K.dias_cierre, 'Días prom. de cierre')}</div>
    ${['por_prioridad', 'por_origen', 'por_tipo_equipo'].map(k => Object.keys(K[k]).length ? `<p class="meta"><b>${{ por_prioridad: 'Prioridad', por_origen: 'Origen', por_tipo_equipo: 'Tipo de equipo' }[k]}:</b> ${Object.entries(K[k]).map(([a, n]) => `${esc(a)} ${n}`).join(' · ')}</p>` : '').join('')}

    <h2>Equipos con más fallas (Top 10)</h2>
    ${T.equipos_no_ok.length ? `<table class="tabla t2"><tr><th>Equipo</th><th>Tipo</th><th>No OK</th><th>Fuera de criterio</th></tr>
      ${T.equipos_no_ok.map(e => `<tr><td>${esc(e.equipo)}</td><td>${esc(e.tipo)}</td><td>${e.no_ok}</td><td>${e.nc}</td></tr>`).join('')}</table>` : '<p class="meta">Ningún equipo con fallas en el periodo</p>'}

    <h2>Aprobaciones pendientes</h2>
    ${T.aprobaciones.length ? `<table class="tabla t2"><tr><th>Aprobador</th><th>Registros</th><th>Días prom.</th><th>Máx.</th></tr>
      ${T.aprobaciones.map(a => `<tr><td>${esc(a.aprobador)}</td><td>${a.registros}</td><td>${a.dias_prom}</td><td class="${a.dias_max > 3 ? 'rojo' : ''}">${a.dias_max}</td></tr>`).join('')}</table>` : '<p class="aviso ok">Todo aprobado ✔</p>'}

    ${T.sso ? `<h2>Seguridad (SSO)</h2>
    <div class="tiles">${tile(T.sso.abiertas, 'Abiertas', T.sso.abiertas ? 'med' : '')}${tile(T.sso.altas_abiertas, 'Altas abiertas', T.sso.altas_abiertas ? 'bad' : '')}${tile(T.sso.cerradas, 'Cerradas')}</div>
    <p class="meta">Días promedio de cierre: <b>${T.sso.dias_cierre}</b>${Object.keys(T.sso.por_tipo).length ? ' · ' + Object.entries(T.sso.por_tipo).map(([k, v]) => `${esc(k)} ${v}`).join(' · ') : ''}</p>
    ${T.sso.por_area.map(x => `<div class="hbar"><span class="l">${esc(x.area)}</span><span class="b"><i class="${x.abiertas ? 'med' : 'ok'}" style="width:${100 * (x.total - x.abiertas) / x.total}%"></i></span><b>${x.total - x.abiertas}/${x.total}</b></div>`).join('')}
    <div class="acciones"><button class="btn" data-act="sso-xlsx">📄 Informe SSO (Excel)</button><button class="btn" data-act="sso-pdf">📄 Informe SSO (PDF)</button></div>` : ''}

    ${T.conf ? htmlConfiabilidad(T.conf, tile) : ''}
    ${T.scada ? `<h2>Fallas SCADA</h2>
    <div class="tiles">${tile(T.scada.abiertas, 'Abiertas', T.scada.abiertas ? 'med' : '')}${tile(T.scada.cerradas, 'Cerradas')}${tile(T.scada.horas_fuera, 'Horas fuera (equipo·h)', T.scada.horas_fuera ? 'bad' : '')}</div>
    <p class="meta">${T.scada.total} correctivos · ${T.scada.equipos} equipos afectados · ${T.scada.remotas} resueltos en remoto${Object.keys(T.scada.por_tipo).length ? ' · ' + Object.entries(T.scada.por_tipo).map(([k, v]) => `${esc(k)} ${v}`).join(' · ') : ''}</p>
    ${T.scada.top_equipos.length ? `<table class="tabla t2"><tr><th>Equipo</th><th>Tipo</th><th>Fallas</th><th>Horas</th></tr>${T.scada.top_equipos.map(e => `<tr><td>${esc(e.equipo)}</td><td>${esc(e.tipo)}</td><td>${e.fallas}</td><td>${e.horas}</td></tr>`).join('')}</table>` : ''}
    <div class="acciones"><button class="btn" data-act="sc-xlsx">📄 Informe fallas SCADA (Excel)</button><button class="btn" data-act="sc-pdf">📄 Informe fallas SCADA (PDF)</button></div>` : ''}

    <p class="pie">Calculado ${fechaHora(T.generado)}. Cada tarea de la semana pesa igual; las que tienen varios equipos o repeticiones cuentan en proporción a lo hecho. Las tareas incluidas en una visita de checklist se cuentan con la visita.</p>
    <a class="btn" href="#/informe">📄 Informe semanal para garantías</a>
    <button class="btn" data-act="per-csv">⬇ Descargar indicadores en Excel</button>`);
}

const _scripts = {};
function cargarScript(src) {
  return _scripts[src] ||= new Promise((ok, mal) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => { delete _scripts[src]; mal(new Error('No se pudo cargar ' + src)); }; document.head.append(s); });
}
function descargarBlob(blob, nombre) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = nombre;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const XL = { azul: 'FF0D2D92', marino: 'FF333F50', encabezado: 'FF004080', claro: 'FFDCE6F1', gris: 'FFD9D9D9' };

async function tableroExcel() {
  const T = S._tablero; if (!T) return;
  toast('Preparando Excel…');
  await cargarScript('./vendor/exceljs.min.js');
  const wb = new ExcelJS.Workbook(); wb.creator = 'O&M Horus III';
  const ws = wb.addWorksheet('Indicadores', { views: [{ showGridLines: false }] });
  ws.columns = [28, 14, 12, 12, 12, 12, 14, 14, 14].map(w => ({ width: w }));
  ws.mergeCells('A1:I1'); Object.assign(ws.getCell('A1'), { value: 'Indicadores de mantenimiento – PFV Horus III' });
  ws.getCell('A1').font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  ws.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.azul } };
  ws.getRow(1).height = 24;
  ws.addRow([`Periodo: ${T.desde} a ${T.hasta}${T.area ? ' · Área: ' + T.area : ''}`, '', '', '', '', '', '', `Generado: ${fechaHora(T.generado)}`]).font = { italic: true, color: { argb: XL.marino } };
  const seccion = t => { ws.addRow([]); const r = ws.addRow([t]); r.font = { bold: true, size: 12, color: { argb: XL.azul } }; };
  const tabla = (cab, filas, pctCols = []) => {
    const h = ws.addRow(cab);
    h.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.encabezado } }; c.alignment = { wrapText: true, vertical: 'middle' }; });
    filas.forEach((f, i) => {
      const r = ws.addRow(f);
      r.eachCell({ includeEmpty: true }, (c, n) => {
        if (n > cab.length) return;
        c.border = { bottom: { style: 'thin', color: { argb: XL.gris } } };
        if (i % 2) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.claro } };
        if (pctCols.includes(n)) c.numFmt = '0.0%';
      });
    });
    return filas.length;
  };
  const C = T.cumplimiento;
  seccion('1. Cumplimiento del preventivo');
  tabla(['Indicador', 'Valor'], [['Cumplimiento', C.pct / 100], ['Tareas del periodo', C.tareas], ['Registros programados', C.registros], ['Registros ejecutados', C.ejecutados],
    ['Atrasados', C.atrasados], ['Reprogramados', C.reprogramados], ['No ejecutados', C.no_ejecutados]]);
  ws.getCell(`B${ws.rowCount - 6}`).numFmt = '0.0%';
  if (T.por_semana.length) { seccion('Cumplimiento por semana'); tabla(['Semana ISO', 'Semana contrato', 'Cumplimiento'], T.por_semana.map(s => [`S${s.semana}`, `S${String(s.contrato).padStart(2, '0')}`, s.pct / 100]), [3]); }
  seccion('2. Cumplimiento por área'); tabla(['Área', 'Tareas', 'Cumplimiento'], T.por_area.map(a => [a.nombre, a.tareas, a.pct / 100]), [3]);
  if (T.por_matriz) { seccion('Cumplimiento por matriz'); tabla(['Matriz', 'Tareas', 'Cumplimiento'], T.por_matriz.map(m => [`${m.raiz} ${m.nombre}`, m.tareas, m.pct / 100]), [3]); }
  seccion('3. Cumplimiento por técnico');
  tabla(['Persona', 'Puesto', 'Ejecutadas', 'Aprobadas', 'Rechazadas', 'No OK', 'Asignadas', 'Asignadas pendientes', 'Reprogramadas'],
    T.por_tecnico.map(p => [p.persona, p.puesto, p.ejecutadas, p.aprobadas, p.rechazadas, p.no_ok, p.asignadas, p.pendientes_asignadas, p.reprogramadas]));
  seccion('4. Atrasadas y reprogramadas'); tabla(['Tarea', 'Área', 'Semana', 'Pendientes', 'Total', 'Días de atraso'], T.atrasadas.map(a => [a.codigo, a.area, `S${a.semana}`, a.pendientes, a.total, a.dias]));
  const K = T.correctivos;
  seccion('5. Correctivos');
  tabla(['Concepto', 'Cantidad'], [['Abiertos', K.abiertos], ['En proceso', K.en_proceso], ['Cerrados', K.cerrados], ['Días promedio de cierre', K.dias_cierre],
    ...Object.entries(K.por_prioridad).map(([k, v]) => [`Prioridad ${k}`, v]), ...Object.entries(K.por_origen).map(([k, v]) => [`Origen: ${k}`, v]),
    ...Object.entries(K.por_tipo_equipo).map(([k, v]) => [`Equipo: ${k}`, v])]);
  seccion('6. Equipos con más fallas (Top 10)'); tabla(['Equipo', 'Tipo', 'No OK', 'Fuera de criterio'], T.equipos_no_ok.map(e => [e.equipo, e.tipo, e.no_ok, e.nc]));
  if (T.sso) {
    seccion('8. Seguridad (SSO)');
    tabla(['Concepto', 'Cantidad'], [['Abiertas', T.sso.abiertas], ['Altas abiertas', T.sso.altas_abiertas], ['Cerradas', T.sso.cerradas], ['Días promedio de cierre', T.sso.dias_cierre],
      ...Object.entries(T.sso.por_tipo).map(([k, v]) => [`Tipo: ${k}`, v]), ...Object.entries(T.sso.por_gravedad).map(([k, v]) => [`Gravedad: ${k}`, v]),
      ...T.sso.por_area.map(x => [`Área: ${x.area} (abiertas ${x.abiertas})`, x.total])]);
  }
  if (T.scada) {
    seccion('9. Fallas SCADA');
    tabla(['Concepto', 'Cantidad'], [['Correctivos', T.scada.total], ['Abiertos', T.scada.abiertas], ['Cerrados', T.scada.cerradas], ['Resueltos en remoto', T.scada.remotas],
      ['Equipos afectados', T.scada.equipos], ['Horas fuera de servicio (equipo·h)', T.scada.horas_fuera], ...Object.entries(T.scada.por_tipo).map(([k, v]) => [`Tipo: ${k}`, v])]);
    tabla(['Equipo', 'Tipo', 'Fallas', 'Horas fuera'], T.scada.top_equipos.map(e => [e.equipo, e.tipo, e.fallas, e.horas]));
  }
  if (T.conf) {
    const F = T.conf;
    seccion('10. Confiabilidad (paros y disparos)');
    tabla(['Concepto', 'Valor'], [['Horas del periodo', F.horas_periodo], ['Fallas (paros/disparos)', F.fallas], ['Equipos afectados', F.equipos_afectados],
      ['Horas fuera de servicio (equipo·h)', F.horas_fuera], ['MTTR (h)', F.mttr ?? '—']]);
    tabla(['Tipo de equipo', 'Equipos', 'Fallas', 'Horas fuera', 'Disponibilidad %', 'MTTR h', 'MTBF h'], F.por_tipo.map(x => [x.tipo, x.equipos, x.fallas, x.horas_fuera, x.disponibilidad, x.mttr ?? '—', x.mtbf ?? '—']));
    tabla(['Equipo', 'Tipo', 'Fallas', 'Horas fuera', 'Disponibilidad %', 'MTTR h', 'MTBF h'], F.equipos.map(x => [x.equipo, x.tipo, x.fallas, x.horas_fuera, x.disponibilidad, x.mttr ?? '—', x.mtbf ?? '—']));
    if (F.por_revisar.length) tabla(['Equipo a revisar en su próximo preventivo', 'Tipo', 'Motivo'], F.por_revisar.map(x => [x.equipo, x.tipo, x.motivo]));
  }
  seccion('7. Aprobaciones pendientes'); tabla(['Aprobador', 'Registros', 'Días promedio', 'Días máximo'], T.aprobaciones.map(a => [a.aprobador, a.registros, a.dias_prom, a.dias_max]));
  ws.addRow([]); ws.addRow(['Cada tarea de la semana pesa igual; las de varios equipos o repeticiones cuentan en proporción a lo hecho. Las tareas incluidas en una visita de checklist se cuentan con la visita.']).font = { italic: true, size: 9 };
  ws.pageSetup = { paperSize: 1, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  // Listado de correctivos del periodo con su responsable
  let d0 = T.desde, d1 = T.hasta;
  if (d0 === d1) { const d = new Date(d0 + 'T12:00:00Z'), w = (d.getUTCDay() + 6) % 7; d0 = iso(new Date(d - w * 864e5)); d1 = iso(new Date(d - w * 864e5 + 6 * 864e5)); }
  const areaC = esMonitoreo() ? (S.yo.monitoreo_area || S.filtroArea) : veTodasAreas() ? S.filtroArea : S.yo.area_id;
  const fechaGT = t => iso(new Date(Date.parse(t) - 6 * 36e5));
  const LC = S.correctivos.filter(c => fechaGT(c.abierto_en) >= d0 && fechaGT(c.abierto_en) <= d1 && (!areaC || c.area_id === areaC))
    .sort((a, b) => a.abierto_en.localeCompare(b.abierto_en));
  const wl = wb.addWorksheet('Correctivos', { views: [{ state: 'frozen', ySplit: 1 }] });
  wl.columns = [14, 12, 24, 22, 50, 10, 12, 26, 17, 17].map(w => ({ width: w }));
  const hl = wl.addRow(['Número', 'Origen', 'Equipos', 'Tipo de falla', 'Descripción', 'Prioridad', 'Estado', 'Responsable', 'Abierto', 'Cerrado']);
  hl.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.azul } }; c.alignment = { wrapText: true }; });
  for (const c of LC) {
    const r = wl.addRow([c.numero, c.origen === 'scada' ? 'SCADA' : 'Preventivo', etiquetaEquipos(c), c.tipo_falla || '', c.descripcion, c.prioridad,
      c.resuelto_remoto ? 'Resuelto remoto' : c.estado, responsableCorr(c), fechaHora(c.abierto_en), c.cerrado_en ? fechaHora(c.cerrado_en) : '']);
    r.alignment = { wrapText: true, vertical: 'top' };
  }
  if (LC.length) wl.autoFilter = `A1:J${1 + LC.length}`;
  const buf = await wb.xlsx.writeBuffer();
  descargarBlob(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Indicadores Horus III ${T.desde} a ${T.hasta}.xlsx`);
  registrarDescarga('indicadores_excel', `${T.desde}..${T.hasta}`);
}

document.addEventListener('click', ev => {
  const a = ev.target.closest('[data-act^="per-"]'); if (!a) return;
  if (a.dataset.act === 'per-tipo') { S.periodo.tipo = a.dataset.val === 'año' ? 'anio' : a.dataset.val; return render(); }
  if (a.dataset.act === 'per-mover') { moverPeriodo(+a.dataset.val); return render(); }
  if (a.dataset.act === 'per-csv') tableroExcel().catch(e => toast(e.message, 'error'));
});

// ------------------------------------------------------------------ INFORME SEMANAL (paso 5B)
const MES3 = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const DIAS_L = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const fD = d => new Date(d + 'T12:00:00Z');
const dmy = d => { const x = fD(d); return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`; };
const corto = d => { const x = typeof d === 'string' ? fD(d) : d; return `${String(x.getUTCDate()).padStart(2, '0')}${MES3[x.getUTCMonth()]}`; };
function semanaDeContrato(n) { const l = new Date(Date.parse(CONTRATO_S01) + (n - 1) * 7 * 864e5); return { ...semanaISO(l), lunes: l }; }
function etiquetaSemana(I) {
  const l = fD(I.lunes), d = new Date(l.getTime() + 6 * 864e5);
  const cc = String(I.contrato).padStart(2, '0');
  return { cc, pestana: `S${cc} ${corto(l)}-${corto(d)}${String(d.getUTCFullYear()).slice(2)}`,
    rango: `${dmy(I.lunes)} al ${dmy(d.toISOString().slice(0, 10))}`, anioContrato: Math.ceil(I.contrato / 52) };
}
S.infSemana = null;
async function vistaInforme() {
  const actual = semanaContrato(S.semana.lunes);
  if (!S.infSemana) S.infSemana = Math.max(1, actual);
  const opciones = [...Array(Math.max(actual + 1, 1)).keys()].map(i => i + 1).reverse()
    .map(n => { const w = semanaDeContrato(n); return `<option value="${n}" ${n === S.infSemana ? 'selected' : ''}>S${String(n).padStart(2, '0')} contrato · ${rangoSemana(w.lunes)} (S${w.semana} ISO)</option>`; }).join('');
  const cab = `<label class="lbl">Semana del contrato<select data-act="inf-semana">${opciones}</select></label>`;
  if (!online()) return marco('Informe semanal', cab + '<p class="vacio">El informe necesita conexión a internet.</p>', { atras: '#/mas' });
  marco('Informe semanal', cab + '<div class="cargando">Preparando informe…</div>', { atras: '#/mas' });
  const w = semanaDeContrato(S.infSemana);
  const { data: I, error } = await sb.rpc('informe_semana', { p_anio: w.anio, p_semana: w.semana });
  if (!location.hash.startsWith('#/informe')) return;
  if (error) return marco('Informe semanal', cab + `<p class="err">${esc(error.message)}</p>`, { atras: '#/mas' });
  S._informe = I;
  const F = I.filas, n = e => F.filter(f => f.estado === e).length;
  const ej = n('Ejecutada'), pct = F.length ? Math.round(1000 * ej / F.length) / 10 : 0;
  const sinAprob = F.filter(f => f.firma === 'Pendiente de aprobación').length;
  marco('Informe semanal', cab + `
    <div class="tiles">
      <div class="tile"><b>${F.length}</b><span>Programadas</span></div><div class="tile"><b>${ej}</b><span>Ejecutadas</span></div>
      <div class="tile"><b>${pct}%</b><span>Cumplimiento</span></div><div class="tile ${n('Reprogramada') ? 'med' : ''}"><b>${n('Reprogramada')}</b><span>Reprogramadas</span></div>
      <div class="tile ${F.filter(f => f.resultado === 'No OK').length ? 'bad' : ''}"><b>${F.filter(f => f.resultado === 'No OK').length}</b><span>No OK</span></div>
      <div class="tile"><b>${I.fotos.length}</b><span>Fotos</span></div>
      <div class="tile"><b>${(I.checklists || []).length}</b><span>Anexos de checklist</span></div>
    </div>
    ${sinAprob ? `<p class="aviso late">${sinAprob} filas ejecutadas aún no están aprobadas; saldrán con la nota "Pendiente de aprobación".</p>` : ''}
    <button class="btn primary big" data-act="inf-excel">⬇ Excel (para copiar y pegar)</button>
    <button class="btn primary big" data-act="inf-pdf">⬇ PDF con portada</button>
    <button class="btn" data-act="inf-zip" ${I.fotos.length || (I.checklists || []).length ? '' : 'disabled'}>⬇ Fotos y anexos de checklist en .zip (${I.fotos.length} fotos · ${(I.checklists || []).length} anexos)</button>
    <p class="pie">Las fotos se nombran Equipo_número_Responsable (ej.: Inv 1.01_1_Milton Godinez.jpg) y cada equipo con checklist lleva su anexo en PDF en la misma carpeta. Una fila por tarea y por día; las tareas de varios equipos salen en una sola fila con el avance (por ejemplo, 38 de 38 equipos). Correctivos de la semana: ${I.correctivos.length}.</p>`, { atras: '#/mas' });
}

async function informeExcel() {
  const I = S._informe, E = etiquetaSemana(I);
  await cargarScript('./vendor/exceljs.min.js');
  const wb = new ExcelJS.Workbook(); wb.creator = 'O&M Horus III';
  const ws = wb.addWorksheet(E.pestana, { views: [{ state: 'frozen', ySplit: 6 }] });
  const anchos = [11, 13.9, 12, 13, 8, 30, 58, 13, 22, 20, 13, 13, 11, 34, 22];
  ws.columns = anchos.map(w => ({ width: w }));
  const AZUL = 'FF1F3A5F', AMARILLO = 'FFFFF9DB', GRIS = 'FF595959';
  ws.getCell('A1').value = `Año ${E.anioContrato} · Semana ${E.cc} — ${E.rango} (lunes a domingo)`;
  ws.getCell('A1').font = { bold: true, size: 13, color: { argb: AZUL } };
  ws.getCell('A2').value = `Horus III · Semana ISO ${I.semana} de ${I.anio} · Generado desde O&M Horus III el ${fechaHora(new Date().toISOString())}`;
  ws.getCell('A2').font = { size: 9.5, color: { argb: GRIS } };
  const N = I.filas.length, fin = 6 + Math.max(N, 1);
  [['A3', 'Programadas'], ['B3', { formula: `COUNTA(E7:E${fin})` }], ['C3', 'Ejecutadas'], ['D3', { formula: `COUNTIF(K7:K${fin},"Ejecutada")` }],
   ['E3', 'Reprogramadas'], ['F3', { formula: `COUNTIF(K7:K${fin},"Reprogramada")` }], ['G3', 'No OK'], ['H3', { formula: `COUNTIF(M7:M${fin},"No OK")` }],
   ['I3', '% Cumplimiento'], ['J3', { formula: 'IF(B3=0,0,D3/B3)' }]].forEach(([c, v]) => { ws.getCell(c).value = v; ws.getCell(c).font = { bold: true, size: 10, color: { argb: typeof v === 'string' ? AZUL : 'FF000000' } }; });
  ws.getCell('J3').numFmt = '0.0%';
  ws.getCell('A4').value = 'Generado automáticamente desde la app. Las filas ejecutadas que aún no tienen aprobación del supervisor llevan en Firma la nota "Pendiente de aprobación". Cada "No OK" abre un aviso correctivo.';
  ws.getCell('A4').font = { size: 9, color: { argb: GRIS } };
  const cab = ['Día', 'Fecha', 'Horario', 'Bloque', 'Item', 'Área / Sistema', 'Actividad', 'Frecuencia', 'Alcance / Nota', 'Responsable', 'Estado', 'Fecha Realizada', 'Resultado', 'Observaciones / Acción Correctiva', 'Firma'];
  const h = ws.getRow(6); h.values = cab; h.height = 32;
  h.eachCell(c => { c.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } }; c.alignment = { wrapText: true, vertical: 'middle', horizontal: 'center' }; });
  const borde = { style: 'thin', color: { argb: 'FFBFBFBF' } };
  I.filas.forEach((f, i) => {
    const fe = fD(f.fecha);
    const bloque = f.horario || (f.frecuencia === 'Diario' ? 'Rutina diaria' : '');
    const r = ws.getRow(7 + i);
    r.values = [DIAS_L[fe.getUTCDay()], new Date(Date.UTC(fe.getUTCFullYear(), fe.getUTCMonth(), fe.getUTCDate())), f.horario || '', bloque, f.codigo,
      f.area_nombre, f.actividad, f.frecuencia, f.alcance || '', f.responsable || '', f.estado,
      f.fecha_realizada ? new Date(f.fecha_realizada + 'T00:00:00Z') : null, f.resultado || '', f.observaciones || '', f.firma || ''];
    r.eachCell({ includeEmpty: true }, (c, n) => {
      if (n > 15) return;
      c.font = { size: n === 5 ? 9 : 10, bold: n === 5 }; c.alignment = { wrapText: true, vertical: 'top' };
      c.border = { top: borde, bottom: borde, left: borde, right: borde };
      if (n >= 10) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AMARILLO } };
    });
    r.getCell(2).numFmt = 'ddd dd/mm/yyyy'; r.getCell(12).numFmt = 'dd/mm/yyyy';
    if (f.resultado === 'No OK') r.getCell(13).font = { size: 10, bold: true, color: { argb: 'FFC00000' } };
    if (f.firma === 'Pendiente de aprobación') r.getCell(15).font = { size: 10, italic: true, color: { argb: 'FFB45F06' } };
  });
  ws.dataValidations.add(`K7:K${fin}`, { type: 'list', allowBlank: true, formulae: ['"Pendiente,Ejecutada,Reprogramada,No ejecutada"'] });
  ws.dataValidations.add(`M7:M${fin}`, { type: 'list', allowBlank: true, formulae: ['"OK,No OK,N/A"'] });
  ws.autoFilter = `A6:O${fin}`;
  ws.pageSetup = { paperSize: 1, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '6:6' };
  // Correctivos de la semana
  const wc = wb.addWorksheet('Correctivos');
  wc.columns = [16, 14, 60, 12, 12, 26, 18, 18].map(w => ({ width: w }));
  const hc = wc.addRow(['Número', 'Equipo', 'Descripción', 'Prioridad', 'Estado', 'Responsable', 'Abierto', 'Cerrado']);
  hc.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } }; });
  I.correctivos.forEach(c => { const r = wc.addRow([c.numero, c.equipo || '', c.descripcion, c.prioridad, c.estado, corrPorNumero(c.numero) ? responsableCorr(corrPorNumero(c.numero)) : '', fechaHora(c.abierto), c.cerrado ? fechaHora(c.cerrado) : '']); r.alignment = { wrapText: true, vertical: 'top' }; });
  const buf = await wb.xlsx.writeBuffer();
  descargarBlob(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Programa Mant. Preventivo ${E.pestana}.xlsx`);
  registrarDescarga('garantias_excel', E.pestana);
}

async function imagenDataURL(src) {
  const b = await (await fetch(src)).blob();
  return new Promise(ok => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(b); });
}
async function informePDF() {
  const I = S._informe, E = etiquetaSemana(I);
  await cargarScript('./vendor/jspdf.umd.min.js'); await cargarScript('./vendor/jspdf.plugin.autotable.min.js');
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'letter', orientation: 'portrait' });
  // Portada: misma base del formato de informe
  doc.addImage(await imagenDataURL('./icons/portada.jpg'), 'JPEG', 0, 0, 215.9, 279.4);
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15);
  doc.text('PROGRAMA DE MANTENIMIENTO PREVENTIVO', 25, 80.5); doc.setFontSize(11); doc.setFont('helvetica', 'normal');
  doc.text(`PFV Horus III · Informe semanal S${E.cc} del contrato`, 25, 86.5);
  doc.setTextColor(51, 63, 80); doc.setFontSize(10); doc.setFont('helvetica', 'bold');
  doc.text(`Periodo: ${E.rango}`, 114, 190.5); doc.setFont('helvetica', 'normal');
  doc.text(`Semana ISO ${I.semana} de ${I.anio}`, 114, 195.5);
  doc.text(`Fecha de emisión: ${dmy(new Date().toISOString().slice(0, 10))}`, 114, 200.5);
  // Resumen + tabla
  const F = I.filas, ej = F.filter(f => f.estado === 'Ejecutada').length;
  const pct = F.length ? (100 * ej / F.length).toFixed(1) : '0.0';
  doc.addPage('letter', 'landscape');
  const W = doc.internal.pageSize.getWidth();
  const encabezado = () => {
    doc.setFillColor(217, 217, 217); doc.rect(0, 0, W, 12, 'F');
    doc.setTextColor(51, 63, 80); doc.setFontSize(9); doc.setFont('helvetica', 'bold');
    doc.text(`Programa Mant. Preventivo O&M Horus III · S${E.cc} contrato (${E.rango})`, 10, 7.8);
    doc.setFont('helvetica', 'normal'); doc.text('Versión 1 · Generado con O&M Horus III', W - 10, 7.8, { align: 'right' });
  };
  encabezado();
  doc.setFontSize(10); doc.setTextColor(31, 58, 95); doc.setFont('helvetica', 'bold');
  doc.text(`Programadas: ${F.length}    Ejecutadas: ${ej}    Reprogramadas: ${F.filter(f => f.estado === 'Reprogramada').length}    No OK: ${F.filter(f => f.resultado === 'No OK').length}    Cumplimiento: ${pct}%`, 10, 19);
  doc.autoTable({
    startY: 23, margin: { top: 16, left: 8, right: 8, bottom: 12 }, theme: 'grid',
    head: [['Día / Fecha', 'Item', 'Área / Sistema', 'Actividad', 'Frecuencia', 'Alcance', 'Responsable', 'Estado', 'F. realizada', 'Resultado', 'Observaciones', 'Firma']],
    body: F.map(f => [`${DIAS_L[fD(f.fecha).getUTCDay()]}\n${dmy(f.fecha)}`, f.codigo, f.area_nombre, f.actividad, f.frecuencia, f.alcance || '',
      f.responsable || '', f.estado, f.fecha_realizada ? dmy(f.fecha_realizada) : '', f.resultado || '', f.observaciones || '', f.firma || '']),
    styles: { fontSize: 6.5, cellPadding: 1.2, overflow: 'linebreak', valign: 'top', lineColor: [191, 191, 191], lineWidth: .1 },
    headStyles: { fillColor: [31, 58, 95], textColor: 255, fontStyle: 'bold', halign: 'center', fontSize: 6.5 },
    columnStyles: { 0: { cellWidth: 17 }, 1: { cellWidth: 12, fontStyle: 'bold' }, 2: { cellWidth: 24 }, 3: { cellWidth: 56 }, 4: { cellWidth: 15 }, 5: { cellWidth: 18 },
      6: { cellWidth: 20 }, 7: { cellWidth: 19 }, 8: { cellWidth: 14 }, 9: { cellWidth: 13 }, 10: { cellWidth: 32 }, 11: { cellWidth: 19 } },
    alternateRowStyles: { fillColor: [242, 245, 250] },
    didParseCell: d => {
      if (d.section !== 'body') return;
      if (d.column.index === 9 && d.cell.raw === 'No OK') { d.cell.styles.textColor = [192, 0, 0]; d.cell.styles.fontStyle = 'bold'; }
      if (d.column.index === 11 && d.cell.raw === 'Pendiente de aprobación') { d.cell.styles.textColor = [180, 95, 6]; d.cell.styles.fontStyle = 'italic'; }
    },
    didDrawPage: () => encabezado(),
  });
  if (I.correctivos.length) {
    doc.addPage('letter', 'landscape'); encabezado();
    doc.setFontSize(11); doc.setTextColor(31, 58, 95); doc.setFont('helvetica', 'bold'); doc.text('Avisos correctivos de la semana', 10, 20);
    doc.autoTable({ startY: 24, margin: { top: 16, left: 8, right: 8 }, theme: 'grid',
      head: [['Número', 'Equipo', 'Descripción', 'Prioridad', 'Estado', 'Responsable', 'Abierto', 'Cerrado']],
      body: I.correctivos.map(c => [c.numero, c.equipo || '', c.descripcion, c.prioridad, c.estado, corrPorNumero(c.numero) ? responsableCorr(corrPorNumero(c.numero)) : '', fechaHora(c.abierto), c.cerrado ? fechaHora(c.cerrado) : '']),
      styles: { fontSize: 8, cellPadding: 1.5 }, headStyles: { fillColor: [31, 58, 95] }, columnStyles: { 2: { cellWidth: 90 } }, didDrawPage: () => encabezado() });
  }
  const tot = doc.getNumberOfPages();
  for (let i = 2; i <= tot; i++) { doc.setPage(i); doc.setFontSize(8); doc.setTextColor(120); doc.text(`Página ${i - 1} de ${tot - 1}`, doc.internal.pageSize.getWidth() - 10, doc.internal.pageSize.getHeight() - 5, { align: 'right' }); }
  descargarBlob(doc.output('blob'), `Informe Mant. Preventivo ${E.pestana}.pdf`);
  registrarDescarga('garantias_pdf', E.pestana);
}

const nombreArchivo = t => String(t || '').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();

async function informeZip(btn) {
  const I = S._informe, E = etiquetaSemana(I);
  await cargarScript('./vendor/jszip.min.js');
  const CH = I.checklists || [];
  if (CH.length) { await cargarScript('./vendor/jspdf.umd.min.js'); await cargarScript('./vendor/jspdf.plugin.autotable.min.js'); }
  const zip = new JSZip(), periodo = E.pestana, cuenta = {}, fotosDe = {};
  const carpeta = x => `${x.item}/${periodo}/${x.ubicacion}/${nombreArchivo(x.equipo || x.item)}`;
  // firmar todas las rutas: fotos y firmas de los técnicos
  const rutas = [...I.fotos.map(f => f.ruta), ...CH.map(c => c.firma_ruta).filter(Boolean)];
  const urls = {};
  for (let i = 0; i < rutas.length; i += 100) {
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(rutas.slice(i, i + 100), 3600);
    if (error) throw error;
    data.forEach(d => { if (d.signedUrl) urls[d.path] = d.signedUrl; });
  }
  let hechas = 0, fallas = 0;
  const total = I.fotos.length + CH.length;
  // fotos: <Equipo o Item>_<n>_<Responsable>.jpg
  for (let i = 0; i < I.fotos.length; i += 50) {
    await Promise.all(I.fotos.slice(i, i + 50).map(async f => {
      const base = carpeta(f);
      const n = cuenta[base] = (cuenta[base] || 0) + 1;
      const nombre = `${base}_${n}${f.responsable ? '_' + nombreArchivo(f.responsable) : ''}.${f.ruta.endsWith('.png') ? 'png' : 'jpg'}`;
      (fotosDe[f.ejecucion] = fotosDe[f.ejecucion] || []).push(nombre.split('/').pop());
      try { zip.file(nombre, await (await fetch(urls[f.ruta])).blob()); } catch { fallas++; }
      hechas++; if (btn) btn.textContent = `Descargando… ${hechas}/${total}`;
    }));
  }
  // anexos: <Equipo o Item>_checklist_<Responsable>.pdf
  const usados = {};
  for (const c of CH) {
    const base = `${carpeta(c)}_checklist${c.responsable ? '_' + nombreArchivo(c.responsable) : ''}`;
    const k = usados[base] = (usados[base] || 0) + 1;
    try {
      const firma = c.firma_ruta && urls[c.firma_ruta] ? await imagenDataURL(urls[c.firma_ruta]) : null;
      zip.file(`${base}${k > 1 ? '_' + k : ''}.pdf`, anexoChecklistPDF(c, E, fotosDe[c.ejecucion] || [], firma));
    } catch (e) { console.error(e); fallas++; }
    hechas++; if (btn) btn.textContent = `Descargando… ${hechas}/${total}`;
  }
  if (btn) btn.textContent = 'Comprimiendo…';
  const blob = await zip.generateAsync({ type: 'blob' });
  descargarBlob(blob, `Fotos y anexos ${periodo}.zip`);
  registrarDescarga('garantias_fotos_zip', periodo);
  if (fallas) toast(`${fallas} archivos no se pudieron incluir`, 'error');
}

function puntosAnexo(c) {     // los puntos que tocaban en esa visita + los que tengan respuesta
  const P = c.puntos || [], apr = P.filter(p => !p.tarea), plan = P.filter(p => p.tarea);
  const base = plan.length ? [...(apr.length ? puntosDeVisita(apr, c.frecuencias) : []), ...plan.filter(p => !c.tareas || c.tareas.includes(p.tarea))]
    : puntosDeVisita(P, c.frecuencias);
  return P.filter(p => base.includes(p) || p.respondido);
}
function valorPunto(p) {
  if (p.fijo_na && (!p.respondido || p.no_aplica)) return 'N/A';
  if (!p.respondido) return 'Sin dato';
  if (p.no_aplica) return 'N/A';
  if (p.tipo === 'marca') return p.marca === true ? 'Completo' : p.marca === false ? 'Incompleto' : 'Sin dato';
  if (p.tipo === 'numero') return p.valor_numero == null ? 'Sin dato' : `${p.valor_numero}${p.unidad ? ' ' + p.unidad : ''}`;
  return p.valor_texto || 'Sin dato';
}
// la fuente del PDF no tiene Ω, ≤, ≥…: se cambian por equivalentes legibles
const PDF_CAR = { 'Ω': 'ohm', '≤': '<=', '≥': '>=', '≈': '~', '±': '+/-', '→': '->', '✓': 'OK', '✕': 'X', '’': "'", '“': '"', '”': '"' };
const pdfLimpio = o => typeof o === 'string' ? o.replace(/[Ω≤≥≈±→✓✕’“”]/g, m => PDF_CAR[m]).replace(/[^\x00-\xFF–—…·°]/g, '')
  : Array.isArray(o) ? o.map(pdfLimpio) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, pdfLimpio(v)])) : o;
function anexoChecklistPDF(c, E, fotos, firma) {
  const { jsPDF } = window.jspdf;
  c = pdfLimpio(c);
  const doc = new jsPDF({ unit: 'mm', format: 'letter', orientation: 'portrait' });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
  const AZUL = [31, 58, 95];
  const enc = () => {
    doc.setFillColor(217, 217, 217); doc.rect(0, 0, W, 12, 'F');
    doc.setTextColor(51, 63, 80); doc.setFontSize(9); doc.setFont('helvetica', 'bold');
    doc.text(`Anexo de checklist · PFV Horus III · S${E.cc} contrato (${E.rango})`, 10, 7.8);
    doc.setFont('helvetica', 'normal'); doc.text('Generado con O&M Horus III', W - 10, 7.8, { align: 'right' });
  };
  enc();
  doc.setTextColor(...AZUL); doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
  doc.text(`${c.equipo || c.item} · ${c.checklist}${c.version ? ' (v' + c.version + ')' : ''}`, 10, 22);
  const fh = t => t ? new Date(t).toLocaleString('es-GT', { timeZone: 'America/Guatemala', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  const aprob = c.aprobacion === 'Aprobada' ? `${c.aprobador || ''}${c.aprobado_en ? ' · ' + fh(c.aprobado_en) : ''}` : 'Pendiente de aprobación';
  const datos = [
    ['Visita', `${c.item} · ${c.actividad}`], ['Equipo / Ubicación', `${c.equipo || '—'} · ${c.ubicacion}`],
    ['Responsable de la ejecución', c.responsable || ''], ['Fecha de ejecución', `${c.inicio ? fh(c.inicio) + ' a ' : ''}${fh(c.fin)}`],
    ['Resultado', c.resultado || ''], ['Aprobación', aprob],
    ...(c.correctivos ? [['Correctivos abiertos', c.correctivos]] : []),
    ...(c.nota_tardio ? [['Registro tardío', c.nota_tardio]] : []),
    ...(c.corregido ? [['Corrección del administrador', `${c.corregido.por || ''} · ${fh(c.corregido.en)} · ${c.corregido.motivo || ''}`]] : []),
  ];
  doc.autoTable({ startY: 26, theme: 'plain', body: datos, margin: { left: 10, right: 10 },
    styles: { fontSize: 9, cellPadding: 1.2 }, columnStyles: { 0: { cellWidth: 52, fontStyle: 'bold', textColor: AZUL } },
    didParseCell: d => { if (d.column.index === 1 && d.row.raw[0] === 'Resultado' && d.cell.raw === 'No OK') { d.cell.styles.textColor = [192, 0, 0]; d.cell.styles.fontStyle = 'bold'; } } });
  const P = puntosAnexo(c);
  const filasA = []; { let bq = null; for (const p of P) { if (p.bloque && p.bloque !== bq) filasA.push({ b: bq = p.bloque }); filasA.push(p); } }
  const nc = P.filter(p => p.conforme === false).length, na = P.filter(p => p.no_aplica).length, sd = P.filter(p => !p.respondido).length;
  doc.setFontSize(9); doc.setTextColor(80); doc.setFont('helvetica', 'normal');
  doc.text(`${P.length} puntos · ${nc} fuera de criterio / incompletos · ${na} N/A${sd ? ` · ${sd} sin dato` : ''}`, 10, doc.lastAutoTable.finalY + 6);
  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 9, theme: 'grid', margin: { top: 16, left: 10, right: 10, bottom: 14 },
    head: [['N°', 'Punto de inspección', 'Frec.', 'Criterio', 'Resultado']],
    body: filasA.map(p => p.b ? [{ content: p.b, colSpan: 5, styles: { fillColor: [230, 236, 245], fontStyle: 'bold', textColor: AZUL, halign: 'left' } }] : [p.tarea || p.numero, p.actividad, p.frecuencia || '',
      [p.min != null ? `>= ${p.min}` : '', p.max != null ? `<= ${p.max}` : ''].filter(Boolean).join(' y ') + (p.min != null || p.max != null ? (p.unidad ? ' ' + p.unidad : '') : ''),
      valorPunto(p)]),
    styles: { fontSize: 7.5, cellPadding: 1.3, overflow: 'linebreak', valign: 'top', lineColor: [191, 191, 191], lineWidth: .1 },
    headStyles: { fillColor: AZUL, textColor: 255, fontStyle: 'bold' },
    columnStyles: { 0: { cellWidth: 15, halign: 'center' }, 1: { cellWidth: 104 }, 2: { cellWidth: 20 }, 3: { cellWidth: 22 }, 4: { cellWidth: 34, fontStyle: 'bold' } },
    didParseCell: d => {
      if (d.section !== 'body') return;
      const p = filasA[d.row.index]; if (p.b) return;
      if (p.conforme === false) { d.cell.styles.fillColor = [253, 236, 236]; if (d.column.index === 4) d.cell.styles.textColor = [192, 0, 0]; }
      else if (d.column.index === 4 && (p.no_aplica || !p.respondido)) d.cell.styles.textColor = [110, 110, 110];
    },
    didDrawPage: () => enc(),
  });
  let y = doc.lastAutoTable.finalY + 8;
  const asegurar = h => { if (y + h > H - 14) { doc.addPage(); enc(); y = 20; } };
  const bloque = (tit, txt) => {
    const lineas = doc.splitTextToSize(txt, W - 20);
    asegurar(8 + lineas.length * 4.2);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(...AZUL); doc.text(tit, 10, y); y += 5;
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(40); doc.text(lineas, 10, y); y += lineas.length * 4.2 + 4;
  };
  bloque('Observaciones del técnico', c.observaciones || 'Sin observaciones.');
  bloque('Evidencia fotográfica', fotos.length ? `${fotos.length} foto${fotos.length > 1 ? 's' : ''} en esta misma carpeta: ${fotos.join(', ')}` : 'Sin fotos.');
  asegurar(40);
  doc.setDrawColor(150); doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(40);
  if (firma) { try { doc.addImage(firma, 'PNG', 14, y, 70, 21); } catch { } }
  doc.line(12, y + 23, 92, y + 23); doc.line(W - 92, y + 23, W - 12, y + 23);
  doc.text(`Ejecutó: ${c.responsable || ''}`, 12, y + 28);
  if (c.aprobacion === 'Aprobada') { doc.setFont('helvetica', 'bold'); doc.text(c.aprobador || '', W - 52, y + 18, { align: 'center' }); doc.setFont('helvetica', 'normal'); }
  doc.text(c.aprobacion === 'Aprobada' ? `Aprobó: ${c.aprobador || ''} · ${fh(c.aprobado_en)}` : 'Aprobación: pendiente', W - 92, y + 28);
  const tot = doc.getNumberOfPages();
  for (let i = 1; i <= tot; i++) { doc.setPage(i); doc.setFontSize(8); doc.setTextColor(120); doc.text(`${c.equipo || c.item} · Página ${i} de ${tot}`, W - 10, H - 6, { align: 'right' }); }
  return doc.output('blob');
}

document.addEventListener('change', ev => { if (ev.target.dataset?.act === 'inf-semana') { S.infSemana = +ev.target.value; render(); } });
document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="inf-"]'); if (!a || a.tagName === 'SELECT') return;
  const txt = a.textContent; a.disabled = true;
  try {
    if (a.dataset.act === 'inf-excel') { a.textContent = 'Generando Excel…'; await informeExcel(); }
    if (a.dataset.act === 'inf-pdf') { a.textContent = 'Generando PDF…'; await informePDF(); }
    if (a.dataset.act === 'inf-zip') await informeZip(a);
  } catch (e) { toast(e.message || String(e), 'error'); }
  a.disabled = false; a.textContent = txt;
});

// ------------------------------------------------------------------ CONTRASEÑA PROPIA Y ADMINISTRACIÓN (0.11)
function vistaCrearContrasena() {
  $app.innerHTML = `<div class="login"><img src="icons/logo-horus.png" alt="Horus energy" class="logo-big">
    <h1>Cree su contraseña</h1>
    <p class="sub">Hola ${esc(S.yo.nombre)}. Por seguridad, cambie la contraseña inicial por una propia antes de continuar.</p>
    <form id="fpass">
      <label>Nueva contraseña<input type="password" name="p1" minlength="8" required autocomplete="new-password"></label>
      <label>Repita la contraseña<input type="password" name="p2" minlength="8" required autocomplete="new-password"></label>
      <p class="sub">Mínimo 8 caracteres, con letras y números.</p>
      <button class="btn primary big" type="submit">Guardar y entrar</button>
    </form>
    <button class="btn" data-act="salir">Cerrar sesión</button></div>`;
  document.getElementById('fpass').addEventListener('submit', async ev => {
    ev.preventDefault();
    const f = ev.target, p1 = f.p1.value, p2 = f.p2.value;
    if (p1 !== p2) return toast('Las contraseñas no coinciden', 'error');
    if (p1.length < 8 || !/[A-Za-z]/.test(p1) || !/\d/.test(p1)) return toast('Use al menos 8 caracteres con letras y números', 'error');
    f.querySelector('button').disabled = true;
    const { error } = await sb.auth.updateUser({ password: p1 });
    if (error) { f.querySelector('button').disabled = false; return toast(/same|different/i.test(error.message) ? 'Debe ser distinta a la contraseña inicial' : error.message, 'error'); }
    await sb.rpc('contrasena_cambiada');
    S.yo.debe_cambiar = false; await guardarCache();
    toast('Contraseña guardada', 'ok'); render();
  });
}

const ROLES = { tecnico: 'Técnico', supervisor: 'Supervisor', jefatura: 'Jefatura', monitoreo: 'Monitoreo' };
S.admUsuarios = null; S.admFiltro = '';
async function cargarUsuarios() {
  const { data, error } = await sb.rpc('admin_usuarios');
  if (error) throw error;
  S.admUsuarios = data; return data;
}
async function vistaUsuarios() {
  if (!S.yo.es_admin) return irA('#/mas');
  if (!online()) return necesitaRed('Usuarios');
  marco('Usuarios', '<div class="cargando">Cargando usuarios…</div>', { atras: '#/mas' });
  let L; try { L = await cargarUsuarios(); } catch (e) { return marco('Usuarios', `<p class="err">${esc(e.message)}</p>`, { atras: '#/mas' }); }
  const q = S.admFiltro.toLowerCase();
  const vis = L.filter(u => !q || `${u.nombre} ${u.apellido} ${u.puesto} ${u.correo} ${u.area_id}`.toLowerCase().includes(q));
  const fila = u => `<a class="card ${u.activo ? '' : 'baja'}" href="#/usuario/${u.id}">
      <div class="row1"><b>${esc(u.nombre)} ${esc(u.apellido)}</b><span class="dep">${u.rol === 'monitoreo' ? 'Monitoreo' + (u.monitoreo_area ? ' · ' + esc(S.areas.get(u.monitoreo_area)?.nombre || '') : '') : esc(S.areas.get(u.area_id)?.nombre || u.area_id)}</span>
        ${u.es_admin ? '<span class="tag">Admin</span>' : ''}${u.es_sso ? '<span class="tag">SSO</span>' : ''}${u.es_scada ? '<span class="tag">SCADA</span>' : ''}${u.acceso_hasta ? `<span class="tag ${u.acceso_hasta < new Date().toISOString().slice(0, 10) ? 'late' : ''}">Hasta ${u.acceso_hasta.split('-').reverse().join('/')}</span>` : ''}${!u.activo ? '<span class="tag late">De baja</span>' : !u.tiene_cuenta ? '<span class="tag late">Sin cuenta</span>' : u.debe_cambiar ? '<span class="tag">Contraseña inicial</span>' : ''}</div>
      <div class="meta">${esc(u.puesto)} · ${ROLES[u.rol] || u.rol} · ${esc(u.correo || 'sin correo')}</div>
      <div class="meta">${u.ultimo_acceso ? 'Último acceso ' + fechaHora(u.ultimo_acceso) : 'Nunca ha entrado'}</div></a>`;
  marco('Usuarios', `
    <a class="btn primary" href="#/usuario/nuevo">➕ Nuevo usuario</a>
    <input type="search" id="adm-buscar" class="sel" placeholder="Buscar nombre, puesto, correo o área" value="${esc(S.admFiltro)}">
    <p class="meta">${L.filter(u => u.activo).length} activos · ${L.filter(u => u.activo && u.tiene_cuenta).length} con cuenta · ${L.filter(u => !u.activo).length} de baja</p>
    ${vis.map(fila).join('') || '<p class="vacio">Sin resultados</p>'}`, { atras: '#/mas' });
}
function vistaUsuario(id) {
  if (!S.yo.es_admin) return irA('#/mas');
  const nuevo = id === 'nuevo';
  const u = nuevo ? { nombre: '', apellido: '', puesto: '', rol: 'tecnico', area_id: 'MANTO', es_admin: false, activo: true, correo: '', tiene_cuenta: false }
    : (S.admUsuarios || []).find(x => x.id === id);
  if (!u) return irA('#/usuarios');
  const yoMismo = u.id === S.yo.id;
  const opsArea = [...S.areas.values()].map(a => `<option value="${a.id}" ${u.area_id === a.id ? 'selected' : ''}>${esc(a.nombre)}</option>`).join('');
  marco(nuevo ? 'Nuevo usuario' : `${u.nombre} ${u.apellido}`, `
    <form id="fusr">
      <label class="lbl">Nombre<input name="nombre" class="sel" required value="${esc(u.nombre)}"></label>
      <label class="lbl">Apellido<input name="apellido" class="sel" required value="${esc(u.apellido)}"></label>
      <label class="lbl">Puesto<input name="puesto" class="sel" required value="${esc(u.puesto)}" placeholder="Ej.: Técnico 1, Supervisor Manto"></label>
      <label class="lbl">Permiso en la app<select name="rol" class="sel">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${u.rol === k ? 'selected' : ''}>${v}${k === 'tecnico' ? ' (registra tareas)' : k === 'supervisor' ? ' (aprueba y planifica su área)' : k === 'jefatura' ? ' (ve todo, aprueba y planifica)' : ' (solo consulta tablero e informes)'}</option>`).join('')}</select></label>
      <label class="lbl ${u.rol === 'monitoreo' ? 'oculto' : ''}" id="u-area">Área<select name="area" class="sel">${opsArea}</select></label>
      <div id="u-mon" class="${u.rol === 'monitoreo' ? '' : 'oculto'}">
        <label class="lbl">Áreas que puede ver<select name="monarea" class="sel"><option value="">Todas las áreas</option>${[...S.areas.values()].map(a => `<option value="${a.id}" ${u.monitoreo_area === a.id ? 'selected' : ''}>${esc(a.nombre)}</option>`).join('')}</select></label>
        <label class="lbl">Acceso vigente hasta <small>(opcional; para personas externas)</small><input type="date" name="hasta" class="sel" value="${u.acceso_hasta || ''}"></label>
      </div>
      <label class="lbl">Correo de acceso<input name="correo" type="email" class="sel" ${nuevo || u.tiene_cuenta ? 'required' : ''} value="${esc(u.correo || '')}" placeholder="usuario@grupoonyx.com.gt"></label>
      <div id="u-extra" class="${u.rol === 'monitoreo' ? 'oculto' : ''}">
      <label class="chkline"><input type="checkbox" name="admin" ${u.es_admin ? 'checked' : ''} ${yoMismo ? 'disabled' : ''}> Administrador (usuarios, contraseñas y áreas de tareas)</label>
      <label class="chkline"><input type="checkbox" name="sso" ${u.es_sso ? 'checked' : ''}> SSO (registra observaciones de seguridad en toda la planta)</label>
      <label class="chkline"><input type="checkbox" name="scada" ${u.es_scada ? 'checked' : ''}> Operador SCADA (reporta correctivos desde el SCADA y los resuelve en remoto)</label>
      </div>
      <button class="btn primary big" type="submit">${nuevo ? 'Crear usuario' : 'Guardar cambios'}</button>
    </form>
    ${nuevo ? '<p class="meta">Se crea con la contraseña inicial; al entrar por primera vez la app le pide crear la suya.</p>' : `
      <h2>Acceso</h2>
      ${!u.tiene_cuenta ? `<p class="meta">Esta persona aún no tiene cuenta para entrar.</p><button class="btn" data-act="adm-cuenta" data-id="${u.id}">Crear cuenta con el correo indicado</button>` : `
        <p class="meta">${u.debe_cambiar ? 'Tiene la contraseña inicial (aún no crea la suya).' : 'Ya creó su contraseña.'} ${u.ultimo_acceso ? 'Último acceso ' + fechaHora(u.ultimo_acceso) + '.' : 'Nunca ha entrado.'}</p>
        <button class="btn" data-act="adm-reiniciar" data-id="${u.id}">🔑 Reiniciar contraseña a la inicial</button>`}
      ${yoMismo ? '' : u.activo ? `<button class="btn danger" data-act="adm-baja" data-id="${u.id}">Dar de baja</button>
        <p class="meta">De baja no puede entrar; sus registros se conservan y se le quitan las tareas pendientes asignadas.</p>`
        : `<button class="btn" data-act="adm-alta" data-id="${u.id}">Reactivar usuario</button>`}`}`, { atras: '#/usuarios' });
  document.getElementById('fusr').addEventListener('submit', async ev => {
    ev.preventDefault();
    const f = ev.target, b = f.querySelector('button[type=submit]');
    const datos = { p_nombre: f.nombre.value.trim(), p_apellido: f.apellido.value.trim(), p_puesto: f.puesto.value.trim(), p_rol: f.rol.value,
      p_area: f.area.value, p_correo: f.correo.value.trim(), p_admin: yoMismo ? true : f.admin.checked, p_sso: f.sso.checked, p_scada: f.scada.checked,
      p_monitoreo_area: f.monarea.value || null, p_acceso_hasta: f.hasta.value || null };
    b.disabled = true;
    const { error } = nuevo ? await sb.rpc('admin_crear_usuario', datos) : await sb.rpc('admin_actualizar_usuario', { p_id: u.id, ...datos });
    b.disabled = false;
    if (error) return toast(error.message, 'error');
    toast(nuevo ? 'Usuario creado' : 'Cambios guardados', 'ok');
    await descargar().catch(() => {}); irA('#/usuarios');
  });
}

S.admTareaFiltro = 'sin';
async function vistaTareasArea() {
  if (!S.yo.es_admin) return irA('#/mas');
  const F = S.admTareaFiltro;
  const ts = [...S.tareas.values()].filter(t => !t.codigo.startsWith('CHK') && (F === 'todas' || (F === 'sin' ? !t.area_id : t.area_id === F)))
    .sort((a, b) => a.codigo.localeCompare(b.codigo, 'es', { numeric: true }));
  const sinArea = [...S.tareas.values()].filter(t => !t.area_id && !t.codigo.startsWith('CHK')).length;
  const opts = sel => `<option value="">— Sin área —</option>` + [...S.areas.values()].map(a => `<option value="${a.id}" ${sel === a.id ? 'selected' : ''}>${esc(a.nombre)}</option>`).join('');
  marco('Áreas de las tareas', `
    <p class="meta">Elija el área responsable de cada tarea; se guarda al cambiarla.</p>
    <div class="chips"><button type="button" data-act="adm-tf" data-val="sin" class="${F === 'sin' ? 'on' : ''}">Sin área (${sinArea})</button>
      <button type="button" data-act="adm-tf" data-val="todas" class="${F === 'todas' ? 'on' : ''}">Todas</button>
      ${[...S.areas.values()].map(a => `<button type="button" data-act="adm-tf" data-val="${a.id}" class="${F === a.id ? 'on' : ''}">${esc(a.nombre)}</button>`).join('')}</div>
    ${ts.map(t => `<div class="card"><div class="row1"><b>${esc(t.codigo)}</b><span class="meta">${esc(t.frecuencia || '')}</span>
      ${t.responsable_texto && !t.area_id ? `<span class="tag">Cronograma: ${esc(t.responsable_texto)}</span>` : ''}</div>
      ${rutaLinea(t)}<div class="act">${esc(t.actividad)}</div>
      <select class="sel" data-act="adm-tarea" data-id="${t.id}">${opts(t.area_id)}</select></div>`).join('') || '<p class="aviso ok">Todas las tareas tienen área asignada ✔</p>'}`, { atras: '#/mas' });
}

document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="adm-"]'); if (!a || a.tagName === 'SELECT') return;
  const act = a.dataset.act, id = a.dataset.id;
  if (act === 'adm-tf') { S.admTareaFiltro = a.dataset.val; return render(); }
  const u = (S.admUsuarios || []).find(x => x.id === id);
  const pide = {
    'adm-reiniciar': [`¿Reiniciar la contraseña de ${u?.nombre} ${u?.apellido} a la contraseña inicial? Deberá crear una nueva al entrar.`, 'admin_reiniciar_contrasena', { p_id: id }, 'Contraseña reiniciada'],
    'adm-baja': [`¿Dar de baja a ${u?.nombre} ${u?.apellido}? No podrá entrar a la app.`, 'admin_activar', { p_id: id, p_activo: false }, 'Usuario dado de baja'],
    'adm-alta': [`¿Reactivar a ${u?.nombre} ${u?.apellido}?`, 'admin_activar', { p_id: id, p_activo: true }, 'Usuario reactivado'],
    'adm-cuenta': [null, 'admin_crear_cuenta', { p_id: id, p_correo: document.querySelector('#fusr [name=correo]')?.value.trim() }, 'Cuenta creada con la contraseña inicial'],
  }[act];
  if (!pide) return;
  if (pide[0] && !confirm(pide[0])) return;
  if (act === 'adm-cuenta' && !pide[2].p_correo) return toast('Escriba el correo', 'error');
  a.disabled = true;
  const { error } = await sb.rpc(pide[1], pide[2]);
  a.disabled = false;
  if (error) return toast(error.message, 'error');
  toast(pide[3], 'ok'); await cargarUsuarios(); render();
});
document.addEventListener('change', ev => {
  if (ev.target.name !== 'rol' || !ev.target.closest('#fusr')) return;
  const mon = ev.target.value === 'monitoreo';
  ['u-area', 'u-extra'].forEach(id => document.getElementById(id).classList.toggle('oculto', mon));
  document.getElementById('u-mon').classList.toggle('oculto', !mon);
});
document.addEventListener('change', async ev => {
  const el = ev.target; if (el.dataset?.act !== 'adm-tarea') return;
  const t = S.tareas.get(+el.dataset.id);
  const { error } = await sb.rpc('admin_tarea_area', { p_tarea: +el.dataset.id, p_area: el.value || null });
  if (error) { el.value = t.area_id || ''; return toast(error.message, 'error'); }
  t.area_id = el.value || null; await guardarCache();
  toast(`${t.codigo} → ${el.value ? S.areas.get(el.value)?.nombre : 'sin área'}`, 'ok');
  if (S.admTareaFiltro !== 'todas') render();
});
document.addEventListener('input', ev => {
  if (ev.target.id !== 'adm-buscar') return;
  clearTimeout(S._admT); S._admT = setTimeout(() => { S.admFiltro = ev.target.value; const pos = ev.target.selectionStart; render(); setTimeout(() => { const i = document.getElementById('adm-buscar'); if (i) { i.focus(); i.setSelectionRange(pos, pos); } }, 50); }, 400);
});

// ------------------------------------------------------------------ CONFIABILIDAD (0.16)
function htmlConfiabilidad(F, tile) {
  const disp = F.por_tipo.length ? F.por_tipo.map(x => `${esc(x.tipo)} ${x.disponibilidad}%`).join(' · ') : '—';
  return `<h2>Confiabilidad <small>(paros y disparos del SCADA)</small></h2>
    <div class="tiles">${tile(F.fallas, 'Fallas')}${tile(F.mttr != null ? F.mttr + ' h' : '—', 'MTTR (reparación)')}${tile(F.horas_fuera, 'Horas fuera (equipo·h)', F.horas_fuera ? 'bad' : '')}${tile(F.equipos_afectados, 'Equipos afectados')}</div>
    <p class="meta">Disponibilidad: ${disp}. Periodo de ${F.horas_periodo} h. MTBF = horas en servicio ÷ fallas.</p>
    ${F.por_tipo.length ? `<table class="tabla t2"><tr><th>Tipo</th><th>Equipos</th><th>Fallas</th><th>Horas fuera</th><th>Disponib.</th><th>MTTR</th><th>MTBF</th></tr>${F.por_tipo.map(x => `<tr><td>${esc(x.tipo)}</td><td>${x.equipos}</td><td>${x.fallas}</td><td>${x.horas_fuera}</td><td>${x.disponibilidad}%</td><td>${x.mttr ?? '—'} h</td><td>${x.mtbf ?? '—'} h</td></tr>`).join('')}</table>` : '<p class="meta">Sin paros ni disparos en el periodo.</p>'}
    ${F.equipos.length ? `<table class="tabla t2"><tr><th>Equipo</th><th>Fallas</th><th>Horas fuera</th><th>Disponib.</th><th>MTTR</th><th>MTBF</th></tr>${F.equipos.map(x => `<tr><td>${esc(x.equipo)}</td><td>${x.fallas}</td><td>${x.horas_fuera}</td><td>${x.disponibilidad}%</td><td>${x.mttr ?? '—'} h</td><td>${x.mtbf ?? '—'} h</td></tr>`).join('')}</table>` : ''}
    ${F.por_revisar.length ? `<p class="aviso">⚠ Equipos marcados para revisar en su próximo preventivo (falla repetida): ${F.por_revisar.map(x => `<b>${esc(x.equipo)}</b> (${esc(x.motivo || '')})`).join(', ')}</p>` : ''}`;
}

// ------------------------------------------------------------------ ÓRDENES DE TRABAJO (0.14)
const soySupOp = () => S.yo?.rol === 'supervisor' && S.yo?.area_id === 'OPER';
const gestionaCorr = area => !!S.yo && (soyScada() || gestionaArea(area));
const puedeAprobarCorr = c => c.estado === 'Por aprobar' && gestionaCorr(c.area_id) && (c.ejecutado_por !== S.yo.id || S.yo.es_admin);
const PLAZO_H = { Alta: 24, Media: 72, Baja: 168 };
const venceCorr = c => new Date(Date.parse(c.abierto_en) + PLAZO_H[c.prioridad] * 36e5);
function semaforo(c) {
  const v = venceCorr(c), fin = c.ejecutado_en || c.cerrado_en;
  if (c.estado === 'Cerrado' || c.estado === 'Por aprobar') {
    if (!fin) return '';
    return new Date(fin) <= v ? '<span class="sem ok">● A tiempo</span>' : `<span class="sem bad">● Fuera de tiempo (${duracion(v, fin)})</span>`;
  }
  const resta = v - Date.now(), plazo = PLAZO_H[c.prioridad] * 36e5;
  if (resta < 0) return `<span class="sem bad">● Vencida hace ${duracion(v)}</span>`;
  return `<span class="sem ${resta < plazo * 0.25 ? 'med' : 'ok'}">● Vence en ${duracion(Date.now(), v)}</span>`;
}
S.ot = { tab: 'pend', prio: '', origen: '', resp: '', periodo: '' };
S.selCorr = new Set();
const enTabOT = (c, tab) => tab === 'pend' ? ['Abierto', 'En proceso'].includes(c.estado) : tab === 'apr' ? c.estado === 'Por aprobar' : tab === 'ejec' ? c.estado === 'Cerrado' : tab === 'canc' ? c.estado === 'Cancelada' : true;
const corrAbierto = c => ['Abierto', 'En proceso', 'Por aprobar'].includes(c.estado);
function htmlBoard(sel) {
  const F = S.ot;
  const desde = F.periodo === '7' ? Date.now() - 7 * 864e5 : F.periodo === '30' ? Date.now() - 30 * 864e5
    : F.periodo === 'mes' ? Date.parse(iso(new Date()).slice(0, 8) + '01T06:00:00Z') : 0;
  const base = misCorrectivos().filter(c => enArea(c.area_id) && (!F.prio || c.prioridad === F.prio) && (!F.origen || c.origen === F.origen)
    && (!F.resp || (F.resp === '-' ? !c.responsable_id : c.responsable_id === F.resp || esApoyo(c, F.resp))) && Date.parse(c.abierto_en) >= desde);
  const lista = base.filter(c => enTabOT(c, F.tab));
  const ord = { Alta: 0, Media: 1, Baja: 2 };
  lista.sort(F.tab === 'pend' ? (a, b) => venceCorr(a) - venceCorr(b) : (a, b) => (b.ejecutado_en || b.abierto_en).localeCompare(a.ejecutado_en || a.abierto_en) || ord[a.prioridad] - ord[b.prioridad]);
  const n = t => base.filter(c => enTabOT(c, t)).length;
  const vencidas = base.filter(c => ['Abierto', 'En proceso'].includes(c.estado) && venceCorr(c) < Date.now()).length;
  const resps = [...new Set(misCorrectivos().map(c => c.responsable_id).filter(Boolean))].map(id => [id, nombre(id)]).sort((a, b) => a[1].localeCompare(b[1]));
  const aprobables = lista.filter(puedeAprobarCorr);
  const kanban = esPC() && S.otVista === 'kanban';
  return `<div class="ot-cab">${esPC() ? `<div class="seg vista-ot"><button type="button" data-act="ot-vista" data-val="lista" class="${!kanban ? 'on' : ''}">☰ Lista</button><button type="button" data-act="ot-vista" data-val="kanban" class="${kanban ? 'on' : ''}">▦ Kanban</button></div>` : ''}
    ${puedoReportar() ? '<a class="btn primary" href="#/correctivo-nuevo">➕ Nuevo correctivo (SCADA)</a>' : ''}</div>${chipsArea()}
    ${kanban ? '' : `<div class="seg filtro">${[['pend', 'Pendientes'], ['apr', 'Por aprobar'], ['ejec', 'Ejecutadas'], ['canc', 'Canceladas'], ['todas', 'Todas']].map(([v, l]) => `<button type="button" data-act="ot-f" data-k="tab" data-val="${v}" class="${F.tab === v ? 'on' : ''}">${l} (${n(v)})</button>`).join('')}</div>`}
    <div class="filtros-ot">
      <select class="sel" data-act="ot-sel" data-k="prio"><option value="">Toda prioridad</option>${['Alta', 'Media', 'Baja'].map(p => `<option ${F.prio === p ? 'selected' : ''}>${p}</option>`).join('')}</select>
      <select class="sel" data-act="ot-sel" data-k="origen"><option value="">Todo origen</option><option value="scada" ${F.origen === 'scada' ? 'selected' : ''}>SCADA</option><option value="preventivo" ${F.origen === 'preventivo' ? 'selected' : ''}>Preventivo</option></select>
      <select class="sel" data-act="ot-sel" data-k="resp"><option value="">Todo responsable</option><option value="-" ${F.resp === '-' ? 'selected' : ''}>Sin asignar</option>${resps.map(([id, nm]) => `<option value="${id}" ${F.resp === id ? 'selected' : ''}>${esc(nm)}</option>`).join('')}</select>
      <select class="sel" data-act="ot-sel" data-k="periodo"><option value="">Todo el periodo</option><option value="7" ${F.periodo === '7' ? 'selected' : ''}>Últimos 7 días</option><option value="30" ${F.periodo === '30' ? 'selected' : ''}>Últimos 30 días</option><option value="mes" ${F.periodo === 'mes' ? 'selected' : ''}>Este mes</option></select>
    </div>
    ${vencidas ? `<p class="aviso">⚠ ${vencidas} orden${vencidas > 1 ? 'es' : ''} vencida${vencidas > 1 ? 's' : ''} según su prioridad (Alta 24 h · Media 72 h · Baja 7 días).</p>` : ''}
    ${F.tab === 'apr' && aprobables.length ? `<div class="acciones"><button class="btn primary" data-act="ot-aprobar-sel" ${S.selCorr.size ? '' : 'disabled'}>Aprobar seleccionadas (${S.selCorr.size})</button><button class="btn" data-act="ot-sel-todas">Seleccionar todas (${aprobables.length})</button></div>` : ''}
    ${kanban ? htmlKanban(base) : `<div class="ot-lista">${lista.length ? lista.map(c => {
      const eqs = etiquetaEquipos(c), chk = puedeAprobarCorr(c) && F.tab === 'apr';
      return `<div class="card pr-${c.prioridad} ${S.selCorr.has(c.id) || c.id === sel ? 'sel' : ''}">${chk ? `<input type="checkbox" class="chk-ot" data-act="ot-chk" data-id="${c.id}" ${S.selCorr.has(c.id) ? 'checked' : ''}>` : ''}
        <a href="#/correctivo/${c.id}" class="ot-link">
        <div class="row1"><b>${esc(c.numero)}</b>${eqs ? `<span>${esc(eqs)}</span>` : ''}<span class="tag ${c.prioridad === 'Alta' ? 'late' : ''}">${esc(c.prioridad)}</span><span class="tag ${c.estado === 'Cancelada' ? 'late' : ''}">${esc(c.estado)}</span>${c.origen === 'scada' ? '<span class="tag">SCADA</span>' : ''}${c.resuelto_remoto ? '<span class="tag ok">Remoto</span>' : ''}${c.reactivaciones ? `<span class="tag">Reactivada ${c.reactivaciones}×</span>` : ''}</div>
        <div class="act">${c.tipo_falla ? esc(c.tipo_falla) + ' · ' : ''}${esc(c.descripcion)}</div>
        <div class="meta">${fechaHora(c.abierto_en)} · ${esc(S.areas.get(c.area_id)?.nombre || c.area_id)} · ${esc(responsableCorr(c))} ${semaforo(c)}</div>
        ${c.motivo_rechazo && c.estado === 'En proceso' ? `<div class="meta err">Rechazado: ${esc(c.motivo_rechazo)}</div>` : ''}</a></div>`;
    }).join('') : '<p class="vacio">No hay órdenes con estos filtros.</p>'}</div>`}`;
}
function vistaCorrectivos() {
  if (esPC() && S.otVista !== 'kanban') return marco('Órdenes de trabajo', `<div class="ot-split"><div class="ot-izq">${htmlBoard()}</div><div class="ot-panel"><p class="vacio">Seleccione una orden para ver su detalle aquí.</p></div></div>`);
  marco('Órdenes de trabajo', htmlBoard());
}
S.otVista = (() => { try { return localStorage.getItem('otVista') || 'lista'; } catch { return 'lista'; } })();
const COLS_KB = [['Abierto', 'Abiertas'], ['En proceso', 'En proceso'], ['Por aprobar', 'Por aprobar'], ['Cerrado', 'Cerradas (30 días)']];
function htmlKanban(base) {
  const hace30 = Date.now() - 30 * 864e5;
  return `<div class="kanban">${COLS_KB.map(([e, l]) => {
    const cs = base.filter(c => c.estado === e && (e !== 'Cerrado' || Date.parse(c.cerrado_en || c.abierto_en) >= hace30))
      .sort((a, b) => e === 'Cerrado' ? (b.cerrado_en || '').localeCompare(a.cerrado_en || '') : venceCorr(a) - venceCorr(b));
    return `<div class="kb-col" data-estado="${e}"><div class="kb-tit">${l} <span>${cs.length}</span></div>
      ${cs.map(c => `<a class="kb-card pr-${c.prioridad}" href="#/correctivo/${c.id}" draggable="${gestionaCorr(c.area_id) || c.responsable_id === S.yo.id}" data-id="${c.id}">
        <div class="row1"><b>${esc(c.numero)}</b><span class="tag ${c.prioridad === 'Alta' ? 'late' : ''}">${esc(c.prioridad)}</span>${c.origen === 'scada' ? '<span class="tag">SCADA</span>' : ''}</div>
        <div class="act">${esc(etiquetaEquipos(c) || '')}${etiquetaEquipos(c) ? ' · ' : ''}${esc((c.tipo_falla ? c.tipo_falla + ' · ' : '') + c.descripcion).slice(0, 110)}</div>
        <div class="meta">${esc(responsableCorr(c))}</div><div class="meta">${semaforo(c)}</div></a>`).join('') || '<p class="meta">—</p>'}</div>`;
  }).join('')}</div><p class="meta">Arrastre una tarjeta para cambiar su estado: a "En proceso" la toma el responsable; a "Cerradas" aprueba una orden por aprobar. Para marcar como ejecutada se abre el detalle con el formulario.</p>`;
}
// Arrastrar tarjetas del Kanban
document.addEventListener('dragstart', ev => { const c = ev.target.closest?.('.kb-card'); if (c) { ev.dataTransfer.setData('text/plain', c.dataset.id); c.classList.add('arrastra'); } });
document.addEventListener('dragend', ev => ev.target.closest?.('.kb-card')?.classList.remove('arrastra'));
document.addEventListener('dragover', ev => { const col = ev.target.closest?.('.kb-col'); if (col) { ev.preventDefault(); col.classList.add('sobre'); } });
document.addEventListener('dragleave', ev => ev.target.closest?.('.kb-col')?.classList.remove('sobre'));
document.addEventListener('drop', async ev => {
  const col = ev.target.closest?.('.kb-col'); if (!col) return; ev.preventDefault(); col.classList.remove('sobre');
  const c = S.correctivos.find(x => x.id === ev.dataTransfer.getData('text/plain')); if (!c) return;
  const destino = col.dataset.estado; if (destino === c.estado) return;
  if (!online()) return toast('Necesita conexión', 'error');
  if (destino === 'En proceso' && c.estado === 'Abierto') {
    if (!c.responsable_id && !gestionaArea(c.area_id)) return toast('Asigne un responsable primero', 'error');
    return actualizarCorrectivo(c.id, { estado: 'En proceso' });
  }
  if (destino === 'Cerrado' && c.estado === 'Por aprobar') {
    if (!puedeAprobarCorr(c)) return toast('No puede aprobar esta orden', 'error');
    if (await accionOT(() => sb.rpc('correctivo_aprobar', { p_ids: [c.id] }), `${c.numero} aprobado y cerrado`)) render(); return;
  }
  if (destino === 'Por aprobar' || destino === 'Cerrado') { toast('Complete el formulario de cierre en el detalle', 'info'); return irA(`#/correctivo/${c.id}`); }
  toast('Ese cambio se hace desde el detalle de la orden (reactivar o rechazar)', 'info'); irA(`#/correctivo/${c.id}`);
});


// ------------------------------------------------------------------ INFORME PREVIO DEL CORRECTIVO (0.26)
// Diagnóstico preliminar y plan de acción guardados en la orden; informe en PDF y Word con el formato de informe Horus / Grupo Onyx
const personalOT = c => [c.responsable_id ? `${nombre(c.responsable_id)} (responsable)` : 'Responsable sin asignar', ...(c.apoyo || []).map(x => `${nombre(x)} (apoyo)`)].join(', ');
const puedePlanOT = c => !!S.yo && (S.yo.es_admin || (['jefatura', 'supervisor'].includes(S.yo.rol) && gestionaArea(c.area_id)));
// fecha y hora completas (Guatemala) para el informe formal
const fhInf = iso => { if (!iso) return '—'; const d = new Date(new Date(iso).getTime() - 6 * 3600e3), z = n => String(n).padStart(2, '0'); return `${z(d.getUTCDate())}/${z(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${z(d.getUTCHours())}:${z(d.getUTCMinutes())}`; };
const lineas = t => String(t || '').split(/\r?\n/).map(x => x.replace(/^\s*(\d+[.)]|[-•*])\s*/, '').trim()).filter(Boolean);
function htmlPlanOT(c) {
  const hay = c.diagnostico || c.plan_trabajos || c.plan_personal || c.plan_materiales || c.plan_tiempo || c.plan_fecha;
  const trab = lineas(c.plan_trabajos);
  const ver = hay ? `
    ${c.diagnostico ? `<p><b>Diagnóstico preliminar:</b> ${esc(c.diagnostico)}</p>` : ''}
    ${trab.length ? `<p><b>Trabajos propuestos:</b></p><ol class="plan">${trab.map(t => `<li>${esc(t)}</li>`).join('')}</ol>` : ''}
    <p><b>Personal:</b> ${esc(personalOT(c))}${c.plan_personal ? `; ${esc(c.plan_personal)}` : ''}</p>
    ${c.plan_materiales ? `<p><b>Materiales y herramientas:</b> ${esc(c.plan_materiales)}</p>` : ''}
    ${c.plan_tiempo || c.plan_fecha ? `<p><b>Tiempo estimado:</b> ${esc(c.plan_tiempo || '—')}${c.plan_fecha ? ` · <b>Fecha programada:</b> ${dmy(c.plan_fecha)}` : ''}</p>` : ''}
    ${c.plan_por ? `<p class="meta">Plan de ${esc(nombre(c.plan_por))} · ${fechaHora(c.plan_en)}</p>` : ''}` : '<p class="meta">Sin diagnóstico ni plan de acción todavía.</p>';
  const puede = puedePlanOT(c);
  if (!hay && !puede) return '';   // el técnico solo ve la sección cuando ya hay diagnóstico o plan
  const sugerencia = c.prioridad === 'Alta' && !hay && puede && corrAbierto(c)
    ? '<p class="aviso late">Prioridad Alta: considere preparar el diagnóstico y el informe previo antes de intervenir (opcional).</p>' : '';
  const html = `${sugerencia}${ver}
    ${puede && corrAbierto(c) ? `<details class="bloque"${hay ? '' : ' open'}><summary>✏ ${hay ? 'Editar' : 'Escribir'} diagnóstico y plan</summary>
      <label class="lbl">Diagnóstico preliminar <small>(causa probable)</small><textarea id="pl-diag" rows="3" placeholder="Ej.: rodamientos dañados en la turbina, giro forzado">${esc(c.diagnostico || '')}</textarea></label>
      <label class="lbl">Trabajos propuestos <small>(uno por línea; salen numerados)</small><textarea id="pl-trab" rows="5" placeholder="Desconectar y bloquear la alimentación&#10;Desmontar la tapa frontal&#10;Sustituir la turbina&#10;Pruebas de arranque">${esc(c.plan_trabajos || '')}</textarea></label>
      <p class="meta"><b>Personal asignado:</b> ${esc(personalOT(c))} <small>(sale del responsable y los técnicos de apoyo de la orden)</small></p>
      <label class="lbl">Personal adicional <small>(opcional: supervisión, contratista, garante…)</small><input class="sel" id="pl-pers" value="${esc(c.plan_personal || '')}" placeholder="Ej.: supervisión M. Rodríguez; técnico de Enerland"></label>
      <label class="lbl">Materiales y herramientas<textarea id="pl-mat" rows="2" placeholder="Ej.: llave Allen, multímetro, pinza amperimétrica">${esc(c.plan_materiales || '')}</textarea></label>
      <div class="filtros-ot"><label class="lbl">Tiempo estimado<input class="sel" id="pl-tiempo" value="${esc(c.plan_tiempo || '')}" placeholder="Ej.: 4 horas"></label>
        <label class="lbl">Fecha programada<input class="sel" type="date" id="pl-fecha" value="${c.plan_fecha || ''}"></label></div>
      <p class="meta">Los repuestos se cargan en "Repuestos y materiales" y salen solos en el informe.</p>
      <button class="btn primary" data-act="ot-plan" data-id="${c.id}">Guardar diagnóstico y plan</button></details>` : ''}
    ${puede ? `<div class="fila-btn"><button class="btn" data-act="ot-inf-pdf" data-id="${c.id}">📄 Informe previo PDF</button><button class="btn" data-act="ot-inf-word" data-id="${c.id}">📝 Informe previo Word</button></div>` : ''}`;
  // prioridad Baja sin plan: la sección queda plegada para no estorbar en reparaciones sencillas
  if (c.prioridad === 'Baja' && !hay) return `<details class="bloque"><summary>📋 Diagnóstico y plan de acción (opcional)</summary>${html}</details>`;
  return `<h2>Diagnóstico y plan de acción</h2>${html}`;
}
async function guardarPlanOT(id) {
  if (!online()) return toast('Necesita conexión', 'error');
  const v = k => document.getElementById(k)?.value.trim() || null;
  const p = { p_id: id, p_diag: v('pl-diag'), p_trab: v('pl-trab'), p_pers: v('pl-pers'), p_mat: v('pl-mat'), p_tiempo: v('pl-tiempo'), p_fecha: v('pl-fecha') };
  const { error } = await sb.rpc('correctivo_plan', p);
  if (error) return toast(error.message, 'error');
  Object.assign(S.correctivos.find(x => x.id === id), { diagnostico: p.p_diag, plan_trabajos: p.p_trab, plan_personal: p.p_pers, plan_materiales: p.p_mat,
    plan_tiempo: p.p_tiempo, plan_fecha: p.p_fecha, plan_por: S.yo.id, plan_en: new Date().toISOString() });
  await guardarCache(); toast('Diagnóstico y plan guardados', 'ok'); render();
}
// imagen reducida (máx. 1400 px) en JPEG para el informe; devuelve { data(dataURL), w, h }
async function fotoInforme(url) {
  const b = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(b);
  const k = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
  cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
  return { data: cv.toDataURL('image/jpeg', 0.82), w: cv.width, h: cv.height };
}
async function datosInformeOT(c) {
  if (!online()) throw new Error('Necesita conexión para armar el informe');
  const [n, r, e] = await Promise.all([
    sb.from('correctivo_notas').select('*').eq('correctivo_id', c.id).order('creado_en'),
    sb.from('correctivo_repuestos').select('*').eq('correctivo_id', c.id).order('creado_en'),
    sb.from('evidencias').select('id,ruta,tomada_en,ejecucion_id,correctivo_id').or(`correctivo_id.eq.${c.id}${c.origen_ejecucion_id ? `,ejecucion_id.eq.${c.origen_ejecucion_id}` : ''}`).order('tomada_en')]);
  const notas = n.data || [], reps = r.data || [];
  const fuentes = [...(e.data || []).map(v => ({ ruta: v.ruta, fecha: v.tomada_en, pie: v.ejecucion_id ? 'Registro de origen (preventivo)' : 'Evidencia de la orden' })),
    ...notas.filter(x => x.foto).map(x => ({ ruta: x.foto, fecha: x.creado_en, pie: `Nota de ${nombre(x.persona_id)}` }))];
  const urls = await urlsFirmadas(fuentes.map(f => f.ruta));
  const fotosI = [];
  for (const f of fuentes) { if (!urls[f.ruta]) continue; try { fotosI.push({ ...f, ...(await fotoInforme(urls[f.ruta])) }); } catch (err) { /* foto no disponible */ } }
  const eqs = equiposCorr(c);
  const area = c.area_id ? (S.areas.get(c.area_id)?.nombre || c.area_id) : 'Sin área';
  const origen = c.origen === 'scada' ? 'Alarma del SCADA' : c.origen_ejecucion_id ? 'No OK en mantenimiento preventivo' : 'Reporte manual';
  const datos = [
    ['Empresa / planta', 'Horus Energy (Grupo Onyx) – Planta fotovoltaica Chiquimulilla, Santa Rosa – Horus III'],
    ['Orden de trabajo', `${c.numero} · ${c.estado}`],
    ['Elaborado por', `${S.yo.nombre} ${S.yo.apellido} – ${S.yo.puesto || 'Operación y Mantenimiento'}`],
    ['Equipo', eqs.length ? eqs.map(q => `${q.codigo}${q.tipo ? ` (${q.tipo})` : ''}`).join(', ') : 'Sin equipo asociado'],
    ['Ubicación', [...new Set(eqs.map(q => q.ubicacion_id).filter(Boolean))].join(', ') || '—'],
    ['Área responsable', area],
    ['Tipo de mantenimiento', 'Correctivo'],
    ['Origen del aviso', origen + (c.alarma ? ` – ${c.alarma}` : '') + (c.tipo_falla ? ` (${c.tipo_falla})` : '')],
    ['Prioridad', `${c.prioridad} · tiempo objetivo ${PLAZO_H[c.prioridad] < 100 ? PLAZO_H[c.prioridad] + ' h' : '7 días'}`],
    ['Fecha del aviso', fhInf(c.falla_inicio || c.abierto_en)],
    ['Reportado por', nombre(c.abierto_por) || '—'],
    ['Responsable de ejecutar', responsableCorr(c)],
    ...(c.apoyo?.length ? [['Técnicos de apoyo', apoyoTxt(c)]] : []),
    ...(c.plan_fecha ? [['Fecha programada', dmy(c.plan_fecha)]] : []),
    ['Destino', 'Control interno de O&M, gerencia y notificación al garante o proveedor']];
  return { c, datos, notas, reps, fotos: fotosI, trab: lineas(c.plan_trabajos), equipoTxt: eqs.map(q => q.codigo).join(', ') || 'Sin equipo',
    titulo: `Informe previo ${c.numero}`, emision: fhInf(new Date().toISOString()).slice(0, 10) };
}
const nombreArchivoOT = (c, ext) => `Informe previo ${c.numero} ${(equiposCorr(c).map(q => q.codigo).join(' ') || '').replace(/[\\/:*?"<>|]/g, '-')}`.trim().slice(0, 90) + '.' + ext;

async function informeOTPDF(id, btn) {
  const c = S.correctivos.find(x => x.id === id); if (!c) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Preparando PDF…'; }
  try {
    const I = await datosInformeOT(c);
    await cargarScript('./vendor/jspdf.umd.min.js'); await cargarScript('./vendor/jspdf.plugin.autotable.min.js');
    const { jsPDF } = window.jspdf, L = pdfLimpio;
    const doc = new jsPDF({ unit: 'mm', format: 'letter', orientation: 'portrait' });
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 18, AZ = [31, 58, 95], GR = [89, 89, 89];
    // Portada
    doc.addImage(await imagenDataURL('./icons/portada.jpg'), 'JPEG', 0, 0, W, H);
    doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15);
    doc.text(L(`Informe previo de correctivo – ${c.numero}`), 25, 80.5);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(11); doc.text(L(doc.splitTextToSize(`${I.equipoTxt} · PFV Horus III`, 165)[0]), 25, 86.5);
    doc.setTextColor(51, 63, 80); doc.setFontSize(10); doc.setFont('helvetica', 'bold');
    doc.text(L(`Aviso: ${fhInf(c.falla_inicio || c.abierto_en)}`), 114, 190.5); doc.setFont('helvetica', 'normal');
    doc.text(L(`Prioridad ${c.prioridad} · ${c.estado}`), 114, 195.5); doc.text(L(`Emisión ${I.emision}`), 114, 200.5);
    const logo = await imagenDataURL('./icons/logo-horus.png');
    const pie = () => {
      doc.setDrawColor(200); doc.setFillColor(245, 245, 245); doc.rect(W - 78, 6, 66, 11, 'FD');
      doc.setFontSize(7.5); doc.setTextColor(...GR); doc.text(L(I.titulo), W - 14, 10.5, { align: 'right' }); doc.text('Horus Energy', W - 14, 14.5, { align: 'right' });
      doc.addImage(logo, 'PNG', W - 34, H - 15, 18, 9.7);
    };
    doc.addPage(); pie();
    let y = 26;
    doc.setTextColor(...AZ); doc.setFont('helvetica', 'bold'); doc.setFontSize(13);
    doc.text('INFORME TÉCNICO PREVIO DE MANTENIMIENTO CORRECTIVO', M, y); y += 6;
    doc.setFontSize(10.5); doc.text(L(doc.splitTextToSize(`${c.numero} – ${I.equipoTxt}`, W - 2 * M)), M, y); y += 4;
    const tabla = (o) => doc.autoTable({ margin: { left: M, right: M, top: 24, bottom: 20 }, theme: 'grid', styles: { fontSize: 8.5, cellPadding: 1.6, textColor: 30, lineColor: 170 },
      headStyles: { fillColor: [220, 230, 241], textColor: AZ, fontStyle: 'bold' }, didDrawPage: () => pie(), ...o });
    tabla({ startY: y, body: L(I.datos), columnStyles: { 0: { cellWidth: 42, fontStyle: 'bold', fillColor: [220, 230, 241], textColor: AZ } } });
    y = doc.lastAutoTable.finalY + 8;
    const titulo = t => { if (y > H - 40) { doc.addPage(); pie(); y = 26; } doc.setTextColor(...AZ); doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.text(t, M, y); y += 5.5; };
    const parrafo = t => { doc.setTextColor(30); doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5);
      for (const ln of doc.splitTextToSize(L(t), W - 2 * M)) { if (y > H - 22) { doc.addPage(); pie(); y = 26; } doc.text(ln, M, y); y += 4.6; } y += 2; };
    titulo('1. Hallazgo y descripción de la falla'); parrafo(c.descripcion || 'Sin descripción.');
    if (I.notas.length) {
      if (y > H - 45) { doc.addPage(); pie(); y = 26; }
      doc.setFont('helvetica', 'bold'); doc.setFontSize(9.5); doc.setTextColor(30); doc.text('Seguimiento registrado en la orden', M, y); y += 2;
      tabla({ startY: y, head: [['Fecha', 'Nota', 'Registró']], body: L(I.notas.map(x => [fhInf(x.creado_en), x.texto, nombre(x.persona_id)])), columnStyles: { 0: { cellWidth: 30 }, 2: { cellWidth: 36 } } });
      y = doc.lastAutoTable.finalY + 8;
    }
    titulo('2. Diagnóstico preliminar'); parrafo(c.diagnostico || 'Pendiente de diagnóstico.');
    titulo('3. Plan de acción');
    if (I.trab.length) { doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(30);
      I.trab.forEach((t, i) => { const ls = doc.splitTextToSize(L(t), W - 2 * M - 7); if (y + ls.length * 4.6 > H - 22) { doc.addPage(); pie(); y = 26; } doc.text(`${i + 1}.`, M + 1, y); doc.text(ls, M + 7, y); y += ls.length * 4.6 + 1; }); y += 2;
    } else parrafo('Trabajos por definir.');
    const rec = [['Personal asignado', personalOT(c) + (c.plan_personal ? `\n${c.plan_personal}` : '')], ['Materiales y herramientas', c.plan_materiales || '—'],
      ['Tiempo estimado', c.plan_tiempo || '—'], ['Fecha programada', c.plan_fecha ? dmy(c.plan_fecha) : 'Por definir']];
    tabla({ startY: y, body: L(rec), columnStyles: { 0: { cellWidth: 42, fontStyle: 'bold', fillColor: [220, 230, 241], textColor: AZ } } }); y = doc.lastAutoTable.finalY + 6;
    if (I.reps.length) { if (y > H - 45) { doc.addPage(); pie(); y = 26; } doc.setFont('helvetica', 'bold'); doc.setFontSize(9.5); doc.setTextColor(30); doc.text('Repuestos y materiales registrados en la orden', M, y); y += 2;
      tabla({ startY: y, head: [['Repuesto o material', 'Cantidad', 'Registró']], body: L(I.reps.map(r => [r.descripcion, `${r.cantidad} ${r.unidad || ''}`, nombre(r.persona_id)])), columnStyles: { 1: { cellWidth: 26 }, 2: { cellWidth: 40 } } });
      y = doc.lastAutoTable.finalY + 8; }
    if (I.fotos.length) {
      doc.addPage(); pie(); y = 26; titulo('4. Registro fotográfico');
      const cw = (W - 2 * M - 8) / 2; let col = 0, fila = 0;
      I.fotos.forEach((f, i) => {
        const hh = Math.min(85, cw * f.h / f.w), ww = hh * f.w / f.h;
        if (col === 0 && y + hh + 12 > H - 20) { doc.addPage(); pie(); y = 26; }
        const x = M + col * (cw + 8) + (cw - ww) / 2;
        doc.addImage(f.data, 'JPEG', x, y, ww, hh); fila = Math.max(fila, hh);
        doc.setFontSize(8); doc.setFont('helvetica', 'italic'); doc.setTextColor(...GR);
        doc.text(L(doc.splitTextToSize(`Figura ${i + 1}. ${f.pie} – ${fhInf(f.fecha)}`, cw)), M + col * (cw + 8) + cw / 2, y + hh + 4, { align: 'center' });
        if (col === 1 || i === I.fotos.length - 1) { y += fila + 12; fila = 0; col = 0; } else col = 1;
      });
    }
    if (y > H - 45) { doc.addPage(); pie(); y = 26; }
    y += 10; doc.setTextColor(30); doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.text('Elaborado por:', M, y); y += 16;
    doc.setDrawColor(120); doc.line(M, y, M + 70, y); y += 5; doc.setFont('helvetica', 'bold'); doc.text(L(`${S.yo.nombre} ${S.yo.apellido}`), M, y); y += 4.6;
    doc.setFont('helvetica', 'normal'); doc.text(L(`${S.yo.puesto || ''} – Horus Energy`), M, y);
    const n = doc.getNumberOfPages();
    for (let i = 2; i <= n; i++) { doc.setPage(i); doc.setFontSize(8); doc.setTextColor(...GR); doc.setFont('helvetica', 'normal'); doc.text(`Página ${i} de ${n}`, M, H - 9); }
    descargarBlob(doc.output('blob'), nombreArchivoOT(c, 'pdf'));
    toast('Informe PDF listo', 'ok');
  } catch (err) { toast(err.message || String(err), 'error'); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '📄 Informe previo PDF'; } }
}

async function informeOTWord(id, btn) {
  const c = S.correctivos.find(x => x.id === id); if (!c) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Preparando Word…'; }
  try {
    const I = await datosInformeOT(c);
    await cargarScript('./vendor/docx.min.js');
    const D = window.docx;
    const { Document, Packer, Paragraph, TextRun, ImageRun, Table, TableRow, TableCell, WidthType, ShadingType, AlignmentType, Header, Footer,
      PageNumber, BorderStyle, PageBreak, TabStopType, HorizontalPositionRelativeFrom, VerticalPositionRelativeFrom, TextWrappingType, LevelFormat } = D;
    const bin = async src => new Uint8Array(await (await fetch(src)).arrayBuffer());
    const b64 = d => Uint8Array.from(atob(d.split(',')[1]), ch => ch.charCodeAt(0));
    const AZ = '1F3A5F', CEL = 'DCE6F1', F = 'Arial', ANCHO = 9360;
    const t = (s, o = {}) => new TextRun({ text: String(s ?? ''), font: F, size: 20, ...o });
    const p = (s, o = {}) => new Paragraph({ children: [t(s, o.run)], spacing: { after: 120 }, ...o.par });
    const h = s => new Paragraph({ children: [t(s, { bold: true, size: 24, color: AZ })], spacing: { before: 240, after: 120 }, keepNext: true });
    const borde = { style: BorderStyle.SINGLE, size: 4, color: 'AAAAAA' }, bordes = { top: borde, bottom: borde, left: borde, right: borde };
    const celda = (s, w, cab) => new TableCell({ width: { size: w, type: WidthType.DXA }, borders: bordes, margins: { top: 50, bottom: 50, left: 90, right: 90 },
      shading: cab ? { type: ShadingType.CLEAR, color: 'auto', fill: CEL } : undefined,
      children: String(s ?? '').split('\n').map(x => new Paragraph({ children: [t(x, { size: 18, bold: !!cab, color: cab ? AZ : undefined })] })) });
    const tabla2 = filas => new Table({ width: { size: ANCHO, type: WidthType.DXA }, columnWidths: [2600, ANCHO - 2600],
      rows: filas.map(([a, b]) => new TableRow({ children: [celda(a, 2600, true), celda(b, ANCHO - 2600)] })) });
    const tablaN = (cab, filas, ws) => new Table({ width: { size: ANCHO, type: WidthType.DXA }, columnWidths: ws,
      rows: [new TableRow({ tableHeader: true, children: cab.map((x, i) => celda(x, ws[i], true)) }), ...filas.map(f => new TableRow({ children: f.map((x, i) => celda(x, ws[i])) }))] });
    // Portada: imagen de fondo del formato + textos sobre la franja y el recuadro
    const portada = [
      new Paragraph({ children: [new ImageRun({ type: 'jpg', data: await bin('./icons/portada.jpg'), transformation: { width: 816, height: 1056 },
        floating: { horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: 0 }, verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: 0 },
          behindDocument: true, wrap: { type: TextWrappingType.NONE } } })] }),
      new Paragraph({ spacing: { before: 3280 }, indent: { left: 0 }, children: [t(`Informe previo de correctivo – ${c.numero}`, { bold: true, size: 30, color: 'FFFFFF' })] }),
      new Paragraph({ children: [t(`${I.equipoTxt} · PFV Horus III`, { size: 22, color: 'FFFFFF' })] }),
      new Paragraph({ spacing: { before: 5520 }, indent: { left: 5100 }, children: [t(`Aviso: ${fhInf(c.falla_inicio || c.abierto_en)}`, { bold: true, color: '333F50' })] }),
      new Paragraph({ indent: { left: 5100 }, children: [t(`Prioridad ${c.prioridad} · ${c.estado}`, { color: '333F50' })] }),
      new Paragraph({ indent: { left: 5100 }, children: [t(`Emisión ${I.emision}`, { color: '333F50' })] })];
    const cuerpo = [
      new Paragraph({ children: [t('INFORME TÉCNICO PREVIO DE MANTENIMIENTO CORRECTIVO', { bold: true, size: 28, color: AZ })], spacing: { after: 60 } }),
      new Paragraph({ children: [t(`${c.numero} – ${I.equipoTxt}`, { bold: true, size: 22, color: AZ })], spacing: { after: 160 } }),
      tabla2(I.datos),
      h('1. Hallazgo y descripción de la falla'), p(c.descripcion || 'Sin descripción.'),
      ...(I.notas.length ? [p('Seguimiento registrado en la orden', { run: { bold: true }, par: { keepNext: true } }),
        tablaN(['Fecha', 'Nota', 'Registró'], I.notas.map(x => [fhInf(x.creado_en), x.texto, nombre(x.persona_id)]), [1700, ANCHO - 3900, 2200])] : []),
      h('2. Diagnóstico preliminar'), p(c.diagnostico || 'Pendiente de diagnóstico.'),
      h('3. Plan de acción'),
      ...(I.trab.length ? I.trab.map(x => new Paragraph({ numbering: { reference: 'trab', level: 0 }, children: [t(x)], spacing: { after: 60 } })) : [p('Trabajos por definir.')]),
      new Paragraph({ children: [], spacing: { after: 80 } }),
      tabla2([['Personal asignado', personalOT(c) + (c.plan_personal ? `\n${c.plan_personal}` : '')], ['Materiales y herramientas', c.plan_materiales || '—'],
        ['Tiempo estimado', c.plan_tiempo || '—'], ['Fecha programada', c.plan_fecha ? dmy(c.plan_fecha) : 'Por definir']]),
      ...(I.reps.length ? [new Paragraph({ keepNext: true, children: [t('Repuestos y materiales registrados en la orden', { bold: true })], spacing: { before: 200, after: 80 } }),
        tablaN(['Repuesto o material', 'Cantidad', 'Registró'], I.reps.map(r => [r.descripcion, `${r.cantidad} ${r.unidad || ''}`, nombre(r.persona_id)]), [ANCHO - 3800, 1500, 2300])] : [])];
    if (I.fotos.length) {
      cuerpo.push(new Paragraph({ children: [new PageBreak()] }), h('4. Registro fotográfico'));
      I.fotos.forEach((f, i) => {
        const ww = Math.min(420, 300 * f.w / f.h), hh = ww * f.h / f.w;
        cuerpo.push(new Paragraph({ alignment: AlignmentType.CENTER, keepNext: true, children: [new ImageRun({ type: 'jpg', data: b64(f.data), transformation: { width: Math.round(ww), height: Math.round(hh) } })] }),
          new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 240 }, children: [t(`Figura ${i + 1}. ${f.pie} – ${fhInf(f.fecha)}`, { italics: true, size: 16, color: '595959' })] }));
      });
    }
    cuerpo.push(new Paragraph({ spacing: { before: 480 }, children: [t('Elaborado por:')] }),
      new Paragraph({ spacing: { before: 600 }, border: { top: { style: BorderStyle.SINGLE, size: 6, color: '777777', space: 4 } }, indent: { right: 5800 }, children: [t(`${S.yo.nombre} ${S.yo.apellido}`, { bold: true })] }),
      p(`${S.yo.puesto || ''} – Horus Energy`));
    const logo = await bin('./icons/logo-horus.png');
    const doc = new Document({
      creator: `${S.yo.nombre} ${S.yo.apellido}`, title: I.titulo, description: 'Generado con O&M Horus III',
      styles: { default: { document: { run: { font: F, size: 20 } } } },
      numbering: { config: [{ reference: 'trab', levels: [{ level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 500, hanging: 360 } } } }] }] },
      sections: [
        { properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1000, bottom: 800, left: 1440, right: 1000 } } }, children: portada },
        { properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, bottom: 1200, left: 1440, right: 1440 } } },
          headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [t(I.titulo, { size: 15, color: '595959' })] }),
            new Paragraph({ alignment: AlignmentType.RIGHT, spacing: { after: 120 }, children: [t('Horus Energy', { size: 15, color: '595959' })] })] }) },
          footers: { default: new Footer({ children: [new Paragraph({ tabStops: [{ type: TabStopType.RIGHT, position: ANCHO }],
            children: [t('Página ', { size: 16, color: '595959' }), new TextRun({ children: [PageNumber.CURRENT], font: F, size: 16, color: '595959' }),
              t(' de ', { size: 16, color: '595959' }), new TextRun({ children: [PageNumber.TOTAL_PAGES], font: F, size: 16, color: '595959' }),
              new TextRun({ text: '\t' }), new ImageRun({ type: 'png', data: logo, transformation: { width: 62, height: 33 } })] })] }) },
          children: cuerpo }]
    });
    descargarBlob(await Packer.toBlob(doc), nombreArchivoOT(c, 'docx'));
    toast('Informe Word listo', 'ok');
  } catch (err) { toast(err.message || String(err), 'error'); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '📝 Informe previo Word'; } }
}

// técnicos de apoyo: primero los del área de la orden, luego el resto
function htmlApoyoOT(c) {
  const lista = [...S.personas.values()].filter(p => p.activo !== false && p.rol !== 'monitoreo' && p.id !== c.responsable_id)
    .sort((a, b) => (a.area_id === c.area_id ? 0 : 1) - (b.area_id === c.area_id ? 0 : 1) || a.nombre.localeCompare(b.nombre, 'es'));
  const sel = new Set(c.apoyo || []);
  let area = null;
  const items = lista.map(p => { const g = p.area_id === c.area_id ? 'Del área de la orden' : 'Otras áreas';
    const h = g !== area ? `<div class="meta grupo-ap">${g}</div>` : ''; area = g;
    return `${h}<label class="chk-ap"><input type="checkbox" data-apoyo="${p.id}" ${sel.has(p.id) ? 'checked' : ''}> ${esc(p.nombre)} ${esc(p.apellido)} <small>· ${esc(p.puesto || '')}</small></label>`; }).join('');
  return `<details class="bloque"><summary>👥 Técnicos de apoyo${sel.size ? ` (${sel.size}): ${esc(apoyoTxt(c))}` : ''}</summary>
    <p class="meta">Ven la orden en su lista y pueden registrar notas, fotos y repuestos. El cierre lo hace el responsable.</p>
    <div class="lista-ap">${items}</div>
    <button class="btn primary" data-act="ot-apoyo" data-id="${c.id}">Guardar técnicos de apoyo</button></details>`;
}
async function guardarApoyoOT(id) {
  if (!online()) return toast('Necesita conexión', 'error');
  const ids = [...document.querySelectorAll('[data-apoyo]:checked')].map(x => x.dataset.apoyo);
  const { error } = await sb.rpc('correctivo_apoyo', { p_id: id, p_personas: ids });
  if (error) return toast(error.message, 'error');
  const c = S.correctivos.find(x => x.id === id); c.apoyo = ids.filter(x => x !== c.responsable_id);
  await guardarCache(); toast(ids.length ? 'Técnicos de apoyo guardados; se les avisó' : 'Se quitaron los técnicos de apoyo', 'ok'); render();
}

// Secciones extra del detalle
async function htmlOTDetalle(c) {
  let notas = [], reps = [];
  if (online()) {
    const [n, r] = await Promise.all([sb.from('correctivo_notas').select('*').eq('correctivo_id', c.id).order('creado_en'),
      sb.from('correctivo_repuestos').select('*').eq('correctivo_id', c.id).order('creado_en')]);
    notas = n.data || []; reps = r.data || [];
  }
  const urls = await urlsFirmadas(notas.filter(x => x.foto).map(x => x.foto));
  const puedeRep = c.responsable_id === S.yo.id || c.ejecutado_por === S.yo.id || esApoyo(c) || gestionaCorr(c.area_id);
  const gente = [...S.personas.values()].filter(p => p.rol !== 'monitoreo' && (soyScada() || S.yo.es_admin || soySupOp() || p.area_id === c.area_id))
    .sort((a, b) => (a.area_id === c.area_id ? 0 : 1) - (b.area_id === c.area_id ? 0 : 1) || a.nombre.localeCompare(b.nombre));
  S.notaOT ||= { id: c.id, texto: '', foto: null };
  if (S.notaOT.id !== c.id) S.notaOT = { id: c.id, texto: '', foto: null };
  const fN = S.notaOT.foto ? await fotos.get(S.notaOT.foto) : null;
  return `
    <p class="meta">${semaforo(c)} · Tiempo objetivo ${PLAZO_H[c.prioridad] < 100 ? PLAZO_H[c.prioridad] + ' h' : '7 días'} (prioridad ${esc(c.prioridad)})${c.horas_hombre != null ? ` · Horas-hombre: <b>${c.horas_hombre}</b>` : ''}</p>
    ${c.ejecutado_por ? `<p class="meta">Ejecutado por ${esc(nombre(c.ejecutado_por))} ${c.ejecutado_en ? fechaHora(c.ejecutado_en) : ''}${c.aprobado_por ? ` · Aprobado por ${esc(nombre(c.aprobado_por))} ${fechaHora(c.aprobado_en)}` : ''}</p>` : ''}
    ${c.motivo_rechazo && c.estado === 'En proceso' ? `<p class="aviso">Rechazado: ${esc(c.motivo_rechazo)}</p>` : ''}
    ${puedeAprobarCorr(c) ? `<h2>Aprobación</h2>
      <button class="btn primary big" data-act="ot-aprobar" data-id="${c.id}">✔ Aprobar y cerrar</button>
      <details class="bloque"><summary>✖ Rechazar (regresa al responsable)</summary>
        <label class="lbl">Motivo<textarea id="ot-motivo" rows="2" placeholder="Ej.: falta la foto del equipo funcionando"></textarea></label>
        <button class="btn danger" data-act="ot-rechazar" data-id="${c.id}">Rechazar</button></details>` : ''}
    ${['Por aprobar', 'Cerrado'].includes(c.estado) && gestionaCorr(c.area_id) ? `<details class="bloque"><summary>✏ Editar comentario de cierre</summary>
        <textarea id="ot-cierre" rows="3">${esc(c.cierre_observaciones || '')}</textarea>
        <button class="btn" data-act="ot-editar" data-id="${c.id}">Guardar comentario</button>
        <p class="meta">El cambio queda en la bitácora con el texto anterior.</p></details>` : ''}
    ${c.estado === 'Cancelada' ? `<p class="aviso err">🚫 Orden cancelada por ${esc(nombre(c.cancelado_por))} el ${fechaHora(c.cancelado_en)}: ${esc(c.motivo_cancelacion || '')}</p>` : ''}
    ${S.yo.es_admin && ['Abierto', 'En proceso', 'Por aprobar'].includes(c.estado) ? `<details class="bloque"><summary>🚫 Cancelar orden (administrador)</summary>
        <p class="meta">La orden no se borra: queda en el historial como Cancelada y sale de los pendientes, los indicadores y los avisos. Se avisa al responsable.</p>
        <label class="lbl">Motivo de la cancelación<textarea id="ot-cancel-mot" rows="2" placeholder="Ej.: orden duplicada con AC-2026-010"></textarea></label>
        <button class="btn danger" data-act="ot-cancelar" data-id="${c.id}">Cancelar orden</button></details>` : ''}
    ${(c.estado === 'Cerrado' && gestionaCorr(c.area_id)) || (c.estado === 'Cancelada' && S.yo.es_admin) ? `<details class="bloque"><summary>↩ Reactivar correctivo</summary>
        <label class="lbl">Motivo<textarea id="ot-react-mot" rows="2" placeholder="Ej.: la falla volvió a presentarse"></textarea></label>
        <label class="lbl">Responsable<select class="sel" id="ot-react-resp"><option value="">— Sin asignar —</option>${gente.map(p => `<option value="${p.id}" ${p.id === c.responsable_id ? 'selected' : ''}>${esc(p.nombre)} ${esc(p.apellido)} · ${esc(p.puesto)}</option>`).join('')}</select></label>
        <button class="btn danger" data-act="ot-reactivar" data-id="${c.id}">Reactivar</button></details>` : ''}
    <h2>Repuestos y materiales</h2>
    ${reps.length ? `<table class="tabla t2"><tr><th>Repuesto</th><th>Cant.</th><th>Registró</th><th></th></tr>${reps.map(r => `<tr><td>${esc(r.descripcion)}</td><td>${r.cantidad} ${esc(r.unidad)}</td><td>${esc(nombre(r.persona_id))}</td><td>${r.persona_id === S.yo.id || gestionaCorr(c.area_id) ? `<button type="button" class="mini" data-act="ot-quitar-rep" data-id="${r.id}">✕</button>` : ''}</td></tr>`).join('')}</table>` : '<p class="meta">Sin repuestos registrados.</p>'}
    ${puedeRep && corrAbierto(c) ? `<div class="filtros-ot"><input class="sel" id="rep-desc" placeholder="Repuesto o material"><input class="sel" id="rep-cant" type="number" min="0" step="0.5" placeholder="Cant." style="max-width:90px"><input class="sel" id="rep-uni" placeholder="Unidad" value="unidad" style="max-width:110px"><button class="btn" data-act="ot-rep" data-id="${c.id}">Agregar</button></div>` : ''}
    <h2>Notas de seguimiento</h2>
    ${notas.length ? notas.map(x => `<div class="nota"><div class="meta"><b>${esc(nombre(x.persona_id))}</b> · ${fechaHora(x.creado_en)}</div><div>${esc(x.texto)}</div>${x.foto && urls[x.foto] ? `<a href="${urls[x.foto]}" target="_blank" rel="noopener"><img class="mini1" src="${urls[x.foto]}" alt=""></a>` : ''}</div>`).join('') : '<p class="meta">Sin notas todavía.</p>'}
    ${!esMonitoreo() ? `<label class="lbl">Nueva nota<textarea id="ot-nota" rows="2" placeholder="Avance, hallazgos, qué falta…">${esc(S.notaOT.texto)}</textarea></label>
      <div class="fotos">${fN ? `<div class="th"><img src="${URL.createObjectURL(fN.blob)}" alt=""><button type="button" data-act="ot-nota-quitar">✕</button></div>` : `<label class="add">📷<span>Foto</span><input type="file" accept="image/*" data-act="ot-nota-foto" hidden></label>`}</div>
      <button class="btn" data-act="ot-nota" data-id="${c.id}">Agregar nota</button>` : ''}`;
}

async function accionOT(fn, ok) {
  if (!online()) return toast('Necesita conexión', 'error');
  try { const r = await fn(); if (r?.error) throw r.error; await descargar(); toast(ok, 'ok'); return true; }
  catch (e) { toast(e.message || String(e), 'error'); return false; }
}
document.addEventListener('change', async ev => {
  const el = ev.target;
  if (el.dataset?.act === 'ot-sel') { S.ot[el.dataset.k] = el.value; S.selCorr.clear(); return render(); }
  if (el.dataset?.act === 'ot-chk') { el.checked ? S.selCorr.add(el.dataset.id) : S.selCorr.delete(el.dataset.id); return render(); }
  if (el.dataset?.act === 'ot-nota-foto') {
    S.notaOT.texto = document.getElementById('ot-nota')?.value || '';
    const blob = await comprimir(el.files[0]); const fid = uuid(); await fotos.put({ id: fid, blob, tipo: 'foto', tipoArchivo: 'jpg', tomada_en: new Date().toISOString() });
    S.notaOT.foto = fid; render();
  }
});
document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="ot-"]'); if (!a || a.tagName === 'INPUT' || a.tagName === 'SELECT') return;
  const act = a.dataset.act, id = a.dataset.id;
  if (act === 'ot-f') { S.ot[a.dataset.k] = a.dataset.val; S.selCorr.clear(); return render(); }
  if (act === 'ot-vista') { S.otVista = a.dataset.val; try { localStorage.setItem('otVista', S.otVista); } catch { /* sin almacenamiento */ } return irA('#/correctivos'); }
  if (act === 'ot-sel-todas') { misCorrectivos().filter(c => enArea(c.area_id) && puedeAprobarCorr(c)).forEach(c => S.selCorr.add(c.id)); return render(); }
  if (act === 'ot-nota-quitar') { S.notaOT.texto = document.getElementById('ot-nota')?.value || ''; await fotos.del(S.notaOT.foto); S.notaOT.foto = null; return render(); }
  if (act === 'ot-aprobar-sel') {
    const ids = [...S.selCorr]; a.disabled = true;
    const { data, error } = await sb.rpc('correctivo_aprobar', { p_ids: ids });
    if (error) { a.disabled = false; return toast(error.message, 'error'); }
    S.selCorr.clear(); await descargar(); toast(`${data} orden${data === 1 ? '' : 'es'} aprobada${data === 1 ? '' : 's'}`, 'ok'); return render();
  }
  if (act === 'ot-apoyo') return guardarApoyoOT(id);
  if (act === 'ot-plan') return guardarPlanOT(id);
  if (act === 'ot-inf-pdf') return informeOTPDF(id, a);
  if (act === 'ot-inf-word') return informeOTWord(id, a);
  if (act === 'ot-aprobar') { if (await accionOT(() => sb.rpc('correctivo_aprobar', { p_ids: [id] }), 'Correctivo aprobado y cerrado')) render(); return; }
  if (act === 'ot-rechazar') {
    const m = document.getElementById('ot-motivo').value.trim(); if (!m) return toast('Indique el motivo', 'error');
    if (await accionOT(() => sb.rpc('correctivo_rechazar', { p_id: id, p_motivo: m }), 'Correctivo rechazado; regresó al responsable')) render(); return;
  }
  if (act === 'ot-editar') {
    const t = document.getElementById('ot-cierre').value.trim(); if (!comentarioValido(t)) return toast('Escriba el comentario de cierre (mínimo 10 caracteres)', 'error');
    if (await accionOT(() => sb.rpc('correctivo_editar_cierre', { p_id: id, p_texto: t }), 'Comentario actualizado')) render(); return;
  }
  if (act === 'ot-cancelar') {
    const m = document.getElementById('ot-cancel-mot').value.trim();
    if (!comentarioValido(m)) return toast('Indique el motivo de la cancelación (mínimo 10 caracteres)', 'error');
    if (!confirm('¿Cancelar esta orden de trabajo? Se avisará al responsable.')) return;
    if (await accionOT(() => sb.rpc('correctivo_cancelar', { p_id: id, p_motivo: m }), 'Orden cancelada')) render(); return;
  }
  if (act === 'ot-reactivar') {
    const m = document.getElementById('ot-react-mot').value.trim(); if (!m) return toast('Indique el motivo', 'error');
    const r = document.getElementById('ot-react-resp').value || null;
    if (await accionOT(() => sb.rpc('correctivo_reactivar', { p_id: id, p_motivo: m, p_responsable: r }), 'Correctivo reactivado')) render(); return;
  }
  if (act === 'ot-rep') {
    const d = document.getElementById('rep-desc').value.trim(), q = Number(document.getElementById('rep-cant').value), u = document.getElementById('rep-uni').value;
    if (!d || !(q > 0)) return toast('Indique el repuesto y la cantidad', 'error');
    if (await accionOT(() => sb.rpc('correctivo_repuesto', { p_id: id, p_descripcion: d, p_cantidad: q, p_unidad: u }), 'Repuesto agregado')) render(); return;
  }
  if (act === 'ot-quitar-rep') { if (await accionOT(() => sb.rpc('correctivo_quitar_repuesto', { p_rep: id }), 'Repuesto quitado')) render(); return; }
  if (act === 'ot-nota') {
    const t = document.getElementById('ot-nota').value.trim(); if (!t) return toast('Escriba la nota', 'error');
    a.disabled = true;
    const ok = await accionOT(async () => {
      let ruta = null;
      if (S.notaOT.foto) ruta = (await subirCapturas([S.notaOT.foto], id))[0];
      const r = await sb.rpc('correctivo_nota', { p_id: id, p_texto: t, p_foto: ruta });
      if (!r.error && S.notaOT.foto) await fotos.del(S.notaOT.foto);
      return r;
    }, 'Nota agregada');
    if (ok) S.notaOT = null; a.disabled = false; render();
  }
});
// Editar observaciones de un registro preventivo
document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act="ej-editar-obs"]'); if (!a) return;
  const t = document.getElementById('ej-obs').value;
  if (await accionOT(() => sb.rpc('ejecucion_editar_obs', { p_id: a.dataset.id, p_texto: t }), 'Observaciones actualizadas')) render();
});

// ------------------------------------------------------------------ CORRECTIVOS DESDE EL SCADA (0.13)
const soyScada = () => !!(S.yo?.es_scada || S.yo?.es_admin);
const puedoReportar = () => !!S.yo && (soyScada() || ['supervisor', 'jefatura'].includes(S.yo.rol));
const equiposCorr = c => {
  const ids = (c.correctivo_equipos || []).map(x => x.equipo_id);
  if (!ids.length && c.equipo_id) ids.push(c.equipo_id);
  return ids.map(id => S.equipos.get(id)).filter(Boolean);
};
// Excel guarda la hora tal cual: se pasa a hora de Guatemala
const fechaXL = t => new Date(Date.parse(t) - 6 * 36e5);
const responsableCorr = c => c.responsable_id ? nombre(c.responsable_id) : c.cerrado_por ? `${nombre(c.cerrado_por)} (cerró)` : 'Sin asignar';
const corrPorNumero = n => S.correctivos.find(c => c.numero === n);
const etiquetaEquipos = c => { const q = equiposCorr(c); return q.length > 3 ? `${q.slice(0, 3).map(x => x.codigo).join(', ')} +${q.length - 3}` : q.map(x => x.codigo).join(', '); };
// datetime-local en hora de Guatemala
const aLocalGT = d => new Date(new Date(d).getTime() - 6 * 36e5).toISOString().slice(0, 16);
const deLocalGT = v => v ? new Date(v + ':00-06:00').toISOString() : null;
const duracion = (a, b) => { const h = (new Date(b || Date.now()) - new Date(a)) / 36e5; return h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} días`; };
const TIPOS_EQ = ['Inversor', 'Tracker', 'CT', 'SmartACU', 'Celda MT SET', 'Recloser NOJA', 'Estación meteorológica', 'Transformador SSAA'];

S.scN = null;
async function vistaScadaNuevo() {
  if (!puedoReportar()) return irA('#/correctivos');
  if (!online()) return necesitaRed('Nuevo correctivo');
  if (!S.tiposFalla) {
    const { data, error } = await sb.from('tipos_falla').select('nombre').eq('activo', true).order('id');
    if (error) return marco('Nuevo correctivo', `<p class="err">${esc(error.message)}</p>`, { atras: '#/correctivos' });
    S.tiposFalla = data.map(x => x.nombre);
  }
  S.scN ||= { eqs: [], q: '', tipoEq: '', tipo: '', otro: '', alarma: '', inicio: aLocalGT(Date.now()), prio: 'Media', area: 'MANTO', resp: '', desc: '', agrupar: null, fotos: [] };
  const N = S.scN;
  const agrupar = N.agrupar ?? (N.tipo === 'Falla de comunicación');
  const abiertos = S.correctivos.filter(c => corrAbierto(c) && equiposCorr(c).some(q => N.eqs.includes(q.id)));
  const ths = (await Promise.all(N.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="sc-quitar" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  marco('Nuevo correctivo (SCADA)', `
    <h2>Equipos afectados <small>(${N.eqs.length} elegidos)</small></h2>
    <div class="chips wrap">${N.eqs.map(id => `<button type="button" class="on" data-act="sc-eq" data-id="${id}">${esc(S.equipos.get(id)?.codigo || '')} ✕</button>`).join('') || '<span class="meta">Busque y toque los equipos</span>'}</div>
    <input class="sel" id="sc-buscar" placeholder="Buscar equipo (ej. Inv 1.05, TR1-020, NOJA)" value="${esc(N.q)}" autocomplete="off">
    <div class="chips">${[['', 'Todos'], ...TIPOS_EQ.map(t => [t, t])].map(([v, l]) => `<button type="button" data-act="sc-tipoeq" data-val="${v}" class="${N.tipoEq === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div id="sc-res" class="lista">${htmlEquiposSC()}</div>
    ${abiertos.length ? `<p class="aviso">⚠ Ya hay correctivos abiertos para estos equipos: ${abiertos.map(c => `<a href="#/correctivo/${c.id}">${esc(c.numero)}</a> (${esc(etiquetaEquipos(c))})`).join(', ')}. Revise que no sea la misma falla.</p>` : ''}
    <h2>Tipo de falla</h2>
    <div class="chips wrap">${S.tiposFalla.map(t => `<button type="button" data-act="sc-tipo" data-val="${esc(t)}" class="${N.tipo === t ? 'on' : ''}">${esc(t)}</button>`).join('')}
      <button type="button" data-act="sc-tipo" data-val="__otro" class="${N.tipo === '__otro' ? 'on' : ''}">➕ Otro…</button></div>
    ${N.tipo === '__otro' ? `<input class="sel" id="sc-otro" placeholder="Nombre del nuevo tipo de falla" value="${esc(N.otro)}">` : ''}
    ${N.eqs.length > 1 ? `<h2>¿Cómo se crea?</h2><div class="seg">
      <button type="button" data-act="sc-agrupar" data-val="1" class="${agrupar ? 'on' : ''}">Un correctivo para los ${N.eqs.length}</button>
      <button type="button" data-act="sc-agrupar" data-val="0" class="${!agrupar ? 'on' : ''}">Uno por equipo (${N.eqs.length})</button></div>` : ''}
    <label class="lbl">Código o texto de la alarma (SCADA)<input class="sel" id="sc-alarma" value="${esc(N.alarma)}" placeholder="Ej.: Communication lost, E-2041"></label>
    <label class="lbl">Inicio de la falla<input type="datetime-local" class="sel" id="sc-inicio" value="${N.inicio}"></label>
    <h2>Prioridad</h2><div class="seg">${['Baja', 'Media', 'Alta'].map(g => `<button type="button" data-act="sc-prio" data-val="${g}" class="${N.prio === g ? 'on' : ''} g-${g}">${g}</button>`).join('')}</div>
    <label class="lbl">Área responsable<select class="sel" id="sc-area">${[...S.areas.values()].filter(a => !['SSO', 'DOC'].includes(a.id)).map(a => `<option value="${a.id}" ${N.area === a.id ? 'selected' : ''}>${esc(a.nombre)}</option>`).join('')}</select></label>
    <label class="lbl">Responsable del correctivo <small>(opcional)</small><select class="sel" id="sc-resp"><option value="">— Sin asignar (lo asigna el supervisor) —</option>
      ${['jefatura', 'supervisor', 'tecnico'].map(r => { const g = [...S.personas.values()].filter(p => p.area_id === N.area && p.rol === r).sort((a, b) => a.nombre.localeCompare(b.nombre));
        return g.length ? `<optgroup label="${ROLES[r]}">${g.map(p => `<option value="${p.id}" ${N.resp === p.id ? 'selected' : ''}>${esc(p.nombre)} ${esc(p.apellido)} · ${esc(p.puesto)}</option>`).join('')}</optgroup>` : ''; }).join('')}</select></label>
    <label class="lbl">Descripción<textarea id="sc-desc" rows="3" placeholder="Qué muestra el SCADA, desde cuándo, qué se intentó">${esc(N.desc)}</textarea></label>
    <h2>Captura del SCADA <small>(mínimo 1)</small></h2>
    <div class="fotos">${ths}
      <label class="add">📷<span>Cámara</span><input type="file" accept="image/*" capture="environment" data-act="sc-foto" hidden></label>
      <label class="add">🖼<span>Galería</span><input type="file" accept="image/*" multiple data-act="sc-foto" hidden></label></div>
    <button class="btn primary big" data-act="sc-guardar">Crear correctivo${N.eqs.length > 1 && !agrupar ? 's' : ''}</button>
    <p class="meta">Se avisa al supervisor del área y al responsable elegido; si la prioridad es Alta, también a la jefatura del área y a la jefatura de Operación. No sale en el informe de garantías.</p>`, { atras: '#/correctivos' });
}
function htmlEquiposSC() {
  const N = S.scN, q = N.q.trim().toLowerCase();
  if (!q && !N.tipoEq) return '<p class="meta">Escriba un código o elija un tipo de equipo.</p>';
  const lista = [...S.equipos.values()].filter(e => e.activo !== false && (!N.tipoEq || e.tipo === N.tipoEq) && (!q || e.codigo.toLowerCase().includes(q) || (e.ubicacion_id || '').toLowerCase().includes(q)))
    .sort((a, b) => a.codigo.localeCompare(b.codigo, 'es', { numeric: true }));
  return lista.slice(0, 80).map(e => `<a class="item ${N.eqs.includes(e.id) ? 'hecho' : ''}" data-act="sc-eq" data-id="${e.id}"><b>${esc(e.codigo)}</b><span>${esc(e.tipo)}${e.ubicacion_id ? ' · ' + esc(e.ubicacion_id) : ''}</span><span class="tag">${N.eqs.includes(e.id) ? '✓ elegido' : 'Elegir'}</span></a>`).join('')
    + (lista.length > 80 ? `<p class="meta">…y ${lista.length - 80} más; afine la búsqueda.</p>` : '') + (!lista.length ? '<p class="meta">Sin resultados.</p>' : '');
}
function leerScN() {
  const N = S.scN; if (!N) return; const v = id => document.getElementById(id);
  if (v('sc-alarma')) N.alarma = v('sc-alarma').value;
  if (v('sc-inicio')) N.inicio = v('sc-inicio').value;
  const cambioArea = v('sc-area') && N.area !== v('sc-area').value;
  if (v('sc-area')) N.area = v('sc-area').value;
  N.resp = cambioArea ? '' : (v('sc-resp')?.value ?? N.resp);
  if (v('sc-desc')) N.desc = v('sc-desc').value;
  if (v('sc-otro')) N.otro = v('sc-otro').value;
}
async function subirCapturas(ids, carpeta) {
  const rutas = [];
  for (const fid of ids) {
    const f = await fotos.get(fid), ruta = `correctivos/${new Date().getUTCFullYear()}/${carpeta}/${fid}.jpg`;
    const { error } = await sb.storage.from(BUCKET).upload(ruta, f.blob, { contentType: 'image/jpeg' });
    if (error && !/exists|Duplicate/i.test(error.message)) throw error;
    rutas.push(ruta);
  }
  return rutas;
}

// Informe de fallas SCADA (Excel / PDF), periodo del Tablero
async function datosInformeScada() {
  const R = { ...rangoPeriodo() };
  if (R.desde === R.hasta) { const d = new Date(R.desde + 'T12:00:00Z'), w = (d.getUTCDay() + 6) % 7; R.desde = iso(new Date(d - w * 864e5)); R.hasta = iso(new Date(d - w * 864e5 + 6 * 864e5)); }
  const { data, error } = await sb.from('correctivos').select('*, correctivo_equipos(equipo_id), evidencias(ruta,creado_en)').eq('origen', 'scada')
    .gte('falla_inicio', `${R.desde}T06:00:00Z`).lt('falla_inicio', `${iso(new Date(Date.parse(R.hasta) + 864e5))}T06:00:00Z`).order('falla_inicio');
  if (error) throw error;
  const area = esMonitoreo() && S.yo.monitoreo_area ? S.yo.monitoreo_area : S.filtroArea;
  return { R, L: data.filter(c => c.origen === 'scada' && c.estado !== 'Cancelada' && (!area || c.area_id === area)) };
}
const horasFalla = c => (new Date(c.restablecido_en || Date.now()) - new Date(c.falla_inicio)) / 36e5;
async function informeScadaExcel() {
  const { R, L } = await datosInformeScada();
  await cargarScript('./vendor/exceljs.min.js');
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Fallas SCADA', { views: [{ state: 'frozen', ySplit: 3 }] });
  ws.columns = [13, 30, 22, 18, 16, 16, 10, 12, 10, 14, 24, 45, 45, 20].map(w => ({ width: w }));
  ws.getCell('A1').value = `Fallas reportadas desde el SCADA – PFV Horus III · ${R.titulo}`; ws.getCell('A1').font = { bold: true, size: 13, color: { argb: 'FF1F3A5F' } };
  ws.getCell('A2').value = `Uso interno · ${L.length} correctivos · abiertos ${L.filter(c => c.estado !== 'Cerrado').length} · horas fuera de servicio (equipo·h) ${L.reduce((s, c) => s + horasFalla(c) * Math.max(1, equiposCorr(c).length), 0).toFixed(1)}`;
  const h = ws.getRow(3); h.values = ['Número', 'Equipos', 'Tipo de falla', 'Alarma', 'Inicio', 'Restablecido', 'Horas', 'Prioridad', 'Área', 'Estado', 'Responsable', 'Descripción', 'Cierre', 'Reportó'];
  h.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } }; c.alignment = { wrapText: true }; });
  for (const c of L) {
    const r = ws.addRow([c.numero, equiposCorr(c).map(q => q.codigo).join(', '), c.tipo_falla, c.alarma || '', fechaXL(c.falla_inicio), c.restablecido_en ? fechaXL(c.restablecido_en) : '',
      Number(horasFalla(c).toFixed(2)), c.prioridad, S.areas.get(c.area_id)?.nombre || c.area_id, c.resuelto_remoto ? 'Resuelto remoto' : c.estado, responsableCorr(c), c.descripcion, c.cierre_observaciones || '', nombre(c.abierto_por)]);
    r.alignment = { wrapText: true, vertical: 'top' }; r.getCell(5).numFmt = r.getCell(6).numFmt = 'dd/mm/yyyy hh:mm';
  }
  ws.autoFilter = `A3:N${3 + L.length}`;
  // Resumen por equipo
  const por = new Map();
  for (const c of L) for (const q of equiposCorr(c)) { const x = por.get(q.codigo) || { tipo: q.tipo, n: 0, h: 0 }; x.n++; x.h += horasFalla(c); por.set(q.codigo, x); }
  const w2 = wb.addWorksheet('Por equipo'); w2.columns = [16, 22, 10, 14].map(w => ({ width: w }));
  w2.addRow(['Equipo', 'Tipo', 'Fallas', 'Horas fuera']).font = { bold: true };
  [...por.entries()].sort((a, b) => b[1].n - a[1].n || b[1].h - a[1].h).forEach(([k, x]) => w2.addRow([k, x.tipo, x.n, Number(x.h.toFixed(1))]));
  descargarBlob(new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Fallas SCADA ${R.desde} a ${R.hasta}.xlsx`);
  registrarDescarga('informe_scada_excel', `${R.desde}..${R.hasta}`);
}
async function informeScadaPDF(btn) {
  const { R, L } = await datosInformeScada();
  await cargarScript('./vendor/jspdf.umd.min.js'); await cargarScript('./vendor/jspdf.plugin.autotable.min.js');
  const { jsPDF } = window.jspdf; const doc = new jsPDF({ unit: 'mm', format: 'letter' });
  const W = doc.internal.pageSize.getWidth();
  const enc = () => { doc.setFillColor(217, 217, 217); doc.rect(0, 0, W, 12, 'F'); doc.setFontSize(9); doc.setTextColor(51, 63, 80);
    doc.text(`Fallas SCADA · PFV Horus III · ${R.titulo}`, 10, 7.8); doc.text('Uso interno', W - 10, 7.8, { align: 'right' }); };
  enc();
  doc.setFontSize(14); doc.setTextColor(31, 58, 95); doc.setFont('helvetica', 'bold'); doc.text('Informe de fallas reportadas desde el SCADA', 10, 22);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  doc.text(`Periodo: ${R.titulo}   ·   ${L.length} correctivos   ·   Abiertos ${L.filter(c => c.estado !== 'Cerrado').length}   ·   Resueltos remoto ${L.filter(c => c.resuelto_remoto).length}`, 10, 29);
  doc.autoTable({ startY: 33, margin: { top: 16, left: 8, right: 8 }, theme: 'grid', head: [['Número', 'Equipos', 'Tipo de falla', 'Inicio', 'Horas', 'Estado', 'Responsable']],
    body: L.map(c => [c.numero, etiquetaEquipos(c), c.tipo_falla, fechaHora(c.falla_inicio), horasFalla(c).toFixed(1), c.resuelto_remoto ? 'Resuelto remoto' : c.estado, responsableCorr(c)]),
    styles: { fontSize: 7.5, cellPadding: 1.3 }, headStyles: { fillColor: [31, 58, 95] }, didDrawPage: enc });
  const urls = await urlsFirmadas(L.flatMap(c => (c.evidencias || []).map(v => v.ruta)));
  let i = 0;
  for (const c of L) {
    i++; if (btn) btn.textContent = `Armando PDF… ${i}/${L.length}`;
    doc.addPage(); enc();
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(31, 58, 95); doc.text(`${c.numero} · ${c.tipo_falla} · Prioridad ${c.prioridad}`, 10, 22);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(40);
    const lin = doc.splitTextToSize(`Equipos: ${equiposCorr(c).map(q => q.codigo).join(', ')}\nAlarma: ${c.alarma || '—'}   Área: ${S.areas.get(c.area_id)?.nombre || ''}   Reportó: ${nombre(c.abierto_por)}   Responsable: ${responsableCorr(c)}\nInicio: ${fechaHora(c.falla_inicio)}   Restablecido: ${c.restablecido_en ? fechaHora(c.restablecido_en) : 'pendiente'}   Duración: ${duracion(c.falla_inicio, c.restablecido_en)}\n${c.descripcion}${c.cierre_observaciones ? '\nCierre: ' + c.cierre_observaciones : ''}`, W - 20);
    doc.text(lin, 10, 29);
    let x = 10; const y = 33 + lin.length * 4.5, w = (W - 30) / 3;
    for (const v of (c.evidencias || []).slice(0, 6)) { try { doc.addImage(await imagenDataURL(urls[v.ruta]), 'JPEG', x, y + Math.floor((x - 10) / (3 * (w + 5))) * 0, w, w * 0.75); } catch { /* sin foto */ } x += w + 5; if (x > W - 20) break; }
  }
  descargarBlob(doc.output('blob'), `Fallas SCADA ${R.desde} a ${R.hasta}.pdf`);
  registrarDescarga('informe_scada_pdf', `${R.desde}..${R.hasta}`);
}

document.addEventListener('change', ev => { if (ev.target.id === 'sc-area' && S.scN) { leerScN(); render(); } });
document.addEventListener('input', ev => {
  if (ev.target.id !== 'sc-buscar' || !S.scN) return;
  S.scN.q = ev.target.value; document.getElementById('sc-res').innerHTML = htmlEquiposSC();
});
document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="sc-"], [data-act^="rr-"]'); if (!a || a.tagName === 'INPUT') return;
  const act = a.dataset.act, N = S.scN;
  if (act === 'sc-eq') { leerScN(); const id = a.dataset.id; N.eqs = N.eqs.includes(id) ? N.eqs.filter(x => x !== id) : [...N.eqs, id]; const y = scrollY; await render(); scrollTo(0, y); return; }
  if (act === 'sc-tipoeq') { leerScN(); N.tipoEq = a.dataset.val; return render(); }
  if (act === 'sc-tipo') { leerScN(); N.tipo = a.dataset.val; N.agrupar = null; return render(); }
  if (act === 'sc-agrupar') { leerScN(); N.agrupar = a.dataset.val === '1'; return render(); }
  if (act === 'sc-prio') { leerScN(); N.prio = a.dataset.val; return render(); }
  if (act === 'sc-quitar') { leerScN(); N.fotos = N.fotos.filter(f => f !== a.dataset.id); await fotos.del(a.dataset.id); return render(); }
  if (act === 'rr-quitar') { leerRR(); S.rr.fotos = S.rr.fotos.filter(f => f !== a.dataset.id); await fotos.del(a.dataset.id); return render(); }
  if (!online()) return toast('Necesita conexión', 'error');
  if (act === 'sc-guardar') {
    leerScN();
    const tipo = N.tipo === '__otro' ? N.otro.trim() : N.tipo;
    if (!N.eqs.length) return toast('Elija al menos un equipo', 'error');
    if (!tipo) return toast('Elija o escriba el tipo de falla', 'error');
    if (!N.inicio) return toast('Indique el inicio de la falla', 'error');
    if (!N.desc.trim()) return toast('Describa la falla', 'error');
    if (!N.fotos.length) return toast('Agregue al menos una captura del SCADA', 'error');
    const agrupar = N.eqs.length === 1 || (N.agrupar ?? tipo === 'Falla de comunicación');
    a.disabled = true; a.textContent = 'Guardando…';
    try {
      const rutas = await subirCapturas(N.fotos, `scada-${uuid().slice(0, 8)}`);
      const { data, error } = await sb.rpc('scada_crear', { p_equipos: N.eqs, p_agrupar: agrupar, p_tipo: tipo, p_alarma: N.alarma, p_inicio: deLocalGT(N.inicio),
        p_prioridad: N.prio, p_area: N.area, p_descripcion: N.desc, p_fotos: rutas, p_responsable: N.resp || null });
      if (error) throw error;
      for (const fid of N.fotos) await fotos.del(fid);
      S.scN = null; S.tiposFalla = null;
      await descargar(); toast(`Creado${data.length > 1 ? 's' : ''}: ${data.join(', ')}`, 'ok'); return irA('#/correctivos');
    } catch (e) { a.disabled = false; a.textContent = 'Crear correctivo'; return toast(e.message || String(e), 'error'); }
  }
  if (act === 'rr-guardar') {
    leerRR(); const X = S.rr;
    if (!X.hora) return toast('Indique la hora de restablecimiento', 'error');
    if (!comentarioValido(X.obs)) return toast('Describa cómo se resolvió (mínimo 10 caracteres)', 'error');
    if (!X.fotos.length) return toast('Agregue la captura del SCADA', 'error');
    a.disabled = true; a.textContent = 'Guardando…';
    try {
      const rutas = await subirCapturas(X.fotos, X.id);
      const { error } = await sb.rpc('scada_resolver_remoto', { p_id: X.id, p_restablecido: deLocalGT(X.hora), p_obs: X.obs, p_fotos: rutas });
      if (error) throw error;
      for (const fid of X.fotos) await fotos.del(fid);
      S.rr = null; await descargar(); toast('Correctivo resuelto en remoto', 'ok'); return irA('#/correctivos');
    } catch (e) { a.disabled = false; a.textContent = 'Cerrar como resuelto remoto'; return toast(e.message || String(e), 'error'); }
  }
  if (act === 'sc-xlsx' || act === 'sc-pdf') {
    const t = a.textContent; a.disabled = true; a.textContent = 'Generando…';
    try { act === 'sc-xlsx' ? await informeScadaExcel() : await informeScadaPDF(a); } catch (e) { toast(e.message || String(e), 'error'); }
    a.disabled = false; a.textContent = t;
  }
});
S.rr = null;
function leerRR() { const X = S.rr; if (!X) return; const v = id => document.getElementById(id); if (v('rr-hora')) X.hora = v('rr-hora').value; if (v('rr-obs')) X.obs = v('rr-obs').value; }
document.addEventListener('change', async ev => {
  const el = ev.target;
  if (el.dataset?.act !== 'sc-foto' && el.dataset?.act !== 'rr-foto') return;
  const lista = el.dataset.act === 'sc-foto' ? (leerScN(), S.scN.fotos) : (leerRR(), S.rr.fotos);
  for (const file of el.files) { const blob = await comprimir(file); const fid = uuid(); await fotos.put({ id: fid, blob, tipo: 'foto', tipoArchivo: 'jpg', tomada_en: new Date().toISOString() }); lista.push(fid); }
  render();
});
function htmlScadaDetalle(c) {
  if (c.origen !== 'scada') return '';
  const q = equiposCorr(c);
  return `<div class="card"><div class="row1"><span class="tag">SCADA</span><b>${esc(c.tipo_falla || '')}</b>${c.resuelto_remoto ? '<span class="tag ok">Resuelto remoto</span>' : ''}</div>
    <div class="meta">Equipos (${q.length}): ${q.map(x => esc(x.codigo)).join(', ')}</div>
    ${c.alarma ? `<div class="meta">Alarma: <b>${esc(c.alarma)}</b></div>` : ''}
    <div class="meta">Inicio: ${fechaHora(c.falla_inicio)} · ${c.restablecido_en ? `Restablecido: ${fechaHora(c.restablecido_en)}` : 'Sin restablecer'} · Duración: <b>${duracion(c.falla_inicio, c.restablecido_en)}</b></div></div>`;
}
async function htmlResolverRemoto(c) {
  if (c.origen !== 'scada' || !corrAbierto(c) || !(soyScada() || gestionaArea(c.area_id))) return '';
  if (!S.rr || S.rr.id !== c.id) S.rr = { id: c.id, hora: aLocalGT(Date.now()), obs: '', fotos: [] };
  const X = S.rr;
  const ths = (await Promise.all(X.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="rr-quitar" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  return `<details class="bloque" ${(soyScada() && !gestionaArea(c.area_id)) || X.fotos.length || X.obs ? 'open' : ''}><summary>🖥 Resuelto remoto (desde el SCADA)</summary>
    <label class="lbl">Hora de restablecimiento<input type="datetime-local" class="sel" id="rr-hora" value="${X.hora}"></label>
    <label class="lbl">¿Cómo se resolvió?<textarea id="rr-obs" rows="2" placeholder="Ej.: se reinició el switch, se rearmó el inversor desde el SCADA">${esc(X.obs)}</textarea></label>
    <div class="fotos">${ths}
      <label class="add">📷<span>Cámara</span><input type="file" accept="image/*" capture="environment" data-act="rr-foto" hidden></label>
      <label class="add">🖼<span>Galería</span><input type="file" accept="image/*" multiple data-act="rr-foto" hidden></label></div>
    <button class="btn primary" data-act="rr-guardar">Cerrar como resuelto remoto</button></details>`;
}

// ------------------------------------------------------------------ SEGURIDAD SSO (0.12)
const TIPOS_SSO = ['Acto inseguro', 'Condición insegura', 'Falta de EPP', 'Buena práctica', 'Otro'];
const GRAV = ['Baja', 'Media', 'Alta'];
const soySSO = () => !!(S.yo?.es_sso || S.yo?.es_admin);
S.ssoFiltro = { estado: 'Abierta', grav: '' };
async function vistaSSO() {
  if (esMonitoreo()) return irA('#/tablero');
  if (!online()) return necesitaRed('Seguridad SSO');
  marco('Seguridad SSO', '<div class="cargando">Cargando observaciones…</div>', { atras: '#/mas' });
  const { data, error } = await sb.from('observaciones_sso').select('*, fotos_sso(id,ruta,etapa)').order('creado_en', { ascending: false }).limit(500);
  if (error) return marco('Seguridad SSO', `<p class="err">${esc(error.message)}</p>`, { atras: '#/mas' });
  S._sso = data;
  const F = S.ssoFiltro;
  const lista = data.filter(o => (!F.estado || o.estado === F.estado) && (!F.grav || o.gravedad === F.grav) && enArea(o.area_id));
  const urls = await urlsFirmadas(lista.flatMap(o => (o.fotos_sso || []).filter(f => f.etapa === 'antes').slice(0, 1).map(f => f.ruta)));
  const cuenta = e => data.filter(o => o.estado === e && enArea(o.area_id)).length;
  marco('Seguridad SSO', `
    ${soySSO() ? '<a class="btn primary" href="#/sso-nueva">➕ Nueva observación</a>' : ''}
    ${chipsArea()}
    <div class="seg filtro">${[['Abierta', 'Abiertas'], ['Cerrada', 'Cerradas'], ['', 'Todas']].map(([v, l]) => `<button type="button" data-act="sso-f" data-k="estado" data-val="${v}" class="${F.estado === v ? 'on' : ''}">${l}${v ? ` (${cuenta(v)})` : ''}</button>`).join('')}</div>
    <div class="chips">${[['', 'Toda gravedad'], ...GRAV.map(g => [g, g])].map(([v, l]) => `<button type="button" data-act="sso-f" data-k="grav" data-val="${v}" class="${F.grav === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${lista.map(o => { const f = (o.fotos_sso || []).find(x => x.etapa === 'antes');
      return `<a class="card sso g-${o.gravedad}" href="#/sso/${o.id}">
        ${f && urls[f.ruta] ? `<img class="mini1" src="${urls[f.ruta]}" alt="">` : ''}
        <div class="row1"><b>${esc(o.numero)}</b><span class="tag ${o.gravedad === 'Alta' ? 'late' : ''}">${esc(o.gravedad)}</span><span class="dep">${esc(S.areas.get(o.area_id)?.nombre || o.area_id)}</span>
          ${o.estado === 'Cerrada' ? '<span class="tag ok">Cerrada</span>' : ''}${o.reaperturas ? '<span class="tag">Reabierta</span>' : ''}</div>
        <div class="act">${esc(o.tipo)}${o.lugar ? ' · ' + esc(o.lugar) : ''}</div>
        <div class="meta">${esc(o.descripcion.slice(0, 120))}</div>
        <div class="meta">${fechaHora(o.creado_en)} · ${esc(nombre(o.creado_por))}${o.responsable_id ? ' → ' + esc(nombre(o.responsable_id)) : ''}</div></a>`; }).join('') || '<p class="vacio">No hay observaciones con estos filtros.</p>'}`, { atras: '#/mas' });
}

S.ssoNueva = null;
async function vistaSSONueva() {
  if (!soySSO()) return irA('#/sso');
  S.ssoNueva ||= { id: uuid(), tipo: '', grav: '', area: '', resp: '', lugar: '', desc: '', fotos: [] };
  const N = S.ssoNueva;
  const ths = (await Promise.all(N.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="sso-quitar" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  const gente = [...S.personas.values()].filter(p => !N.area || p.area_id === N.area).sort((a, b) => a.nombre.localeCompare(b.nombre));
  marco('Nueva observación SSO', `
    <h2>Tipo</h2><div class="chips wrap">${TIPOS_SSO.map(t => `<button type="button" data-act="sso-n" data-k="tipo" data-val="${t}" class="${N.tipo === t ? 'on' : ''}">${t}</button>`).join('')}</div>
    <h2>Gravedad</h2><div class="seg">${GRAV.map(g => `<button type="button" data-act="sso-n" data-k="grav" data-val="${g}" class="${N.grav === g ? 'on' : ''} g-${g}">${g}</button>`).join('')}</div>
    <label class="lbl">Área responsable<select class="sel" id="sso-area"><option value="">— Elegir —</option>${[...S.areas.values()].map(a => `<option value="${a.id}" ${N.area === a.id ? 'selected' : ''}>${esc(a.nombre)}</option>`).join('')}</select></label>
    <label class="lbl">Responsable (opcional)<select class="sel" id="sso-resp"><option value="">— Supervisor del área —</option>${gente.map(p => `<option value="${p.id}" ${N.resp === p.id ? 'selected' : ''}>${esc(p.nombre)} ${esc(p.apellido)} · ${esc(p.puesto)}</option>`).join('')}</select></label>
    <label class="lbl">Lugar o equipo<input class="sel" id="sso-lugar" value="${esc(N.lugar)}" placeholder="Ej.: CT01 celda MT, tracker TR2-015, bodega"></label>
    <label class="lbl">Descripción<textarea id="sso-desc" rows="3" placeholder="Qué se observó">${esc(N.desc)}</textarea></label>
    <h2>Fotos <small>(mínimo 1)</small></h2>
    <div class="fotos">${ths}
      <label class="add">📷<span>Cámara</span><input type="file" accept="image/*" capture="environment" data-act="sso-foto" hidden></label>
      <label class="add">🖼<span>Galería</span><input type="file" accept="image/*" multiple data-act="sso-foto" hidden></label></div>
    <button class="btn primary big" data-act="sso-guardar">Registrar observación</button>
    <p class="meta">Se avisa al supervisor del área; si la gravedad es alta, también a la jefatura. Estas observaciones no salen en el informe de garantías.</p>`, { atras: '#/sso' });
}
function leerSSONueva() {
  const N = S.ssoNueva; if (!N) return;
  const v = id => document.getElementById(id)?.value ?? '';
  N.area = v('sso-area'); N.resp = v('sso-resp'); N.lugar = v('sso-lugar'); N.desc = v('sso-desc');
}
async function subirFotosSSO(obsId, ids) {
  const rutas = [];
  for (const fid of ids) {
    const f = await fotos.get(fid), ruta = `sso/${obsId}/${fid}.jpg`;
    const { error } = await sb.storage.from(BUCKET).upload(ruta, f.blob, { contentType: 'image/jpeg' });
    if (error && !/exists|Duplicate/i.test(error.message)) throw error;
    rutas.push(ruta);
  }
  return rutas;
}

S.ssoCierre = null;
async function vistaSSODetalle(id) {
  if (esMonitoreo()) return irA('#/tablero');
  if (!online()) return necesitaRed('Observación SSO');
  const { data: o, error } = await sb.from('observaciones_sso').select('*, fotos_sso(id,ruta,etapa,subida_por,creado_en)').eq('id', id).maybeSingle();
  if (error || !o) return marco('Observación SSO', `<p class="err">${esc(error?.message || 'No encontrada o sin permiso para verla')}</p>`, { atras: '#/sso' });
  const urls = await urlsFirmadas((o.fotos_sso || []).map(f => f.ruta));
  const gal = etapa => (o.fotos_sso || []).filter(f => f.etapa === etapa).map(f => urls[f.ruta] ? `<a href="${urls[f.ruta]}" target="_blank" rel="noopener"><img src="${urls[f.ruta]}" alt=""></a>` : '').join('');
  const puedeCerrar = o.estado === 'Abierta' && (soySSO() || o.responsable_id === S.yo.id || (esGestor() && o.area_id === S.yo.area_id) || esJefatura() && o.area_id === S.yo.area_id);
  if (!S.ssoCierre || S.ssoCierre.id !== id) S.ssoCierre = { id, obs: '', fotos: [] };
  const C = S.ssoCierre;
  const ths = (await Promise.all(C.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="sso-cquitar" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  marco(o.numero, `
    <div class="row1"><span class="tag ${o.gravedad === 'Alta' ? 'late' : ''}">Gravedad ${esc(o.gravedad)}</span><span class="tag ${o.estado === 'Cerrada' ? 'ok' : ''}">${esc(o.estado)}</span>
      <span class="dep">${esc(S.areas.get(o.area_id)?.nombre || o.area_id)}</span>${o.reaperturas ? `<span class="tag">Reabierta ${o.reaperturas}×</span>` : ''}</div>
    <p class="act">${esc(o.tipo)}${o.lugar ? ' · ' + esc(o.lugar) : ''}</p>
    <p>${esc(o.descripcion)}</p>
    <p class="meta">Registrada ${fechaHora(o.creado_en)} por ${esc(nombre(o.creado_por))}${o.responsable_id ? ` · Responsable: ${esc(nombre(o.responsable_id))}` : ''}</p>
    <h2>Fotos de la observación</h2><div class="galeria">${gal('antes') || '<p class="meta">Sin fotos</p>'}</div>
    ${o.cierre_observaciones ? `<h2>${o.estado === 'Cerrada' ? 'Corrección' : 'Historial'}</h2><p>${esc(o.cierre_observaciones)}</p>` : ''}
    ${o.estado === 'Cerrada' ? `<p class="meta">Cerrada ${fechaHora(o.cerrado_en)} por ${esc(nombre(o.cerrado_por))}</p>` : ''}
    ${gal('despues') ? `<h2>Fotos de la corrección</h2><div class="galeria">${gal('despues')}</div>` : ''}
    ${puedeCerrar ? `<h2>Cerrar observación</h2>
      <label class="lbl">¿Qué se corrigió?<textarea id="sso-cobs" rows="3" placeholder="Acción tomada">${esc(C.obs)}</textarea></label>
      <div class="fotos">${ths}
        <label class="add">📷<span>Cámara</span><input type="file" accept="image/*" capture="environment" data-act="sso-cfoto" hidden></label>
        <label class="add">🖼<span>Galería</span><input type="file" accept="image/*" multiple data-act="sso-cfoto" hidden></label></div>
      <button class="btn primary big" data-act="sso-cerrar" data-id="${o.id}">Cerrar con evidencia</button>` : ''}
    ${o.estado === 'Cerrada' && soySSO() ? `<details class="bloque"><summary>↩ Reabrir (la corrección no quedó bien)</summary>
      <label class="lbl">Motivo<textarea id="sso-motivo" rows="2"></textarea></label>
      <button class="btn danger" data-act="sso-reabrir" data-id="${o.id}">Reabrir</button></details>` : ''}`, { atras: '#/sso' });
}

// Informe SSO (Excel / PDF) del periodo del Tablero
async function datosInformeSSO() {
  const R = { ...rangoPeriodo() };
  if (R.desde === R.hasta) { const d = new Date(R.desde + 'T12:00:00Z'), w = (d.getUTCDay() + 6) % 7; R.desde = iso(new Date(d - w * 864e5)); R.hasta = iso(new Date(d - w * 864e5 + 6 * 864e5)); }
  const { data, error } = await sb.from('observaciones_sso').select('*, fotos_sso(ruta,etapa)')
    .gte('creado_en', `${R.desde}T06:00:00Z`).lt('creado_en', `${new Date(Date.parse(R.hasta) + 864e5).toISOString().slice(0, 10)}T06:00:00Z`)
    .order('creado_en');
  if (error) throw error;
  return { R, L: data.filter(o => enArea(o.area_id)) };
}
async function informeSSOExcel() {
  const { R, L } = await datosInformeSSO();
  await cargarScript('./vendor/exceljs.min.js');
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Observaciones SSO', { views: [{ state: 'frozen', ySplit: 3 }] });
  ws.columns = [14, 16, 18, 10, 16, 22, 50, 22, 11, 18, 40, 18].map(w => ({ width: w }));
  ws.getCell('A1').value = `Observaciones de Seguridad y Salud Ocupacional – PFV Horus III · ${R.titulo}${S.filtroArea ? ' · ' + (S.areas.get(S.filtroArea)?.nombre || '') : ''}`;
  ws.getCell('A1').font = { bold: true, size: 13, color: { argb: 'FF1F3A5F' } };
  ws.getCell('A2').value = `Uso interno · ${L.length} observaciones · abiertas ${L.filter(o => o.estado === 'Abierta').length} · cerradas ${L.filter(o => o.estado === 'Cerrada').length}`;
  const h = ws.getRow(3); h.values = ['Número', 'Fecha', 'Tipo', 'Gravedad', 'Área', 'Lugar / equipo', 'Descripción', 'Registró', 'Estado', 'Cerrada', 'Corrección', 'Cerró'];
  h.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } }; c.alignment = { wrapText: true }; });
  for (const o of L) {
    const r = ws.addRow([o.numero, fechaXL(o.creado_en), o.tipo, o.gravedad, S.areas.get(o.area_id)?.nombre || o.area_id, o.lugar || '', o.descripcion, nombre(o.creado_por),
      o.estado, o.cerrado_en ? fechaXL(o.cerrado_en) : '', o.cierre_observaciones || '', o.cerrado_por ? nombre(o.cerrado_por) : '']);
    r.alignment = { wrapText: true, vertical: 'top' }; r.getCell(2).numFmt = 'dd/mm/yyyy hh:mm'; r.getCell(10).numFmt = 'dd/mm/yyyy hh:mm';
    if (o.gravedad === 'Alta') r.getCell(4).font = { bold: true, color: { argb: 'FFC00000' } };
  }
  ws.autoFilter = `A3:L${3 + L.length}`;
  descargarBlob(new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Observaciones SSO ${R.desde} a ${R.hasta}.xlsx`);
  registrarDescarga('informe_sso_excel', `${R.desde}..${R.hasta}`);
}
async function informeSSOPDF(btn) {
  const { R, L } = await datosInformeSSO();
  await cargarScript('./vendor/jspdf.umd.min.js'); await cargarScript('./vendor/jspdf.plugin.autotable.min.js');
  const { jsPDF } = window.jspdf; const doc = new jsPDF({ unit: 'mm', format: 'letter' });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
  const enc = () => { doc.setFillColor(217, 217, 217); doc.rect(0, 0, W, 12, 'F'); doc.setFontSize(9); doc.setTextColor(51, 63, 80);
    doc.text(`Observaciones SSO · PFV Horus III · ${R.titulo}`, 10, 7.8); doc.text('Uso interno', W - 10, 7.8, { align: 'right' }); };
  enc();
  doc.setFontSize(14); doc.setTextColor(31, 58, 95); doc.setFont('helvetica', 'bold'); doc.text('Informe de Seguridad y Salud Ocupacional', 10, 22);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  doc.text(`Periodo: ${R.titulo}${S.filtroArea ? ' · Área: ' + (S.areas.get(S.filtroArea)?.nombre || '') : ''}   ·   ${L.length} observaciones   ·   Abiertas ${L.filter(o => o.estado === 'Abierta').length}   ·   Cerradas ${L.filter(o => o.estado === 'Cerrada').length}`, 10, 29);
  doc.autoTable({ startY: 33, margin: { top: 16, left: 8, right: 8 }, theme: 'grid', head: [['Número', 'Fecha', 'Tipo', 'Grav.', 'Área', 'Lugar', 'Estado']],
    body: L.map(o => [o.numero, fechaHora(o.creado_en), o.tipo, o.gravedad, S.areas.get(o.area_id)?.nombre || '', o.lugar || '', o.estado]),
    styles: { fontSize: 7.5, cellPadding: 1.3 }, headStyles: { fillColor: [31, 58, 95] }, didDrawPage: enc });
  const rutas = L.flatMap(o => (o.fotos_sso || []).map(f => f.ruta));
  const urls = await urlsFirmadas(rutas);
  let i = 0;
  for (const o of L) {
    i++; if (btn) btn.textContent = `Armando PDF… ${i}/${L.length}`;
    doc.addPage(); enc();
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(31, 58, 95);
    doc.text(`${o.numero} · ${o.tipo} · Gravedad ${o.gravedad}`, 10, 22);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(40);
    const lin = doc.splitTextToSize(`Área: ${S.areas.get(o.area_id)?.nombre || ''}   Lugar: ${o.lugar || '—'}   Registró: ${nombre(o.creado_por)} (${fechaHora(o.creado_en)})\n${o.descripcion}\n\nEstado: ${o.estado}${o.cerrado_en ? ' · cerrada ' + fechaHora(o.cerrado_en) + ' por ' + nombre(o.cerrado_por) : ''}${o.cierre_observaciones ? '\nCorrección: ' + o.cierre_observaciones : ''}`, W - 20);
    doc.text(lin, 10, 29);
    let y = 32 + lin.length * 4.5;
    for (const etapa of ['antes', 'despues']) {
      const fs = (o.fotos_sso || []).filter(f => f.etapa === etapa).slice(0, 3); if (!fs.length) continue;
      doc.setFont('helvetica', 'bold'); doc.text(etapa === 'antes' ? 'Observación' : 'Corrección', 10, y + 4); doc.setFont('helvetica', 'normal');
      let x = 10; const w = (W - 30) / 3, hh = w * 0.75;
      for (const f of fs) { try { const d = await imagenDataURL(urls[f.ruta]); doc.addImage(d, 'JPEG', x, y + 6, w, hh); } catch { /* foto no disponible */ } x += w + 5; }
      y += hh + 12; if (y > H - 60) break;
    }
  }
  descargarBlob(doc.output('blob'), `Informe SSO ${R.desde} a ${R.hasta}.pdf`);
  registrarDescarga('informe_sso_pdf', `${R.desde}..${R.hasta}`);
}

document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="sso-"]'); if (!a || a.tagName === 'INPUT') return;
  const act = a.dataset.act;
  if (act === 'sso-f') { S.ssoFiltro[a.dataset.k] = a.dataset.val; return render(); }
  if (act === 'sso-n') { leerSSONueva(); S.ssoNueva[a.dataset.k] = a.dataset.val; return render(); }
  if (act === 'sso-quitar') { leerSSONueva(); S.ssoNueva.fotos = S.ssoNueva.fotos.filter(f => f !== a.dataset.id); await fotos.del(a.dataset.id); return render(); }
  if (act === 'sso-cquitar') { S.ssoCierre.obs = document.getElementById('sso-cobs')?.value || ''; S.ssoCierre.fotos = S.ssoCierre.fotos.filter(f => f !== a.dataset.id); await fotos.del(a.dataset.id); return render(); }
  if (!online()) return toast('Necesita conexión', 'error');
  if (act === 'sso-guardar') {
    leerSSONueva(); const N = S.ssoNueva;
    if (!N.tipo || !N.grav) return toast('Elija tipo y gravedad', 'error');
    if (!N.area) return toast('Elija el área responsable', 'error');
    if (!N.desc.trim()) return toast('Describa la observación', 'error');
    if (!N.fotos.length) return toast('Agregue al menos 1 foto', 'error');
    a.disabled = true; a.textContent = 'Guardando…';
    try {
      const rutas = await subirFotosSSO(N.id, N.fotos);
      const { error } = await sb.rpc('sso_crear', { p_id: N.id, p_tipo: N.tipo, p_gravedad: N.grav, p_area: N.area, p_responsable: N.resp || null,
        p_lugar: N.lugar, p_equipo: null, p_descripcion: N.desc, p_fotos: rutas });
      if (error) throw error;
      for (const fid of N.fotos) await fotos.del(fid);
      const id = N.id; S.ssoNueva = null; toast('Observación registrada y notificada', 'ok'); return irA(`#/sso/${id}`);
    } catch (e) { a.disabled = false; a.textContent = 'Registrar observación'; return toast(e.message || String(e), 'error'); }
  }
  if (act === 'sso-cerrar') {
    const C = S.ssoCierre; C.obs = document.getElementById('sso-cobs').value;
    if (!C.obs.trim()) return toast('Describa la corrección', 'error');
    if (!C.fotos.length) return toast('Agregue al menos 1 foto de la corrección', 'error');
    a.disabled = true; a.textContent = 'Cerrando…';
    try {
      const rutas = await subirFotosSSO(a.dataset.id, C.fotos);
      const { error } = await sb.rpc('sso_cerrar', { p_id: a.dataset.id, p_observaciones: C.obs, p_fotos: rutas });
      if (error) throw error;
      for (const fid of C.fotos) await fotos.del(fid);
      S.ssoCierre = null; toast('Observación cerrada', 'ok'); return render();
    } catch (e) { a.disabled = false; a.textContent = 'Cerrar con evidencia'; return toast(e.message || String(e), 'error'); }
  }
  if (act === 'sso-reabrir') {
    const m = document.getElementById('sso-motivo').value.trim(); if (!m) return toast('Indique el motivo', 'error');
    const { error } = await sb.rpc('sso_reabrir', { p_id: a.dataset.id, p_motivo: m });
    if (error) return toast(error.message, 'error');
    toast('Observación reabierta', 'ok'); return render();
  }
  if (act === 'sso-xlsx' || act === 'sso-pdf') {
    const t = a.textContent; a.disabled = true; a.textContent = 'Generando…';
    try { act === 'sso-xlsx' ? await informeSSOExcel() : await informeSSOPDF(a); } catch (e) { toast(e.message || String(e), 'error'); }
    a.disabled = false; a.textContent = t;
  }
});
document.addEventListener('change', async ev => {
  const el = ev.target;
  if (el.id === 'sso-area') { leerSSONueva(); S.ssoNueva.resp = ''; return render(); }
  if (el.dataset?.act === 'sso-foto' || el.dataset?.act === 'sso-cfoto') {
    const lista = el.dataset.act === 'sso-foto' ? (leerSSONueva(), S.ssoNueva.fotos) : (S.ssoCierre.obs = document.getElementById('sso-cobs')?.value || '', S.ssoCierre.fotos);
    for (const file of el.files) { const blob = await comprimir(file); const fid = uuid(); await fotos.put({ id: fid, blob, tomada_en: new Date().toISOString() }); lista.push(fid); }
    render();
  }
});
const registrarDescarga = (tipo, detalle) => sb.rpc('registrar_descarga', { p_tipo: tipo, p_detalle: detalle }).then(() => {}, () => {});

// ------------------------------------------------------------------ EVIDENCIA ADICIONAL Y REACTIVAR
document.addEventListener('change', async ev => {
  const el = ev.target; if (el.dataset?.act !== 'ex-foto') return;
  for (const file of el.files) { const blob = await comprimir(file); const fid = uuid(); await fotos.put({ id: fid, blob, tomada_en: new Date().toISOString() }); S.extra.fotos.push(fid); }
  render();
});
document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="ex-"]'); if (!a || a.tagName === 'INPUT') return;
  const act = a.dataset.act;
  if (act === 'ex-quitar') { S.extra.fotos = S.extra.fotos.filter(f => f !== a.dataset.id); await fotos.del(a.dataset.id); return render(); }
  if (act === 'ex-modo') { S.extra.modo = a.dataset.val; return render(); }
  if (!online()) return toast('Necesita conexión', 'error');
  if (act === 'ex-guardar') {
    a.disabled = true; a.textContent = 'Subiendo…';
    try {
      const rutas = [];
      for (const fid of S.extra.fotos) {
        const f = await fotos.get(fid), ruta = `extra/${a.dataset.id}/${fid}.jpg`;
        const { error } = await sb.storage.from(BUCKET).upload(ruta, f.blob, { contentType: 'image/jpeg' });
        if (error && !/exists|Duplicate/i.test(error.message)) throw error;
        rutas.push(ruta);
      }
      const { data, error } = await sb.rpc('agregar_evidencia', { p_ejecucion: a.dataset.id, p_rutas: rutas });
      if (error) throw error;
      for (const fid of S.extra.fotos) await fotos.del(fid);
      S.extra.fotos = []; toast(`${data} foto${data === 1 ? '' : 's'} agregada${data === 1 ? '' : 's'}`, 'ok'); return render();
    } catch (e) { a.disabled = false; a.textContent = 'Guardar fotos'; return toast(e.message || String(e), 'error'); }
  }
  if (act === 'ex-reactivar') {
    const motivo = document.getElementById('ex-motivo').value.trim();
    if (!motivo) return toast('Escriba el motivo', 'error');
    if (!confirm(S.extra.modo === 'corregir' ? '¿Devolver este registro al técnico para corregir?' : '¿Reactivar la tarea para que el técnico la vuelva a ejecutar completa?')) return;
    const { error } = await sb.rpc('reactivar', { p_ejecucion: a.dataset.id, p_modo: S.extra.modo, p_motivo: motivo });
    if (error) return toast(error.message, 'error');
    S._progSem = null; toast('Tarea reactivada; el técnico ya fue notificado', 'ok'); return render();
  }
});

// ------------------------------------------------------------------ FILTRO POR ÁREA (jefaturas)
S.filtroArea = '';
const enArea = area => !S.filtroArea || area === S.filtroArea || (S.filtroArea === '_sin' && !area);
function chipsArea() {
  if (!veTodasAreas() || !S.areas.size) return '';
  const orden = ['MANTO', 'LAB', 'OPER', 'CAMPO', 'SSO', 'DOC'];
  const as = [...S.areas.values()].sort((a, b) => orden.indexOf(a.id) - orden.indexOf(b.id));
  return `<div class="chips area"><button type="button" data-act="filtro-area" data-val="" class="${!S.filtroArea ? 'on' : ''}">Todas las áreas</button>${as.map(a => `<button type="button" data-act="filtro-area" data-val="${a.id}" class="${S.filtroArea === a.id ? 'on' : ''}">${esc(a.nombre)}</button>`).join('')}</div>`;
}
document.addEventListener('click', ev => { const a = ev.target.closest('[data-act="filtro-area"]'); if (a) { S.filtroArea = a.dataset.val; render(); } });

// ------------------------------------------------------------------ SEMANAS, REGISTRO TARDÍO Y EJECUTADAS (0.9)
S.planSem = null;           // semana que se ve en Planificar (null = la actual)
S._progSem = null;          // { key, filas } de una semana que no es la actual
const semActual = () => S.semana;
const mismaSemana = (a, b) => a.anio === b.anio && a.semana === b.semana;
const semVista = () => S.planSem || semActual();
const esPasada = W => W.lunes < semActual().lunes;
const etiquetaSem = W => `S${W.semana} · ${rangoSemana(W.lunes)} · S${String(semanaContrato(W.lunes)).padStart(2, '0')} contrato`;
function moverSemana(paso) {
  const W = semVista(), l = new Date(W.lunes.getTime() + paso * 7 * 864e5);
  const n = semanaISO(l);
  S.planSem = mismaSemana(n, semActual()) ? null : n;
  S._progSem = null;
}
async function cargarSemana(W) {
  const key = `${W.anio}-${W.semana}`;
  if (S._progSem?.key === key) return S._progSem.filas;
  const { data, error } = await sb.from('programacion').select('*').eq('anio', W.anio).eq('semana_iso', W.semana).limit(5000);
  if (error) throw error;
  S._progSem = { key, filas: data };
  return data;
}
const progPlan = () => S.planSem ? (S._progSem?.filas || []) : S.prog;
const visibleEnPlan = p => { const t = tarea(p); return t.id && (!t.cubierta_por || p.origen) && gestionaArea(t.area_id) && enArea(t.area_id); };
function barraSemanas(W) {
  const tipo = mismaSemana(W, semActual()) ? 'Semana actual' : esPasada(W) ? 'Semana pasada' : 'Semana próxima';
  const lim = semanaContrato(W.lunes) <= 1;
  return `<div class="semanabar"><button class="ic" data-act="sem-mover" data-val="-1" ${lim ? 'disabled' : ''}>‹</button>
    <div><b>${esc(etiquetaSem(W))}</b><small class="${tipo === 'Semana actual' ? 'act' : tipo === 'Semana pasada' ? 'pas' : 'fut'}">${tipo}</small></div>
    <button class="ic" data-act="sem-mover" data-val="1">›</button></div>
    ${S.planSem ? '<a href="#/planificar" data-act="sem-hoy" class="hoy">Volver a la semana actual</a>' : ''}${chipsArea()}`;
}

async function vistaPlanificarSemana() {
  const W = semVista();
  const cab = barraSemanas(W);
  if (!S.planSem) return vistaPlanificar(cab);
  if (!online()) return marco('Planificar', cab + '<p class="vacio">Para ver otras semanas se necesita conexión.</p>');
  marco('Planificar', cab + '<div class="cargando">Cargando semana…</div>');
  let filas;
  try { filas = await cargarSemana(W); } catch (e) { return marco('Planificar', cab + `<p class="err">${esc(e.message)}</p>`); }
  if (location.hash !== '#/planificar') return;
  if (esPasada(W)) return vistaSemanaPasada(W, cab, filas.filter(visibleEnPlan));
  if (!filas.length) return vistaSemanaFutura(W, cab);
  return vistaPlanificar(cab);
}

// ---- semana próxima sin preparar: vista previa desde el Cronograma
function vistaSemanaFutura(W, cab) {
  const tareas = [...S.tareas.values()].filter(t => !t.cubierta_por && (t.semanas || []).includes(W.semana) && W.anio === 2026 && gestionaArea(t.area_id) && enArea(t.area_id));
  const porTipo = tipo => [...S.equipos.values()].filter(e => e.tipo === tipo).length;
  const deps = new Map();
  for (const t of tareas) { const d = depto(t); if (!deps.has(d)) deps.set(d, []); deps.get(d).push(t); }
  const dentro = (W.lunes - semActual().lunes) / (7 * 864e5) <= 4;
  marco('Planificar', cab + `
    <p class="aviso">Vista previa según el Cronograma: <b>${tareas.length} tareas</b>. ${dentro ? 'Prepare la semana para poder asignarlas por adelantado.' : 'Se puede preparar hasta 4 semanas antes.'}</p>
    ${dentro ? `<button class="btn primary big" data-act="sem-preparar">Preparar semana</button>` : ''}
    ${W.anio !== 2026 ? '<p class="meta">El Cronograma cargado es el de 2026.</p>' : ''}
    ${[...deps].map(([d, ts]) => `<h2>${esc(d)} (${ts.length})</h2>${ts.sort((a, b) => a.codigo.localeCompare(b.codigo, 'es', { numeric: true })).map(t => `
      <div class="card"><div class="row1"><b>${esc(t.codigo)}</b>${t.checklist_id ? '<span class="tag">Checklist</span>' : ''}${t.tipo_equipo ? `<span class="cnt">${porTipo(t.tipo_equipo)} equipos</span>` : ''}</div>
      ${rutaLinea(t)}<div class="act">${esc(t.actividad)}</div><div class="meta">${esc(t.frecuencia)}${t.veces_semana > 1 ? ` · ${t.veces_semana} veces` : ''}</div></div>`).join('')}`).join('') || '<p class="vacio">El Cronograma no tiene tareas para esta semana.</p>'}`);
}

// ---- semana pasada: ejecutadas, pendientes y registro tardío
function gruposDe(filas) {
  const g = new Map();
  for (const p of filas) {
    const k = `${p.tarea_id}|${p.anio}|${p.semana_iso}`;
    if (!g.has(k)) g.set(k, { key: k, tarea: tarea(p), filas: [] });
    g.get(k).filas.push(p);
  }
  return [...g.values()].map(x => ({ ...x, hechas: x.filas.filter(f => f.estado === 'Ejecutada').length }))
    .sort((a, b) => a.tarea.codigo.localeCompare(b.tarea.codigo, 'es', { numeric: true }));
}
function vistaSemanaPasada(W, cab, filas) {
  const gs = gruposDe(filas.filter(p => !S.filtroMatriz || (tarea(p).ruta || [])[0] === S.filtroMatriz));
  const pend = gs.filter(g => g.hechas < g.filas.length), ok = gs.filter(g => g.hechas === g.filas.length);
  const tot = filas.length, hech = filas.filter(f => f.estado === 'Ejecutada').length;
  const tarj = g => `<a class="card ${g.hechas === g.filas.length ? 'done' : ''}" href="#/pasada/${encodeURIComponent(g.key)}">
      <div class="row1"><b>${esc(g.tarea.codigo)}</b>${etiquetaDepto(g.tarea)}<span class="cnt">${g.hechas}/${g.filas.length}</span>
      ${g.filas.some(f => f.origen === 'historial') ? '<span class="tag">Historial</span>' : ''}</div>
      ${rutaLinea(g.tarea)}<div class="act">${esc(g.tarea.actividad)}</div><div class="meta">${esc(g.tarea.frecuencia)}</div></a>`;
  const opciones = [...S.tareas.values()].filter(t => !t.codigo.startsWith('CHK') && gestionaArea(t.area_id))
    .sort((a, b) => a.codigo.localeCompare(b.codigo, 'es', { numeric: true }))
    .map(t => `<option value="${t.id}">${esc(t.codigo)} · ${esc(t.actividad.slice(0, 60))}</option>`).join('');
  marco('Planificar', cab + `
    <div class="tiles"><div class="tile"><b>${tot}</b><span>Programadas</span></div><div class="tile"><b>${hech}</b><span>Ejecutadas</span></div>
      <div class="tile ${tot - hech ? 'bad' : ''}"><b>${tot - hech}</b><span>Pendientes</span></div></div>
    ${pend.length ? `<h2>Pendientes (${pend.length})</h2><p class="meta">Toque una tarea para registrar su ejecución atrasada.</p>${pend.map(tarj).join('')}` : '<p class="aviso ok">Todo lo de esta semana está registrado ✔</p>'}
    ${ok.length ? `<details class="hechas"><summary>Ejecutadas (${ok.length})</summary>${ok.map(tarj).join('')}</details>` : ''}
    ${semanaContrato(W.lunes) >= 1 ? `<h2>Agregar tarea del Cronograma</h2>
      <p class="meta">Para registrar algo que se hizo esta semana pero no estaba programado.</p>
      <select id="ag-tarea" class="sel"><option value="">— Elegir tarea —</option>${opciones}</select>
      <button class="btn" data-act="sem-agregar">Agregar a esta semana</button>` : ''}`);
}

function vistaPasadaGrupo(key) {
  const g = gruposDe((S._progSem?.filas || []).filter(visibleEnPlan)).find(x => x.key === key);
  if (!g) return irA('#/planificar');
  const filas = g.filas.slice().sort((a, b) => (equipo(a)?.codigo || '').localeCompare(equipo(b)?.codigo || '', 'es', { numeric: true }) || a.repeticion - b.repeticion);
  const W = semVista();
  marco(g.tarea.codigo, `${rutaBloque(g.tarea)}<p class="act">${esc(g.tarea.actividad)}</p>
    <p class="meta">${esc(etiquetaSem(W))} · ${g.hechas} de ${g.filas.length} ejecutadas</p>
    <div class="lista">${filas.map(f => {
      const e = equipo(f), lbl = e ? e.codigo : g.filas.length > 1 ? `Registro ${f.repeticion}${f.fecha_programada ? ' · ' + f.fecha_programada.split('-').reverse().slice(0, 2).join('/') : ''}` : 'Registro';
      return `<div class="item"><b>${esc(lbl)}</b>${f.estado === 'Ejecutada' ? '<span class="tag ok">Ejecutada</span>'
        : `<span class="tag late">${esc(f.estado)}</span><a class="btn mini" href="#/tardio/${f.id}">Registrar</a>`}</div>`;
    }).join('')}</div>`, { atras: '#/planificar' });
}

// ---- formulario de registro tardío
S.tardio = null;
async function vistaTardio(id) {
  if (!online()) return marco('Registro tardío', '<p class="vacio">Necesita conexión.</p>', { atras: '#/planificar' });
  let p = (S._progSem?.filas || []).find(x => x.id === id) || S.prog.find(x => x.id === id);
  if (!p) { const { data } = await sb.from('programacion').select('*').eq('id', id).maybeSingle(); p = data; }
  if (!p) return irA('#/planificar');
  const t = tarea(p), q = equipo(p), lun = lunesISO(p.anio, p.semana_iso);
  const cc = String(semanaContrato(lun)).padStart(2, '0');
  if (!S.tardio || S.tardio.prog !== id) {
    S.tardio = { prog: id, fotos: [], hist: new Set(), disp: null };
    // fotos del historial de ese ítem y semana que aún no están ligadas a un registro
    const base = `historial/S${cc}/${t.codigo}`, rutas = [];
    const ls = async pre => { const { data } = await sb.storage.from(BUCKET).list(pre, { limit: 200 }); for (const o of data || []) { if (o.id) rutas.push(`${pre}/${o.name}`); else await ls(`${pre}/${o.name}`); } };
    try { await ls(base); } catch { /* sin fotos */ }
    let usadas = new Set();
    if (rutas.length) { const { data } = await sb.from('evidencias').select('ruta').in('ruta', rutas); usadas = new Set((data || []).map(x => x.ruta)); }
    const libres = rutas.filter(r => !usadas.has(r));
    S.tardio.disp = libres.length ? await urlsFirmadas(libres) : {};
  }
  const T = S.tardio, hoy = hoyGT().toISOString().slice(0, 10);
  const ini = new Date(Math.max(lun.getTime(), Date.parse(CONTRATO_S01))).toISOString().slice(0, 10);
  const finSem = new Date(Math.min(lun.getTime() + 6 * 864e5, Date.parse(hoy))).toISOString().slice(0, 10);
  const defecto = p.fecha_programada && p.fecha_programada >= ini && p.fecha_programada <= finSem ? p.fecha_programada : ini;
  const gente = [...S.personas.values()].filter(x => S.yo.es_admin || S.yo.rol === 'jefatura' || !t.area_id || x.area_id === t.area_id || x.area_id === S.yo.area_id)
    .sort((a, b) => a.nombre.localeCompare(b.nombre));
  const ths = (await Promise.all(T.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="td-quitar" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  const disp = Object.entries(T.disp || {});
  marco('Registro tardío', `
    ${rutaBloque(t)}
    <p class="act">${esc(t.codigo)}${q ? ' · ' + esc(q.codigo) : ''} — ${esc(t.actividad)}</p>
    <p class="meta">S${p.semana_iso} · ${rangoSemana(lun)} · S${cc} contrato · Departamento: ${etiquetaDepto(t)}</p>
    <p class="aviso">Quedará marcado como <b>registro tardío</b> a su nombre y aprobado.</p>
    <label class="lbl">Fecha en que se realizó<input type="date" id="td-fecha" min="${ini}" max="${finSem}" value="${T.fecha || defecto}"></label>
    <label class="lbl">Hora<input type="time" id="td-hora" value="${T.hora || '10:00'}"></label>
    <label class="lbl">¿Quién la realizó?<select id="td-persona"><option value="">— Elegir —</option>
      ${gente.map(x => `<option value="${x.id}" ${T.persona === x.id ? 'selected' : ''}>${esc(x.nombre)} ${esc(x.apellido)} · ${esc(x.puesto)}</option>`).join('')}
      <option value="otro" ${T.persona === 'otro' ? 'selected' : ''}>Otra persona o cuadrilla (escribir)</option></select></label>
    <input id="td-otro" class="${T.persona === 'otro' ? '' : 'oculto'}" placeholder="Nombre de quien la realizó" value="${esc(T.otro || '')}">
    <h2>Resultado</h2>
    <div class="seg">${['OK', 'No OK', 'N/A'].map(v => `<button type="button" data-act="td-res" data-val="${v}" class="${T.res === v ? 'on' : ''}">${v}</button>`).join('')}</div>
    <label class="lbl">Observaciones<textarea id="td-obs" rows="3" placeholder="Qué se hizo, hallazgos…">${esc(T.obs || '')}</textarea></label>
    <h2>Evidencia <small>(mínimo 1 foto)</small></h2>
    ${disp.length ? `<p class="meta">Fotos del historial de ${esc(t.codigo)} en S${cc} que aún no tienen registro:</p>
      <div class="galeria sel">${disp.map(([r, u]) => `<label class="${T.hist.has(r) ? 'on' : ''}"><input type="checkbox" data-act="td-hist" data-ruta="${esc(r)}" ${T.hist.has(r) ? 'checked' : ''}><img src="${u}" alt=""></label>`).join('')}</div>` : ''}
    <div class="fotos">${ths}<label class="add">🖼<span>Agregar desde galería</span><input type="file" accept="image/*" multiple data-act="td-foto" hidden></label></div>
    <button class="btn primary big" data-act="td-guardar">Guardar registro tardío</button>`, { atras: S._progSem ? `#/pasada/${encodeURIComponent(`${p.tarea_id}|${p.anio}|${p.semana_iso}`)}` : '#/planificar' });
}
function leerTardio() {
  const T = S.tardio; if (!T) return;
  const v = id => document.getElementById(id)?.value;
  T.fecha = v('td-fecha'); T.hora = v('td-hora'); T.persona = v('td-persona'); T.otro = v('td-otro'); T.obs = v('td-obs');
}
async function guardarTardio(btn) {
  leerTardio(); const T = S.tardio;
  if (!T.fecha) return toast('Indique la fecha', 'error');
  if (!T.persona || (T.persona === 'otro' && !T.otro?.trim())) return toast('Indique quién la realizó', 'error');
  if (!T.res) return toast('Elija el resultado', 'error');
  if (!T.fotos.length && !T.hist.size) return toast('Agregue al menos 1 foto', 'error');
  btn.disabled = true; btn.textContent = 'Guardando…';
  try {
    const id = uuid(), rutas = [...T.hist];
    for (const fid of T.fotos) {
      const f = await fotos.get(fid), ruta = `tardio/${id}/${fid}.jpg`;
      const { error } = await sb.storage.from(BUCKET).upload(ruta, f.blob, { contentType: 'image/jpeg' });
      if (error && !/exists|Duplicate/i.test(error.message)) throw error;
      rutas.push(ruta);
    }
    const { error } = await sb.rpc('registrar_tardio', { p_id: id, p_prog: T.prog, p_persona: T.persona === 'otro' ? null : T.persona,
      p_responsable: T.persona === 'otro' ? T.otro.trim() : null, p_fecha: `${T.fecha}T${T.hora || '10:00'}:00-06:00`,
      p_resultado: T.res, p_observaciones: T.obs || null, p_fotos: rutas });
    if (error) throw error;
    for (const fid of T.fotos) await fotos.del(fid);
    const p = (S._progSem?.filas || []).find(x => x.id === T.prog); if (p) p.estado = 'Ejecutada';
    S.tardio = null; toast('Registro tardío guardado', 'ok');
    history.back();
  } catch (e) { toast(e.message || String(e), 'error'); btn.disabled = false; btn.textContent = 'Guardar registro tardío'; }
}

// ---- Ejecutadas
S.fEj = null;
async function vistaEjecutadas() {
  const act = semanaContrato(semActual().lunes);
  S.fEj ||= { desde: Math.max(1, act - 3), hasta: act, area: '', persona: '', res: '', texto: '', matriz: '' };
  const F = S.fEj;
  const opSem = sel => [...Array(act)].map((_, i) => i + 1).map(n => `<option value="${n}" ${n === sel ? 'selected' : ''}>S${String(n).padStart(2, '0')} · ${rangoSemana(new Date(Date.parse(CONTRATO_S01) + (n - 1) * 7 * 864e5))}</option>`).join('');
  const gestor = esGestor();
  const filtros = `<div class="filtros">
    <label>Desde<select data-fej="desde">${opSem(F.desde)}</select></label><label>Hasta<select data-fej="hasta">${opSem(F.hasta)}</select></label>
    ${gestor || veTodasAreas() ? `<label>Departamento<select data-fej="area"><option value="">Todos</option>${[...S.areas.values()].filter(a => esJefatura() || a.id === S.yo.area_id).map(a => `<option value="${a.id}" ${F.area === a.id ? 'selected' : ''}>${esc(a.nombre)}</option>`).join('')}</select></label>` : ''}
    <label>Matriz<select data-fej="matriz"><option value="">Todas</option>${[...S.matrices.keys()].filter(c => !c.includes('.')).map(c => `<option value="${c}" ${F.matriz === c ? 'selected' : ''}>${c} ${esc(nombreMatriz(c))}</option>`).join('')}</select></label>
    <label>Resultado<select data-fej="res"><option value="">Todos</option>${['OK', 'No OK', 'N/A'].map(r => `<option ${F.res === r ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
    ${gestor ? `<label>Persona<select data-fej="persona"><option value="">Todas</option>${[...S.personas.values()].sort((a, b) => a.nombre.localeCompare(b.nombre)).map(p => `<option value="${p.id}" ${F.persona === p.id ? 'selected' : ''}>${esc(p.nombre)} ${esc(p.apellido)}</option>`).join('')}</select></label>` : ''}
    <input type="search" data-fej="texto" placeholder="Buscar código, equipo o texto" value="${esc(F.texto)}"></div>`;
  if (!online()) return marco('Ejecutadas', filtros + '<p class="vacio">Necesita conexión.</p>', { atras: '#/mas' });
  marco('Ejecutadas', filtros + '<div class="cargando">Buscando…</div>', { atras: '#/mas' });
  // se filtra por la semana a la que pertenece la tarea (no por la fecha del registro):
  // así un registro hecho antes o después de su semana aparece en su semana
  let q = sb.from('ejecuciones').select('id,fin,resultado,estado_aprob,historica,registro_tardio,anulada,responsable_texto,persona_id,observaciones,programacion:programacion_id!inner(id,anio,semana_iso,semana_contrato,tarea_id,equipo_id)')
    .gte('programacion.semana_contrato', Math.min(F.desde, F.hasta)).lte('programacion.semana_contrato', Math.max(F.desde, F.hasta))
    .order('fin', { ascending: false }).limit(1000);
  if (F.res) q = q.eq('resultado', F.res);
  if (F.persona) q = q.eq('persona_id', F.persona);
  const { data, error } = await q;
  if (location.hash !== '#/ejecutadas') return;
  if (error) return marco('Ejecutadas', filtros + `<p class="err">${esc(error.message)}</p>`, { atras: '#/mas' });
  const txt = F.texto.trim().toLowerCase();
  const lista = data.filter(e => {
    const t = S.tareas.get(e.programacion?.tarea_id) || {}, q2 = e.programacion?.equipo_id ? S.equipos.get(e.programacion.equipo_id) : null;
    if (F.area && t.area_id !== F.area) return false;
    if (F.matriz && (t.ruta || [])[0] !== F.matriz) return false;
    if (txt && !`${t.codigo} ${t.actividad} ${q2?.codigo || ''} ${e.observaciones || ''} ${e.responsable_texto || ''}`.toLowerCase().includes(txt)) return false;
    return true;
  });
  S._ejLista = lista;
  const quien = e => e.responsable_texto || nombre(e.persona_id);
  marco('Ejecutadas', filtros + `
    <p class="meta">${lista.length} registros${data.length === 1000 ? ' (se muestran los 1000 más recientes; acote el rango)' : ''} · <a href="#" data-act="ej-excel">Descargar Excel</a></p>
    ${lista.map(e => { const t = S.tareas.get(e.programacion?.tarea_id) || {}, q2 = e.programacion?.equipo_id ? S.equipos.get(e.programacion.equipo_id) : null;
      return `<a class="card" href="#/ejecucion/${e.id}" data-volver="#/ejecutadas">
        <div class="row1"><b>${esc(t.codigo || '')}</b>${q2 ? `<span>${esc(q2.codigo)}</span>` : ''}${etiquetaDepto(t)}
          <span class="tag ${e.resultado === 'OK' ? 'ok' : e.resultado === 'No OK' ? 'late' : ''}">${esc(e.resultado)}</span>
          ${e.estado_aprob !== 'Aprobada' ? `<span class="tag">${esc(e.estado_aprob)}</span>` : ''}${e.historica ? '<span class="tag">Historial</span>' : ''}${e.registro_tardio ? '<span class="tag">Tardío</span>' : ''}${e.anulada ? '<span class="tag late">Reemplazada</span>' : ''}</div>
        <div class="act">${esc(t.actividad || '')}</div>
        <div class="meta">${fechaHora(e.fin)} · ${esc(quien(e))} · S${String(semanaContrato(lunesISO(e.programacion.anio, e.programacion.semana_iso))).padStart(2, '0')}</div></a>`; }).join('') || '<p class="vacio">No hay registros con estos filtros.</p>'}`, { atras: '#/mas' });
}
async function ejecutadasExcel() {
  const L = S._ejLista || []; await cargarScript('./vendor/exceljs.min.js');
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Ejecutadas', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [12, 12, 12, 60, 18, 14, 10, 12, 26, 12, 40].map(w => ({ width: w }));
  const h = ws.addRow(['Fecha', 'Semana', 'Ítem', 'Actividad', 'Departamento', 'Equipo', 'Resultado', 'Aprobación', 'Responsable', 'Origen', 'Observaciones']);
  h.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } }; });
  for (const e of L) {
    const t = S.tareas.get(e.programacion?.tarea_id) || {}, q2 = e.programacion?.equipo_id ? S.equipos.get(e.programacion.equipo_id) : null;
    ws.addRow([new Date(e.fin), `S${String(semanaContrato(lunesISO(e.programacion.anio, e.programacion.semana_iso))).padStart(2, '0')}`, t.codigo, t.actividad, depto(t), q2?.codigo || '',
      e.resultado, e.estado_aprob, e.responsable_texto || nombre(e.persona_id), e.historica ? 'Historial' : e.registro_tardio ? 'Registro tardío' : 'App', e.observaciones || '']).getCell(1).numFmt = 'dd/mm/yyyy hh:mm';
  }
  ws.autoFilter = 'A1:K1';
  descargarBlob(new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Ejecutadas S${String(S.fEj.desde).padStart(2, '0')}-S${String(S.fEj.hasta).padStart(2, '0')}.xlsx`);
}

document.addEventListener('click', async ev => {
  const a = ev.target.closest('[data-act^="sem-"],[data-act^="td-"],[data-act="ej-excel"],[data-volver]'); if (!a) return;
  if (a.dataset.volver) { S._volver = a.dataset.volver; return; }
  const act = a.dataset.act;
  if (act === 'sem-mover') { ev.preventDefault(); moverSemana(+a.dataset.val); return render(); }
  if (act === 'sem-hoy') { ev.preventDefault(); S.planSem = null; S._progSem = null; return render(); }
  if (act === 'sem-preparar') {
    const W = semVista(); a.disabled = true; a.textContent = 'Preparando…';
    const { data, error } = await sb.rpc('preparar_semana', { p_anio: W.anio, p_semana: W.semana });
    if (error) { a.disabled = false; a.textContent = 'Preparar semana'; return toast(error.message, 'error'); }
    toast(`Semana preparada: ${data} registros`, 'ok'); S._progSem = null; return render();
  }
  if (act === 'sem-agregar') {
    const id = +document.getElementById('ag-tarea').value; if (!id) return toast('Elija la tarea', 'error');
    const W = semVista();
    const { data, error } = await sb.rpc('agregar_tarea_semana', { p_tarea: id, p_anio: W.anio, p_semana: W.semana });
    if (error) return toast(error.message, 'error');
    S._progSem = null; S.tardio = null; return irA(`#/tardio/${data}`);
  }
  if (act === 'td-res') { leerTardio(); S.tardio.res = a.dataset.val; return render(); }
  if (act === 'td-hist') { leerTardio(); a.checked ? S.tardio.hist.add(a.dataset.ruta) : S.tardio.hist.delete(a.dataset.ruta); a.closest('label').classList.toggle('on', a.checked); return; }
  if (act === 'td-quitar') { leerTardio(); S.tardio.fotos = S.tardio.fotos.filter(f => f !== a.dataset.id); await fotos.del(a.dataset.id); return render(); }
  if (act === 'td-guardar') return guardarTardio(a);
  if (act === 'ej-excel') { ev.preventDefault(); return ejecutadasExcel().catch(e => toast(e.message, 'error')); }
});
document.addEventListener('change', async ev => {
  const el = ev.target;
  if (el.id === 'td-persona') { leerTardio(); document.getElementById('td-otro').classList.toggle('oculto', el.value !== 'otro'); return; }
  if (el.dataset.act === 'td-foto') {
    leerTardio();
    for (const file of el.files) { const blob = await comprimir(file); const fid = uuid(); await fotos.put({ id: fid, blob, tomada_en: new Date().toISOString() }); S.tardio.fotos.push(fid); }
    return render();
  }
  if (el.dataset.fej) { S.fEj[el.dataset.fej] = ['desde', 'hasta'].includes(el.dataset.fej) ? +el.value : el.value; return render(); }
});
// ------------------------------------------------------------------ notificaciones push
const pushPosible = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushEstado = () => !pushPosible() ? 'no' : Notification.permission; // default | granted | denied | no
function b64aBytes(b) { const s = atob((b + '='.repeat((4 - b.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(s, c => c.charCodeAt(0)); }
async function registrarPush(preguntar) {
  if (!pushPosible() || !S.yo || !online()) return false;
  if (preguntar && Notification.permission === 'default') await Notification.requestPermission();
  if (Notification.permission !== 'granted') return false;
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64aBytes(VAPID_PUBLIC) });
    const j = sub.toJSON();
    const { error } = await sb.from('push_suscripciones').upsert({ persona_id: S.yo.id, endpoint: j.endpoint, claves: j.keys,
      dispositivo: navigator.userAgent.slice(0, 120) }, { onConflict: 'endpoint' });
    if (error) { console.warn('push', error.message); return false; }
    return true;
  } catch (e) { console.warn('push', e); return false; }
}
async function quitarPush() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (sub) { await sb.from('push_suscripciones').delete().eq('endpoint', sub.endpoint); await sub.unsubscribe(); }
  } catch { /* sin conexión: se limpia en el servidor cuando falle el envío */ }
}
function avisoPush() {
  const e = pushEstado();
  if (e === 'default') return `<div class="aviso push"><b>Active las notificaciones</b> para recibir en el celular las tareas asignadas, rechazos y correctivos.
    <button class="btn primary" data-act="activar-push">Activar notificaciones</button></div>`;
  return '';
}
navigator.serviceWorker?.addEventListener('message', ev => { if (ev.data?.tipo === 'abrir') { location.hash = ev.data.url; } });

// ------------------------------------------------------------------ navegación
function irA(h) { if (location.hash === h) render(); else location.hash = h; }
function render() {
  if (!S.yo) return;
  if (S.yo.debe_cambiar && online()) return vistaCrearContrasena();
  const h = location.hash || (esJefatura() || esMonitoreo() ? '#/tablero' : '#/semana');
  const [, ruta, arg] = h.split('/');
  if (esMonitoreo() && !['tablero', 'ejecutadas', 'ejecucion', 'informe', 'mas', 'avisos'].includes(ruta)) return irA('#/tablero');
  if (!['tarea', 'corregir'].includes(ruta)) { if (S.borrador && !S.borrador.correccion && ruta !== 'tarea') S.borrador = S.borrador; }
  if (ruta === 'visita') return vistaVisita(decodeURIComponent(arg));
  if (ruta === 'tarea') return vistaTarea(arg);
  if (ruta === 'pendientes') return vistaPendientes();
  if (ruta === 'rechazados') return vistaRechazados();
  if (ruta === 'corregir') return vistaCorregir(arg);
  if (ruta === 'avisos') return vistaAvisos();
  if (ruta === 'mas') return vistaMas();
  if (ruta === 'acerca') return vistaAcerca();
  if (ruta === 'tablero') return vistaTablero();
  if (ruta === 'sso') return arg ? vistaSSODetalle(arg) : vistaSSO();
  if (ruta === 'sso-nueva') return vistaSSONueva();
  if (ruta === 'usuarios') return vistaUsuarios();
  if (ruta === 'usuario') return vistaUsuario(arg);
  if (ruta === 'tareas-area') return vistaTareasArea();
  if (ruta === 'informe') return vistaInforme();
  if (ruta === 'aprobar') return vistaAprobar();
  if (ruta === 'ejecucion') return vistaEjecucion(arg);
  if (ruta === 'planificar') return vistaPlanificarSemana();
  if (ruta === 'pasada') return vistaPasadaGrupo(decodeURIComponent(arg));
  if (ruta === 'tardio') return vistaTardio(arg);
  if (ruta === 'ejecutadas') return vistaEjecutadas();
  if (ruta === 'asignar') return vistaAsignar(decodeURIComponent(arg));
  if (ruta === 'carga') return esGestor() ? (arg ? vistaCargaPersona(arg) : vistaCarga()) : vistaSemana();
  if (ruta === 'correctivos') return vistaCorrectivos();
  if (ruta === 'correctivo-nuevo') return vistaScadaNuevo();
  if (ruta === 'correctivo') return vistaCorrectivo(arg);
  return vistaSemana();
}
window.addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });
window.addEventListener('online', () => { pintarBarra(); sincronizar(); });
window.addEventListener('offline', pintarBarra);

// ------------------------------------------------------------------ tiempo real
let canal, temporizador;
function escuchar() {
  if (canal || !S.yo) return;
  const refrescar = () => { clearTimeout(temporizador); temporizador = setTimeout(async () => { try { await descargar(); render(); } catch (e) { console.warn(e); } }, 1500); };
  canal = sb.channel('cambios')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'programacion' }, refrescar)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notificaciones', filter: `persona_id=eq.${S.yo.id}` }, payload => {
      S.avisos.unshift(payload.new); pintarBarra(); toast(payload.new.mensaje); refrescar();
    })
    .subscribe();
}

// ------------------------------------------------------------------ arranque
async function iniciarSesion() {
  $app.innerHTML = '<div class="cargando">Cargando…</div>';
  try { await descargar(); registrarPush(false); }
  catch (e) {
    if (!(await leerCache())) return vistaLogin(e.message);
    toast('Trabajando con datos guardados en el teléfono', '');
  }
  await contarPendientes();
  render();
  escuchar();
  sincronizar();
}

async function arranque() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  const { data } = await sb.auth.getSession();
  if (data.session) {
    S.user = data.session.user; await iniciarSesion();
    let cambio = false; try { cambio = sessionStorage.getItem('cambioCuenta'); sessionStorage.removeItem('cambioCuenta'); } catch (e) {}
    if (cambio && S.yo) toast(`En este navegador se ingresó con otra cuenta: esta pestaña ahora es de ${S.yo.nombre} ${S.yo.apellido}`, '');
    return;
  }
  if (!online() && await leerCache()) { await contarPendientes(); return render(); }
  vistaLogin();
}
setInterval(() => { if (S.pendientes) sincronizar(); }, 60000);
sb.auth.onAuthStateChange((evt, session) => {
  if (evt === 'SIGNED_OUT') { const habia = !!S.yo; S.yo = null; if (habia && !_sesionPerdida && !S._saliendo) sesionPerdida(); return; }
  // otra persona ingresó en este mismo navegador (otra pestaña): esta pestaña no debe seguir con la sesión ajena
  if (session && S.user && session.user.id !== S.user.id) {
    try { sessionStorage.setItem('cambioCuenta', '1'); } catch (e) {}
    location.reload();
  }
});
arranque();
