/* matuscan.3d - página del producto para el cliente: visor 3D, formas y "Ver en mi espacio".
 *
 * Uso: producto.html?p=caribou&v=arc
 *   p = carpeta en productos/ con producto.json y los modelos .glb (metros, Y arriba)
 *   v = forma que se muestra primero (opcional)
 * En iPhone, model-viewer arma el USDZ y abre AR Quick Look; en Android abre
 * Scene Viewer o WebXR. En el computador se muestra un QR para abrirla en el teléfono.
 */
import qrcode from './vendor/qrcode.mjs?v=2026.12.18-2';

const $ = (id) => document.getElementById(id);
const parametros = new URLSearchParams(location.search);
const idProducto = (parametros.get('p') || 'caribou').replace(/[^a-z0-9_-]/gi, '');
const base = `productos/${idProducto}/`;
const mv = $('mv');

const producto = await fetch(base + 'producto.json?v=2026.12.18-2').then(r => {
  if (!r.ok) throw new Error('no encontré el producto ' + idProducto);
  return r.json();
});
document.title = producto.nombre + ' · ver en tu espacio';
$('nombre').textContent = producto.nombre;
$('descripcion').textContent = producto.descripcion || '';
$('provisional').hidden = !producto.provisional;

let actual = null;
function elegir(v) {
  actual = v;
  mv.src = base + v.modelo;
  mv.alt = `${producto.nombre} ${v.nombre}`;
  const [l, a, h] = v.medidas || [];
  $('medidas').textContent = l ? `Medidas: ${l} × ${a} mm, alto ${h} mm` : '';
  document.querySelectorAll('.chip').forEach(c => c.classList.toggle('activa', c.dataset.id === v.id));
  const url = new URL(location.href);
  url.searchParams.set('p', idProducto);
  url.searchParams.set('v', v.id);
  history.replaceState(null, '', url);
  actualizarQR(url.href);
  actualizarCotizar();
}

producto.variantes.forEach(v => {
  const b = document.createElement('button');
  b.className = 'chip'; b.textContent = v.nombre; b.dataset.id = v.id;
  b.onclick = () => elegir(v);
  $('variantes').appendChild(b);
});
elegir(producto.variantes.find(v => v.id === parametros.get('v')) || producto.variantes[0]);

// Cotizar: WhatsApp si hay número, si no correo.
function actualizarCotizar() {
  const [l, a, h] = actual.medidas || [];
  const texto = `Hola, quiero cotizar ${producto.nombre} en forma ${actual.nombre}` + (l ? ` (${l} × ${a} × ${h} mm)` : '') + `.\n${location.href}`;
  const c = producto.contacto || {};
  const enlace = c.whatsapp
    ? `https://wa.me/${c.whatsapp.replace(/\D/g, '')}?text=${encodeURIComponent(texto)}`
    : `mailto:${c.email || ''}?subject=${encodeURIComponent('Cotización ' + producto.nombre + ' ' + actual.nombre)}&body=${encodeURIComponent(texto)}`;
  $('cotizar').href = enlace;
}

// En el computador (sin AR) se muestra un QR de esta misma página.
function actualizarQR(url) {
  const q = qrcode(0, 'M');
  q.addData(url);
  q.make();
  $('qrImg').src = q.createDataURL(4, 2);
}
mv.addEventListener('load', () => {
  $('qr').classList.toggle('visible', !mv.canActivateAR);
}, { once: true });
mv.addEventListener('ar-status', (e) => {
  if (e.detail.status === 'failed') $('medidas').textContent = 'Este teléfono no pudo abrir la realidad aumentada.';
});
