/* matuscan.3d - página de prueba del pad hoja carta. */
(function () {
  'use strict';

  var ANCHO_PROCESO = 960;   // px: se reduce el cuadro para detectar rápido en el celular

  var lienzo = document.getElementById('lienzo');
  var capa = document.getElementById('capa');
  var video = document.getElementById('video');
  var estado = document.getElementById('estado');
  var ctx = lienzo.getContext('2d', { willReadFrequently: true });
  var ctxCapa = capa.getContext('2d');
  var proceso = document.createElement('canvas');
  var ctxProceso = proceso.getContext('2d', { willReadFrequently: true });

  var detector = null;
  var layout = null;
  var ultimo = null;        // último resultado (coordenadas del lienzo)
  var puntosMm = [];        // puntos tocados, guardados en mm del pad
  var enVivo = false;

  fetch('../pad/pad_layout.json')
    .then(function (r) { return r.json(); })
    .then(function (l) { layout = l; detector = Pad.crearDetector(l); })
    .catch(function (e) { mostrar('<span class="malo">No pude cargar pad_layout.json: ' + e + '</span>'); });

  function mostrar(html) { estado.innerHTML = html; }

  // ---------- entrada: cámara ----------
  document.getElementById('btnCamara').onclick = function () {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      mostrar('<span class="malo">Este navegador no permite usar la cámara aquí. La página debe abrirse con https.</span>');
      return;
    }
    navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false
    }).then(function (stream) {
      video.srcObject = stream;
      return video.play();
    }).then(function () {
      enVivo = true;
      puntosMm = [];
      requestAnimationFrame(cuadro);
    }).catch(function (e) {
      mostrar('<span class="malo">No pude abrir la cámara: ' + e.message + '</span>');
    });
  };

  function cuadro() {
    if (!enVivo) return;
    if (video.videoWidth) {
      prepararLienzo(video.videoWidth, video.videoHeight);
      ctx.drawImage(video, 0, 0);
      procesar(video, video.videoWidth, video.videoHeight);
    }
    requestAnimationFrame(cuadro);
  }

  // ---------- entrada: foto ----------
  document.getElementById('archivo').onchange = function (ev) {
    var f = ev.target.files[0];
    if (!f) return;
    enVivo = false;
    if (video.srcObject) { video.srcObject.getTracks().forEach(function (t) { t.stop(); }); video.srcObject = null; }
    var img = new Image();
    img.onload = function () {
      prepararLienzo(img.naturalWidth, img.naturalHeight);
      ctx.drawImage(img, 0, 0);
      puntosMm = [];
      procesar(img, img.naturalWidth, img.naturalHeight);
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(f);
  };

  document.getElementById('btnBorrar').onclick = function () { puntosMm = []; dibujar(); };

  function prepararLienzo(w, h) {
    if (lienzo.width !== w || lienzo.height !== h) {
      lienzo.width = capa.width = w;
      lienzo.height = capa.height = h;
    }
  }

  // ---------- detección ----------
  function procesar(fuente, w, h) {
    if (!detector) return;
    var esc = Math.min(1, ANCHO_PROCESO / Math.max(w, h));
    proceso.width = Math.round(w * esc);
    proceso.height = Math.round(h * esc);
    ctxProceso.drawImage(fuente, 0, 0, proceso.width, proceso.height);
    var datos = ctxProceso.getImageData(0, 0, proceso.width, proceso.height);
    var t0 = performance.now();
    var r = detector.analizar(datos);
    var ms = performance.now() - t0;

    // Llevar todo a coordenadas del lienzo (resolución completa)
    var S = [[1 / esc, 0, 0], [0, 1 / esc, 0], [0, 0, 1]];
    r.marcadores.forEach(function (m) {
      m.corners = m.corners.map(function (c) { return { x: c.x / esc, y: c.y / esc }; });
    });
    if (r.H) {
      r.H = mul(S, r.H);
      r.Hinv = Pad.inv3(r.H);
      r.errorPx /= esc;
    }
    r.ms = ms;
    ultimo = r;
    dibujar();
  }

  function mul(A, B) {
    var C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (var i = 0; i < 3; i++) for (var j = 0; j < 3; j++) for (var k = 0; k < 3; k++) C[i][j] += A[i][k] * B[k][j];
    return C;
  }

  // ---------- dibujo ----------
  function dibujar() {
    var r = ultimo;
    ctxCapa.clearRect(0, 0, capa.width, capa.height);
    if (!r) return;
    var g = Math.max(2, capa.width / 400);   // grosor de línea según resolución

    r.marcadores.forEach(function (m) {
      ctxCapa.strokeStyle = '#4cd964';
      ctxCapa.lineWidth = g;
      poligono(m.corners.map(function (c) { return [c.x, c.y]; }));
      ctxCapa.fillStyle = '#4cd964';
      ctxCapa.font = 'bold ' + Math.round(g * 9) + 'px system-ui';
      ctxCapa.fillText(String(m.id), m.corners[0].x, m.corners[0].y - g * 2);
    });

    var total = layout.marcadores.length;
    var n = r.marcadores.length;
    var msg = 'Marcadores: <b>' + n + '/' + total + '</b>';

    if (r.H) {
      var a = layout.hoja.ancho / 2, b = layout.hoja.alto / 2;
      ctxCapa.strokeStyle = '#2a9df4';
      ctxCapa.lineWidth = g;
      poligono([[-a, b], [a, b], [a, -b], [-a, -b]].map(function (p) { return Pad.aplicar(r.H, p); }));
      // círculo de la zona del objeto
      var circ = [];
      for (var t = 0; t <= 64; t++) {
        var ang = t / 64 * 2 * Math.PI;
        circ.push(Pad.aplicar(r.H, [60 * Math.cos(ang), 60 * Math.sin(ang)]));
      }
      ctxCapa.strokeStyle = 'rgba(255,204,0,0.9)';
      poligono(circ);
      // ejes
      flecha(Pad.aplicar(r.H, [0, 0]), Pad.aplicar(r.H, [30, 0]), '#ff4d4d', g);
      flecha(Pad.aplicar(r.H, [0, 0]), Pad.aplicar(r.H, [0, 30]), '#4cd964', g);

      var calidad = r.errorPx < 2 ? '<span class="ok">buena</span>' : (r.errorPx < 5 ? '<span class="meh">regular</span>' : '<span class="malo">mala</span>');
      msg += ' · <span class="ok">Pad detectado ✓</span> · precisión ' + calidad + ' (' + r.errorPx.toFixed(1) + ' px)';
    } else {
      msg += ' · <span class="malo">Pad no detectado</span> (se necesitan al menos 2 marcadores)';
    }
    msg += ' · ' + Math.round(r.ms) + ' ms';

    // medida entre dos puntos tocados
    if (puntosMm.length && r.H) {
      var pts = puntosMm.map(function (p) { return Pad.aplicar(r.H, p); });
      ctxCapa.fillStyle = '#ff2d95';
      pts.forEach(function (p) { ctxCapa.beginPath(); ctxCapa.arc(p[0], p[1], g * 3, 0, 2 * Math.PI); ctxCapa.fill(); });
      if (pts.length === 2) {
        ctxCapa.strokeStyle = '#ff2d95';
        ctxCapa.lineWidth = g;
        ctxCapa.beginPath(); ctxCapa.moveTo(pts[0][0], pts[0][1]); ctxCapa.lineTo(pts[1][0], pts[1][1]); ctxCapa.stroke();
        var d = Math.hypot(puntosMm[0][0] - puntosMm[1][0], puntosMm[0][1] - puntosMm[1][1]);
        var etiqueta = d.toFixed(1) + ' mm';
        ctxCapa.font = 'bold ' + Math.round(g * 12) + 'px system-ui';
        var mx = (pts[0][0] + pts[1][0]) / 2, my = (pts[0][1] + pts[1][1]) / 2;
        ctxCapa.lineWidth = g * 3; ctxCapa.strokeStyle = '#000';
        ctxCapa.strokeText(etiqueta, mx + g * 4, my - g * 4);
        ctxCapa.fillText(etiqueta, mx + g * 4, my - g * 4);
        msg += '<br>Medida: <b>' + etiqueta + '</b>';
      } else {
        msg += '<br>Toca un segundo punto para medir.';
      }
    } else if (r.H) {
      msg += '<br>Toca dos puntos sobre la hoja para medir en mm.';
    }
    mostrar(msg);
  }

  function poligono(pts) {
    ctxCapa.beginPath();
    pts.forEach(function (p, i) { if (i) ctxCapa.lineTo(p[0], p[1]); else ctxCapa.moveTo(p[0], p[1]); });
    ctxCapa.closePath();
    ctxCapa.stroke();
  }

  function flecha(a, b, color, g) {
    ctxCapa.strokeStyle = color;
    ctxCapa.lineWidth = g * 1.5;
    ctxCapa.beginPath(); ctxCapa.moveTo(a[0], a[1]); ctxCapa.lineTo(b[0], b[1]); ctxCapa.stroke();
  }

  // ---------- toques para medir ----------
  capa.addEventListener('click', function (ev) {
    if (!ultimo || !ultimo.Hinv) return;
    var rect = capa.getBoundingClientRect();
    var x = (ev.clientX - rect.left) * capa.width / rect.width;
    var y = (ev.clientY - rect.top) * capa.height / rect.height;
    var p = Pad.aplicar(ultimo.Hinv, [x, y]);   // guardamos en mm: el punto queda "pegado" a la hoja
    if (puntosMm.length >= 2) puntosMm = [];
    puntosMm.push(p);
    dibujar();
  });
})();
