/*
 * matuscan.3d - reconstrucción 3D por siluetas ("visual hull") usando el pad.
 *
 * Pasos:
 *  1. Cada foto trae su homografía H (pad en mm -> pixel). Con todas juntas se
 *     estima la distancia focal de la cámara y la pose (R, t) de cada foto.
 *  2. En cada foto se separa el objeto del papel blanco (máscara de silueta).
 *  3. Se recorre una grilla de vóxeles sobre el círculo del pad: un vóxel que en
 *     alguna foto cae sobre papel se elimina ("tallado").
 *  4. El volumen que queda se convierte en malla con Surface Nets (cuadriláteros).
 *
 * Funciona en el navegador y en Node (sin dependencias).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Reconstruir = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------- álgebra mínima ----------------
  function cruz(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function norma(a) { return Math.hypot(a[0], a[1], a[2]); }
  function escalar(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
  function suma(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
  function resta(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function unit(a) { return escalar(a, 1 / norma(a)); }
  function col(H, j) { return [H[0][j], H[1][j], H[2][j]]; }

  /** Lleva el punto principal (centro de la imagen) al origen. */
  function centrar(H, cx, cy) {
    return [
      [H[0][0] - cx * H[2][0], H[0][1] - cx * H[2][1], H[0][2] - cx * H[2][2]],
      [H[1][0] - cy * H[2][0], H[1][1] - cy * H[2][1], H[1][2] - cy * H[2][2]],
      [H[2][0], H[2][1], H[2][2]]
    ];
  }

  /**
   * Estima la focal (px) a partir de varias homografías del pad, suponiendo
   * píxeles cuadrados y punto principal en el centro. Busca la focal con la que
   * las columnas de K⁻¹H quedan más perpendiculares y del mismo largo (como
   * deben ser las de una rotación). Si las fotos no dan información (todas de
   * frente) devuelve un valor típico de celular.
   */
  function estimarFocal(Hs, ancho, alto) {
    var cx = ancho / 2, cy = alto / 2, D = Math.max(ancho, alto);
    var Hc = Hs.map(function (H) { return centrar(H, cx, cy); });
    function costo(f) {
      var c = 0;
      Hc.forEach(function (H) {
        var m1 = [H[0][0] / f, H[1][0] / f, H[2][0]], m2 = [H[0][1] / f, H[1][1] / f, H[2][1]];
        var n1 = norma(m1), n2 = norma(m2);
        var cos = (m1[0] * m2[0] + m1[1] * m2[1] + m1[2] * m2[2]) / (n1 * n2);
        var r = (n1 - n2) / (n1 + n2);
        c += cos * cos + r * r;
      });
      return c / Hc.length;
    }
    var mejor = null, lo = Math.log(0.4 * D), hi = Math.log(3 * D), i;
    for (i = 0; i <= 200; i++) {
      var f = Math.exp(lo + (hi - lo) * i / 200), c = costo(f);
      if (!mejor || c < mejor.c) mejor = { f: f, c: c };
    }
    // refinamiento con sección dorada alrededor del mejor
    var a = mejor.f * 0.97, b = mejor.f * 1.03, g = (Math.sqrt(5) - 1) / 2;
    for (i = 0; i < 40; i++) {
      var x1 = b - g * (b - a), x2 = a + g * (b - a);
      if (costo(x1) < costo(x2)) b = x2; else a = x1;
    }
    var fOpt = (a + b) / 2;
    // ¿la curva tiene un mínimo claro? (si todas las fotos son de frente, es plana)
    var claro = costo(fOpt * 0.8) > costo(fOpt) * 1.5 && costo(fOpt * 1.25) > costo(fOpt) * 1.5;
    var enBorde = fOpt < 0.42 * D || fOpt > 2.9 * D;
    if (!claro || enBorde) return { f: 0.8 * D, estimada: false };
    return { f: fOpt, estimada: true };
  }

  /** Pose de la cámara a partir de H (pad mm -> px). X_cam = R X_pad + t. */
  function pose(H0, f, ancho, alto) {
    var H = centrar(H0, ancho / 2, alto / 2);
    var m1 = [H[0][0] / f, H[1][0] / f, H[2][0]];
    var m2 = [H[0][1] / f, H[1][1] / f, H[2][1]];
    var m3 = [H[0][2] / f, H[1][2] / f, H[2][2]];
    var lam = 2 / (norma(m1) + norma(m2));
    if (m3[2] * lam < 0) lam = -lam;          // el pad tiene que quedar delante de la cámara
    var r1 = escalar(m1, lam), r2 = escalar(m2, lam), t = escalar(m3, lam);
    // ortonormalizar r1, r2 de forma simétrica
    var c = unit(suma(r1, r2)), d = unit(resta(r1, r2));
    r1 = escalar(suma(c, d), Math.SQRT1_2);
    r2 = escalar(resta(c, d), Math.SQRT1_2);
    var r3 = cruz(r1, r2);
    var R = [[r1[0], r2[0], r3[0]], [r1[1], r2[1], r3[1]], [r1[2], r2[2], r3[2]]];
    // posición de la cámara en el pad: C = -R' t
    var C = [
      -(R[0][0] * t[0] + R[1][0] * t[1] + R[2][0] * t[2]),
      -(R[0][1] * t[0] + R[1][1] * t[1] + R[2][1] * t[2]),
      -(R[0][2] * t[0] + R[1][2] * t[1] + R[2][2] * t[2])
    ];
    return { R: R, t: t, f: f, cx: ancho / 2, cy: alto / 2, C: C,
      azimut: Math.atan2(C[1], C[0]) * 180 / Math.PI,
      elevacion: Math.atan2(C[2], Math.hypot(C[0], C[1])) * 180 / Math.PI };
  }

  function proyectar(p, X) {
    var R = p.R, t = p.t;
    var x = R[0][0] * X[0] + R[0][1] * X[1] + R[0][2] * X[2] + t[0];
    var y = R[1][0] * X[0] + R[1][1] * X[1] + R[1][2] * X[2] + t[1];
    var z = R[2][0] * X[0] + R[2][1] * X[1] + R[2][2] * X[2] + t[2];
    return [p.f * x / z + p.cx, p.f * y / z + p.cy, z];
  }

  var HOJA_W = 215.9, HOJA_H = 279.4;

  function inv3(m) {
    var a = m[0][0], b = m[0][1], c = m[0][2], d = m[1][0], e = m[1][1], f = m[1][2], g = m[2][0], h = m[2][1], k = m[2][2];
    var A = e * k - f * h, B = -(d * k - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
    return [
      [A / det, -(b * k - c * h) / det, (b * f - c * e) / det],
      [B / det, (a * k - c * g) / det, -(a * f - c * d) / det],
      [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]
    ];
  }

  function aplicarH(H, x, y) {
    var w = H[2][0] * x + H[2][1] * y + H[2][2];
    return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
  }

  // ---------------- silueta ----------------
  /**
   * Máscara del objeto (1 = objeto, 0 = papel) para una imagen RGBA.
   * El papel es claro y poco saturado; las líneas finas impresas se eliminan
   * con una apertura morfológica.
   */
  function mascara(img, H) {
    var w = img.width, h = img.height, d = img.data, n = w * h;
    var lum = new Float32Array(n), sat = new Float32Array(n), i;
    for (i = 0; i < n; i++) {
      var r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      sat[i] = mx > 0 ? (mx - mn) / mx : 0;
    }
    // brillo del papel: muestras en zonas blancas conocidas del pad
    var muestras = [];
    for (var a = 0; a < 360; a += 30) {
      var rad = a * Math.PI / 180;
      [68, 45].forEach(function (rr) {
        var p = aplicarH(H, rr * Math.cos(rad), rr * Math.sin(rad));
        var px = Math.round(p[0]), py = Math.round(p[1]);
        if (px >= 0 && py >= 0 && px < w && py < h) muestras.push(lum[py * w + px]);
      });
    }
    muestras.sort(function (x, y) { return x - y; });
    var papel = muestras.length ? muestras[Math.floor(muestras.length * 0.75)] : 200;
    var umbral = 0.72 * papel;

    // Lo que queda fuera de la hoja (la mesa) no sabemos si es objeto o fondo:
    // se marca como 2 ("no sé") y esa foto no opina sobre ese vóxel.
    var Hi = inv3(H), A = HOJA_W / 2 - 1, B = HOJA_H / 2 - 1;
    var obj = new Uint8Array(n), fuera = new Uint8Array(n), x, y;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      i = y * w + x;
      var q = aplicarH(Hi, x, y);
      if (q[0] < -A || q[0] > A || q[1] < -B || q[1] > B) { fuera[i] = 1; continue; }
      obj[i] = esObjeto(lum[i], sat[i], papel) ? 1 : 0;
    }
    var radio = Math.max(1, Math.round(Math.max(w, h) / 400));
    obj = erosion(obj, w, h, radio);
    obj = dilatacion(obj, w, h, radio);
    // Fuera de la hoja: si el color se parece al de la mesa (muestreada justo
    // alrededor de la hoja) es fondo; si no, "no sé" (2).
    var mesa = colorMesa(img, H, obj, fuera);
    for (i = 0; i < n; i++) {
      if (!fuera[i]) continue;
      obj[i] = mesa[((d[i * 4] >> 4) << 8) | ((d[i * 4 + 1] >> 4) << 4) | (d[i * 4 + 2] >> 4)] ? 0 : 2;
    }
    return { datos: obj, width: w, height: h, papel: papel };
  }

  /**
   * Tabla (16x16x16) de los colores de la mesa, muestreada alrededor de la hoja.
   * Se quitan los colores que tiene el objeto sobre el círculo, porque el objeto
   * puede tapar el borde de la hoja en algunas fotos.
   */
  function colorMesa(img, H, obj, fuera) {
    var w = img.width, h = img.height, d = img.data, tabla = new Uint8Array(4096), puntos = [], t, k;
    var A = HOJA_W / 2, B = HOJA_H / 2;
    [6, 14, 24].forEach(function (s) {
      for (t = -A - s; t <= A + s; t += 4) { puntos.push([t, B + s]); puntos.push([t, -B - s]); }
      for (t = -B - s; t <= B + s; t += 4) { puntos.push([A + s, t]); puntos.push([-A - s, t]); }
    });
    var cuenta = new Uint16Array(4096), total = 0;
    puntos.forEach(function (p) {
      var q = aplicarH(H, p[0], p[1]), x = Math.round(q[0]), y = Math.round(q[1]);
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      k = (y * w + x) * 4;
      cuenta[((d[k] >> 4) << 8) | ((d[k + 1] >> 4) << 4) | (d[k + 2] >> 4)]++;
      total++;
    });
    // colores del objeto: píxeles "objeto" sobre la hoja, sin contar el negro
    // de los marcadores impresos
    var delObjeto = new Uint32Array(4096), nObj = 0, x, y;
    for (y = 0; y < h; y += 2) for (x = 0; x < w; x += 2) {
      k = y * w + x;
      if (obj[k] !== 1 || fuera[k]) continue;
      var R0 = d[k * 4], G0 = d[k * 4 + 1], B0 = d[k * 4 + 2], M0 = Math.max(R0, G0, B0);
      if (M0 < 90 && (M0 - Math.min(R0, G0, B0)) < 0.25 * M0 + 8) continue;
      delObjeto[((d[k * 4] >> 4) << 8) | ((d[k * 4 + 1] >> 4) << 4) | (d[k * 4 + 2] >> 4)]++;
      nObj++;
    }
    var minObj = Math.max(3, nObj * 0.002);
    var minimo = Math.max(2, total * 0.01);
    for (var b = 0; b < 4096; b++) {
      if (cuenta[b] < minimo || delObjeto[b] >= minObj) continue;
      var r = b >> 8, g = (b >> 4) & 15, bl = b & 15;
      for (var dr = -1; dr <= 1; dr++) for (var dg = -1; dg <= 1; dg++) for (var db = -1; db <= 1; db++) {
        var rr = r + dr, gg = g + dg, bb = bl + db;
        if (rr < 0 || gg < 0 || bb < 0 || rr > 15 || gg > 15 || bb > 15) continue;
        tabla[(rr << 8) | (gg << 4) | bb] = 1;
      }
    }
    return tabla;
  }

  /**
   * Papel iluminado: claro y gris. Papel en sombra: más oscuro pero igual de
   * gris (la sombra no le cambia el color). Lo que tiene color, o es muy oscuro
   * (como el negro de los marcadores), es objeto.
   */
  function esObjeto(l, s, papel) {
    if (s > 0.28) return true;
    if (l >= 0.72 * papel) return false;
    if (s < 0.16 && l >= 0.38 * papel) return false;   // sombra sobre el papel
    return true;
  }

  function morfologia(src, w, h, r, esErosion) {
    // separable: horizontal y luego vertical
    var tmp = new Uint8Array(w * h), dst = new Uint8Array(w * h), x, y, k;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var v = esErosion ? 1 : 0;
      for (k = -r; k <= r; k++) {
        var xx = Math.min(w - 1, Math.max(0, x + k)), s = src[y * w + xx];
        if (esErosion ? !s : s) { v = esErosion ? 0 : 1; break; }
      }
      tmp[y * w + x] = v;
    }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var v2 = esErosion ? 1 : 0;
      for (k = -r; k <= r; k++) {
        var yy = Math.min(h - 1, Math.max(0, y + k)), s2 = tmp[yy * w + x];
        if (esErosion ? !s2 : s2) { v2 = esErosion ? 0 : 1; break; }
      }
      dst[y * w + x] = v2;
    }
    return dst;
  }
  function erosion(m, w, h, r) { return morfologia(m, w, h, r, true); }
  function dilatacion(m, w, h, r) { return morfologia(m, w, h, r, false); }

  // ---------------- tallado de vóxeles ----------------
  /**
   * vistas: [{ imagen: {width,height,data}, H: pad->px en esa imagen }]
   * opciones: { radio (mm), alto (mm), resolucion (vóxeles por lado) }
   */
  function reconstruir(vistas, opciones) {
    opciones = opciones || {};
    var R = opciones.radio || 62, Z = opciones.alto || 130, N = opciones.resolucion || 72;
    if (vistas.length < 3) throw new Error('Se necesitan al menos 3 fotos');
    var W = vistas[0].imagen.width, Hh = vistas[0].imagen.height;
    var foco = opciones.focal ? { f: opciones.focal, estimada: false } : estimarFocal(vistas.map(function (v) { return v.H; }), W, Hh);

    var camaras = vistas.map(function (v) {
      return { pose: pose(v.H, foco.f * v.imagen.width / W, v.imagen.width, v.imagen.height), mascara: mascara(v.imagen, v.H) };
    });

    var nx = N, ny = N, nz = Math.max(8, Math.round(N * Z / (2 * R)));
    var paso = 2 * R / N;
    var ocup = new Float32Array(nx * ny * nz);
    var tolerancia = opciones.tolerancia != null ? opciones.tolerancia : (vistas.length >= 12 ? 1 : 0);
    // un vóxel tiene que verse sobre la hoja en buena parte de las fotos
    var minVistos = Math.max(3, Math.ceil((opciones.fraccionVistas || 0.4) * camaras.length));
    var ix, iy, iz, k;
    for (iz = 0; iz < nz; iz++) {
      var z = (iz + 0.5) * paso;
      for (iy = 0; iy < ny; iy++) {
        var y = -R + (iy + 0.5) * paso;
        for (ix = 0; ix < nx; ix++) {
          var x = -R + (ix + 0.5) * paso;
          if (x * x + y * y > R * R) continue;
          var fallas = 0, vistos = 0;
          for (k = 0; k < camaras.length && fallas <= tolerancia; k++) {
            var cam = camaras[k], m = cam.mascara;
            var p = proyectar(cam.pose, [x, y, z]);
            if (p[2] <= 0) continue;
            var u = Math.round(p[0]), v = Math.round(p[1]);
            if (u < 0 || v < 0 || u >= m.width || v >= m.height) continue;
            var val = m.datos[v * m.width + u];
            if (val === 2) continue;
            vistos++;
            if (!val) fallas++;
          }
          if (fallas <= tolerancia && vistos >= minVistos) ocup[(iz * ny + iy) * nx + ix] = 1;
        }
      }
    }
    var malla = surfaceNets(suavizar(ocup, nx, ny, nz), nx, ny, nz, [-R, -R, 0], paso, 0.5);
    if (opciones.color !== false) colorear(malla, camaras, vistas, paso);
    return {
      malla: malla,
      focal: foco,
      camaras: camaras.map(function (c) { return c.pose; }),
      mascaras: camaras.map(function (c) { return c.mascara; }),
      voxeles: { nx: nx, ny: ny, nz: nz, paso: paso, llenos: contar(ocup) }
    };
  }

  /** Normales por vértice, apuntando hacia afuera. */
  function normales(malla) {
    var n = malla.vertices.map(function () { return [0, 0, 0]; }), V = malla.vertices, cen = [0, 0, 0];
    V.forEach(function (v) { cen[0] += v[0]; cen[1] += v[1]; cen[2] += v[2]; });
    cen = escalar(cen, 1 / Math.max(1, V.length));
    var hacia = 0;
    malla.caras.forEach(function (f) {
      var nf = cruz(resta(V[f[2]], V[f[0]]), resta(V[f[3]], V[f[1]]));
      f.forEach(function (i) { n[i][0] += nf[0]; n[i][1] += nf[1]; n[i][2] += nf[2]; });
      hacia += nf[0] * (V[f[0]][0] - cen[0]) + nf[1] * (V[f[0]][1] - cen[1]) + nf[2] * (V[f[0]][2] - cen[2]);
    });
    var signo = hacia < 0 ? -1 : 1;
    return n.map(function (v) { var l = norma(v) || 1; return escalar(v, signo / l); });
  }

  /**
   * Pinta cada vértice con el color promedio de las fotos donde se ve de frente.
   * La visibilidad se revisa con un mapa de profundidad simple por foto.
   */
  function colorear(malla, camaras, vistas, paso) {
    var V = malla.vertices, N = normales(malla), nv = V.length;
    var suma = new Float32Array(nv * 3), peso = new Float32Array(nv);
    camaras.forEach(function (cam, k) {
      var img = vistas[k].imagen, w = img.width, h = img.height, d = img.data;
      var proy = new Float32Array(nv * 3), prof = new Float32Array(w * h).fill(Infinity), i, dx, dy;
      for (i = 0; i < nv; i++) {
        var p = proyectar(cam.pose, V[i]);
        proy[i * 3] = p[0]; proy[i * 3 + 1] = p[1]; proy[i * 3 + 2] = p[2];
        var u = Math.round(p[0]), v = Math.round(p[1]);
        for (dy = -2; dy <= 2; dy++) for (dx = -2; dx <= 2; dx++) {
          var uu = u + dx, vv = v + dy;
          if (uu < 0 || vv < 0 || uu >= w || vv >= h) continue;
          if (p[2] < prof[vv * w + uu]) prof[vv * w + uu] = p[2];
        }
      }
      var C = cam.pose.C;
      for (i = 0; i < nv; i++) {
        var u2 = Math.round(proy[i * 3]), v2 = Math.round(proy[i * 3 + 1]);
        if (u2 < 0 || v2 < 0 || u2 >= w || v2 >= h) continue;
        if (proy[i * 3 + 2] > prof[v2 * w + u2] + 2 * paso) continue;     // tapado
        var dir = unit(resta(C, V[i]));
        var cos = N[i][0] * dir[0] + N[i][1] * dir[1] + N[i][2] * dir[2];
        if (cos <= 0.2) continue;
        var q = (v2 * w + u2) * 4, pe = cos * cos;
        suma[i * 3] += d[q] * pe; suma[i * 3 + 1] += d[q + 1] * pe; suma[i * 3 + 2] += d[q + 2] * pe;
        peso[i] += pe;
      }
    });
    malla.colores = [];
    for (var i = 0; i < nv; i++) {
      malla.colores.push(peso[i] > 0
        ? [suma[i * 3] / peso[i] / 255, suma[i * 3 + 1] / peso[i] / 255, suma[i * 3 + 2] / peso[i] / 255]
        : [0.5, 0.5, 0.5]);
    }
  }

  function contar(a) { var c = 0; for (var i = 0; i < a.length; i++) if (a[i] > 0.5) c++; return c; }

  /** Suavizado 1-2-1 en cada eje (el piso "continúa" el objeto hacia abajo). */
  function suavizar(a, nx, ny, nz) {
    var tam = [nx, ny, nz], paso = [1, nx, nx * ny], src = a, eje;
    for (eje = 0; eje < 3; eje++) {
      var dst = new Float32Array(src.length), st = paso[eje], n = tam[eje];
      for (var i = 0; i < src.length; i++) {
        var c = Math.floor(i / st) % n;
        var izq = c > 0 ? src[i - st] : (eje === 2 ? src[i] : 0);
        var der = c < n - 1 ? src[i + st] : 0;
        dst[i] = (izq + 2 * src[i] + der) / 4;
      }
      src = dst;
    }
    return src;
  }

  /**
   * Naive Surface Nets: un vértice por celda que cruza la superficie y un
   * cuadrilátero por cada arista que cruza. Devuelve { vertices: [[x,y,z]], caras: [[a,b,c,d]] }.
   * El campo se rodea de ceros para que la malla quede cerrada.
   */
  function surfaceNets(campo, nx, ny, nz, origen, paso, iso) {
    // campo con borde de ceros: dimensiones (nx+2)(ny+2)(nz+2), índice desplazado en 1
    var X = nx + 2, Y = ny + 2, Zc = nz + 2;
    function val(x, y, z) {
      x -= 1; y -= 1; z -= 1;
      if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz) return 0;
      return campo[(z * ny + y) * nx + x];
    }
    var indice = new Int32Array(X * Y * Zc).fill(-1);
    var vertices = [], caras = [];
    var esquinas = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
    var aristas = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    var x, y, z, i;
    for (z = 0; z < Zc - 1; z++) for (y = 0; y < Y - 1; y++) for (x = 0; x < X - 1; x++) {
      var v = [], dentro = 0;
      for (i = 0; i < 8; i++) { v[i] = val(x + esquinas[i][0], y + esquinas[i][1], z + esquinas[i][2]); if (v[i] > iso) dentro++; }
      if (dentro === 0 || dentro === 8) continue;
      var sx = 0, sy = 0, sz = 0, cnt = 0;
      for (i = 0; i < 12; i++) {
        var a = aristas[i][0], b = aristas[i][1];
        if ((v[a] > iso) === (v[b] > iso)) continue;
        var tt = (iso - v[a]) / (v[b] - v[a]);
        sx += esquinas[a][0] + tt * (esquinas[b][0] - esquinas[a][0]);
        sy += esquinas[a][1] + tt * (esquinas[b][1] - esquinas[a][1]);
        sz += esquinas[a][2] + tt * (esquinas[b][2] - esquinas[a][2]);
        cnt++;
      }
      // centro de celda en coordenadas del campo original: (x - 1 + 0.5 + s) -> mm
      indice[(z * Y + y) * X + x] = vertices.length;
      vertices.push([
        origen[0] + (x - 0.5 + sx / cnt) * paso,
        origen[1] + (y - 0.5 + sy / cnt) * paso,
        origen[2] + (z - 0.5 + sz / cnt) * paso
      ]);
    }
    function idx(x, y, z) { return (x < 0 || y < 0 || z < 0) ? -1 : indice[(z * Y + y) * X + x]; }
    for (z = 0; z < Zc - 1; z++) for (y = 0; y < Y - 1; y++) for (x = 0; x < X - 1; x++) {
      var v0 = val(x, y, z) > iso;
      // arista en +x
      if (v0 !== (val(x + 1, y, z) > iso)) quad(v0, idx(x, y - 1, z - 1), idx(x, y, z - 1), idx(x, y, z), idx(x, y - 1, z));
      if (v0 !== (val(x, y + 1, z) > iso)) quad(v0, idx(x - 1, y, z - 1), idx(x - 1, y, z), idx(x, y, z), idx(x, y, z - 1));
      if (v0 !== (val(x, y, z + 1) > iso)) quad(v0, idx(x - 1, y - 1, z), idx(x, y - 1, z), idx(x, y, z), idx(x - 1, y, z));
    }
    function quad(invertir, a, b, c, d) {
      if (a < 0 || b < 0 || c < 0 || d < 0) return;
      caras.push(invertir ? [a, b, c, d] : [d, c, b, a]);
    }
    return { vertices: vertices, caras: caras };
  }

  function aOBJ(malla) {
    var s = '# matuscan.3d - unidades en mm, Z hacia arriba\n';
    malla.vertices.forEach(function (v, i) {
      s += 'v ' + v[0].toFixed(2) + ' ' + v[1].toFixed(2) + ' ' + v[2].toFixed(2);
      if (malla.colores) s += ' ' + malla.colores[i].map(function (c) { return c.toFixed(3); }).join(' ');
      s += '\n';
    });
    malla.caras.forEach(function (f) { s += 'f ' + (f[0] + 1) + ' ' + (f[1] + 1) + ' ' + (f[2] + 1) + ' ' + (f[3] + 1) + '\n'; });
    return s;
  }

  function caja(malla) {
    var mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    malla.vertices.forEach(function (v) { for (var i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], v[i]); mx[i] = Math.max(mx[i], v[i]); } });
    return { min: mn, max: mx, tam: [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]] };
  }

  return {
    estimarFocal: estimarFocal, pose: pose, proyectar: proyectar, mascara: mascara,
    reconstruir: reconstruir, surfaceNets: surfaceNets, aOBJ: aOBJ, caja: caja, normales: normales
  };
});
