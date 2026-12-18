/* matuscan.3d - ver la malla en tu espacio (realidad aumentada).
 *
 * iPhone/iPad: se arma un archivo USDZ en el teléfono y se abre con AR Quick Look
 * (el visor de realidad aumentada de Apple). El objeto aparece a tamaño real,
 * apoyado en el piso o la mesa que apuntes, y se puede mover y girar con el dedo.
 *
 * Quick Look no usa colores por vértice, así que los colores del escaneo se
 * "hornean" en una textura: cada cuadrilátero de la malla recibe un cuadradito
 * de 4x4 píxeles con sus 4 colores interpolados.
 */
import * as THREE from 'three';
import { USDZExporter } from './vendor/three/exporters/USDZExporter.js';

const CELDA = 4;   // píxeles por lado de cada cuadrilátero en la textura

/** ¿El navegador puede abrir AR Quick Look? (Safari y Chrome en iPhone/iPad) */
export function puedeQuickLook() {
  const a = document.createElement('a');
  return !!(a.relList && a.relList.supports && a.relList.supports('ar'));
}

/**
 * Arma la escena para AR: metros, Y hacia arriba, el objeto centrado y apoyado
 * en el piso. malla = { vertices: [[x,y,z]] mm Z arriba, caras: [[a,b,c,d]], colores?: [[r,g,b]] 0..1 sRGB }
 */
export function mallaParaAR(malla) {
  const n = malla.caras.length;
  if (!n) throw new Error('la malla está vacía');

  // centro en X/Y y base en el piso
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const v of malla.vertices) for (let k = 0; k < 3; k++) { if (v[k] < min[k]) min[k] = v[k]; if (v[k] > max[k]) max[k] = v[k]; }
  const cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2, z0 = min[2];
  // mm, Z arriba  ->  metros, Y arriba (giro de -90° en X: (x, y, z) -> (x, z, -y))
  const P = (v) => [(v[0] - cx) / 1000, (v[2] - z0) / 1000, -(v[1] - cy) / 1000];

  // cada cuadrilátero con sus propios 4 vértices (para poder darle su cuadradito de textura)
  const pos = new Float32Array(n * 4 * 3);
  const uv = new Float32Array(n * 4 * 2);
  const idx = new Uint32Array(n * 6);
  const cols = Math.ceil(Math.sqrt(n));
  let lado = 1;
  while (lado < cols * CELDA) lado *= 2;
  const conColor = !!(malla.colores && malla.colores.length === malla.vertices.length);
  let lienzo = null, px = null, img = null;
  if (conColor) {
    lienzo = document.createElement('canvas');
    lienzo.width = lienzo.height = lado;
    img = lienzo.getContext('2d').createImageData(lado, lado);
    px = img.data;
  }
  // esquinas del cuadradito en el centro de los píxeles de borde (UV con v hacia arriba)
  const esquinas = [[0, 0], [1, 0], [1, 1], [0, 1]];
  malla.caras.forEach((f, i) => {
    const gx = (i % cols) * CELDA, gy = Math.floor(i / cols) * CELDA;
    for (let k = 0; k < 4; k++) {
      const p = P(malla.vertices[f[k]]);
      pos.set(p, (i * 4 + k) * 3);
      const [s, t] = esquinas[k];
      const u = (gx + 0.5 + s * (CELDA - 1)) / lado;
      const vImg = (gy + 0.5 + t * (CELDA - 1)) / lado;   // desde arriba de la imagen
      uv[(i * 4 + k) * 2] = u;
      uv[(i * 4 + k) * 2 + 1] = 1 - vImg;
    }
    idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3], i * 6);
    if (conColor) {
      const c = f.map(j => malla.colores[j]);
      for (let yy = 0; yy < CELDA; yy++) {
        const t = yy / (CELDA - 1);
        for (let xx = 0; xx < CELDA; xx++) {
          const s = xx / (CELDA - 1);
          const o = ((gy + yy) * lado + gx + xx) * 4;
          for (let k = 0; k < 3; k++) {
            const val = (1 - s) * (1 - t) * c[0][k] + s * (1 - t) * c[1][k] + s * t * c[2][k] + (1 - s) * t * c[3][k];
            px[o + k] = Math.max(0, Math.min(255, Math.round(val * 255)));
          }
          px[o + 3] = 255;
        }
      }
    }
  });

  // Quick Look dibuja solo la cara de adelante: las caras deben mirar hacia afuera.
  // Si el volumen con signo sale negativo, la malla está al revés y se da vuelta.
  let vol = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    vol += pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1])
         - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c])
         + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
  }
  if (vol < 0) for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();

  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
  if (conColor) {
    lienzo.getContext('2d').putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(lienzo);
    tex.colorSpace = THREE.SRGBColorSpace;
    material.map = tex;
  } else {
    material.color.set(0xb8bcc4);
  }
  const objeto = new THREE.Mesh(geo, material);
  objeto.name = 'escaneo';
  const escena = new THREE.Scene();
  escena.add(objeto);
  return { escena, lado, invertida: vol < 0, tam: [(max[0] - min[0]), (max[1] - min[1]), (max[2] - min[2])] };
}

/** Devuelve el archivo USDZ (Blob) de la malla. */
export async function usdzDeMalla(malla) {
  const { escena, lado } = mallaParaAR(malla);
  const datos = await new USDZExporter().parseAsync(escena, { quickLookCompatible: true, maxTextureSize: Math.max(1024, lado) });
  return new Blob([datos], { type: 'model/vnd.usdz+zip' });
}

/** Abre AR Quick Look con el archivo USDZ (debe llamarse justo después de un toque). */
export function abrirQuickLook(blob) {
  const a = document.createElement('a');
  a.rel = 'ar';
  a.href = URL.createObjectURL(blob) + '#allowsContentScaling=0';
  a.appendChild(document.createElement('img'));   // Safari exige una imagen dentro del enlace
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 1000);
}
