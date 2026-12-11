import { createClient } from './vendor/supabase.mjs'; // supabase-js 2.120.0 (incluida en la app para funcionar sin internet)
import { SUPABASE_URL, SUPABASE_KEY, APP_VERSION, BUCKET } from './config.js';
import { kv, outbox, fotos, borrarTodo } from './local.js';
import { esc, uuid, semanaISO, lunesISO, semanaContrato, rangoSemana, fechaHora, comprimir, ubicacion, toast } from './util.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
const $app = document.getElementById('app');

// ------------------------------------------------------------------ estado
const S = {
  user: null, yo: null,
  tareas: new Map(), checklists: new Map(), equipos: new Map(),
  prog: [], rechazadas: [], avisos: [],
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
  return !!S.yo;
}

// ------------------------------------------------------------------ descarga de datos
async function descargar() {
  if (!online() || !S.user) return;
  const { data: yo, error: e1 } = await sb.from('personas').select('*').eq('auth_id', S.user.id).maybeSingle();
  if (e1) throw e1;
  if (!yo) throw new Error('Su usuario no está ligado a una persona de la app. Avise a la jefatura de Manto.');
  S.yo = yo;
  S.semana = semanaISO();
  const { anio, semana } = S.semana;
  const [t, c, i, e, p, r, a] = await Promise.all([
    sb.from('tareas_plan').select('id,codigo,seccion,actividad,frecuencia,veces_semana,area_id,responsable_texto,asignacion,tipo_equipo,checklist_id,acepta_captura,cubierta_por').eq('activo', true),
    sb.from('checklists').select('id,codigo,nombre,tipo_equipo,notas').eq('activo', true),
    sb.from('checklist_items').select('*').order('numero'),
    sb.from('equipos').select('id,codigo,tipo,ubicacion_id,grupo').eq('activo', true),
    sb.from('programacion').select('*')
      .or(`and(anio.eq.${anio},semana_iso.eq.${semana}),estado.eq.Atrasada`).limit(5000),
    sb.from('ejecuciones').select('id,programacion_id,resultado,observaciones,motivo_rechazo,aprobado_en,fin')
      .eq('persona_id', yo.id).eq('estado_aprob', 'Rechazada'),
    sb.from('notificaciones').select('*').order('creada_en', { ascending: false }).limit(50),
  ]);
  for (const x of [t, c, i, e, p, r, a]) if (x.error) throw x.error;
  S.tareas = new Map(t.data.map(x => [x.id, x]));
  const items = new Map();
  for (const it of i.data) { if (!items.has(it.checklist_id)) items.set(it.checklist_id, []); items.get(it.checklist_id).push(it); }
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
                valor_numero: r.valor_numero ?? null, valor_texto: r.valor_texto ?? null })),
              { onConflict: 'ejecucion_id,item_id' });
            if (e2) throw e2;
          }
        } else if (item.tipo === 'correccion') {
          const { error } = await sb.from('ejecuciones')
            .update({ observaciones: item.observaciones, estado_aprob: 'Pendiente' }).eq('id', item.ejecucion_id);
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
const esGestor = () => S.yo && (S.yo.rol !== 'tecnico');

function visibleParaMi(p) {
  const t = tarea(p);
  if (!t.id || t.cubierta_por) return false;
  if (p.asignado_a === S.yo.id) return true;
  if (p.asignado_a) return false;
  if (S.yo.es_admin) return true;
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

function marco(titulo, cuerpo, { atras } = {}) {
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
  <nav class="tabs">
    <a href="#/semana" class="${location.hash.startsWith('#/semana') || location.hash === '' ? 'act' : ''}">📋<span>Mi semana</span></a>
    <a href="#/pendientes" class="${location.hash.startsWith('#/pendientes') ? 'act' : ''}">⟳<span>Sincronizar</span><i data-badge="pend"></i></a>
    <a href="#/rechazados" class="${location.hash.startsWith('#/rechazados') ? 'act' : ''}">↩<span>Rechazados</span>${S.rechazadas.length ? `<i>${S.rechazadas.length}</i>` : ''}</a>
    <a href="#/mas" class="${location.hash.startsWith('#/mas') ? 'act' : ''}">☰<span>Más</span></a>
  </nav>`;
  pintarBarra();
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
    <p class="ver">v${APP_VERSION}</p>
  </div>`;
  document.getElementById('flogin').onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    if (!online()) return vistaLogin('Necesita conexión para iniciar sesión la primera vez.');
    ev.target.querySelector('button').disabled = true;
    const { data, error } = await sb.auth.signInWithPassword({ email: f.get('email').trim(), password: f.get('pass') });
    if (error) return vistaLogin(error.message === 'Invalid login credentials' ? 'Correo o contraseña incorrectos.' : error.message);
    S.user = data.user;
    await iniciarSesion();
  };
}

function tarjeta(g) {
  const t = g.tarea;
  const hecho = g.hechas === g.total;
  const prog = g.total > 1 ? `<span class="cnt">${g.hechas}/${g.total}</span>` : '';
  const href = g.porEquipo ? `#/visita/${encodeURIComponent(g.key)}` : `#/tarea/${(g.filas.find(f => f.estado !== 'Ejecutada') || g.filas[0]).id}`;
  const est = hecho ? '<span class="tag ok">Ejecutada</span>' : g.atrasada ? '<span class="tag late">Atrasada</span>'
    : g.mia ? '<span class="tag mine">Asignada a mí</span>' : t.asignacion === 'libre' ? '<span class="tag free">Libre</span>' : '<span class="tag">Sin asignar</span>';
  return `<a class="card ${hecho ? 'done' : ''}" href="${href}">
    <div class="row1"><b>${esc(t.codigo)}</b>${est}${prog}</div>
    <div class="act">${esc(t.actividad)}</div>
    <div class="meta">${esc(t.frecuencia)}${g.semana !== S.semana.semana ? ` · de S${g.semana}` : ''}</div></a>`;
}

function vistaSemana() {
  const gs = grupos();
  const pend = gs.filter(g => g.hechas < g.total), hechas = gs.filter(g => g.hechas === g.total);
  const vacio = !gs.length ? `<p class="vacio">No hay tareas para usted esta semana.${esGestor() ? '<br>Si la semana no se ha generado, la jefatura puede generarla.' : ''}</p>` : '';
  marco(`Hola, ${S.yo.nombre}`, `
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
    <p class="act">${esc(g.tarea.actividad)}</p>
    <div class="barra"><div style="width:${Math.round(100 * g.hechas / g.total)}%"></div></div>
    <p class="meta">${g.hechas} de ${g.total} equipos · ${esc((g.filas[0].frecuencias || []).join(', '))}</p>
    <input class="buscar" type="search" placeholder="Buscar equipo (ej. 1.05, TR1-020)" value="${esc(filtro)}" data-act="filtro-visita">
    <div class="lista">${filas.map(({ p, e }) => `
      <a class="item ${p.estado === 'Ejecutada' ? 'done' : ''}" href="#/tarea/${p.id}">
        <b>${esc(e?.codigo || '—')}</b><span>${esc(e?.ubicacion_id || e?.grupo || '')}</span>
        <span class="tag ${p.estado === 'Ejecutada' ? 'ok' : p.estado === 'Atrasada' ? 'late' : ''}">${esc(p._local ? 'Por sincronizar' : p.estado)}</span></a>`).join('')}
    </div>`, { atras: '#/semana' });
}

function itemsAplicables(chk, p) {
  const fr = new Set([...(p.frecuencias || []), 'Por trabajo', '']);
  const its = chk.items.filter(i => !i.frecuencia || fr.has(i.frecuencia));
  return its.length ? its : chk.items;
}

function campoItem(i, r = {}) {
  const nc = r.nc ? ' nc' : '';
  let ctrl = '';
  if (i.tipo_dato === 'marca') {
    ctrl = `<div class="seg" data-item="${i.id}" data-campo="marca">
      <button type="button" class="${r.marca === true ? 'on ok' : ''}" data-val="true">Completo</button>
      <button type="button" class="${r.marca === false ? 'on bad' : ''}" data-val="false">Incompleto</button></div>`;
  } else if (i.tipo_dato === 'numero') {
    const crit = [i.criterio_min != null ? `≥ ${i.criterio_min}` : '', i.criterio_max != null ? `≤ ${i.criterio_max}` : ''].filter(Boolean).join(' y ');
    ctrl = `<div class="num"><input type="number" inputmode="decimal" step="any" data-item="${i.id}" data-campo="valor_numero" value="${r.valor_numero ?? ''}">
      <span>${esc(i.unidad || '')}</span>${crit ? `<small>Criterio: ${esc(crit)} ${esc(i.unidad || '')}</small>` : ''}</div>`;
  } else if (i.tipo_dato === 'opcion') {
    ctrl = `<div class="seg" data-item="${i.id}" data-campo="valor_texto">${(i.opciones || []).map(o =>
      `<button type="button" class="${r.valor_texto === o ? 'on' : ''}" data-val="${esc(o)}">${esc(o)}</button>`).join('')}</div>`;
  } else {
    ctrl = `<input type="text" data-item="${i.id}" data-campo="valor_texto" value="${esc(r.valor_texto ?? '')}" placeholder="${esc(i.etiqueta || '')}">`;
  }
  return `<div class="ck${nc}" id="ck-${i.id}"><div class="ckq"><span class="n">${i.numero}</span>${esc(i.actividad)}</div>${ctrl}</div>`;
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
  marco(t.codigo + (e ? ' · ' + e.codigo : ''), `
    <p class="act">${esc(t.actividad)}</p>
    <p class="meta">${esc(t.frecuencia)}${p.veces_semana > 1 ? '' : ''}${t.veces_semana > 1 ? ` · registro ${p.repeticion} de ${t.veces_semana}` : ''}${p.asignado_a === S.yo.id ? ' · asignada a usted' : ''}</p>
    ${hecho ? `<div class="aviso ok">Esta tarea ya está registrada${p._local ? ' (pendiente de sincronizar)' : ''}.</div>` : `
    ${puedeTomar ? `<button class="btn" data-act="tomar" data-id="${p.id}">Tomar esta tarea</button>` : ''}
    ${chk ? `<h2>${esc(chk.nombre)}</h2>
      ${chk.notas ? `<details class="notas"><summary>Notas de seguridad e instrucciones</summary><p>${esc(chk.notas)}</p></details>` : ''}
      <div id="items">${items.map(i => campoItem(i, B.respuestas[i.id])).join('')}</div>` : ''}
    <h2>Resultado</h2>
    <div class="seg big" data-campo="resultado">
      ${['OK', 'No OK', 'N/A'].map(v => `<button type="button" class="${B.resultado === v ? 'on ' + (v === 'OK' ? 'ok' : v === 'No OK' ? 'bad' : '') : ''}" data-val="${v}">${v}</button>`).join('')}
    </div>
    ${B.resultado === 'No OK' ? '<p class="nota">Se abrirá un aviso correctivo al sincronizar.</p>' : ''}
    <label class="lbl">Observaciones<textarea data-campo="observaciones" rows="3" placeholder="Hallazgos, repuestos, mediciones…">${esc(B.observaciones)}</textarea></label>
    <h2>Evidencia <small>(mínimo 1 foto)</small></h2>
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
  if (!B.resultado) return toast('Seleccione el resultado: OK, No OK o N/A', 'error');
  if (!B.fotos.length) return toast('Agregue al menos 1 foto de evidencia', 'error');
  if (chk) {
    const faltan = itemsAplicables(chk, p).filter(i => i.tipo_dato === 'marca' && B.respuestas[i.id]?.marca === undefined);
    if (faltan.length) {
      document.getElementById('ck-' + faltan[0].id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return toast(`Faltan ${faltan.length} puntos del checklist por marcar`, 'error');
    }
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
    id: uuid(), tipo: 'ejecucion', creado: new Date().toISOString(),
    ejecucion_id, programacion_id: p.id, anio: p.anio, semana: p.semana_iso,
    inicio: B.inicio, fin: new Date().toISOString(), resultado: B.resultado, observaciones: B.observaciones,
    gps, fotos: B.fotos, firma,
    respuestas: Object.entries(B.respuestas).map(([item_id, r]) => ({ item_id: Number(item_id), marca: r.marca, valor_numero: r.valor_numero === '' ? null : r.valor_numero, valor_texto: r.valor_texto })),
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
  if (!S.borrador || S.borrador.correccion !== id) S.borrador = { correccion: id, observaciones: r.observaciones || '', fotos: [] };
  const B = S.borrador;
  const ths = (await Promise.all(B.fotos.map(async fid => { const f = await fotos.get(fid); return f ? `<div class="th"><img src="${URL.createObjectURL(f.blob)}" alt=""><button type="button" data-act="quitar-foto" data-id="${fid}">✕</button></div>` : ''; }))).join('');
  marco('Corregir registro', `
    <div class="aviso late">Motivo del rechazo: ${esc(r.motivo_rechazo)}</div>
    <label class="lbl">Observaciones<textarea data-campo="observaciones" rows="4">${esc(B.observaciones)}</textarea></label>
    <h2>Fotos adicionales</h2>
    <div class="fotos">${ths}<label class="add">📷<span>Tomar foto</span><input type="file" accept="image/*" capture="environment" data-act="foto" hidden></label></div>
    <button class="btn primary big" data-act="enviar-correccion">Reenviar a aprobación</button>`, { atras: '#/rechazados' });
}

async function enviarCorreccion() {
  const B = S.borrador;
  const r = S.rechazadas.find(x => x.id === B.correccion);
  const p = S.prog.find(x => x.id === r.programacion_id) || {};
  await outbox.put({ id: uuid(), tipo: 'correccion', creado: new Date().toISOString(), ejecucion_id: r.id,
    programacion_id: r.programacion_id, anio: p.anio || S.semana.anio, semana: p.semana_iso || S.semana.semana,
    observaciones: B.observaciones, fotos: B.fotos, firma: null, resultado: r.resultado });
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
      <div class="row1"><b>${esc({ asignada: 'Tarea asignada', rechazada: 'Registro rechazado', por_aprobar: 'Por aprobar', correctivo: 'Correctivo' }[a.tipo] || a.tipo)}</b><span class="meta">${fechaHora(a.creada_en)}</span></div>
      <div class="act">${esc(a.mensaje)}</div></div>`).join('') : '<p class="vacio">No tiene avisos.</p>');
}

function vistaMas() {
  marco('Más', `
    <div class="card"><b>${esc(S.yo.nombre)} ${esc(S.yo.apellido)}</b><div class="meta">${esc(S.yo.puesto)} · ${esc(S.yo.rol)} · ${esc(S.yo.area_id)}</div></div>
    <button class="btn" data-act="refrescar">Actualizar datos</button>
    <button class="btn" data-act="salir">Cerrar sesión</button>
    <p class="pie">O&amp;M Horus III v${APP_VERSION} · Horus energy · Grupo Onyx</p>`);
}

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
  if (seg && a.tagName === 'BUTTON' && S.borrador) {
    ev.preventDefault();
    const campo = seg.dataset.campo, item = seg.dataset.item;
    let val = a.dataset.val;
    if (campo === 'marca') val = val === 'true';
    if (item) { S.borrador.respuestas[item] = { ...(S.borrador.respuestas[item] || {}), [campo]: val }; }
    else S.borrador[campo] = val;
    return render();
  }
  const act = a.dataset.act;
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
    if (n?.tipo === 'rechazada') return irA('#/rechazados');
    render();
  }
  if (act === 'salir') {
    if (S.pendientes && !confirm('Hay registros sin sincronizar; si cierra sesión se perderán. ¿Cerrar de todos modos?')) return;
    await sb.auth.signOut(); await borrarTodo(); location.hash = ''; location.reload();
  }
});

document.addEventListener('input', ev => {
  const el = ev.target;
  if (!S.borrador) return;
  if (el.dataset.act === 'filtro-visita') { S._filtroVisita = el.value; return; }
  if (el.dataset.item) {
    const i = el.dataset.item;
    S.borrador.respuestas[i] = { ...(S.borrador.respuestas[i] || {}), [el.dataset.campo]: el.value };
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

// ------------------------------------------------------------------ navegación
function irA(h) { if (location.hash === h) render(); else location.hash = h; }
function render() {
  if (!S.yo) return;
  const h = location.hash || '#/semana';
  const [, ruta, arg] = h.split('/');
  if (!['tarea', 'corregir'].includes(ruta)) { if (S.borrador && !S.borrador.correccion && ruta !== 'tarea') S.borrador = S.borrador; }
  if (ruta === 'visita') return vistaVisita(decodeURIComponent(arg));
  if (ruta === 'tarea') return vistaTarea(arg);
  if (ruta === 'pendientes') return vistaPendientes();
  if (ruta === 'rechazados') return vistaRechazados();
  if (ruta === 'corregir') return vistaCorregir(arg);
  if (ruta === 'avisos') return vistaAvisos();
  if (ruta === 'mas') return vistaMas();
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
  try { await descargar(); }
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
  if (data.session) { S.user = data.session.user; return iniciarSesion(); }
  if (!online() && await leerCache()) { await contarPendientes(); return render(); }
  vistaLogin();
}
setInterval(() => { if (S.pendientes) sincronizar(); }, 60000);
sb.auth.onAuthStateChange((evt) => { if (evt === 'SIGNED_OUT') { S.yo = null; } });
arranque();
