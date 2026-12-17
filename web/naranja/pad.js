/*
 * matuscan.3d - lógica del pad de escaneo (sirve en el navegador y en Node).
 *
 * Detecta los marcadores ArUco del pad en una imagen y calcula la homografía
 * imagen <-> plano del pad (en mm). Con eso podemos medir en milímetros sobre
 * la hoja y, más adelante, estimar la pose de la cámara para el escaneo 3D.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./vendor/js-aruco2/aruco.js').AR);
  } else {
    root.Pad = factory(root.AR);
  }
})(typeof self !== 'undefined' ? self : this, function (AR) {
  'use strict';

  /** Resuelve A x = b (n x n) por eliminación gaussiana con pivoteo parcial. */
  function resolver(A, b) {
    var n = b.length, i, j, k;
    var M = A.map(function (fila, r) { return fila.concat([b[r]]); });
    for (i = 0; i < n; i++) {
      var piv = i;
      for (k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[piv][i])) piv = k;
      if (Math.abs(M[piv][i]) < 1e-12) return null;
      var tmp = M[i]; M[i] = M[piv]; M[piv] = tmp;
      for (k = i + 1; k < n; k++) {
        var f = M[k][i] / M[i][i];
        for (j = i; j <= n; j++) M[k][j] -= f * M[i][j];
      }
    }
    var x = new Array(n);
    for (i = n - 1; i >= 0; i--) {
      var s = M[i][n];
      for (j = i + 1; j < n; j++) s -= M[i][j] * x[j];
      x[i] = s / M[i][i];
    }
    return x;
  }

  /** Normalización de Hartley: centra y escala puntos para estabilidad numérica. */
  function normalizador(pts) {
    var mx = 0, my = 0, d = 0, i;
    for (i = 0; i < pts.length; i++) { mx += pts[i][0]; my += pts[i][1]; }
    mx /= pts.length; my /= pts.length;
    for (i = 0; i < pts.length; i++) d += Math.hypot(pts[i][0] - mx, pts[i][1] - my);
    d /= pts.length;
    var s = d > 0 ? Math.SQRT2 / d : 1;
    return [[s, 0, -s * mx], [0, s, -s * my], [0, 0, 1]];
  }

  function mul3(A, B) {
    var C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], i, j, k;
    for (i = 0; i < 3; i++) for (j = 0; j < 3; j++) for (k = 0; k < 3; k++) C[i][j] += A[i][k] * B[k][j];
    return C;
  }

  function inv3(m) {
    var a = m[0][0], b = m[0][1], c = m[0][2], d = m[1][0], e = m[1][1], f = m[1][2], g = m[2][0], h = m[2][1], k = m[2][2];
    var A = e * k - f * h, B = -(d * k - f * g), C = d * h - e * g;
    var det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-15) return null;
    return [
      [A / det, -(b * k - c * h) / det, (b * f - c * e) / det],
      [B / det, (a * k - c * g) / det, -(a * f - c * d) / det],
      [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]
    ];
  }

  function aplicar(H, p) {
    var w = H[2][0] * p[0] + H[2][1] * p[1] + H[2][2];
    return [(H[0][0] * p[0] + H[0][1] * p[1] + H[0][2]) / w, (H[1][0] * p[0] + H[1][1] * p[1] + H[1][2]) / w];
  }

  /**
   * Homografía H tal que dst ~ H * src, por mínimos cuadrados (h33 = 1).
   * Necesita al menos 4 correspondencias.
   */
  function homografia(src, dst) {
    if (src.length < 4) return null;
    var Ts = normalizador(src), Td = normalizador(dst);
    var ATA = [], ATb = [], i, j, k;
    for (i = 0; i < 8; i++) { ATA.push([0, 0, 0, 0, 0, 0, 0, 0]); ATb.push(0); }
    for (k = 0; k < src.length; k++) {
      var s = aplicar(Ts, src[k]), d = aplicar(Td, dst[k]);
      var x = s[0], y = s[1], u = d[0], v = d[1];
      var filas = [[x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y]];
      var rhs = [u, v];
      for (var r = 0; r < 2; r++) {
        for (i = 0; i < 8; i++) {
          ATb[i] += filas[r][i] * rhs[r];
          for (j = 0; j < 8; j++) ATA[i][j] += filas[r][i] * filas[r][j];
        }
      }
    }
    var h = resolver(ATA, ATb);
    if (!h) return null;
    var Hn = [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]];
    var TdInv = inv3(Td);
    if (!TdInv) return null;
    var H = mul3(TdInv, mul3(Hn, Ts));
    var e = H[2][2];
    return H.map(function (f) { return f.map(function (v) { return v / e; }); });
  }

  function perimetro(c) {
    var p = 0;
    for (var i = 0; i < 4; i++) p += Math.hypot(c[i].x - c[(i + 1) % 4].x, c[i].y - c[(i + 1) % 4].y);
    return p;
  }

  /**
   * Crea un detector para un layout de pad (el contenido de pad_layout.json).
   */
  function crearDetector(layout) {
    var detector = new AR.Detector({ dictionaryName: layout.diccionario });
    var porId = {};
    layout.marcadores.forEach(function (m) { porId[m.id] = m; });

    /**
     * Analiza una imagen RGBA ({width, height, data}).
     * Devuelve { marcadores, H (pad->imagen), Hinv (imagen->pad), errorPx }.
     */
    function analizar(imagen) {
      // El detector a veces encuentra el mismo marcador dos veces (contorno
      // interior y exterior): nos quedamos con el más grande de cada id.
      var mejor = {};
      detector.detect(imagen).forEach(function (m) {
        if (!porId[m.id]) return;
        m.perimetro = perimetro(m.corners);
        if (!mejor[m.id] || m.perimetro > mejor[m.id].perimetro) mejor[m.id] = m;
      });
      var encontrados = Object.keys(mejor).map(function (k) { return mejor[k]; });
      var src = [], dst = [];
      encontrados.forEach(function (m) {
        var esq = porId[m.id].esquinas;
        for (var i = 0; i < 4; i++) { src.push(esq[i]); dst.push([m.corners[i].x, m.corners[i].y]); }
      });
      var res = { marcadores: encontrados, H: null, Hinv: null, errorPx: null };
      // Con 2 marcadores (8 puntos) la homografía ya es confiable.
      if (encontrados.length >= 2) {
        var H = homografia(src, dst);
        if (H) {
          var err = 0;
          for (var i = 0; i < src.length; i++) {
            var p = aplicar(H, src[i]);
            err += Math.hypot(p[0] - dst[i][0], p[1] - dst[i][1]);
          }
          res.H = H;
          res.Hinv = inv3(H);
          res.errorPx = err / src.length;
        }
      }
      return res;
    }

    return { analizar: analizar, layout: layout };
  }

  /** Distancia en mm sobre el pad entre dos puntos de la imagen. */
  function medirMm(Hinv, a, b) {
    var p = aplicar(Hinv, a), q = aplicar(Hinv, b);
    return Math.hypot(p[0] - q[0], p[1] - q[1]);
  }

  return {
    crearDetector: crearDetector,
    homografia: homografia,
    aplicar: aplicar,
    inv3: inv3,
    medirMm: medirMm
  };
});
