/*
 * Pruebas del pad: detecta los marcadores en las fotos sintéticas y verifica
 * que la medición en mm sobre la hoja sea correcta.
 *
 * Uso:  node tests/test_pad.js <carpeta con casos.json y .pgm>
 */
'use strict';
const fs = require('fs');
const path = require('path');
const Pad = require('../web/pad.js');

const carpeta = process.argv[2] || '/tmp/matuscan_fotos';
const layout = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'pad', 'pad_layout.json'), 'utf8'));
const casos = JSON.parse(fs.readFileSync(path.join(carpeta, 'casos.json'), 'utf8'));
const detector = Pad.crearDetector(layout);

/** Lee un PGM binario (P5) y lo devuelve como imagen RGBA para js-aruco2. */
function leerPGM(archivo) {
  const buf = fs.readFileSync(archivo);
  const tokens = [];
  let i = 0;
  while (tokens.length < 4) {
    while (/\s/.test(String.fromCharCode(buf[i]))) i++;
    if (buf[i] === 0x23) { while (buf[i] !== 0x0a) i++; continue; }
    let t = '';
    while (!/\s/.test(String.fromCharCode(buf[i]))) t += String.fromCharCode(buf[i++]);
    tokens.push(t);
  }
  i++;
  const [magic, w, h] = [tokens[0], +tokens[1], +tokens[2]];
  if (magic !== 'P5') throw new Error('Solo PGM P5');
  const data = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    const g = buf[i + p];
    data[p * 4] = data[p * 4 + 1] = data[p * 4 + 2] = g;
    data[p * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}

// Puntos de control sobre la hoja (mm): centro, extremos de la regla de 100 mm, borde del círculo.
const CONTROL = [[0, 0], [-50, -82], [50, -82], [60, 0], [0, 60], [-60, 0]];
const TOL_MM = 1.0;          // error máximo aceptado al ubicar un punto en la hoja
const TOL_REGLA_MM = 0.5;    // error máximo al medir la regla de 100 mm

let fallas = 0;
for (const caso of casos) {
  const img = leerPGM(path.join(carpeta, caso.archivo));
  const t0 = Date.now();
  const r = detector.analizar(img);
  const ms = Date.now() - t0;
  const ids = r.marcadores.map(m => m.id).sort((a, b) => a - b);
  const problemas = [];
  if (!r.H) {
    problemas.push('no se pudo calcular la homografía');
  } else {
    let peor = 0;
    for (const p of CONTROL) {
      const enFoto = Pad.aplicar(caso.H, p);
      const vuelta = Pad.aplicar(r.Hinv, enFoto);
      peor = Math.max(peor, Math.hypot(vuelta[0] - p[0], vuelta[1] - p[1]));
    }
    const regla = Pad.medirMm(r.Hinv, Pad.aplicar(caso.H, [-50, -82]), Pad.aplicar(caso.H, [50, -82]));
    if (peor > TOL_MM) problemas.push(`error de posición ${peor.toFixed(2)} mm > ${TOL_MM}`);
    if (Math.abs(regla - 100) > TOL_REGLA_MM) problemas.push(`regla mide ${regla.toFixed(2)} mm`);
    caso.resumen = `peor punto ${peor.toFixed(2)} mm, regla ${regla.toFixed(2)} mm, reproyección ${r.errorPx.toFixed(2)} px`;
  }
  const minimo = caso.nombre === 'con_objeto' ? 4 : layout.marcadores.length;
  if (ids.length < minimo) problemas.push(`solo ${ids.length} marcadores (mínimo ${minimo})`);
  if (caso.nombre === 'con_objeto' && ids.includes(9)) problemas.push('detectó el marcador 9 que está tapado');

  const ok = problemas.length === 0;
  if (!ok) fallas++;
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${caso.nombre.padEnd(13)} marcadores [${ids.join(',')}] ${caso.resumen || ''} (${ms} ms)`);
  problemas.forEach(p => console.log('      - ' + p));
}

// Prueba unitaria de la homografía con datos exactos
(function () {
  const H = [[1.2, 0.1, 300], [-0.05, 0.9, 200], [0.0004, 0.0002, 1]];
  const src = [[0, 0], [100, 0], [100, 100], [0, 100], [50, 20], [10, 80]];
  const est = Pad.homografia(src, src.map(p => Pad.aplicar(H, p)));
  const p = Pad.aplicar(est, [33, 66]), q = Pad.aplicar(H, [33, 66]);
  const err = Math.hypot(p[0] - q[0], p[1] - q[1]);
  const ok = err < 1e-6;
  if (!ok) fallas++;
  console.log(`${ok ? 'OK   ' : 'FALLA'} homografía exacta (error ${err.toExponential(1)} px)`);
})();

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : '\nTodas las pruebas pasaron');
process.exit(fallas ? 1 : 0);
