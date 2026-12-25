// O&M Horus III · Control de mantenimiento de la PFV Horus III
// Autor y desarrollador: Mariano De Jesús Rodríguez Cartajena (Subgerente de O&M, Horus Energy · Grupo Onyx)
// © 2026 Mariano De Jesús Rodríguez Cartajena. Ver README.md (Autoría y derechos de autor).
// Almacenamiento local del teléfono (IndexedDB): datos en caché, cola de envíos y fotos.
const DB_NAME = 'oym-horus3';
const DB_VER = 1;
let dbp;

function open() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('fotos')) db.createObjectStore('fotos', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then(v => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const kv = {
  get: key => tx('kv', 'readonly', s => req(s.get(key))),
  set: (key, val) => tx('kv', 'readwrite', s => s.put(val, key)),
  del: key => tx('kv', 'readwrite', s => s.delete(key)),
};

export const outbox = {
  all: () => tx('outbox', 'readonly', s => req(s.getAll())),
  put: item => tx('outbox', 'readwrite', s => s.put(item)),
  del: id => tx('outbox', 'readwrite', s => s.delete(id)),
};

export const fotos = {
  get: id => tx('fotos', 'readonly', s => req(s.get(id))),
  put: f => tx('fotos', 'readwrite', s => s.put(f)),
  del: id => tx('fotos', 'readwrite', s => s.delete(id)),
};

export async function borrarTodo() {
  const db = await open();
  db.close();
  dbp = null;
  await new Promise(res => { const r = indexedDB.deleteDatabase(DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => res(); });
}
