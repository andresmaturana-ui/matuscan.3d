#!/usr/bin/env python3
"""Crea "fotos" sintéticas del pad vistas en perspectiva, con la verdad conocida.

Toma pad/pad_carta.pdf, lo rasteriza y lo deforma como si una cámara lo viera
desde distintos ángulos. Guarda imágenes PGM + casos.json con la homografía real
(pad en mm -> pixel de la imagen) para que tests/test_pad.js compare.

Uso:  python3 tests/generar_fotos_sinteticas.py <carpeta_salida>
Requiere: pdftoppm (poppler), numpy, pillow
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

RAIZ = Path(__file__).resolve().parent.parent
PDF = RAIZ / "pad" / "pad_carta.pdf"
DPI = 150
W_MM, H_MM = 215.9, 279.4
FOTO_W, FOTO_H = 1280, 960


def homografia(src, dst):
    A = []
    for (x, y), (u, v) in zip(src, dst):
        A.append([x, y, 1, 0, 0, 0, -u * x, -u * y, -u])
        A.append([0, 0, 0, x, y, 1, -v * x, -v * y, -v])
    _, _, vt = np.linalg.svd(np.array(A, dtype=float))
    H = vt[-1].reshape(3, 3)
    return H / H[2, 2]


def proyectar(H, pts):
    p = H @ np.array([[x, y, 1.0] for x, y in pts]).T
    return [(float(u), float(v)) for u, v in (p[:2] / p[2]).T]


# Dónde caen las 4 esquinas de la hoja (sup-izq, sup-der, inf-der, inf-izq) en la foto.
CASOS = {
    "frontal": [(440, 80), (840, 80), (840, 880), (440, 880)],
    "inclinada": [(470, 150), (830, 140), (1010, 900), (260, 910)],
    "girada_lejos": [(700, 140), (1050, 420), (720, 800), (330, 470)],
    "rasante": [(380, 300), (900, 300), (1180, 820), (100, 820)],
    "con_objeto": [(470, 150), (830, 140), (1010, 900), (260, 910)],
}


def main():
    salida = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/matuscan_fotos")
    salida.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["pdftoppm", "-r", str(DPI), "-gray", "-png", "-singlefile", str(PDF), f"{tmp}/pad"], check=True)
        hoja = Image.open(f"{tmp}/pad.png").convert("L")
    s = DPI / 25.4  # px por mm en el raster

    esquinas_mm = [(-W_MM / 2, H_MM / 2), (W_MM / 2, H_MM / 2), (W_MM / 2, -H_MM / 2), (-W_MM / 2, -H_MM / 2)]
    esquinas_raster = [((x + W_MM / 2) * s, (H_MM / 2 - y) * s) for x, y in esquinas_mm]
    rng = np.random.default_rng(7)
    casos = []
    for nombre, esquinas_foto in CASOS.items():
        H_pad = homografia(esquinas_mm, esquinas_foto)            # mm -> foto
        H_inv_raster = homografia(esquinas_foto, esquinas_raster)  # foto -> raster (lo que pide PIL)
        coef = (H_inv_raster.flatten() / H_inv_raster[2, 2])[:8]
        foto = Image.new("L", (FOTO_W, FOTO_H), 90)                # mesa gris oscura
        hoja_rgba = hoja.convert("LA")
        warp = hoja_rgba.transform((FOTO_W, FOTO_H), Image.Transform.PERSPECTIVE, tuple(coef), Image.Resampling.BILINEAR)
        foto.paste(warp.convert("L"), mask=warp.getchannel("A"))
        if nombre == "con_objeto":
            # un "objeto" que tapa el centro y el marcador 9 completo
            ImageDraw.Draw(foto).polygon(proyectar(H_pad, [(-95, 60), (40, 60), (40, -40), (-95, -40)]), fill=60)
        foto = foto.filter(ImageFilter.GaussianBlur(1.0))
        arr = np.asarray(foto, dtype=np.int16) + rng.normal(0, 4, (FOTO_H, FOTO_W)).astype(np.int16)
        foto = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
        archivo = f"{nombre}.pgm"
        foto.save(salida / archivo)
        casos.append({"nombre": nombre, "archivo": archivo, "H": H_pad.tolist()})
    (salida / "casos.json").write_text(json.dumps(casos, indent=2))
    print(f"OK -> {len(casos)} fotos en {salida}")


if __name__ == "__main__":
    main()
