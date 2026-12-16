#!/usr/bin/env python3
"""Genera el pad de escaneo tamaño carta (8.5 x 11 in) de matuscan.3d.

Salidas (en esta misma carpeta):
  - pad_carta.pdf     -> para imprimir al 100 % (sin "ajustar a la página")
  - pad_layout.json   -> posición exacta (mm) de cada marcador, la usa la app

Sistema de coordenadas del pad (mm):
  origen en el centro de la hoja, X hacia la derecha, Y hacia arriba
  (hacia el borde superior de la hoja impresa), Z saliendo del papel.

Los marcadores son ArUco del diccionario ARUCO_MIP_36h12 (6x6 bits + borde),
el mismo que detecta la app web con js-aruco2. Los códigos se leen del archivo
vendorizado para que el PDF y el detector nunca se desincronicen.

Uso:  python3 pad/generar_pad.py
Requiere: reportlab
"""
import json
import re
from pathlib import Path

from reportlab.lib.colors import black, white, HexColor
from reportlab.lib.pagesizes import letter
from reportlab.lib.units import mm
from reportlab.pdfgen import canvas

AQUI = Path(__file__).resolve().parent
ARUCO_JS = AQUI.parent / "web" / "vendor" / "js-aruco2" / "aruco.js"

VERSION = "carta-v1"
DICCIONARIO = "ARUCO_MIP_36h12"
HOJA_W = 215.9  # mm (8.5 in)
HOJA_H = 279.4  # mm (11 in)
MARGEN = 10.0   # mm, la mayoría de las impresoras no imprime los 4-5 mm del borde
LADO = 30.0     # mm, lado del marcador (incluye su borde negro)
GRIS = HexColor("#9aa0a6")


def leer_codigos():
    texto = ARUCO_JS.read_text(encoding="utf-8")
    m = re.search(DICCIONARIO + r":\s*\{\s*nBits:\s*(\d+),\s*tau:\s*\d+,\s*codeList:\s*\[([^\]]*)\]", texto)
    if not m:
        raise SystemExit(f"No encontré {DICCIONARIO} en {ARUCO_JS}")
    nbits = int(m.group(1))
    codigos = [bin(int(c.strip(), 16))[2:].zfill(nbits) for c in m.group(2).split(",") if c.strip()]
    return nbits, codigos


def posiciones_marcadores():
    """Centros (mm, coordenadas del pad) de los 10 marcadores del anillo exterior."""
    cx = HOJA_W / 2 - MARGEN - LADO / 2   # 67.95
    cy = HOJA_H / 2 - MARGEN - LADO / 2   # 114.7
    ys_lado = [cy / 3, -cy / 3]           # dos marcadores en cada lado largo
    centros = [
        (-cx, cy), (0.0, cy), (cx, cy),          # fila superior (ids 0,1,2)
        (cx, ys_lado[0]), (cx, ys_lado[1]),      # lado derecho (3,4)
        (cx, -cy), (0.0, -cy), (-cx, -cy),       # fila inferior (5,6,7)
        (-cx, ys_lado[1]), (-cx, ys_lado[0]),    # lado izquierdo (8,9)
    ]
    return centros


def a_pagina(x, y):
    """Coordenadas del pad (mm, origen centro) -> puntos PDF (origen abajo-izq)."""
    return (x + HOJA_W / 2) * mm, (y + HOJA_H / 2) * mm


def dibujar_marcador(c, codigo, nbits, x0, y0):
    """Dibuja el marcador con su esquina superior izquierda en (x0, y0) del pad."""
    n = int(nbits ** 0.5)          # 6
    celda = LADO / (n + 2)         # 3.75 mm
    px, py = a_pagina(x0, y0 - LADO)
    c.setFillColor(black)
    c.rect(px, py, LADO * mm, LADO * mm, stroke=0, fill=1)
    c.setFillColor(white)
    for fila in range(n):
        for col in range(n):
            if codigo[fila * n + col] == "1":
                cx = x0 + (col + 1) * celda
                cy = y0 - (fila + 1) * celda
                qx, qy = a_pagina(cx, cy - celda)
                # un pelo más grande para que no queden líneas finas entre celdas
                c.rect(qx - 0.01, qy - 0.01, celda * mm + 0.02, celda * mm + 0.02, stroke=0, fill=1)


def main():
    nbits, codigos = leer_codigos()
    centros = posiciones_marcadores()
    salida_pdf = AQUI / "pad_carta.pdf"
    c = canvas.Canvas(str(salida_pdf), pagesize=letter)
    c.setTitle("matuscan.3d - pad de escaneo hoja carta")
    c.setAuthor("matuscan.3d")

    layout = {
        "version": VERSION,
        "diccionario": DICCIONARIO,
        "unidades": "mm",
        "hoja": {"ancho": HOJA_W, "alto": HOJA_H, "nombre": "carta (8.5 x 11 in)"},
        "sistema": "origen en el centro de la hoja, X derecha, Y hacia el borde superior, Z sale del papel",
        "lado_marcador": LADO,
        "zona_objeto_radio": 60.0,
        "marcadores": [],
    }

    for mid, (mx, my) in enumerate(centros):
        x0, y0 = mx - LADO / 2, my + LADO / 2   # esquina superior izquierda
        dibujar_marcador(c, codigos[mid], nbits, x0, y0)
        # Orden de esquinas = el de js-aruco2: sup-izq, sup-der, inf-der, inf-izq
        esquinas = [[x0, y0], [x0 + LADO, y0], [x0 + LADO, y0 - LADO], [x0, y0 - LADO]]
        layout["marcadores"].append({
            "id": mid,
            "centro": [round(mx, 3), round(my, 3)],
            "esquinas": [[round(a, 3), round(b, 3)] for a, b in esquinas],
        })
        # número del marcador, chiquito, hacia el centro de la hoja
        c.setFillColor(GRIS)
        c.setFont("Helvetica", 6)
        tx, ty = a_pagina(mx, my - LADO / 2 - 3.2 if my > 0 else my + LADO / 2 + 1.2)
        c.drawCentredString(tx, ty, f"{mid}")

    # --- zona del objeto: círculo, anillo de grados y cruz central ---
    ox, oy = a_pagina(0, 0)
    c.setStrokeColor(GRIS)
    c.setLineWidth(0.6)
    c.circle(ox, oy, 60 * mm)
    c.setDash(2, 2)
    c.circle(ox, oy, 30 * mm)
    c.setDash()
    import math
    for g in range(0, 360, 10):
        largo = 4 if g % 30 == 0 else 2
        a = math.radians(g)
        x1, y1 = a_pagina(60 * math.cos(a), 60 * math.sin(a))
        x2, y2 = a_pagina((60 + largo) * math.cos(a), (60 + largo) * math.sin(a))
        c.line(x1, y1, x2, y2)
    c.setLineWidth(0.4)
    c.line(ox - 6 * mm, oy, ox + 6 * mm, oy)
    c.line(ox, oy - 6 * mm, ox, oy + 6 * mm)

    # ejes X / Y
    c.setStrokeColor(HexColor("#d93025"))
    c.setFillColor(HexColor("#d93025"))
    c.setLineWidth(0.8)
    c.line(ox, oy, ox + 18 * mm, oy)
    c.setFont("Helvetica-Bold", 7)
    c.drawString(ox + 19 * mm, oy - 1 * mm, "X")
    c.setStrokeColor(HexColor("#188038"))
    c.setFillColor(HexColor("#188038"))
    c.line(ox, oy, ox, oy + 18 * mm)
    c.drawString(ox - 1 * mm, oy + 19 * mm, "Y")

    # --- regla de verificación de 100 mm ---
    ry = -82.0
    x_ini, _ = a_pagina(-50, ry)
    x_fin, yr = a_pagina(50, ry)
    c.setStrokeColor(black)
    c.setFillColor(black)
    c.setLineWidth(0.5)
    c.line(x_ini, yr, x_fin, yr)
    for i in range(0, 101):
        largo = 3 if i % 10 == 0 else (2 if i % 5 == 0 else 1)
        xi, _ = a_pagina(-50 + i, ry)
        c.setLineWidth(0.25 if largo == 1 else 0.4)
        c.line(xi, yr, xi, yr + largo * mm)
    c.setFont("Helvetica", 6.5)
    c.drawCentredString(ox, yr - 3.5 * mm, "Esta regla debe medir exactamente 100 mm (10 cm). Si no, reimprime al 100 %.")

    # --- textos ---
    c.setFillColor(black)
    c.setFont("Helvetica-Bold", 9)
    _, ty = a_pagina(0, 92)
    c.drawCentredString(ox, ty, "matuscan.3d  ·  pad de escaneo")
    c.setFont("Helvetica", 6.5)
    c.setFillColor(GRIS)
    _, ty = a_pagina(0, 87.5)
    c.drawCentredString(ox, ty, f"{VERSION} · {DICCIONARIO} · marcadores de {LADO:.0f} mm · imprimir al 100 % (sin ajustar a la página)")
    _, ty = a_pagina(0, -90.5)
    c.drawCentredString(ox, ty, "Pon el objeto dentro del círculo. No tapes los cuadros negros. Papel plano y mate.")

    c.showPage()
    c.save()

    (AQUI / "pad_layout.json").write_text(json.dumps(layout, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"OK -> {salida_pdf.name}, pad_layout.json ({len(centros)} marcadores)")


if __name__ == "__main__":
    main()
