/* matuscan.3d - visor 3D de la malla (alambre / sólido), girable con el dedo. */
import * as THREE from 'three';
import { OrbitControls } from './vendor/three/OrbitControls.js';

/**
 * Muestra una malla { vertices: [[x,y,z]], caras: [[a,b,c,d]] } (mm, Z arriba)
 * dentro de `contenedor`. Devuelve { setModo(modo), destruir() }.
 * modo: 'color' | 'alambre' | 'rayos-x' | 'solido'
 */
export function mostrarMalla(contenedor, malla, opciones = {}) {
  const ancho = contenedor.clientWidth || 640;
  const alto = contenedor.clientHeight || 480;
  const log = opciones.log || (() => {});
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });   // lanza error si no hay WebGL
  renderer.domElement.addEventListener('webglcontextlost', (e) => { e.preventDefault(); log('ERROR: el celular cerró el visor 3D (WebGL perdido)'); });
  log('visor 3D:', ancho + 'x' + alto, 'px,', malla.vertices.length, 'vértices');
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(ancho, alto);
  contenedor.innerHTML = '';
  contenedor.appendChild(renderer.domElement);

  const escena = new THREE.Scene();
  escena.background = new THREE.Color(0x101418);
  const camara = new THREE.PerspectiveCamera(40, ancho / alto, 1, 5000);
  camara.up.set(0, 0, 1);

  // geometría: cada cuadrilátero -> 2 triángulos; aristas solo de los cuadriláteros
  const pos = new Float32Array(malla.vertices.length * 3);
  malla.vertices.forEach((v, i) => { pos[i * 3] = v[0]; pos[i * 3 + 1] = v[1]; pos[i * 3 + 2] = v[2]; });
  const tri = [];
  const lineas = [];
  const vistas = new Set();
  const arista = (a, b) => {
    const k = a < b ? a + '_' + b : b + '_' + a;
    if (!vistas.has(k)) { vistas.add(k); lineas.push(a, b); }
  };
  malla.caras.forEach(([a, b, c, d]) => {
    tri.push(a, b, c, a, c, d);
    arista(a, b); arista(b, c); arista(c, d); arista(d, a);
  });

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (malla.colores) {
    const col = new Float32Array(malla.colores.length * 3);
    malla.colores.forEach((c, i) => { col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; });
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    // los colores vienen de fotos (sRGB): three los quiere lineales
    const c = new THREE.Color();
    for (let i = 0; i < col.length; i += 3) { c.setRGB(col[i], col[i + 1], col[i + 2], THREE.SRGBColorSpace); col[i] = c.r; col[i + 1] = c.g; col[i + 2] = c.b; }
  }
  geo.setIndex(tri);
  geo.computeVertexNormals();
  const solido = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    color: 0xd0d4da, roughness: 0.7, metalness: 0.0, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1
  }));
  const geoLineas = new THREE.BufferGeometry();
  geoLineas.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geoLineas.setIndex(lineas);
  const alambre = new THREE.LineSegments(geoLineas, new THREE.LineBasicMaterial({ color: 0x4cd9ff }));
  escena.add(solido, alambre);

  // referencia: contorno de la hoja carta, círculo y ejes
  const hoja = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-107.95, 139.7, 0), new THREE.Vector3(107.95, 139.7, 0),
    new THREE.Vector3(107.95, -139.7, 0), new THREE.Vector3(-107.95, -139.7, 0)
  ]), new THREE.LineBasicMaterial({ color: 0x666666 }));
  const circulo = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(
    Array.from({ length: 64 }, (_, i) => new THREE.Vector3(60 * Math.cos(i / 32 * Math.PI), 60 * Math.sin(i / 32 * Math.PI), 0))
  ), new THREE.LineBasicMaterial({ color: 0x997a00 }));
  const ejes = new THREE.AxesHelper(30);
  escena.add(hoja, circulo, ejes);

  escena.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.2));
  const sol = new THREE.DirectionalLight(0xffffff, 1.5);
  sol.position.set(200, -300, 400);
  escena.add(sol);

  // encuadre
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const centro = new THREE.Vector3();
  bb.getCenter(centro);
  const radio = Math.max(40, bb.getSize(new THREE.Vector3()).length() / 2);
  const dist = radio / Math.sin(THREE.MathUtils.degToRad(20)) * 1.15;
  const az = THREE.MathUtils.degToRad(opciones.azimut ?? -60), el = THREE.MathUtils.degToRad(opciones.elevacion ?? 30);
  camara.position.set(centro.x + dist * Math.cos(el) * Math.cos(az), centro.y + dist * Math.cos(el) * Math.sin(az), centro.z + dist * Math.sin(el));
  const controles = new OrbitControls(camara, renderer.domElement);
  controles.target.copy(centro);
  controles.enableDamping = true;
  controles.update();

  // 'color':   superficie con los colores de las fotos
  // 'alambre': solo las líneas que se ven de frente (como un dibujo técnico)
  // 'rayos-x': todas las líneas, también las de atrás
  // 'solido':  superficie sombreada gris
  const conColor = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const fondo = new THREE.MeshBasicMaterial({ color: 0x101418, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const sombreado = solido.material;
  function setModo(modo) {
    solido.visible = modo !== 'rayos-x';
    solido.material = modo === 'solido' ? sombreado : modo === 'color' && malla.colores ? conColor : fondo;
    alambre.visible = modo === 'alambre' || modo === 'rayos-x';
  }
  setModo(opciones.modo || 'alambre');

  let vivo = true;
  function bucle() {
    if (!vivo) return;
    controles.update();
    renderer.render(escena, camara);
    requestAnimationFrame(bucle);
  }
  bucle();

  const alRedimensionar = () => {
    const w = contenedor.clientWidth, h = contenedor.clientHeight;
    if (!w || !h) return;
    camara.aspect = w / h; camara.updateProjectionMatrix(); renderer.setSize(w, h);
  };
  window.addEventListener('resize', alRedimensionar);

  return {
    setModo,
    render: () => renderer.render(escena, camara),
    destruir() { vivo = false; window.removeEventListener('resize', alRedimensionar); renderer.dispose(); contenedor.innerHTML = ''; }
  };
}
