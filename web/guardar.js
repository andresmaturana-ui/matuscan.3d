/*
 * matuscan.3d - guardar escaneos en el celular (IndexedDB) y exportarlos en ZIP.
 *
 * Cada escaneo guarda: fotos (JPEG), homografías del pad, poses de cámara,
 * lente estimado, malla y medidas. Todo queda en el navegador del celular;
 * si se borran los datos del sitio, se pierden.
 */

const DB = 'matuscan', TIENDA = 'escaneos';

function abrir() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(TIENDA, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx(modo, fn) {
  const db = await abrir();
  return new Promise((res, rej) => {
    const t = db.transaction(TIENDA, modo);
    const out = fn(t.objectStore(TIENDA));
    t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
    t.onerror = () => rej(t.error);
  });
}

/** ImageData -> Blob JPEG */
export function aJpeg(imagen, calidad = 0.92) {
  const c = document.createElement('canvas');
  c.width = imagen.width; c.height = imagen.height;
  c.getContext('2d').putImageData(imagen, 0, 0);
  return new Promise(res => c.toBlob(res, 'image/jpeg', calidad));
}

/** Guarda un escaneo. `fotos`: [{ imagen, H }]. Devuelve el registro guardado. */
// versión de la app (la etiqueta de arriba), para saber con qué versión se hizo cada malla
function versionApp() {
  return (typeof document !== 'undefined' && document.getElementById('version')?.textContent.trim()) || '?';
}

/**
 * En iPhone (Safari y Chrome) los Blob guardados en IndexedDB a veces se
 * pierden ("The object can not be found here"). Por eso las fotos se guardan
 * como bytes (ArrayBuffer) y se vuelven Blob al leerlas.
 */
async function aBytes(blob) {
  return { bytes: await blob.arrayBuffer(), tipo: blob.type || 'image/jpeg' };
}
export function aBlob(x) {
  if (!x) return null;
  if (x instanceof Blob) return x;                 // escaneos antiguos
  return new Blob([x.bytes], { type: x.tipo || 'image/jpeg' });
}

export async function guardarEscaneo({ nombre, fotos, res, metodo }) {
  const ancho = fotos[0].imagen.width, alto = fotos[0].imagen.height;
  const jpgs = [], completas = [];
  for (const f of fotos) {
    jpgs.push(await aBytes(await aJpeg(f.imagen)));
    const b = f.completa ? await f.completa.blob : null;
    completas.push(b ? { blob: await aBytes(b), ancho: f.completa.ancho, alto: f.completa.alto } : null);
  }
  const caja = Reconstruir.caja(res.malla);
  const registro = {
    id: Date.now().toString(36),
    versionApp: versionApp(),
    metodo: metodo || 'clasico',
    fecha: new Date().toISOString(),
    nombre: nombre || 'Escaneo ' + new Date().toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' }),
    ancho, alto,
    focal: res.focal,
    fotos: jpgs,
    completas,
    Hs: fotos.map(f => f.H),
    camaras: res.camaras.map(c => ({ R: c.R, t: c.t, C: c.C, azimut: c.azimut, elevacion: c.elevacion })),
    malla: res.malla,
    medidas: [caja.tam[0], caja.tam[1], Math.max(0, caja.max[2])].map(v => Number.isFinite(v) ? v : 0)
  };
  await tx('readwrite', s => s.put(registro));
  return registro;
}

export async function listarEscaneos() {
  const todos = await tx('readonly', s => s.getAll());
  return (todos || []).sort((a, b) => b.fecha.localeCompare(a.fecha));
}

export const leerEscaneo = (id) => tx('readonly', s => s.get(id));
export const borrarEscaneo = (id) => tx('readwrite', s => s.delete(id));

// ---------------- ZIP (sin compresión, sin librerías) ----------------
const TABLA_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = TABLA_CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/** archivos: [{ nombre, datos: Uint8Array | string }] -> Blob zip */
export function crearZip(archivos) {
  const enc = new TextEncoder(), partes = [], central = [];
  let offset = 0;
  for (const a of archivos) {
    const datos = typeof a.datos === 'string' ? enc.encode(a.datos) : a.datos;
    const nombre = enc.encode(a.nombre), crc = crc32(datos);
    const loc = new DataView(new ArrayBuffer(30));
    loc.setUint32(0, 0x04034b50, true); loc.setUint16(4, 20, true); loc.setUint16(6, 0x0800, true);
    loc.setUint32(14, crc, true); loc.setUint32(18, datos.length, true); loc.setUint32(22, datos.length, true);
    loc.setUint16(26, nombre.length, true);
    partes.push(loc.buffer, nombre, datos);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, datos.length, true); cen.setUint32(24, datos.length, true);
    cen.setUint16(28, nombre.length, true); cen.setUint32(42, offset, true);
    central.push(cen.buffer, nombre);
    offset += 30 + nombre.length + datos.length;
  }
  const tamCentral = central.reduce((s, p) => s + (p.byteLength ?? p.length), 0);
  const fin = new DataView(new ArrayBuffer(22));
  fin.setUint32(0, 0x06054b50, true); fin.setUint16(8, archivos.length, true); fin.setUint16(10, archivos.length, true);
  fin.setUint32(12, tamCentral, true); fin.setUint32(16, offset, true);
  return new Blob([...partes, ...central, fin.buffer], { type: 'application/zip' });
}

/** ZIP de un escaneo guardado: fotos, cámaras (formato propio + COLMAP/NeRF), malla. */
export async function zipEscaneo(reg, layout) {
  const archivos = [];
  const nombres = reg.fotos.map((_, i) => `fotos/foto_${String(i).padStart(3, '0')}.jpg`);
  // fotos en resolución completa (si hay) y la matriz H llevada a esa resolución
  const info = [];
  for (let i = 0; i < reg.fotos.length; i++) {
    let c = reg.completas?.[i], blob;
    try {
      blob = await leerBlob(aBlob(c?.blob) || aBlob(reg.fotos[i]));
    } catch (e) {
      // la foto grande se perdió: se usa la chica (si también se perdió, error)
      c = null;
      blob = await leerBlob(aBlob(reg.fotos[i]));
    }
    const W = c?.ancho || reg.ancho, Hh = c?.alto || reg.alto;
    const sx = W / reg.ancho, sy = Hh / reg.alto, H = reg.Hs[i];
    info.push({ W, Hh, H: [H[0].map(v => v * sx), H[1].map(v => v * sy), H[2].slice()], s: sx });
    let datos = new Uint8Array(await blob.arrayBuffer());
    if (blob.type && blob.type !== 'image/jpeg') {
      // fotos subidas en otro formato (png, heic convertido...): pasar a JPEG
      const bmp = await decodificar(blob), cv = document.createElement('canvas');
      cv.width = bmp.width; cv.height = bmp.height; cv.getContext('2d').drawImage(bmp, 0, 0);
      datos = new Uint8Array(await (await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.93))).arrayBuffer());
    }
    archivos.push({ nombre: nombres[i], datos });
  }
  const s0 = info[0].s, f = reg.focal.f * s0, W0 = info[0].W, H0 = info[0].Hh, cx = W0 / 2, cy = H0 / 2;
  // formato acordado con el notebook de Colab
  archivos.push({ nombre: 'escaneo.json', datos: JSON.stringify({
    version: 1, app: 'matuscan.3d', version_app: reg.versionApp || '?', pad: layout?.version || 'carta-v2', fecha: reg.fecha, nombre: reg.nombre,
    focal_px: f, focal_estimada: reg.focal.estimada,
    fotos: reg.camaras.map((c, i) => ({ archivo: nombres[i], ancho: info[i].W, alto: info[i].Hh, H: info[i].H, azimut: c.azimut, elevacion: c.elevacion })),
    medidas_mm: reg.medidas
  }, null, 1) });
  archivos.push({ nombre: 'camaras.json', datos: JSON.stringify({
    descripcion: 'Unidades en mm. Mundo = pad (origen centro de la hoja, Z hacia arriba). X_cam = R * X_mundo + t (convención OpenCV). K a la resolución de las fotos del zip.',
    ancho: W0, alto: H0, K: [[f, 0, cx], [0, f, cy], [0, 0, 1]],
    fotos: reg.camaras.map((c, i) => ({ archivo: nombres[i], R: c.R, t: c.t, centro: c.C }))
  }, null, 1) });
  // transforms.json estilo NeRF/nerfstudio (cámara -> mundo, convención OpenGL, en metros)
  archivos.push({ nombre: 'transforms.json', datos: JSON.stringify({
    camera_angle_x: 2 * Math.atan(W0 / (2 * f)), fl_x: f, fl_y: f, cx, cy, w: W0, h: H0,
    frames: reg.camaras.map((c, i) => {
      const R = c.R, C = c.C.map(v => v / 1000);
      const m = [0, 1, 2].map(r => [R[0][r], -R[1][r], -R[2][r], C[r]]);
      m.push([0, 0, 0, 1]);
      return { file_path: nombres[i], transform_matrix: m };
    })
  }, null, 1) });
  archivos.push({ nombre: 'malla.obj', datos: Reconstruir.aOBJ(reg.malla) });
  // copia exacta de lo que usó la app (fotos chicas en base64 + H), para repetir
  // la malla igual. Va en un solo .json para que Colab no la tome como otro objeto.
  const fotosApp = [];
  for (const x of reg.fotos) {
    const u8 = new Uint8Array(await (await leerBlob(aBlob(x))).arrayBuffer());
    let bin = '';
    for (let k = 0; k < u8.length; k += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
    fotosApp.push(btoa(bin));
  }
  archivos.push({ nombre: 'app_datos.json', datos: JSON.stringify({ version_app: reg.versionApp || '?', metodo: reg.metodo || '?',
    ancho: reg.ancho, alto: reg.alto, focal: reg.focal, Hs: reg.Hs, medidas_mm: reg.medidas, rehecho: reg.rehecho || null,
    navegador: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    registro: (typeof document !== 'undefined' && document.getElementById('registro')?.textContent) || '',
    fotos_jpeg_base64: fotosApp }) });
  if (layout) archivos.push({ nombre: 'pad_layout.json', datos: JSON.stringify(layout, null, 1) });
  archivos.push({ nombre: 'LEEME.txt', datos: `Escaneo "${reg.nombre}" (${reg.fecha}) hecho con matuscan.3d ${reg.versionApp || ''}.\n\n` +
    'fotos/          fotos en resolución completa (JPEG)\n' +
    'escaneo.json    datos para el notebook de Colab (H = pad mm -> pixel de cada foto, focal en px)\n' +
    'camaras.json    lente K y pose de cada foto (mm, convención OpenCV)\n' +
    'transforms.json mismas poses en formato NeRF / nerfstudio (metros, OpenGL)\n' +
    'malla.obj       malla de la app, en mm, con color por vértice\n' +
    'pad_layout.json posición de los marcadores del pad\n' +
    'app_datos.json fotos chicas y datos exactos con que la app hizo la malla\n' });
  return crearZip(archivos);
}

export function descargar(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nombre; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}

/** Vuelve a crear la malla de un escaneo guardado con el método elegido y la guarda. */
/**
 * Decodifica una foto guardada. En iPhone, createImageBitmap a veces no puede
 * leer un Blob que viene de IndexedDB ("An error occured reading the Blob"):
 * se copian los bytes a un Blob nuevo y, si aún falla, se usa un <img>.
 */
async function leerBlob(blob) {
  try {
    return new Blob([await blob.arrayBuffer()], { type: blob.type || 'image/jpeg' });
  } catch (e) {
    throw new Error('El teléfono borró las fotos guardadas de este escaneo (pasa en iPhone con escaneos de versiones anteriores). Haz un escaneo nuevo: desde esta versión las fotos se guardan de otra forma.');
  }
}

async function decodificar(blob) {
  const copia = new Blob([await blob.arrayBuffer()], { type: blob.type || 'image/jpeg' });
  try {
    return await createImageBitmap(copia);
  } catch (e) {
    const url = URL.createObjectURL(copia);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

export async function rehacerEscaneo(reg, motor, opciones) {
  const vistas = [];
  for (let i = 0; i < reg.fotos.length; i++) {
    const bmp = await decodificar(await leerBlob(aBlob(reg.fotos[i])));
    const c = document.createElement('canvas'); c.width = bmp.naturalWidth || bmp.width; c.height = bmp.naturalHeight || bmp.height;
    const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(bmp, 0, 0);
    vistas.push({ imagen: g.getImageData(0, 0, c.width, c.height), H: reg.Hs[i] });
  }
  const res = motor.reconstruir(vistas, opciones);
  if (!res.malla.caras.length) throw new Error('No quedó nada del objeto con este método.');
  const caja = Reconstruir.caja(res.malla);
  reg.malla = res.malla;
  reg.focal = res.focal;
  reg.camaras = res.camaras.map(c => ({ R: c.R, t: c.t, C: c.C, azimut: c.azimut, elevacion: c.elevacion }));
  reg.medidas = [caja.tam[0], caja.tam[1], Math.max(0, caja.max[2])];
  reg.rehecho = new Date().toISOString();
  reg.versionApp = versionApp();
  reg.metodo = motor === Reconstruir ? 'nuevo' : 'clasico';
  await tx('readwrite', s => s.put(reg));
  return reg;
}
