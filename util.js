// O&M Horus III · Control de mantenimiento de la PFV Horus III
// Autor y desarrollador: Mariano De Jesús Rodríguez Cartajena (Subgerente de O&M, Horus Energy · Grupo Onyx)
// © 2026 Mariano De Jesús Rodríguez Cartajena. Ver README.md (Autoría y derechos de autor).
import { CONTRATO_S01 } from './config.js';

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));

// Fecha local de Guatemala (UTC-6, sin horario de verano)
export function hoyGT() {
  const d = new Date(Date.now() - 6 * 3600e3);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

// Semana ISO: { anio, semana, lunes (Date UTC) }
export function semanaISO(d = hoyGT()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const anio = t.getUTCFullYear();
  const semana = Math.ceil(((t - Date.UTC(anio, 0, 1)) / 864e5 + 1) / 7);
  return { anio, semana, lunes: lunesISO(anio, semana) };
}

export function lunesISO(anio, semana) {
  const ene4 = new Date(Date.UTC(anio, 0, 4));
  const lun1 = new Date(ene4.getTime() - ((ene4.getUTCDay() || 7) - 1) * 864e5);
  return new Date(lun1.getTime() + (semana - 1) * 7 * 864e5);
}

export function semanaContrato(lunes) {
  return Math.floor((lunes - Date.parse(CONTRATO_S01)) / (7 * 864e5)) + 1;
}

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
export const fechaCorta = d => `${d.getUTCDate()} ${MESES[d.getUTCMonth()]}`;
export function rangoSemana(lunes) {
  const dom = new Date(lunes.getTime() + 6 * 864e5);
  return `${fechaCorta(lunes)} – ${fechaCorta(dom)} ${dom.getUTCFullYear()}`;
}
export function fechaHora(iso) {
  if (!iso) return '';
  const d = new Date(new Date(iso).getTime() - 6 * 3600e3);
  return `${fechaCorta(d)} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// Foto: reduce a 1600 px y JPEG ~0.75 (200–400 KB)
export async function comprimir(file, max = 1600, calidad = 0.75) {
  const bmp = await (window.createImageBitmap ? createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null) : null);
  let w, h, src;
  if (bmp) { w = bmp.width; h = bmp.height; src = bmp; }
  else {
    src = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    w = src.naturalWidth; h = src.naturalHeight;
  }
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise(res => c.toBlob(res, 'image/jpeg', calidad));
}

export function ubicacion(timeout = 8000) {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(
      p => res({ lat: p.coords.latitude, lon: p.coords.longitude, precision: p.coords.accuracy }),
      () => res(null), { enableHighAccuracy: true, timeout, maximumAge: 60000 });
  });
}

export function toast(msg, tipo = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + tipo;
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 3200);
}
