#!/usr/bin/env python3
"""Prueba del notebook de Colab (colab/matuscan_colab.py) sin GPU.

1. Con fotos sintéticas de la "naranja" (las genera tests/sintetico3d.html; se
   pasan en una carpeta): detección del pad, calibración del lente y
   triangulación. Los puntos 3D deben caer sobre la esfera real (r = 35 mm).
2. Mallado: con una nube densa sintética de la naranja (lo que entregaría el
   estéreo denso en GPU) se arma la malla y se verifican sus medidas, y se
   separa en 3 colores para impresión.

Uso:  python3 tests/test_colab.py <carpeta_con_fotos_naranja>
Requiere: opencv-python-headless, pycolmap, trimesh, scipy, networkx, lxml.
"""
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'colab'))
import matuscan_colab as mc  # noqa: E402

fallas = 0


def revisar(cond, texto):
    global fallas
    print(('OK   ' if cond else 'FALLA') + ' ' + texto)
    fallas += 0 if cond else 1


def altura_naranja(rho, R=35, hondo=10, rh=14):
    z = R + np.sqrt(np.maximum(0, R ** 2 - rho ** 2))
    return np.where(rho < rh, z - hondo * (1 + np.cos(np.pi * rho / rh)) / 2, z)


def nube_naranja(n=150000, ruido=0.3, semilla=1):
    rng = np.random.default_rng(semilla)
    v = rng.normal(size=(n, 3))
    v /= np.linalg.norm(v, axis=1, keepdims=True)
    P = v * 35 + [0, 0, 35]
    rho = np.hypot(P[:, 0], P[:, 1])
    arriba = P[:, 2] > 35
    P[arriba, 2] = altura_naranja(rho[arriba])
    P = P[P[:, 2] > 4]                       # la parte de abajo no se ve en las fotos
    P += rng.normal(scale=ruido, size=P.shape)
    col = np.where(rng.random((len(P), 1)) < 0.7, [232, 130, 12], [150, 60, 0]).astype(np.uint8)
    col[P[:, 1] > 15] = [40, 160, 40]        # una franja verde, para probar los colores
    # la hoja: puntos en z~0 alrededor
    H = np.c_[rng.uniform(-100, 100, (40000, 2)), rng.normal(scale=0.3, size=40000)]
    return np.vstack([P, H]), np.vstack([col, np.full((len(H), 3), 245)]).astype(np.uint8)


carpeta = sys.argv[1] if len(sys.argv) > 1 else None
layout = mc.cargar_layout()
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    if carpeta:
        print('--- fotos sintéticas -> poses y puntos ---')
        archivos = sorted(Path(carpeta).glob('*.jpg'))
        vistas, _ = mc.preparar_vistas(archivos, tmp, layout)
        K, dist, err = mc.calibrar(vistas)
        revisar(len(vistas) >= 28, f'pad detectado en {len(vistas)} de {len(archivos)} fotos')
        focal_real = 360 / np.tan(np.radians(25))
        revisar(abs(K[0, 0] - focal_real) / focal_real < 0.02, f'focal {K[0, 0]:.0f} px (real {focal_real:.0f})')
        nube, rec = mc.reconstruir(vistas, K, dist, tmp / 'rec')
        P = np.array([p.xyz for p in rec.points3D.values()])
        P = P[P[:, 2] > 8]
        r = np.linalg.norm(P - [0, 0, 35], axis=1)
        lados = P[P[:, 2] < 55]
        r_l = np.linalg.norm(lados - [0, 0, 35], axis=1)
        revisar(len(P) > 300, f'{len(P)} puntos sobre el objeto')
        revisar(abs(np.median(r_l) - 35) < 0.5, f'radio de la naranja {np.median(r_l):.2f} mm (real 35)')
    print('--- nube densa sintética -> malla ---')
    P, col = nube_naranja()
    ply = tmp / 'nube.ply'
    mc.escribir_ply_puntos(ply, P, col)
    malla = mc.mallar(ply, layout, tmp / 'salida', 'naranja')
    tam = malla.bounds[1] - malla.bounds[0]
    revisar(abs(tam[0] - 70) < 3 and abs(tam[1] - 70) < 3, f'ancho {tam[0]:.1f} x {tam[1]:.1f} mm (real 70 x 70)')
    revisar(abs(tam[2] - altura_naranja(14.0)) < 3, f'alto {tam[2]:.1f} mm (real {float(altura_naranja(14.0)):.1f})')
    v = malla.vertices
    centro = v[np.hypot(v[:, 0], v[:, 1]) < 2][:, 2].max()
    revisar(abs(centro - 60) < 3, f'fondo del hundido a {centro:.1f} mm (real 60)')
    revisar(malla.is_watertight, 'malla cerrada (sirve para imprimir)')
    colores, _ = mc.separar_colores(malla, 3, tmp / 'salida', 'naranja')
    verde = [c for c in colores if int(c['color'][3:5], 16) > int(c['color'][1:3], 16)]
    revisar(len(colores) == 3 and len(verde) == 1, 'separó 3 colores y uno es la franja verde')
    revisar((tmp / 'salida' / 'naranja_colores.3mf').exists(), 'escribió el .3mf para impresión multicolor')

print('\nTODO OK' if not fallas else f'\n{fallas} FALLAS')
sys.exit(1 if fallas else 0)
