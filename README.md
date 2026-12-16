# matuscan.3d

Escáner 3D con el celular. El objeto se pone sobre un **pad impreso en hoja carta** con marcadores
ArUco; la app usa esos marcadores para saber la escala real (mm) y la posición de la cámara en cada foto.

## El pad hoja carta

- **Archivo para imprimir:** [`pad/pad_carta.pdf`](pad/pad_carta.pdf)
- Imprimir **al 100 %** (desactivar "ajustar a la página"). La regla impresa debe medir 100 mm exactos.
- 10 marcadores ArUco (`ARUCO_MIP_36h12`, ids 0–9) de 30 mm en el borde, círculo de 120 mm al centro para el objeto.
- Posición exacta de cada marcador: [`pad/pad_layout.json`](pad/pad_layout.json)
  (origen en el centro de la hoja, X a la derecha, Y hacia el borde superior, en mm).
- Para regenerarlo: `python3 pad/generar_pad.py` (requiere `reportlab`).

## Escanear en 3D

`web/escanear.html` (es la página de inicio del sitio):

1. Abre la cámara y da tres vueltas alrededor del objeto: baja, media y desde arriba. Las fotos se toman solas
   cuando la cámara llega a un ángulo nuevo (el círculo de arriba a la derecha muestra qué falta).
2. **Crear malla 3D** arma el objeto y lo muestra en **alambre** (solo líneas visibles), **rayos X** o **sólido**,
   y permite descargar un `.obj` en milímetros.

Cómo funciona (`web/reconstruir.js`): con el pad se calcula el lente de la cámara y su posición en cada foto;
en cada foto se separa el objeto del papel blanco y de la mesa (las sombras se reconocen porque quedan pegadas a la hoja: la app aprende su color mirando la hoja fuera del círculo en todas las fotos), y se "talla" una grilla de vóxeles sobre el
círculo (lo que cae sobre fondo en alguna foto se borra). Después viene una segunda pasada por textura: un
parche de 3 mm de la superficie se compara entre fotos (correlación normalizada) y, donde el dibujo no coincide,
se excava. Así aparecen hundidos que la silueta no ve (el ombligo de una naranja). El volumen final se convierte en
malla (Surface Nets) y se pinta con los colores de las fotos. Limitaciones: el objeto no debe ser blanco, las zonas
de un color parejo sin dibujo no se pueden excavar, y los brillos fuertes confunden la comparación.

### Guardar y exportar

- Cada malla se guarda sola en **Mis escaneos** (IndexedDB del navegador del celular): fotos reducidas, fotos en
  resolución completa, poses y malla. Si se borran los datos del sitio, se pierden.
- **Nuevo escaneo** limpia las fotos para escanear otro objeto sin cerrar la app.
- **Descargar ZIP**: `fotos/` en resolución completa, `escaneo.json` (formato del notebook de Colab: H pad→pixel
  por foto y focal en px), `camaras.json` (K, R, t en mm, OpenCV), `transforms.json` (NeRF/nerfstudio) y `malla.obj`.

## Página de prueba del pad

`web/index.html` abre la cámara (o una foto), detecta el pad, dibuja la hoja y permite
**tocar dos puntos para medir en mm**. La cámara del celular solo funciona si la página se abre con `https`.

En el computador: `npm run dev` y abrir <http://localhost:8000/web/>.

## Pruebas automáticas

```
npm test
```

Genera fotos sintéticas del pad en perspectiva (frontal, inclinada, girada, rasante y con un objeto
tapando marcadores) y verifica que el detector encuentre los marcadores y mida la regla de 100 mm
con menos de 0,5 mm de error. Además `tests/test_3d.js` renderiza, con sombras y desde 30 cámaras, una caja roja de 50×40×70 mm con una esfera encima (con luz normal y con luz cálida y sombra fuerte) y una "naranja"
con textura y un hundido de 10 mm arriba; verifica las medidas (±5 mm) y que el hundido aparezca sin excavar de más. Requiere Playwright con Chromium, `python3` con `numpy` y `pillow`, `pdftoppm` (poppler) y Node.

## Créditos

Detección de marcadores con [js-aruco2](https://github.com/damianofalcioni/js-aruco2) y visor con [three.js](https://threejs.org) (ambos licencia MIT, copia en `web/vendor/`).
