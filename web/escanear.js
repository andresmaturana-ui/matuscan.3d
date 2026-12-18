/* matuscan.3d - captura de fotos alrededor del objeto y creación de la malla 3D. */
import { mostrarMalla } from './visor.js?v=2026.12.18-1';
import { guardarEscaneo, listarEscaneos, leerEscaneo, borrarEscaneo, zipEscaneo, descargar, rehacerEscaneo } from './guardar.js?v=2026.12.18-1';
import { puedeQuickLook, usdzDeMalla, abrirQuickLook } from './ar.js?v=2026.12.18-1';

const ANCHO_PROCESO = 800;     // px: tamaño con que se guardan y analizan las fotos
// Tres vueltas: baja (casi a ras de mesa), media e "desde arriba".
const VUELTAS = [
  { id: 'b', nombre: 'baja', desde: 0, hasta: 30, sectores: 12 },
  { id: 'm', nombre: 'media', desde: 30, hasta: 58, sectores: 12 },
  { id: 'a', nombre: 'desde arriba', desde: 58, hasta: 91, sectores: 6 }
];
const MIN_FOTOS = 8;

const $ = (id) => document.getElementById(id);
const lienzo = $('lienzo'), capa = $('capa'), cobertura = $('cobertura'), video = $('video');
const ctx = lienzo.getContext('2d');
const ctxCapa = capa.getContext('2d');
const ctxCob = cobertura.getContext('2d');
const proceso = document.createElement('canvas');
const ctxProceso = proceso.getContext('2d', { willReadFrequently: true });

let detector = null, layout = null;
let enVivo = false, ultimo = null, ultimaFoto = 0;
let fotos = [];                // { imagen, H, azimut, elevacion }
let visor = null, ultimaMalla = null, actual = null;   // actual = escaneo guardado que se está viendo

const layoutListo = fetch('../pad/pad_layout.json').then(r => r.json()).then(l => { layout = l; detector = Pad.crearDetector(l); });

function mostrar(html) { $('estado').innerHTML = html; }

// ---------------- registro en pantalla ----------------
const t0Registro = performance.now();
function log(...partes) {
  const linea = `[${((performance.now() - t0Registro) / 1000).toFixed(1)}s] ` + partes.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ');
  const r = $('registro');
  r.textContent += linea + '\n';
  if (r.textContent.length > 20000) r.textContent = r.textContent.slice(-15000);
  console.log(linea);
}
window.addEventListener('error', e => { log('ERROR', e.message, (e.filename || '').split('/').pop() + ':' + e.lineno); $('diag').open = true; });
window.addEventListener('unhandledrejection', e => { log('ERROR (promesa)', String(e.reason && (e.reason.stack || e.reason.message) || e.reason)); $('diag').open = true; });
log('versión', document.getElementById('version')?.textContent, navigator.userAgent);
/** Aviso grande justo bajo "Crear malla 3D" (tipo: 'error' | 'info' | null para ocultar). */
function avisar(html, tipo = 'error') {
  const a = $('aviso');
  if (!html) { a.hidden = true; return; }
  a.innerHTML = html; a.className = 'ancho' + (tipo === 'info' ? ' info' : ''); a.hidden = false;
  a.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function focalActual(w, h) {
  if (fotos.length >= 4) return Reconstruir.estimarFocal(fotos.map(f => f.H), w, h).f;
  return 0.8 * Math.max(w, h);
}

function vuelta(el) { return VUELTAS.find(v => el < v.hasta) || VUELTAS[VUELTAS.length - 1]; }
function celda(az, el) {
  const v = vuelta(el);
  return v.id + Math.floor(((az % 360) + 360) % 360 / (360 / v.sectores));
}

// ---------------- cámara ----------------
$('btnCamara').onclick = async () => {
  if (!navigator.mediaDevices?.getUserMedia) {
    mostrar('<span class="malo">Este navegador no permite usar la cámara aquí. La página debe abrirse con https.</span>');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false
    });
    video.srcObject = stream;
    await video.play();
    await layoutListo;
    enVivo = true;
    $('btnFoto').disabled = false;
    $('btnCamara').textContent = 'Cámara abierta';
    prepararLinterna(stream);
    $('btnCamara').disabled = true;
    requestAnimationFrame(cuadro);
  } catch (e) {
    mostrar('<span class="malo">No pude abrir la cámara: ' + e.message + '</span>');
  }
};

let pausa = false;   // mientras se crea la malla no se analiza la cámara
// ---------------- linterna ----------------
let luz = false;
function prepararLinterna(stream) {
  const pista = stream.getVideoTracks()[0];
  const cap = pista.getCapabilities ? pista.getCapabilities() : {};
  log('cámara:', pista.getSettings ? pista.getSettings() : {}, 'linterna disponible:', !!cap.torch);
  if (!cap.torch) return;               // este celular/navegador no deja usar la linterna desde la web
  const b = $('btnLuz');
  b.hidden = false;
  b.onclick = async () => {
    try {
      luz = !luz;
      await pista.applyConstraints({ advanced: [{ torch: luz }] });
      b.textContent = 'Linterna: ' + (luz ? 'encendida' : 'apagada');
    } catch (e) { luz = false; log('linterna falló:', String(e)); avisar('No pude encender la linterna en este celular.'); }
  };
}

function cuadro() {
  if (!enVivo) return;
  if (video.videoWidth && !pausa) {
    const w = video.videoWidth, h = video.videoHeight;
    if (lienzo.width !== w) { lienzo.width = capa.width = w; lienzo.height = capa.height = h; }
    ctx.drawImage(video, 0, 0);
    const r = analizar(video, w, h);
    ultimo = r;
    dibujarCapa(r, w / r.imagen.width);
    if ($('auto').checked && r.util && performance.now() - ultimaFoto > 500 && !tomadas().has(celda(r.pose.azimut, r.pose.elevacion))) {
      guardar(r);
    }
    actualizarEstado(r);
  }
  requestAnimationFrame(cuadro);
}

function analizar(fuente, w, h) {
  const esc = Math.min(1, ANCHO_PROCESO / Math.max(w, h));
  proceso.width = Math.round(w * esc);
  proceso.height = Math.round(h * esc);
  ctxProceso.drawImage(fuente, 0, 0, proceso.width, proceso.height);
  const imagen = ctxProceso.getImageData(0, 0, proceso.width, proceso.height);
  const r = detector.analizar(imagen);
  r.imagen = imagen;
  if (r.H) {
    r.pose = Reconstruir.pose(r.H, focalActual(imagen.width, imagen.height), imagen.width, imagen.height);
    r.util = r.marcadores.length >= 4 && r.errorPx < 3 && r.pose.elevacion > 5;
  }
  return r;
}

function tomadas() { return new Set(fotos.map(f => celda(f.azimut, f.elevacion))); }

/**
 * Guarda una foto. `completa` = { blob (o promesa), ancho, alto } con la foto en
 * resolución completa (la que se exporta para Colab); r.imagen es la versión
 * reducida que usa la app para la malla.
 */
function guardar(r, completa) {
  if (!completa) {
    // cámara en vivo: el lienzo tiene el cuadro completo del video
    completa = { blob: new Promise(res => lienzo.toBlob(res, 'image/jpeg', 0.93)), ancho: lienzo.width, alto: lienzo.height };
  }
  fotos.push({ imagen: r.imagen, H: r.H, azimut: r.pose.azimut, elevacion: r.pose.elevacion, completa });
  ultimaFoto = performance.now();
  // recalcular ángulos de todas con la focal nueva
  if (fotos.length >= 4) {
    const { width: w, height: h } = fotos[0].imagen;
    const f = focalActual(w, h);
    fotos.forEach(ft => { const p = Reconstruir.pose(ft.H, f, w, h); ft.azimut = p.azimut; ft.elevacion = p.elevacion; });
  }
  $('btnMalla').disabled = fotos.length < MIN_FOTOS;
  if (fotos.length === MIN_FOTOS) log('ya hay', MIN_FOTOS, 'fotos: se puede crear la malla');
  dibujarCobertura();
  if (navigator.vibrate) navigator.vibrate(30);
}

$('btnFoto').onclick = () => {
  if (ultimo?.util) guardar(ultimo);
  else mostrar('<span class="meh">No veo bien el pad: acércate o muestra más marcadores.</span>');
};

// ---------------- subir fotos ----------------
$('archivos').onchange = async (ev) => {
  await layoutListo;
  const archivos = [...ev.target.files];
  let malas = 0;
  for (let i = 0; i < archivos.length; i++) {
    mostrar(`Analizando foto ${i + 1} de ${archivos.length}…`);
    const img = await cargarImagen(archivos[i]);
    const r = analizar(img, img.naturalWidth, img.naturalHeight);
    if (r.H && r.marcadores.length >= 3) {
      if (fotos.length && (r.imagen.width !== fotos[0].imagen.width || r.imagen.height !== fotos[0].imagen.height)) { malas++; continue; }
      guardar(r, { blob: archivos[i], ancho: img.naturalWidth, alto: img.naturalHeight });
      lienzo.width = capa.width = img.naturalWidth; lienzo.height = capa.height = img.naturalHeight;
      ctx.drawImage(img, 0, 0);
      dibujarCapa(r, img.naturalWidth / r.imagen.width);
    } else malas++;
    await new Promise(res => setTimeout(res, 0));
  }
  mostrar(`${fotos.length} fotos listas` + (malas ? ` · <span class="meh">${malas} sin pad visible o de otro tamaño (se ignoraron)</span>` : ''));
  ev.target.value = '';
};

function cargarImagen(archivo) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(img.src); res(img); };
    img.onerror = rej;
    img.src = URL.createObjectURL(archivo);
  });
}

// ---------------- dibujo ----------------
let sombrasCache = null, sombrasN = -1;
function sombrasActuales() {
  if (fotos.length < 4) return null;
  if (sombrasN !== fotos.length) {
    sombrasCache = Reconstruir.aprenderSombras(fotos, layout.marcadores.map(m => { const e = m.esquinas; return [e[0][0], e[2][1], e[1][0], e[0][1]]; }));
    sombrasN = fotos.length;
  }
  return sombrasCache;
}

const lienzoMascara = document.createElement('canvas');
function dibujarMascara(r) {
  const m = $('metodo').value === 'nuevo' ? Reconstruir.mascara(r.imagen, r.H, sombrasActuales()) : ReconstruirClasico.mascara(r.imagen, r.H);
  lienzoMascara.width = m.width; lienzoMascara.height = m.height;
  const c = lienzoMascara.getContext('2d'), img = c.createImageData(m.width, m.height);
  for (let i = 0; i < m.datos.length; i++) {
    if (m.datos[i] === 1) { img.data[i * 4] = 255; img.data[i * 4 + 1] = 45; img.data[i * 4 + 2] = 149; img.data[i * 4 + 3] = 150; }
    else if (m.datos[i] === 3) { img.data[i * 4] = 255; img.data[i * 4 + 1] = 204; img.data[i * 4 + 2] = 0; img.data[i * 4 + 3] = 110; }
  }
  c.putImageData(img, 0, 0);
  ctxCapa.drawImage(lienzoMascara, 0, 0, capa.width, capa.height);
}

function dibujarCapa(r, esc) {
  ctxCapa.clearRect(0, 0, capa.width, capa.height);
  if (r.H && $('verMascara').checked) dibujarMascara(r);
  const g = Math.max(2, capa.width / 400);
  ctxCapa.lineWidth = g;
  ctxCapa.strokeStyle = '#4cd964';
  r.marcadores.forEach(m => poligono(m.corners.map(c => [c.x * esc, c.y * esc])));
  if (!r.H) return;
  const P = (x, y) => { const p = Pad.aplicar(r.H, [x, y]); return [p[0] * esc, p[1] * esc]; };
  const a = layout.hoja.ancho / 2, b = layout.hoja.alto / 2;
  ctxCapa.strokeStyle = r.util ? '#2a9df4' : '#ffcc00';
  poligono([P(-a, b), P(a, b), P(a, -b), P(-a, -b)]);
  ctxCapa.strokeStyle = 'rgba(255,204,0,0.9)';
  poligono(Array.from({ length: 48 }, (_, i) => P(60 * Math.cos(i / 24 * Math.PI), 60 * Math.sin(i / 24 * Math.PI))));
}

function poligono(pts) {
  ctxCapa.beginPath();
  pts.forEach((p, i) => i ? ctxCapa.lineTo(p[0], p[1]) : ctxCapa.moveTo(p[0], p[1]));
  ctxCapa.closePath();
  ctxCapa.stroke();
}

/** Tres anillos: afuera = vuelta baja, medio = vuelta media, centro = desde arriba. Verde = foto tomada. */
function dibujarCobertura(actual) {
  const c = ctxCob, W = cobertura.width, cx = W / 2;
  c.clearRect(0, 0, W, W);
  c.fillStyle = 'rgba(0,0,0,0.55)';
  c.beginPath(); c.arc(cx, cx, cx, 0, 2 * Math.PI); c.fill();
  const hechas = tomadas();
  const radios = { b: [cx - 6, cx - 36], m: [cx - 40, cx - 70], a: [cx - 74, cx - 100] };
  VUELTAS.forEach(v => {
    const [rExt, rInt] = radios[v.id];
    for (let s = 0; s < v.sectores; s++) {
      // azimut 0 = eje X del pad (derecha); en pantalla, Y del pad hacia arriba
      const a0 = -(s + 1) * 2 * Math.PI / v.sectores, a1 = -s * 2 * Math.PI / v.sectores;
      c.beginPath();
      c.arc(cx, cx, rExt, a0 + 0.03, a1 - 0.03);
      c.arc(cx, cx, rInt, a1 - 0.03, a0 + 0.03, true);
      c.closePath();
      c.fillStyle = hechas.has(v.id + s) ? '#4cd964' : 'rgba(255,255,255,0.18)';
      c.fill();
    }
  });
  if (actual) {
    const [rExt, rInt] = radios[vuelta(actual.elevacion).id];
    const ang = -actual.azimut * Math.PI / 180, r = (rExt + rInt) / 2;
    c.fillStyle = '#ff2d95';
    c.beginPath(); c.arc(cx + r * Math.cos(ang), cx + r * Math.sin(ang), 10, 0, 2 * Math.PI); c.fill();
  }
  c.fillStyle = '#fff';
  c.font = 'bold 26px system-ui';
  c.textAlign = 'center'; c.textBaseline = 'middle';
  c.fillText(String(fotos.length), cx, cx);
}

function actualizarEstado(r) {
  dibujarCobertura(r.pose);
  const hechas = [...tomadas()];
  let msg = `Fotos: <b>${fotos.length}</b> · ` + VUELTAS.map(v => `${v.nombre} ${hechas.filter(k => k[0] === v.id).length}/${v.sectores}`).join(' · ');
  if (!r.H) msg += '<br><span class="malo">No veo el pad.</span> Aléjate un poco para que se vea la hoja completa.';
  else if (!r.util) msg += '<br><span class="meh">Veo el pad, pero no lo suficiente.</span> Muestra más marcadores.';
  else msg += `<br><span class="ok">Pad OK</span> · estás en la vuelta <b>${vuelta(r.pose.elevacion).nombre}</b> (altura ${Math.round(r.pose.elevacion)}°)`;
  mostrar(msg);
}

// ---------------- malla ----------------
$('btnMalla').onclick = async () => {
  log('tocaste Crear malla 3D con', fotos.length, 'fotos');
  if (fotos.length < MIN_FOTOS) { avisar(`Faltan fotos: hay ${fotos.length} y se necesitan al menos ${MIN_FOTOS}.`); return; }
  mostrar('Creando la malla 3D… en el celular puede tardar entre 10 y 30 segundos.');
  avisar('Creando la malla 3D… puede tardar entre 10 y 30 segundos. No cierres la página.', 'info');
  $('btnMalla').disabled = true;
  pausa = true;
  // dejar que el celular dibuje el aviso antes del cálculo pesado
  await new Promise(res => requestAnimationFrame(() => setTimeout(res, 80)));
  try {
    const t = performance.now();
    log('crear malla:', fotos.length, 'fotos de', fotos[0].imagen.width + 'x' + fotos[0].imagen.height);
    const metodo = $('metodo').value;
    const motor = metodo === 'nuevo' ? Reconstruir : ReconstruirClasico;
    log('método:', metodo);
    const res = motor.reconstruir(fotos.map(f => ({ imagen: f.imagen, H: f.H })), {
      resolucion: 96, log: (...a) => log('  ', ...a),
      excluir: layout.marcadores.map(m => { const e = m.esquinas; return [e[0][0], e[2][1], e[1][0], e[0][1]]; })
    });
    const caja = Reconstruir.caja(res.malla);
    log('malla:', res.malla.caras.length, 'caras,', res.voxeles.llenos, 'vóxeles, lente', Math.round(res.focal.f), res.focal.estimada ? '(estimado)' : '(típico)',
      'modo oscuro', res.modoOscuro, 'medidas', caja.tam.map(v => Math.round(v)), 'en', Math.round(performance.now() - t), 'ms');
    if (!res.malla.caras.length) {
      // se guardan igual las fotos: sirven para mandar el ZIP o rehacer la malla después
      try {
        actual = await guardarEscaneo({ fotos, res, metodo, nombre: 'Escaneo sin malla ' + new Date().toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' }) });
        log('guardado sin malla:', actual.id);
        refrescarLista();
      } catch (e2) { log('no se pudo guardar:', String(e2 && e2.message || e2)); }
      throw new Error('No quedó nada del objeto.' + (actual ? ' Las fotos quedaron guardadas en "Mis escaneos": toca "Descargar ZIP" ahí y mándamelo.' : '') + ' Puede pasar si el objeto es blanco, o del mismo color que la mesa. Activa "Ver lo que detecta": el objeto debería salir en rosado.');
    }
    avisar(res.modoOscuro ? 'El objeto es oscuro y la app lo confundió con sombra, así que lo armé de nuevo con más cuidado. Puede traer un poco de sombra pegada en la base. Para mejorarlo, usa luz pareja y una mesa de color claro (no blanca).' : null, 'info');
    mostrarEnVisor(res.malla);
    try {
      actual = await guardarEscaneo({ fotos, res, metodo });
      log('guardado en el celular:', actual.id);
      refrescarLista();
    } catch (e) {
      actual = null;
      log('no se pudo guardar:', String(e && e.message || e));
    }
    mostrar((actual ? 'Guardado en "Mis escaneos". ' : '<span class="meh">No se pudo guardar en el celular.</span> ') + `Malla lista con ${fotos.length} fotos` + (res.focal.estimada ? '' : ' · <span class="meh">no pude calcular bien el lente; toma fotos más inclinadas</span>'));
  } catch (e) {
    log('ERROR al crear la malla:', String(e && (e.stack || e.message) || e));
    $('diag').open = true;
    mostrar('<span class="malo">No pude crear la malla: ' + e.message + '</span>');
    avisar('<b>No pude crear la malla.</b><br>' + e.message + '<br><small>Abre "Registro" más abajo y mándame una captura.</small>');
  }
  pausa = false;
  $('btnMalla').disabled = fotos.length < MIN_FOTOS;
};

function mostrarEnVisor(malla) {
  ultimaMalla = malla;
  const caja = Reconstruir.caja(malla);
  $('medidas').textContent = `Medidas aprox.: ${caja.tam[0].toFixed(0)} × ${caja.tam[1].toFixed(0)} × ${Math.max(0, caja.max[2]).toFixed(0)} mm · ${malla.caras.length} caras`;
  $('panel3d').classList.add('visible');
  visor?.destruir();
  try {
    visor = mostrarMalla($('visor'), malla, { modo: 'color', log });
  } catch (e) {
    log('visor 3D (WebGL) falló, uso el visor simple:', String(e && e.message || e));
    visor = visorSimple($('visor'), malla);
  }
  marcarModo('color');
  prepararAR(malla);
}

// ---------------- realidad aumentada ----------------
// El USDZ se arma apenas se abre el visor: iPhone solo abre Quick Look si el
// toque abre el archivo de inmediato (sin esperar a que se arme).
let usdz = null, usdzMalla = null;
async function prepararAR(malla) {
  const b = $('btnAR');
  usdz = null; usdzMalla = malla;
  b.disabled = true; b.textContent = 'Preparando realidad aumentada…';
  try {
    const t = performance.now();
    const blob = await usdzDeMalla(malla);
    if (usdzMalla !== malla) return;   // ya se abrió otra malla
    usdz = blob;
    log('AR: USDZ listo,', Math.round(blob.size / 1024), 'KB en', Math.round(performance.now() - t), 'ms; Quick Look', puedeQuickLook() ? 'disponible' : 'no disponible');
    b.disabled = false; b.textContent = 'Ver en mi espacio (AR)';
  } catch (e) {
    log('ERROR al preparar AR:', String(e && (e.stack || e.message) || e));
    b.textContent = 'AR no disponible';
  }
}
$('btnAR').onclick = () => {
  if (!usdz) return;
  if (puedeQuickLook()) { log('AR: abriendo Quick Look'); abrirQuickLook(usdz); }
  else avisarAR();
};
$('btnUsdz').onclick = () => { if (usdz) descargar(usdz, 'matuscan.usdz'); };
function avisarAR() {
  $('medidas').innerHTML = 'Este navegador no abre realidad aumentada de Apple. En iPhone abre la página en Safari, o toca <b>Bajar USDZ</b> y ábrelo desde la app Archivos.';
}

/**
 * Visor de respaldo sin WebGL: dibuja las aristas en un canvas 2D y se gira
 * arrastrando el dedo. Se usa si el celular no puede crear el visor 3D.
 */
function visorSimple(cont, malla) {
  cont.innerHTML = '';
  const c = document.createElement('canvas'), dpr = Math.min(2, window.devicePixelRatio || 1);
  c.style.width = '100%'; c.style.height = '100%'; cont.appendChild(c);
  const W = cont.clientWidth || 360, H = cont.clientHeight || 400;
  c.width = W * dpr; c.height = H * dpr;
  const g = c.getContext('2d');
  const caja = Reconstruir.caja(malla), cen = [0, 1, 2].map(i => (caja.min[i] + caja.max[i]) / 2);
  const esc = 0.8 * Math.min(c.width, c.height) / Math.max(...caja.tam, 1);
  const aristas = [];
  malla.caras.forEach(f => { for (let i = 0; i < 4; i++) { const a = f[i], b = f[(i + 1) % 4]; if (a < b) aristas.push(a, b); } });
  let az = -0.9, el = 0.5;
  function dibujar() {
    g.fillStyle = '#101418'; g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = '#4cd9ff'; g.lineWidth = 1; g.beginPath();
    const ca = Math.cos(az), sa = Math.sin(az), ce = Math.cos(el), se = Math.sin(el);
    const P = malla.vertices.map(v => {
      const x = v[0] - cen[0], y = v[1] - cen[1], z = v[2] - cen[2];
      const xr = ca * x - sa * y, yr = sa * x + ca * y;
      return [c.width / 2 + esc * xr, c.height / 2 - esc * (ce * z - se * yr)];
    });
    for (let i = 0; i < aristas.length; i += 2) { const a = P[aristas[i]], b = P[aristas[i + 1]]; g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); }
    g.stroke();
  }
  let ult = null;
  c.addEventListener('pointerdown', e => { ult = [e.clientX, e.clientY]; c.setPointerCapture(e.pointerId); });
  c.addEventListener('pointermove', e => { if (!ult) return; az += (e.clientX - ult[0]) * 0.01; el = Math.max(-1.5, Math.min(1.5, el + (e.clientY - ult[1]) * 0.01)); ult = [e.clientX, e.clientY]; dibujar(); });
  c.addEventListener('pointerup', () => { ult = null; });
  c.style.touchAction = 'none';
  dibujar();
  return { setModo() {}, destruir() { cont.innerHTML = ''; } };
}

// ---------------- mis escaneos ----------------
async function refrescarLista() {
  let lista = [];
  try { lista = await listarEscaneos(); } catch (e) { return; }
  const cont = $('lista');
  if (!lista.length) { cont.innerHTML = '<p class="vacio">Todavía no hay escaneos guardados.</p>'; return; }
  cont.innerHTML = '';
  lista.forEach(reg => {
    const div = document.createElement('div');
    div.className = 'item';
    const m = reg.medidas.map(v => v.toFixed(0)).join(' × ');
    div.innerHTML = `<span class="info"><b></b>${reg.fotos.length} fotos · ${m} mm</span>
      <button data-a="ver">Ver en 3D</button><button class="sec" data-a="rehacer">Rehacer malla</button><button class="sec" data-a="zip">Descargar ZIP</button><button class="sec" data-a="borrar">Borrar</button>`;
    div.querySelector('b').textContent = reg.nombre;
    div.querySelector('[data-a=ver]').onclick = () => {
      actual = reg;
      if (!reg.malla?.caras?.length) return avisar('Este escaneo no tiene malla. Toca "Descargar ZIP" y mándamelo, o prueba "Rehacer malla".', 'info');
      mostrarEnVisor(reg.malla);
    };
    div.querySelector('[data-a=zip]').onclick = () => bajarZip(reg);
    div.querySelector('[data-a=rehacer]').onclick = async () => {
      const metodo = $('metodo').value;
      avisar(`Rehaciendo "${reg.nombre}" con el método ${metodo === 'nuevo' ? 'nuevo' : 'clásico'} y las fotos guardadas…`, 'info');
      await new Promise(r => requestAnimationFrame(() => setTimeout(r, 80)));
      try {
        log('rehacer', reg.id, 'método', metodo);
        await rehacerEscaneo(reg, metodo === 'nuevo' ? Reconstruir : ReconstruirClasico, { resolucion: 96, log: (...a) => log('  ', ...a),
          excluir: layout.marcadores.map(m => { const e = m.esquinas; return [e[0][0], e[2][1], e[1][0], e[0][1]]; }) });
        avisar(null);
        actual = reg; mostrarEnVisor(reg.malla); refrescarLista();
      } catch (e) {
        log('ERROR al rehacer:', String(e && (e.stack || e.message) || e));
        avisar('<b>No pude rehacer la malla.</b><br>' + e.message);
      }
    };
    div.querySelector('[data-a=borrar]').onclick = async () => {
      if (!confirm(`¿Borrar "${reg.nombre}"? No se puede deshacer.`)) return;
      await borrarEscaneo(reg.id);
      if (actual?.id === reg.id) actual = null;
      refrescarLista();
    };
    cont.appendChild(div);
  });
}

let urlZip = null;
async function bajarZip(reg) {
  if (!reg) return;
  avisar('Preparando el ZIP… puede tardar unos segundos.', 'info');
  mostrar('Preparando el ZIP…');
  try {
    const blob = await zipEscaneo(reg, layout);
    const nombre = 'matuscan_' + reg.id + '.zip';
    log('zip listo', nombre, (blob.size / 1e6).toFixed(1) + ' MB');
    // En iPhone la descarga automática a veces no parte (el toque "venció"
    // mientras se armaba el ZIP): se deja también un botón para tocar.
    if (urlZip) URL.revokeObjectURL(urlZip);
    urlZip = URL.createObjectURL(blob);
    const enlace = `<a class="btn ancho" href="${urlZip}" download="${nombre}" style="display:block;text-align:center;margin-top:8px">Guardar ZIP (${(blob.size / 1e6).toFixed(0)} MB)</a>`;
    avisar('ZIP listo. Si no se descargó solo, toca aquí:' + enlace, 'info');
    mostrar('ZIP listo.' + enlace);
    descargar(blob, nombre);
  } catch (e) {
    log('error zip', e && e.message);
    avisar('<b>No pude armar el ZIP.</b><br>' + (e && e.message ? e.message : e));
    mostrar('No pude armar el ZIP.');
  }
}

function nuevoEscaneo() {
  fotos = [];
  avisar(null);
  actual = null;
  $('btnMalla').disabled = true;
  $('panel3d').classList.remove('visible');
  dibujarCobertura();
  mostrar('Listo: pon otro objeto en el círculo y da las vueltas de nuevo.');
  window.scrollTo(0, 0);
}

function marcarModo(modo) {
  document.querySelectorAll('[data-modo]').forEach(b => b.classList.toggle('activo', b.dataset.modo === modo));
}
document.querySelectorAll('[data-modo]').forEach(b => b.onclick = () => { visor?.setModo(b.dataset.modo); marcarModo(b.dataset.modo); });
$('btnVolver').onclick = () => $('panel3d').classList.remove('visible');
$('btnObj').onclick = () => {
  if (!ultimaMalla) return;
  const url = URL.createObjectURL(new Blob([Reconstruir.aOBJ(ultimaMalla)], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = 'matuscan.obj'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$('btnReiniciar').onclick = nuevoEscaneo;
$('btnNuevo').onclick = nuevoEscaneo;
$('btnZip').onclick = () => bajarZip(actual);
refrescarLista();
dibujarCobertura();
window.matuscan = { fotos: () => fotos, layout: () => layout, verMalla: mostrarEnVisor };   // para diagnóstico desde la consola
