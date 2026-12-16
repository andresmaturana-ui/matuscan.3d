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
  function mascara(img, H, sombras) {
    var w = img.width, h = img.height, d = img.data, n = w * h;
    var lum = new Float32Array(n), sat = new Float32Array(n), i;
    for (i = 0; i < n; i++) {
      var r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      sat[i] = mx > 0 ? (mx - mn) / mx : 0;
    }
    // brillo del papel: muestras en zonas blancas conocidas del pad
    var muestras = [], rgbPapel = [];
    for (var a = 0; a < 360; a += 30) {
      var rad = a * Math.PI / 180;
      [68, 45].forEach(function (rr) {
        var p = aplicarH(H, rr * Math.cos(rad), rr * Math.sin(rad));
        var px = Math.round(p[0]), py = Math.round(p[1]);
        if (px >= 0 && py >= 0 && px < w && py < h) { var o = py * w + px; muestras.push(lum[o]); rgbPapel.push([d[o * 4], d[o * 4 + 1], d[o * 4 + 2], lum[o]]); }
      });
    }
    muestras.sort(function (x, y) { return x - y; });
    var papel = muestras.length ? muestras[Math.floor(muestras.length * 0.75)] : 200;
    // tono del papel (color sin brillo), medido en las muestras claras
    var tono = [0, 0, 0], nt = 0;
    rgbPapel.forEach(function (c) {
      if (c[3] < 0.85 * papel) return;
      var t = c[0] + c[1] + c[2] + 1;
      tono[0] += c[0] / t; tono[1] += c[1] / t; tono[2] += c[2] / t; nt++;
    });
    tono = nt ? escalar(tono, 1 / nt) : [1 / 3, 1 / 3, 1 / 3];
    var umbral = 0.72 * papel;

    // Lo que queda fuera de la hoja (la mesa) no sabemos si es objeto o fondo:
    // se marca como 2 ("no sé") y esa foto no opina sobre ese vóxel.
    var Hi = inv3(H), A = HOJA_W / 2 - 1, B = HOJA_H / 2 - 1;
    var obj = new Uint8Array(n), fuera = new Uint8Array(n), duda = new Uint8Array(n), x, y;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      i = y * w + x;
      var q = aplicarH(Hi, x, y);
      if (q[0] < -A || q[0] > A || q[1] < -B || q[1] > B) { fuera[i] = 1; continue; }
      var cls = esObjeto(lum[i], sat[i], papel, d[i * 4], d[i * 4 + 1], d[i * 4 + 2], tono, sombras);
      obj[i] = cls === 1 ? 1 : 0;
      if (cls === 3) duda[i] = 1;
    }
    var radio = Math.max(1, Math.round(Math.max(w, h) / 400));
    obj = erosion(obj, w, h, radio);
    obj = dilatacion(obj, w, h, radio);
    duda = dilatacion(erosion(duda, w, h, radio), w, h, radio);
    for (i = 0; i < n; i++) if (duda[i] && !obj[i]) obj[i] = 3;
    // Fuera de la hoja: si el color se parece al de la mesa (muestreada justo
    // alrededor de la hoja) es fondo; si no, "no sé" (2).
    var mesa = colorMesa(img, H, obj, fuera, Hi);
    for (i = 0; i < n; i++) {
      if (!fuera[i]) continue;
      obj[i] = mesa[((d[i * 4] >> 4) << 8) | ((d[i * 4 + 1] >> 4) << 4) | (d[i * 4 + 2] >> 4)] ? 6 : 2;   // 6 = mesa
    }
    return { datos: obj, width: w, height: h, papel: papel };
  }

  /**
   * Tabla (16x16x16) de los colores de la mesa, muestreada alrededor de la hoja.
   * Se quitan los colores que tiene el objeto sobre el círculo, porque el objeto
   * puede tapar el borde de la hoja en algunas fotos.
   */
  function colorMesa(img, H, obj, fuera, Hi) {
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
      if (!obj[k] || fuera[k]) continue;          // objeto seguro o dudoso (objeto oscuro)
      var R0 = d[k * 4], G0 = d[k * 4 + 1], B0 = d[k * 4 + 2], M0 = Math.max(R0, G0, B0);
      // el negro de los marcadores no cuenta, salvo dentro del círculo del objeto
      // (ahí no hay marcadores: un objeto negro o gris oscuro sí cuenta)
      if (M0 < 90 && (M0 - Math.min(R0, G0, B0)) < 0.25 * M0 + 8) {
        var qp = aplicarH(Hi, x, y);
        if (qp[0] * qp[0] + qp[1] * qp[1] > 62 * 62) continue;
      }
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

  function binTono(r, g, b) {
    var t = r + g + b + 1;
    return (Math.min(63, Math.floor(r / t * 128)) << 6) | Math.min(63, Math.floor(g / t * 128));
  }

  /**
   * Aprende el color de las sombras de esta sesión. Una sombra está pegada al
   * papel: el mismo punto de la hoja se ve oscuro (y del mismo tono) en todas
   * las fotos. Se mira la hoja fuera del círculo del objeto (donde no puede
   * haber objeto apoyado), en celdas de 2 mm, evitando los marcadores impresos.
   * Devuelve una tabla de tonos de sombra (o null si no se ve ninguna sombra).
   */
  function aprenderSombras(vistas, excluir) {
    var CEL = 2, A = HOJA_W / 2 - 3, B = HOJA_H / 2 - 3, celdas = [], x, y;
    for (y = -B; y <= B; y += CEL) for (x = -A; x <= A; x += CEL) {
      if (x * x + y * y < 66 * 66) continue;
      var fuera = (excluir || []).some(function (q) { return x > q[0] - 3 && x < q[2] + 3 && y > q[1] - 3 && y < q[3] + 3; });
      if (!fuera) celdas.push([x, y]);
    }
    var info = vistas.map(function (v) {
      var img = v.imagen, w = img.width, h = img.height, d = img.data;
      var vals = celdas.map(function (c) {
        var q = aplicarH(v.H, c[0], c[1]), px = Math.round(q[0]), py = Math.round(q[1]);
        if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return null;
        var r = 0, g = 0, b = 0;
        for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) { var k = ((py + dy) * w + px + dx) * 4; r += d[k]; g += d[k + 1]; b += d[k + 2]; }
        return [r / 9, g / 9, b / 9, (0.299 * r + 0.587 * g + 0.114 * b) / 9];
      });
      var ls = vals.filter(Boolean).map(function (c) { return c[3]; }).sort(function (a, b) { return a - b; });
      return { vals: vals, papel: ls.length ? ls[Math.floor(ls.length * 0.8)] : 200 };
    });
    var tabla = new Uint8Array(4096), hallados = 0;
    celdas.forEach(function (c, ci) {
      var oscuras = 0, vistas2 = 0, tonos = [];
      info.forEach(function (inf) {
        var v = inf.vals[ci];
        if (!v) return;
        vistas2++;
        var rel = v[3] / inf.papel;
        if (rel < 0.8 && rel > 0.15) { oscuras++; tonos.push(binTono(v[0], v[1], v[2])); }
      });
      // sombra: oscura en casi todas las fotos que la ven
      // (solo se guarda el tono mediano de la celda: en alguna foto el objeto
      // puede tapar la celda y no queremos aprender el color del objeto)
      if (vistas2 >= 3 && oscuras >= 0.8 * vistas2) {
        var rs = tonos.map(function (t) { return t >> 6; }).sort(function (a, b) { return a - b; });
        var gs = tonos.map(function (t) { return t & 63; }).sort(function (a, b) { return a - b; });
        var mid = Math.floor(tonos.length / 2);
        tabla[(rs[mid] << 6) | gs[mid]] = 1;
        hallados++;
      }
    });
    if (hallados < 5) return null;
    // ensanchar un poco cada tono
    var ancha = new Uint8Array(4096);
    for (var t = 0; t < 4096; t++) {
      if (!tabla[t]) continue;
      var r0 = t >> 6, g0 = t & 63;
      for (var dr = -2; dr <= 2; dr++) for (var dg = -2; dg <= 2; dg++) {
        var rr = r0 + dr, gg = g0 + dg;
        if (rr >= 0 && gg >= 0 && rr < 64 && gg < 64) ancha[(rr << 6) | gg] = 1;
      }
    }
    return ancha;
  }

  /**
   * Papel iluminado: claro y con el tono del papel. Papel en sombra: más oscuro
   * pero con el MISMO tono (la sombra baja el brillo, no cambia el color), aunque
   * la luz sea cálida o fría. Lo que tiene otro tono, o es casi negro (como el
   * marco de unos anteojos o los marcadores), es objeto.
   * Limitación: un objeto gris del mismo tono que el papel se confunde con sombra.
   */
  // Devuelve 0 = papel, 1 = objeto, 3 = "puede ser sombra o un objeto oscuro".
  // Lo dudoso no borra vóxeles: la sombra se elimina igual porque desde otras
  // fotos esos vóxeles se ven contra papel iluminado, y un objeto oscuro (del
  // mismo tono que una sombra) no desaparece.
  function esObjeto(l, s, papel, r, g, b, tono, sombras) {
    if (l >= 0.72 * papel && s < 0.28) return 0;
    if (s > 0.45) return 1;                              // con color fuerte: siempre objeto
    var t = r + g + b + 1;
    var dt = Math.abs(r / t - tono[0]) + Math.abs(g / t - tono[1]) + Math.abs(b / t - tono[2]);
    if (l >= 0.22 * papel && dt < 0.06) return 3;        // ¿sombra sobre el papel?
    if (sombras && l >= 0.15 * papel && l < 0.9 * papel && sombras[binTono(r, g, b)]) return 3;  // tono de sombra aprendido
    if (s > 0.28) return 1;
    if (l >= 0.72 * papel) return 0;
    return 1;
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

    var sombras = opciones.sombras === false ? null : aprenderSombras(vistas, opciones.excluir);
    var camaras = vistas.map(function (v) {
      return { pose: pose(v.H, foco.f * v.imagen.width / W, v.imagen.width, v.imagen.height), mascara: mascara(v.imagen, v.H, sombras) };
    });
    resolverDudas(camaras, vistas);

    var nx = N, ny = N, nz = Math.max(8, Math.round(N * Z / (2 * R)));
    var paso = 2 * R / N;
    var ocup = new Float32Array(nx * ny * nz);
    var tolerancia = opciones.tolerancia != null ? opciones.tolerancia : (vistas.length >= 12 ? 1 : 0);
    // un vóxel tiene que verse sobre la hoja en buena parte de las fotos
    var minVistos = Math.max(3, Math.ceil((opciones.fraccionVistas || 0.4) * camaras.length));
    function tallar(oscuro) {
      ocup.fill(0);
      for (var iz = 0; iz < nz; iz++) {
        var z = (iz + 0.5) * paso;
        for (var iy = 0; iy < ny; iy++) {
          var y = -R + (iy + 0.5) * paso;
          for (var ix = 0; ix < nx; ix++) {
            var x = -R + (ix + 0.5) * paso;
            if (x * x + y * y > R * R) continue;
            var fallas = 0, vistos = 0;
            for (var k = 0; k < camaras.length; k++) {
              var cam = camaras[k], m = cam.mascara;
              var p = proyectar(cam.pose, [x, y, z]);
              if (p[2] <= 0) continue;
              var u = Math.round(p[0]), v = Math.round(p[1]);
              if (u < 0 || v < 0 || u >= m.width || v >= m.height) continue;
              var val = m.datos[v * m.width + u];
              if (val === 2) continue;
              vistos++;
              if (!val || (!oscuro && (val === 5 || val === 6))) fallas++;
              else if (val === 6) vistos--;     // modo oscuro: la mesa no opina
            }
            if (fallas <= Math.max(tolerancia, Math.floor((opciones.fraccionFallas != null ? opciones.fraccionFallas : 0.1) * vistos)) && vistos >= minVistos) ocup[(iz * ny + iy) * nx + ix] = 1;
          }
        }
      }
      return contar(ocup);
    }
    // Si casi no queda nada, probablemente el objeto es oscuro y se confundió
    // con sombra: se repite tomando lo dudoso como objeto (puede sumar sombra).
    // Si casi no queda nada (menos de ~3 cm³), el objeto era oscuro y se
    // confundió con sombra: se repite tomando lo dudoso como objeto. Esa malla
    // puede traer algo de la sombra pegada en la base, pero no sale vacía.
    var llenosNormal = tallar(false);
    var modoOscuro = llenosNormal < 3000 / (paso * paso * paso);
    if (modoOscuro) tallar(true);
    if (opciones.log) opciones.log('volumen', llenosNormal, modoOscuro ? 'modo oscuro' : '');
    var piezas = quedarseConPrincipal(ocup, nx, ny, nz);
    if (opciones.log) opciones.log('piezas', piezas);
    var excavados = 0;
    if (opciones.excavar !== false) {
      excavados = excavar(ocup, nx, ny, nz, [-R, -R, 0], paso, camaras, vistas, opciones);
    }
    var malla = surfaceNets(suavizar(ocup, nx, ny, nz), nx, ny, nz, [-R, -R, 0], paso, 0.5);
    if (opciones.color !== false) colorear(malla, camaras, vistas, paso);
    return {
      malla: malla,
      focal: foco,
      camaras: camaras.map(function (c) { return c.pose; }),
      mascaras: camaras.map(function (c) { return c.mascara; }),
      voxeles: { nx: nx, ny: ny, nz: nz, paso: paso, llenos: contar(ocup), excavados: excavados },
      modoOscuro: modoOscuro
    };
  }

  /**
   * Segunda pasada ("space carving" por textura): la silueta no ve los hundidos.
   * Para cada vóxel de la superficie se mira un parche pequeño (3 mm) de la
   * superficie en todas las fotos donde está a la vista. Si el vóxel es parte
   * real del objeto, el dibujo del parche (manchas, poros) se ve igual en todas
   * las fotos. Si está "flotando" sobre un hundido, cada foto ve un pedazo
   * distinto del fondo y el dibujo no coincide: ese vóxel se excava.
   * Se compara con correlación normalizada, así que las diferencias de luz entre
   * fotos no importan. Las zonas sin dibujo (un color parejo) no se tocan.
   * Devuelve cuántos vóxeles se excavaron.
   */
  function excavar(ocup, nx, ny, nz, origen, paso, camaras, vistas, opciones) {
    var maxCapas = Math.round((opciones.profundidadMax || 20) / paso);
    var umbral = opciones.umbralCorrelacion != null ? opciones.umbralCorrelacion : 0.7;
    var MIN_VISTAS = 4, LADO = 5, total = 0;
    var vecinos = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    var nxy = nx * ny;
    function lleno(x, y, z) {
      if (z < 0) return true;                      // debajo está la mesa
      if (x < 0 || y < 0 || x >= nx || y >= ny || z >= nz) return false;
      return ocup[z * nxy + y * nx + x] > 0.5;
    }
    var grises = vistas.map(function (v) { return luminancia(v.imagen); });
    var revisar = null;                            // null = revisar toda la superficie
    var M = LADO * LADO, parche = new Float32Array(M), offs = [];
    for (var a = 0; a < LADO; a++) for (var b = 0; b < LADO; b++) offs.push([(a - (LADO - 1) / 2) * paso * 0.55, (b - (LADO - 1) / 2) * paso * 0.55]);

    for (var capa = 0; capa < maxCapas; capa++) {
      // 1. superficie actual y su normal (hacia los vecinos vacíos)
      var sup = [], x, y, z, k;
      for (z = 0; z < nz; z++) for (y = 0; y < ny; y++) for (x = 0; x < nx; x++) {
        var idx = z * nxy + y * nx + x;
        if (!(ocup[idx] > 0.5)) continue;
        var n = [0, 0, 0], esSup = false;
        for (k = 0; k < 6; k++) {
          var vv = vecinos[k];
          if (!lleno(x + vv[0], y + vv[1], z + vv[2])) { esSup = true; n[0] += vv[0]; n[1] += vv[1]; n[2] += vv[2]; }
        }
        if (!esSup) continue;
        // normal más suave: suma de las direcciones hacia todos los vecinos
        // vacíos en un cubo de 5x5x5
        n = [0, 0, 0];
        for (var c3 = -2; c3 <= 2; c3++) for (var b3 = -2; b3 <= 2; b3++) for (var a3 = -2; a3 <= 2; a3++) {
          if (!lleno(x + a3, y + b3, z + c3)) { n[0] += a3; n[1] += b3; n[2] += c3; }
        }
        var ln = norma(n);
        sup.push({ i: idx, x: x, y: y, z: z, p: [origen[0] + (x + 0.5) * paso, origen[1] + (y + 0.5) * paso, origen[2] + (z + 0.5) * paso],
          n: ln > 0 ? escalar(n, 1 / ln) : [0, 0, 1], suma: new Float32Array(M), c: 0 });
      }
      var candidatos = revisar ? sup.filter(function (sv) { return revisar.has(sv.i); }) : sup;
      if (!candidatos.length) break;
      // ejes del plano tangente de cada candidato
      candidatos.forEach(function (sv) {
        var ref = Math.abs(sv.n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
        sv.e1 = unit(cruz(sv.n, ref)); sv.e2 = cruz(sv.n, sv.e1);
      });
      // 2. en cada foto: profundidad de la superficie (para saber qué se ve) y parches
      camaras.forEach(function (cam, ci) {
        var img = grises[ci], w = img.width, h = img.height, g = img.data;
        var prof = new Float32Array(w * h).fill(Infinity), j, dx, dy;
        for (j = 0; j < sup.length; j++) {
          var q = proyectar(cam.pose, sup[j].p);
          if (q[2] <= 0) continue;
          var rad = Math.max(1, Math.ceil(0.6 * cam.pose.f * paso / q[2]));
          var u0 = Math.round(q[0]), v0 = Math.round(q[1]);
          for (dy = -rad; dy <= rad; dy++) for (dx = -rad; dx <= rad; dx++) {
            var uu = u0 + dx, vv2 = v0 + dy;
            if (uu < 0 || vv2 < 0 || uu >= w || vv2 >= h) continue;
            var o = vv2 * w + uu;
            if (q[2] < prof[o]) prof[o] = q[2];
          }
        }
        var C = cam.pose.C;
        for (j = 0; j < candidatos.length; j++) {
          var sv = candidatos[j], pc = proyectar(cam.pose, sv.p);
          var u = Math.round(pc[0]), v = Math.round(pc[1]);
          if (pc[2] <= 0 || u < 1 || v < 1 || u >= w - 1 || v >= h - 1) continue;
          if (pc[2] > prof[v * w + u] + 1.5 * paso) continue;          // tapado por otra parte
          var dir = unit(resta(C, sv.p));
          if (sv.n[0] * dir[0] + sv.n[1] * dir[1] + sv.n[2] * dir[2] < 0.5) continue;
          var media = 0, m;
          for (m = 0; m < M; m++) {
            var P = [sv.p[0] + offs[m][0] * sv.e1[0] + offs[m][1] * sv.e2[0],
                     sv.p[1] + offs[m][0] * sv.e1[1] + offs[m][1] * sv.e2[1],
                     sv.p[2] + offs[m][0] * sv.e1[2] + offs[m][1] * sv.e2[2]];
            var qq = proyectar(cam.pose, P);
            parche[m] = bilineal(g, w, h, qq[0], qq[1]);
            media += parche[m];
          }
          media /= M;
          var ss = 0;
          for (m = 0; m < M; m++) { parche[m] -= media; ss += parche[m] * parche[m]; }
          var desv = Math.sqrt(ss / M);
          if (desv < 3) continue;                                       // sin dibujo: no opina
          for (m = 0; m < M; m++) sv.suma[m] += parche[m] / (desv * Math.sqrt(M));
          sv.c++;
        }
      });
      // 3. correlación promedio entre fotos: (|Σp|² - n) / (n(n-1))
      var nccDe = new Map();
      candidatos.forEach(function (sv) {
        if (sv.c < MIN_VISTAS) return;
        var s2 = 0;
        for (var m = 0; m < M; m++) s2 += sv.suma[m] * sv.suma[m];
        sv.ncc = (s2 - sv.c) / (sv.c * (sv.c - 1));
        nccDe.set(sv.i, sv.ncc);
      });
      // 4. se excava solo si el vóxel Y sus vecinos no calzan: un hundido es una
      //    zona entera que no calza; un punto suelto suele ser ruido de la foto
      var quitar = [];
      candidatos.forEach(function (sv) {
        if (sv.ncc == null || sv.ncc >= umbral) return;
        var suma = 0, cant = 0;
        for (var dz = -1; dz <= 1; dz++) for (var dy2 = -1; dy2 <= 1; dy2++) for (var dx2 = -1; dx2 <= 1; dx2++) {
          var X = sv.x + dx2, Y = sv.y + dy2, Z = sv.z + dz;
          if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue;
          var v = nccDe.get(Z * nxy + Y * nx + X);
          if (v != null) { suma += v; cant++; }
        }
        if (cant >= 3 && suma / cant < umbral) quitar.push(sv);
      });
      // Si en la primera pasada casi toda la superficie "no calza", el problema
      // no son hundidos sino las fotos (poca textura, desenfoque, pose
      // imprecisa): excavar ahí rompe el objeto en pedazos. Se deja la silueta.
      if (capa === 0) {
        var medidos0 = 0, malos0 = 0;
        candidatos.forEach(function (sv) { if (sv.ncc != null) { medidos0++; if (sv.ncc < umbral) malos0++; } });
        if (medidos0 && malos0 > 0.5 * medidos0) {
          if (opciones.log) opciones.log('excavar: ' + malos0 + ' de ' + medidos0 + ' parches no calzan, no se excava (fotos poco confiables)');
          break;
        }
      }
      if (!quitar.length) break;
      revisar = new Set();
      quitar.forEach(function (sv) {
        ocup[sv.i] = 0;
        for (var dz = -1; dz <= 1; dz++) for (var dy2 = -1; dy2 <= 1; dy2++) for (var dx2 = -1; dx2 <= 1; dx2++) {
          var X = sv.x + dx2, Y = sv.y + dy2, Z = sv.z + dz;
          if (X >= 0 && Y >= 0 && Z >= 0 && X < nx && Y < ny && Z < nz) revisar.add(Z * nxy + Y * nx + X);
        }
      });
      total += quitar.length;
    }
    return total;
  }

  function luminancia(img) {
    var p = promediar(img), n = p.width * p.height, g = new Float32Array(n);
    for (var i = 0; i < n; i++) g[i] = 0.299 * p.data[i * 4] + 0.587 * p.data[i * 4 + 1] + 0.114 * p.data[i * 4 + 2];
    return { width: p.width, height: p.height, data: g };
  }

  function bilineal(g, w, h, x, y) {
    x = Math.min(w - 1.001, Math.max(0, x)); y = Math.min(h - 1.001, Math.max(0, y));
    var x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, k = y0 * w + x0;
    return (g[k] * (1 - fx) + g[k + 1] * fx) * (1 - fy) + (g[k + w] * (1 - fx) + g[k + w + 1] * fx) * fy;
  }

  function promediar(img) {
    var w = img.width, h = img.height, d = img.data, o = new Uint8ClampedArray(d.length), x, y, dx, dy;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var r = 0, g = 0, b = 0, c = 0;
      for (dy = -1; dy <= 1; dy++) for (dx = -1; dx <= 1; dx++) {
        var xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        var k = (yy * w + xx) * 4;
        r += d[k]; g += d[k + 1]; b += d[k + 2]; c++;
      }
      var q = (y * w + x) * 4;
      o[q] = r / c; o[q + 1] = g / c; o[q + 2] = b / c; o[q + 3] = 255;
    }
    return { width: w, height: h, data: o };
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

  /**
   * Decide los píxeles dudosos (3): ¿sombra en el papel u objeto oscuro?
   * Se baja el píxel al plano de la hoja (punto P) y se mira P en las otras
   * fotos. Una sombra está pegada al papel: desde otras fotos P se ve oscuro o
   * tapado, nunca como papel iluminado. Si el píxel era un objeto oscuro, P
   * (el papel detrás del objeto) se ve iluminado desde otros lados.
   * Si P nunca se ve iluminado (sombra, o el papel justo bajo el objeto) el
   * píxel queda como 5 = "probable sombra" y se trata como papel. Un objeto
   * oscuro con su sombra detrás puede quedar casi entero como 5: para ese caso
   * reconstruir() reintenta tratando el 5 como objeto (ver modoOscuro).
   */
  function resolverDudas(camaras, vistas) {
    var Hinv = vistas.map(function (v) { return inv3(v.H); });
    camaras.forEach(function (cam, k) {
      var m = cam.mascara, w = m.width, h = m.height, D = m.datos, x, y, dx, dy;
      for (y = 0; y < h; y += 2) for (x = 0; x < w; x += 2) {
        var i = y * w + x;
        if (D[i] !== 3) continue;
        var P = aplicarH(Hinv[k], x, y), papel = 0, vistas2 = 0;
        for (var j = 0; j < camaras.length; j++) {
          if (j === k) continue;
          var mj = camaras[j].mascara, q = aplicarH(vistas[j].H, P[0], P[1]);
          var u = Math.round(q[0]), v = Math.round(q[1]);
          if (u < 0 || v < 0 || u >= mj.width || v >= mj.height) continue;
          var c = mj.datos[v * mj.width + u];
          if (c === 2 || c === 6) continue;
          vistas2++;
          if (c === 0) papel++;
        }
        papel = papel >= Math.max(2, 0.35 * vistas2) ? 2 : 0;
        var val = papel >= 2 ? 4 : 5;            // 4 = objeto, 5 = no se sabe (provisorio)
        for (dy = 0; dy < 2; dy++) for (dx = 0; dx < 2; dx++) {
          var ii = (y + dy) * w + x + dx;
          if (x + dx < w && y + dy < h && D[ii] === 3) D[ii] = val;
        }
      }
    });
    camaras.forEach(function (cam) {
      var D = cam.mascara.datos;
      for (var i = 0; i < D.length; i++) { if (D[i] === 4) D[i] = 1; else if (D[i] === 3) D[i] = 5; }
    });
  }

  /**
   * Deja la pieza más grande (y las que sean al menos un 15 % de ella): los
   * pedacitos sueltos suelen ser errores de alguna foto. Devuelve cuántas piezas había.
   */
  function quedarseConPrincipal(ocup, nx, ny, nz) {
    var et = new Int32Array(ocup.length), tam = [0], pila = [], n = 0, nxy = nx * ny;
    for (var i = 0; i < ocup.length; i++) {
      if (!ocup[i] || et[i]) continue;
      n++; tam.push(0); et[i] = n; pila.push(i);
      while (pila.length) {
        var j = pila.pop(); tam[n]++;
        var x = j % nx, y = ((j / nx) | 0) % ny, z = (j / nxy) | 0;
        var vec = [x > 0 ? j - 1 : -1, x < nx - 1 ? j + 1 : -1, y > 0 ? j - nx : -1, y < ny - 1 ? j + nx : -1, z > 0 ? j - nxy : -1, z < nz - 1 ? j + nxy : -1];
        for (var k = 0; k < 6; k++) { var q = vec[k]; if (q >= 0 && ocup[q] && !et[q]) { et[q] = n; pila.push(q); } }
      }
    }
    if (n <= 1) return n;
    var mayor = 0;
    for (var c = 1; c <= n; c++) mayor = Math.max(mayor, tam[c]);
    for (i = 0; i < ocup.length; i++) if (ocup[i] && tam[et[i]] < 0.15 * mayor) ocup[i] = 0;
    return n;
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
    estimarFocal: estimarFocal, aprenderSombras: aprenderSombras, pose: pose, proyectar: proyectar, mascara: mascara,
    reconstruir: reconstruir, surfaceNets: surfaceNets, aOBJ: aOBJ, caja: caja, normales: normales
  };
});
