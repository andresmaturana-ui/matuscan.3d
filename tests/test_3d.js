/*
 * Prueba de punta a punta de la reconstrucción 3D con objetos conocidos
 * (una caja con una esfera encima y una "naranja" con un hundido arriba).
 * Renderiza tests/sintetico3d.html en Chromium (Playwright), y verifica que la
 * malla tenga el tamaño de la caja real.
 *
 * Uso:  node tests/test_3d.js [carpeta_para_capturas]
 * Requiere: playwright con chromium, pdftoppm.
 */
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('playwright');

const RAIZ = path.join(__dirname, '..');
const SALIDA = process.argv[2];
const TOL_MM = 5;   // la silueta (visual hull) siempre engorda un poco el objeto

fs.mkdirSync(path.join(__dirname, 'tmp'), { recursive: true });
execFileSync('pdftoppm', ['-r', '150', '-png', '-singlefile', path.join(RAIZ, 'pad', 'pad_carta.pdf'), path.join(__dirname, 'tmp', 'pad')]);

const TIPOS = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const servidor = http.createServer((req, res) => {
  const archivo = path.join(RAIZ, decodeURIComponent(req.url.split('?')[0]));
  if (!archivo.startsWith(RAIZ) || !fs.existsSync(archivo)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TIPOS[path.extname(archivo)] || 'application/octet-stream' });
  fs.createReadStream(archivo).pipe(res);
});

async function probar(navegador, puerto, escena) {
  const pagina = await navegador.newPage({ viewport: { width: 900, height: 700 } });
  pagina.on('pageerror', e => console.log('error en página:', e.message));
  pagina.on('console', m => { if (m.text().startsWith('LOG ')) console.log(m.text()); });
  await pagina.goto(`http://localhost:${puerto}/tests/sintetico3d.html?escena=${escena}&metodo=${process.env.METODO || 'nuevo'}${process.env.FF ? '&ff=' + process.env.FF : ''}`);
  await pagina.waitForFunction(() => window.resultado, null, { timeout: 180000 });
  const r = await pagina.evaluate(() => window.resultado);
  let fallas = 0;
  console.log(`\n--- escena: ${escena} ---`);
  if (!r.ok) {
    console.log('FALLA', r.error);
    return 1;
  }
  const chequear = (ok, texto) => { if (!ok) fallas++; console.log(`${ok ? 'OK   ' : 'FALLA'} ${texto}`); };
  chequear(r.vistasUsadas >= 28, `pad detectado en ${r.vistasUsadas}/30 vistas`);
  const errF = Math.abs(r.focal.f - r.focalReal) / r.focalReal * 100;
  chequear(r.focal.estimada && errF < 5, `focal estimada ${r.focal.f.toFixed(0)} px (real ${r.focalReal.toFixed(0)}, error ${errF.toFixed(1)} %)`);
  if (escena === 'taza') {
    // taza gris oscura lisa sobre mesa gris: se confunde con sombra y con la mesa.
    // Lo mínimo: que la malla no salga vacía y tenga la altura de la taza (puede traer sombra).
    chequear(r.modoOscuro, 'detectó objeto oscuro y reintentó');
    chequear(r.caras > 1000, `la malla no está vacía (${r.caras} caras)`);
    chequear(r.caja.tam[2] > 75 && r.caja.tam[2] < 110, `altura ${r.caja.tam[2].toFixed(1)} mm (real 85, puede sumar sombra)`);
    await pagina.close();
    return fallas;
  }
  ['X', 'Y', 'Z'].forEach((eje, i) => {
    const err = r.caja.tam[i] - r.esperado[i];
    chequear(Math.abs(err) < TOL_MM, `tamaño ${eje}: ${r.caja.tam[i].toFixed(1)} mm (real ${r.esperado[i].toFixed(1)}, ${err >= 0 ? '+' : ''}${err.toFixed(1)})`);
  });
  const cx = (r.caja.min[0] + r.caja.max[0]) / 2, cy = (r.caja.min[1] + r.caja.max[1]) / 2;
  chequear(Math.hypot(cx - r.centroEsperado[0], cy - r.centroEsperado[1]) < 4, `posición del centro (${cx.toFixed(1)}, ${cy.toFixed(1)}) mm`);
  if (r.hundido) {
    // solo con la silueta el centro quedaría a ~70 mm (tapado); tiene que bajar
    chequear(r.hundido.malla < r.hundido.real + 5, `hundido: altura en el centro ${r.hundido.malla.toFixed(1)} mm (real ${r.hundido.real.toFixed(1)}, sin excavar ~70)`);
    chequear(Math.abs(r.borde.malla - r.borde.real) < 4, `borde del hundido: ${r.borde.malla.toFixed(1)} mm (real ${r.borde.real.toFixed(1)}), no se excavó de más`);
  }
  chequear(r.caras > 100, `malla con ${r.vertices} vértices y ${r.caras} caras, ${r.voxeles.excavados} vóxeles excavados (${Math.round(r.ms)} ms)`);
  if (SALIDA) {
    fs.mkdirSync(SALIDA, { recursive: true });
    await pagina.waitForTimeout(500);
    await pagina.locator('#visor').screenshot({ path: path.join(SALIDA, `${escena}_color.png`) });
    await pagina.evaluate(() => window.visor.setModo('alambre'));
    await pagina.waitForTimeout(300);
    await pagina.locator('#visor').screenshot({ path: path.join(SALIDA, `${escena}_alambre.png`) });
    const foto = await pagina.evaluate(() => window.ejemploFoto);
    fs.writeFileSync(path.join(SALIDA, `${escena}_foto.jpg`), Buffer.from(foto.split(',')[1], 'base64'));
    fs.writeFileSync(path.join(SALIDA, `${escena}.obj`), await pagina.evaluate(() => window.obj));
  }
  await pagina.close();
  return fallas;
}

(async () => {
  await new Promise(r => servidor.listen(0, r));
  const puerto = servidor.address().port;
  const navegador = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  let fallas = 0;
  for (const escena of (process.env.ESCENAS || 'caja,sombra,naranja,taza').split(',')) fallas += await probar(navegador, puerto, escena);
  await navegador.close();
  servidor.close();
  console.log(fallas ? `\n${fallas} prueba(s) fallaron` : '\nTodas las pruebas 3D pasaron');
  process.exit(fallas ? 1 : 0);
})();
