"""matuscan.3d en Google Colab: fotos o video del pad -> malla 3D en milímetros.

Pasos (todo con la GPU de Colab cuando está disponible):
  1. Leer la entrada: un zip de la app (fotos + escaneo.json), un zip/carpeta
     con fotos sueltas, o un video del celular (se eligen los cuadros más nítidos).
  2. Detectar los marcadores ArUco del pad en cada foto (OpenCV) y calibrar el
     lente con ellos (focal + distorsión). Con eso se sabe la posición exacta de
     la cámara en cada foto, en milímetros, con origen en el centro de la hoja.
  3. COLMAP (pycolmap): puntos SIFT entre fotos, triangulación con las poses
     del pad, y luego estéreo denso (PatchMatch, necesita GPU) + fusión: una nube
     de millones de puntos de la superficie.
  4. Se recorta la nube a lo que está sobre la hoja (z > 1 mm) y se cierra la
     superficie con Poisson. Resultado: .obj / .stl / .ply en mm.

Se puede usar fuera de Colab:  python matuscan_colab.py entrada.zip salida/
"""
import json
import os
import shutil
import sys
import zipfile
from pathlib import Path

import cv2
import numpy as np

EXT_FOTO = {'.jpg', '.jpeg', '.png', '.webp', '.bmp', '.heic'}
EXT_VIDEO = {'.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm', '.3gp'}

# Layout del pad carta v2 (copia de pad/pad_layout.json, para no depender del repo).
LAYOUT_URL = 'https://raw.githubusercontent.com/andresmaturana-ui/matuscan.3d/main/pad/pad_layout.json'


def log(*a):
    print(*a, flush=True)


# ------------------------------------------------------------------ pad
def cargar_layout(ruta=None):
    candidatos = [ruta, Path(__file__).resolve().parent.parent / 'pad' / 'pad_layout.json']
    for c in candidatos:
        if c and Path(c).exists():
            return json.loads(Path(c).read_text())
    import urllib.request
    with urllib.request.urlopen(LAYOUT_URL, timeout=30) as r:
        return json.loads(r.read().decode())


class DetectorPad:
    def __init__(self, layout):
        self.layout = layout
        self.esquinas = {m['id']: np.array(m['esquinas'], np.float64) for m in layout['marcadores']}
        dic = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_ARUCO_MIP_36H12)
        p = cv2.aruco.DetectorParameters()
        p.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
        self.det = cv2.aruco.ArucoDetector(dic, p)

    def detectar(self, gris):
        """Devuelve (puntos_pad Nx3 en mm, puntos_imagen Nx2, n_marcadores) o None."""
        esq, ids, _ = self.det.detectMarkers(gris)
        if ids is None:
            return None
        obj, img = [], []
        for c, i in zip(esq, ids.ravel()):
            if int(i) in self.esquinas:
                obj.append(self.esquinas[int(i)])
                img.append(c[0])
        if len(obj) < 4:
            return None
        obj = np.concatenate(obj)
        img = np.concatenate(img).astype(np.float64)
        # descartar marcadores mal leídos: deben calzar con una homografía común
        H, inl = cv2.findHomography(obj, img, cv2.RANSAC, 4.0)
        if H is None:
            return None
        inl = inl.ravel().astype(bool)
        if inl.sum() < 16:
            return None
        obj3 = np.hstack([obj[inl], np.zeros((inl.sum(), 1))]).astype(np.float32)
        return obj3, img[inl].astype(np.float32), int(inl.sum() // 4)


# ------------------------------------------------------------------ entrada
def nitidez(gris):
    g = cv2.resize(gris, None, fx=0.5, fy=0.5) if gris.shape[1] > 1600 else gris
    return float(cv2.Laplacian(g, cv2.CV_64F).var())


def achicar(img, max_lado):
    h, w = img.shape[:2]
    s = max_lado / max(h, w)
    if s >= 1:
        return img
    return cv2.resize(img, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA)


def leer_foto(ruta):
    img = cv2.imread(str(ruta), cv2.IMREAD_COLOR)   # aplica la rotación EXIF
    if img is None:
        try:   # HEIC u otros formatos que OpenCV no lee
            from PIL import Image, ImageOps
            try:
                import pillow_heif
                pillow_heif.register_heif_opener()
            except ImportError:
                pass
            im = ImageOps.exif_transpose(Image.open(ruta)).convert('RGB')
            img = cv2.cvtColor(np.array(im), cv2.COLOR_RGB2BGR)
        except Exception:
            return None
    return img


def cuadros_de_video(ruta, max_lado, cada=None, max_cuadros=400):
    cap = cv2.VideoCapture(str(ruta))
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 0
    fps = cap.get(cv2.CAP_PROP_FPS) or 30
    if cada is None:
        cada = max(1, n // max_cuadros) if n else max(1, round(fps / 6))
    log(f'Video: {n} cuadros a {fps:.0f} fps; reviso 1 de cada {cada}.')
    i = 0
    while True:
        ok = cap.grab()
        if not ok:
            break
        if i % cada == 0:
            ok, img = cap.retrieve()
            if ok:
                yield f'video_{i:05d}', achicar(img, max_lado)
        i += 1
    cap.release()


def recolectar(entrada, trabajo):
    """Expande la entrada (zip, carpeta, video o foto) a una lista de archivos."""
    entrada = Path(entrada)
    if entrada.suffix.lower() == '.zip':
        destino = Path(trabajo) / 'entrada'
        shutil.rmtree(destino, ignore_errors=True)
        with zipfile.ZipFile(entrada) as z:
            z.extractall(destino)
        entrada = destino
    if entrada.is_dir():
        archivos = sorted(p for p in entrada.rglob('*')
                          if p.suffix.lower() in EXT_FOTO | EXT_VIDEO and not p.name.startswith('.')
                          and '__MACOSX' not in p.parts)
    else:
        archivos = [entrada]
    return archivos


def preparar_vistas(entrada, trabajo, layout, max_lado=2000, max_fotos=70):
    """Lee la entrada, detecta el pad y elige las mejores vistas.

    Devuelve una lista de dicts {nombre, img (BGR), obj, pts, nit}.
    """
    det = DetectorPad(layout)
    archivos = entrada if isinstance(entrada, list) else recolectar(entrada, trabajo)
    if not archivos:
        raise RuntimeError('No encontré fotos ni videos en la entrada.')
    candidatos = []
    sin_pad = 0

    def probar(nombre, img):
        nonlocal sin_pad
        gris = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        d = det.detectar(gris)
        if d is None:
            sin_pad += 1
            return
        # se guarda comprimida para no llenar la memoria con cientos de cuadros de video
        candidatos.append({'nombre': nombre, 'jpg': cv2.imencode('.jpg', img, [cv2.IMWRITE_JPEG_QUALITY, 96])[1],
                           'tam': img.shape[:2], 'obj': d[0], 'pts': d[1], 'marcadores': d[2], 'nit': nitidez(gris)})

    hay_video = False
    for a in archivos:
        if a.suffix.lower() in EXT_VIDEO:
            hay_video = True
            for nombre, img in cuadros_de_video(a, max_lado):
                probar(f'{a.stem}_{nombre}', img)
        else:
            img = leer_foto(a)
            if img is not None:
                probar(a.stem, achicar(img, max_lado))
    log(f'Vistas con el pad: {len(candidatos)}  (sin pad o con pocos marcadores: {sin_pad})')
    if len(candidatos) < 8:
        raise RuntimeError('Muy pocas fotos muestran el pad completo (se necesitan al menos 8).')
    tamaños = {c['tam'] for c in candidatos}
    if len(tamaños) > 1:   # quedarse con el tamaño más común (una sola cámara)
        comun = max(tamaños, key=lambda t: sum(c['tam'] == t for c in candidatos))
        candidatos = [c for c in candidatos if c['tam'] == comun]
    # descartar las movidas: menos de 35 % de la nitidez mediana
    med = np.median([c['nit'] for c in candidatos])
    candidatos = [c for c in candidatos if c['nit'] >= 0.35 * med]
    return candidatos, hay_video


# ------------------------------------------------------------------ calibración
def calibrar(vistas):
    h, w = vistas[0]['tam']
    K0 = np.array([[0.85 * max(w, h), 0, w / 2], [0, 0.85 * max(w, h), h / 2], [0, 0, 1]], np.float64)
    flags = (cv2.CALIB_USE_INTRINSIC_GUESS | cv2.CALIB_FIX_PRINCIPAL_POINT | cv2.CALIB_FIX_ASPECT_RATIO |
             cv2.CALIB_ZERO_TANGENT_DIST | cv2.CALIB_FIX_K3)
    # con muchas vistas, calibrar con una muestra repartida (es más rápido y da lo mismo)
    idx = np.linspace(0, len(vistas) - 1, min(len(vistas), 40)).round().astype(int)
    idx = np.unique(idx)
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 100, 1e-9)
    err, K, dist, _, _ = cv2.calibrateCamera([vistas[i]['obj'] for i in idx], [vistas[i]['pts'] for i in idx],
                                             (w, h), K0.copy(), np.zeros(5), flags=flags, criteria=crit)
    log(f'Lente calibrado: focal {K[0, 0]:.0f} px (imagen {w}x{h}), distorsión k1={dist.ravel()[0]:+.3f} '
        f'k2={dist.ravel()[1]:+.3f}, error {err:.2f} px')
    # pose de cada vista con el lente ya calibrado
    for v in vistas:
        ok, rvec, tvec = cv2.solvePnP(v['obj'], v['pts'], K, dist, flags=cv2.SOLVEPNP_IPPE)
        ok, rvec, tvec = cv2.solvePnP(v['obj'], v['pts'], K, dist, rvec, tvec, True, cv2.SOLVEPNP_ITERATIVE)
        proy, _ = cv2.projectPoints(v['obj'], rvec, tvec, K, dist)
        v['err'] = float(np.sqrt(np.mean(np.sum((proy[:, 0] - v['pts']) ** 2, axis=1))))
        R, _ = cv2.Rodrigues(rvec)
        v['R'], v['t'] = R, tvec.ravel()
        C = -R.T @ v['t']
        v['C'] = C
        v['azimut'] = float(np.degrees(np.arctan2(C[1], C[0])))
        v['elevacion'] = float(np.degrees(np.arctan2(C[2], np.hypot(C[0], C[1]))))
    return K, dist.ravel(), float(err)


def elegir(vistas, max_fotos):
    """Se queda con las vistas buenas y repartidas alrededor del objeto."""
    buenas = [v for v in vistas if v['err'] < 3.0 and v['elevacion'] > 8 and v['C'][2] > 0]
    if len(buenas) <= max_fotos:
        return buenas
    # celdas de 10° de azimut por 4 franjas de altura; en cada celda la más nítida
    celdas = {}
    for v in buenas:
        k = (int((v['azimut'] + 360) % 360 // 10), min(3, int(v['elevacion'] // 20)))
        if k not in celdas or v['nit'] > celdas[k]['nit']:
            celdas[k] = v
    elegidas = sorted(celdas.values(), key=lambda v: -v['nit'])
    if len(elegidas) > max_fotos:   # quitar parejas demasiado parecidas
        elegidas = sorted(elegidas, key=lambda v: (v['elevacion'] // 20, v['azimut']))
        paso = len(elegidas) / max_fotos
        elegidas = [elegidas[int(i * paso)] for i in range(max_fotos)]
    return elegidas


# ------------------------------------------------------------------ COLMAP
def hay_gpu():
    try:
        import pycolmap
        hc = getattr(pycolmap, 'has_cuda', False)
        return bool(hc() if callable(hc) else hc)
    except Exception:
        return False


def reconstruir(vistas, K, dist, trabajo, calidad='normal'):
    import pycolmap
    trabajo = Path(trabajo)
    dir_img = trabajo / 'imagenes'
    for d in (dir_img, trabajo / 'sparse', trabajo / 'densa'):
        shutil.rmtree(d, ignore_errors=True)
    dir_img.mkdir(parents=True)
    db_path = trabajo / 'base.db'
    if db_path.exists():
        db_path.unlink()

    # 1) fotos sin distorsión, todas con el mismo lente ideal (PINHOLE)
    h, w = vistas[0]['tam']
    mapa = cv2.initUndistortRectifyMap(K, dist, None, K, (w, h), cv2.CV_32FC1)
    for v in vistas:
        v['archivo'] = f"{len(os.listdir(dir_img)):03d}_{v['nombre']}.jpg"
        und = cv2.remap(cv2.imdecode(v['jpg'], cv2.IMREAD_COLOR), mapa[0], mapa[1], cv2.INTER_LINEAR)
        cv2.imwrite(str(dir_img / v['archivo']), und, [cv2.IMWRITE_JPEG_QUALITY, 95])
    nombres = [v['archivo'] for v in vistas]
    params = f'{K[0, 0]},{K[1, 1]},{K[0, 2]},{K[1, 2]}'

    # 2) puntos SIFT y parejas
    log('Buscando puntos en común entre fotos (SIFT)...')
    lector = pycolmap.ImageReaderOptions(camera_model='PINHOLE', camera_params=params)
    ext = pycolmap.FeatureExtractionOptions()
    ext.max_image_size = max(w, h)
    try:
        ext.sift.max_num_features = 12000
    except AttributeError:
        pass
    pycolmap.extract_features(db_path, dir_img, image_names=nombres, camera_mode=pycolmap.CameraMode.SINGLE,
                              reader_options=lector, extraction_options=ext)
    pycolmap.match_exhaustive(db_path)

    # 3) modelo con las poses que da el pad (en mm)
    db = pycolmap.Database.open(str(db_path)) if hasattr(pycolmap.Database, 'open') else pycolmap.Database(str(db_path))
    rec = pycolmap.Reconstruction()
    for cam in db.read_all_cameras():
        rec.add_camera(cam)
    for rig in db.read_all_rigs():
        rec.add_rig(rig)
    por_nombre = {v['archivo']: v for v in vistas}
    frames = {f.frame_id: f for f in db.read_all_frames()}
    imagenes = db.read_all_images()
    db.close()
    nombre_de_imagen = {im.image_id: im.name for im in imagenes}
    for fid, f in frames.items():
        nom = [nombre_de_imagen[d.id] for d in f.data_ids if d.id in nombre_de_imagen][0]
        v = por_nombre[nom]
        f.rig_from_world = pycolmap.Rigid3d(pycolmap.Rotation3d(v['R']), v['t'])
        rec.add_frame(f)
    for im in imagenes:
        rec.add_image(im)
    for fid in frames:
        rec.register_frame(fid)
    sparse = trabajo / 'sparse'
    sparse.mkdir()
    log('Triangulando puntos con las posiciones del pad...')
    rec = pycolmap.triangulate_points(rec, db_path, dir_img, sparse)
    log(f'  {rec.num_points3D()} puntos 3D, error medio {rec.compute_mean_reprojection_error():.2f} px')
    rec.write(sparse)

    # 4) estéreo denso
    densa = trabajo / 'densa'
    pycolmap.undistort_images(densa, sparse, dir_img)
    nube = densa / 'nube.ply'
    if not hay_gpu():
        log('Sin GPU: me quedo con la nube de puntos dispersa (pocos puntos).')
        rec.export_PLY(nube)
        return nube, rec
    pm = pycolmap.PatchMatchOptions()
    pm.max_image_size = {'rapida': 1000, 'normal': 1300, 'alta': 1800}.get(calidad, 1300)
    pm.geom_consistency = True
    pm.window_radius = 5
    pm.num_iterations = 5
    pm.cache_size = 4   # GB de memoria para fotos y profundidades (por defecto 32: Colab tiene 12)
    log('Calculando profundidad de cada foto (PatchMatch en GPU). Es el paso más largo...')
    pycolmap.patch_match_stereo(densa, options=pm)
    fu = pycolmap.StereoFusionOptions()
    fu.min_num_pixels = 3
    fu.max_reproj_error = 2.0
    fu.max_depth_error = 0.01
    fu.max_normal_error = 10
    fu.max_image_size = pm.max_image_size
    fu.cache_size = 4
    fu.use_cache = True
    # solo fusionar lo que está sobre la hoja: la mesa y el fondo también tienen textura
    # y, si se fusionan, la nube crece a decenas de millones de puntos y se acaba la RAM
    fu.bounding_box = (np.array([-140, -170, -10], np.float32), np.array([140, 170, 350], np.float32))
    log('Juntando las profundidades en una nube de puntos...')
    pycolmap.stereo_fusion(nube, densa, options=fu, output_type='PLY')
    P, _, _ = leer_ply_puntos(nube)
    if len(P) < 2000:
        log(f'El estéreo denso dio solo {len(P)} puntos; uso la nube dispersa (resultado más grueso).')
        rec.export_PLY(nube)
    return nube, rec


# ------------------------------------------------------------------ malla
def leer_ply_puntos(ruta):
    """Lee una nube PLY (x, y, z y, si hay, normales y color) directo con numpy:
    la nube densa puede tener millones de puntos y no debe copiarse a listas."""
    tipos = {'float': 'f4', 'float32': 'f4', 'double': 'f8', 'float64': 'f8', 'uchar': 'u1', 'uint8': 'u1',
             'char': 'i1', 'int8': 'i1', 'ushort': 'u2', 'short': 'i2', 'uint': 'u4', 'int': 'i4', 'int32': 'i4'}
    with open(ruta, 'rb') as f:
        cab, n, campos, en_vertice, formato = [], 0, [], False, ''
        while True:
            linea = f.readline().decode('ascii', 'ignore').strip()
            cab.append(linea)
            if linea.startswith('format'):
                formato = linea.split()[1]
            elif linea.startswith('element'):
                en_vertice = linea.split()[1] == 'vertex'
                if en_vertice:
                    n = int(linea.split()[2])
            elif linea.startswith('property') and en_vertice and 'list' not in linea:
                _, t, nombre = linea.split()
                campos.append((nombre, ('<' if formato == 'binary_little_endian' else '>') + tipos[t]))
            elif linea == 'end_header' or not linea and len(cab) > 200:
                break
        if formato.startswith('binary'):
            a = np.fromfile(f, dtype=np.dtype(campos), count=n)
        else:
            a = None
    if a is None:   # PLY de texto: trimesh
        import trimesh
        pc = trimesh.load(ruta, process=False)
        return np.asarray(pc.vertices, np.float64), None, None
    nombres = a.dtype.names
    P = np.stack([a['x'], a['y'], a['z']], 1).astype(np.float64)
    nor = np.stack([a['nx'], a['ny'], a['nz']], 1).astype(np.float32) if 'nx' in nombres else None
    col = np.stack([a['red'], a['green'], a['blue']], 1).astype(np.uint8) if 'red' in nombres else None
    return P, col, nor


def escribir_ply_puntos(ruta, P, col=None, nor=None):
    n = len(P)
    campos = [('x', 'f4'), ('y', 'f4'), ('z', 'f4')]
    if nor is not None:
        campos += [('nx', 'f4'), ('ny', 'f4'), ('nz', 'f4')]
    if col is not None:
        campos += [('red', 'u1'), ('green', 'u1'), ('blue', 'u1')]
    a = np.zeros(n, dtype=campos)
    a['x'], a['y'], a['z'] = P.T
    if nor is not None:
        a['nx'], a['ny'], a['nz'] = nor.T
    if col is not None:
        a['red'], a['green'], a['blue'] = col.T
    cab = ['ply', 'format binary_little_endian 1.0', f'element vertex {n}']
    nombres = {'f4': 'float', 'u1': 'uchar'}
    cab += [f'property {nombres[t]} {c}' for c, t in campos] + ['end_header', '']
    with open(ruta, 'wb') as f:
        f.write('\n'.join(cab).encode())
        f.write(a.tobytes())


def unido_a_la_hoja(P, col, nor, celda=2.0, hueco=3, z_apoyo=12.0):
    """Grupos de puntos conectados (tolerando huecos de hasta ~hueco*celda mm);
    se queda con los que bajan hasta la hoja (z < z_apoyo)."""
    from scipy import ndimage
    lo = P.min(0)
    idx = np.floor((P - lo) / celda).astype(int)
    grilla = np.zeros(idx.max(0) + 1, bool)
    grilla[tuple(idx.T)] = True
    gruesa = ndimage.binary_dilation(grilla, np.ones((3, 3, 3), bool), iterations=hueco)
    etiquetas, n = ndimage.label(gruesa)
    lab = etiquetas[tuple(idx.T)]
    apoyados = np.unique(lab[P[:, 2] < z_apoyo])
    if len(apoyados) == 0:
        apoyados = [np.bincount(lab).argmax()]
    ok = np.isin(lab, apoyados)
    if ok.sum() < 0.2 * len(P):   # por si acaso: no borrar casi todo
        return P, col, nor
    if (~ok).sum():
        log(f'  descarto {(~ok).sum()} puntos que flotan separados del objeto')
    return P[ok], (col[ok] if col is not None else None), (nor[ok] if nor is not None else None)


def recortar_nube(P, col, nor, layout, radio=None, z_min=1.5):
    hoja = layout['hoja']
    m = (np.abs(P[:, 0]) < hoja['ancho'] / 2) & (np.abs(P[:, 1]) < hoja['alto'] / 2) & (P[:, 2] > z_min)
    if radio:
        m &= np.hypot(P[:, 0], P[:, 1]) < radio
    m &= P[:, 2] < 400
    P, col, nor = P[m], (col[m] if col is not None else None), (nor[m] if nor is not None else None)
    # quedarse con lo que está unido a la hoja: el objeto se apoya en ella, y lo que
    # flota separado (fondo mal triangulado, reflejos) se descarta
    if len(P) > 50:
        P, col, nor = unido_a_la_hoja(P, col, nor)
    # quitar puntos sueltos: se queda con el grupo grande alrededor del centro
    if len(P) > 50:
        from scipy.spatial import cKDTree
        arbol = cKDTree(P)
        d, _ = arbol.query(P, k=min(9, len(P)))
        lim = np.median(d[:, -1]) * 4
        ok = d[:, -1] < lim
        P, col, nor = P[ok], (col[ok] if col is not None else None), (nor[ok] if nor is not None else None)
    return P, col, nor


def puntos_suelo(P, paso=1.5):
    """Puntos en z=0 que tapan la base del objeto (donde toca la hoja), para que
    la malla quede cerrada por abajo sin inventar una pestaña alrededor."""
    if len(P) < 20:
        return np.zeros((0, 3)), np.zeros((0, 3))
    z0 = np.percentile(P[:, 2], 1)
    base = P[P[:, 2] < z0 + 3][:, :2]
    if len(base) < 3:
        return np.zeros((0, 3)), np.zeros((0, 3))
    from scipy.spatial import Delaunay
    try:
        tri = Delaunay(base)
    except Exception:
        return np.zeros((0, 3)), np.zeros((0, 3))
    lo, hi = base.min(0), base.max(0)
    gx, gy = np.meshgrid(np.arange(lo[0], hi[0] + paso, paso), np.arange(lo[1], hi[1] + paso, paso))
    G = np.c_[gx.ravel(), gy.ravel()]
    G = G[tri.find_simplex(G) >= 0]
    S = np.c_[G, np.zeros(len(G))]
    return S, np.tile([0, 0, -1.0], (len(S), 1))


def mallar(nube_ply, layout, salida, nombre='objeto', profundidad=10, radio=None):
    import pycolmap
    import trimesh
    salida = Path(salida)
    salida.mkdir(parents=True, exist_ok=True)
    P, col, nor = leer_ply_puntos(nube_ply)
    log(f'Nube: {len(P)} puntos')
    P, col, nor = recortar_nube(P, col, nor, layout, radio)
    log(f'Sobre la hoja: {len(P)} puntos')
    if len(P) < 200:
        raise RuntimeError('Quedaron muy pocos puntos del objeto. Revisa que el objeto tenga textura y buena luz.')
    if nor is None or not np.isfinite(nor).all() or np.allclose(nor, 0):
        nor = normales_aprox(P)
    S, Sn = puntos_suelo(P)
    Pt = np.vstack([P, S])
    Nt = np.vstack([nor, Sn])
    col = col if col is not None else np.full((len(P), 3), 180)
    if len(S):   # el fondo toma el color del objeto más cercano (no inventar un color nuevo)
        from scipy.spatial import cKDTree
        _, cerca = cKDTree(P).query(S)
        col_s = col[cerca]
    else:
        col_s = np.zeros((0, 3))
    Ct = np.vstack([col, col_s]).astype(np.uint8)
    tmp = salida / f'{nombre}_nube.ply'
    escribir_ply_puntos(tmp, Pt, Ct, Nt)
    poisson = salida / f'{nombre}_poisson.ply'
    op = pycolmap.PoissonMeshingOptions()
    op.depth = profundidad
    op.trim = 3 if len(P) > 20000 else 0   # poco recorte: la malla debe quedar cerrada para imprimir
    op.color = True
    log('Cerrando la superficie (Poisson)...')
    pycolmap.poisson_meshing(tmp, poisson, op)
    malla = trimesh.load(poisson, process=True, force='mesh')
    # aplastar lo que quedó bajo la hoja y quedarse con el pedazo principal
    v = malla.vertices.copy()
    v[:, 2] = np.maximum(v[:, 2], 0)
    malla.vertices = v
    partes = malla.split(only_watertight=False)
    if len(partes) > 1:
        malla = max(partes, key=lambda m: len(m.faces))
    if not malla.is_watertight:
        malla.fill_holes()
    log('Malla cerrada (lista para imprimir).' if malla.is_watertight else
        'Ojo: la malla tiene agujeros; el programa de impresión puede pedir repararla.')
    malla.export(salida / f'{nombre}.obj')
    malla.export(salida / f'{nombre}.stl')
    malla.export(salida / f'{nombre}.ply')
    poisson.unlink(missing_ok=True)
    tmp.unlink(missing_ok=True)
    ext = malla.bounds[1] - malla.bounds[0]
    log(f'Malla: {len(malla.vertices)} vértices, {len(malla.faces)} caras, '
        f'tamaño {ext[0]:.1f} x {ext[1]:.1f} x {ext[2]:.1f} mm')
    return malla


def separar_colores(malla, n_colores, salida, nombre, suavizar=3):
    """Agrupa los colores de la malla en n_colores para impresión multicolor.

    Escribe {nombre}_colores.3mf (una pieza por color, se abre en Bambu Studio /
    PrusaSlicer / Orca como un objeto de varias partes) y un .stl por color.
    Devuelve la lista de colores RGB elegidos.
    """
    import trimesh
    vc = np.asarray(malla.visual.vertex_colors)[:, :3].astype(np.float32)
    lab = cv2.cvtColor(vc.reshape(-1, 1, 3).astype(np.uint8), cv2.COLOR_RGB2LAB).reshape(-1, 3).astype(np.float32)
    # color de cada cara = promedio de sus vértices
    lab_c = lab[malla.faces].mean(1)
    area = malla.area_faces
    # k-means ponderado por área (muestra proporcional al área)
    rng = np.random.default_rng(0)
    m = min(len(lab_c), 60000)
    idx = rng.choice(len(lab_c), m, replace=len(lab_c) < m, p=area / area.sum())
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 50, 0.5)
    _, _, centros = cv2.kmeans(lab_c[idx], n_colores, None, crit, 5, cv2.KMEANS_PP_CENTERS)
    etiqueta = np.argmin(((lab_c[:, None, :] - centros[None]) ** 2).sum(-1), 1)
    # suavizar: cada cara toma el color mayoritario entre ella y sus vecinas
    vecinas = malla.face_adjacency
    for _ in range(suavizar):
        votos = np.zeros((len(etiqueta), n_colores))
        votos[np.arange(len(etiqueta)), etiqueta] += 1.5
        np.add.at(votos, (vecinas[:, 0], etiqueta[vecinas[:, 1]]), 1)
        np.add.at(votos, (vecinas[:, 1], etiqueta[vecinas[:, 0]]), 1)
        etiqueta = votos.argmax(1)
    rgb = cv2.cvtColor(centros.reshape(-1, 1, 3).clip(0, 255).astype(np.uint8), cv2.COLOR_LAB2RGB).reshape(-1, 3)
    escena = trimesh.Scene()
    colores = []
    for k in range(n_colores):
        caras = np.where(etiqueta == k)[0]
        if len(caras) == 0:
            continue
        parte = malla.submesh([caras], append=True)
        parte.visual = trimesh.visual.ColorVisuals(parte, face_colors=np.r_[rgb[k], 255].astype(np.uint8))
        hexa = '#%02x%02x%02x' % tuple(int(c) for c in rgb[k])
        nom = f'color{k + 1}_{hexa[1:]}'
        parte.export(Path(salida) / f'{nombre}_{nom}.stl')
        escena.add_geometry(parte, node_name=nom, geom_name=nom)
        colores.append({'color': hexa, 'porcentaje_area': round(100 * area[caras].sum() / area.sum(), 1)})
    escena.export(Path(salida) / f'{nombre}_colores.3mf')
    # versión con los colores ya reducidos, para mirarla
    vis = malla.copy()
    vis.visual = trimesh.visual.ColorVisuals(vis, face_colors=np.c_[rgb[etiqueta], np.full(len(etiqueta), 255)].astype(np.uint8))
    vis.export(Path(salida) / f'{nombre}_colores.ply')
    log('Colores para imprimir: ' + ', '.join(f"{c['color']} ({c['porcentaje_area']}%)" for c in colores))
    return colores, vis


def vista_previa(malla, titulo='', max_caras=120000):
    """Visor 3D interactivo (plotly) para mostrar la malla dentro del notebook."""
    import plotly.graph_objects as go
    m = malla
    if len(m.faces) > max_caras:
        try:
            m = m.simplify_quadric_decimation(face_count=max_caras)
        except Exception:
            caras = np.random.default_rng(0).choice(len(m.faces), max_caras, replace=False)
            m = m.submesh([caras], append=True)
    v, f = m.vertices, m.faces
    try:
        c = np.asarray(m.visual.vertex_colors)[:, :3]
        col = ['rgb(%d,%d,%d)' % tuple(x) for x in c]
        kw = {'vertexcolor': col}
    except Exception:
        kw = {'color': 'lightgray'}
    fig = go.Figure(go.Mesh3d(x=v[:, 0], y=v[:, 1], z=v[:, 2], i=f[:, 0], j=f[:, 1], k=f[:, 2],
                              flatshading=False, lighting=dict(ambient=0.55, diffuse=0.7, specular=0.1), **kw))
    fig.update_layout(title=titulo, height=560, margin=dict(l=0, r=0, t=40, b=0),
                      scene=dict(aspectmode='data', xaxis_title='X mm', yaxis_title='Y mm', zaxis_title='Z mm'))
    return fig


def normales_aprox(P, k=16):
    from scipy.spatial import cKDTree
    _, idx = cKDTree(P).query(P, k=min(k, len(P)))
    N = np.zeros_like(P)
    for i, vec in enumerate(idx):
        Q = P[vec] - P[vec].mean(0)
        N[i] = np.linalg.svd(Q, full_matrices=False)[2][-1]
    c = np.r_[np.median(P[:, :2], 0), np.median(P[:, 2])]
    afuera = np.sum(N * (P - c), axis=1) < 0
    N[afuera] *= -1
    return N


# ------------------------------------------------------------------ todo junto
def agrupar(entrada, trabajo):
    """Separa la entrada en objetos: cada video es un objeto, y cada carpeta con
    fotos (por ejemplo cada zip de la app) es otro. Devuelve [(nombre, archivos, carpeta)]."""
    entrada = Path(entrada)
    raiz = Path(trabajo) / 'entrada'
    shutil.rmtree(raiz, ignore_errors=True)
    raiz.mkdir(parents=True)
    if entrada.suffix.lower() == '.zip':
        with zipfile.ZipFile(entrada) as z:
            z.extractall(raiz / entrada.stem)
    elif entrada.is_dir():
        raiz = entrada
    else:
        return [(entrada.stem, [entrada], entrada.parent)]
    # zips dentro del zip (varios escaneos de la app juntos)
    hechos = set()
    while True:
        nuevos = [zz for zz in raiz.rglob('*.zip') if zz not in hechos and '__MACOSX' not in zz.parts]
        if not nuevos:
            break
        for zz in nuevos:
            hechos.add(zz)
            with zipfile.ZipFile(zz) as z:
                z.extractall(zz.with_suffix(''))
    archivos = recolectar(raiz, trabajo)
    grupos, carpetas = [], {}
    for a in archivos:
        if a.suffix.lower() in EXT_VIDEO:
            grupos.append((a.stem, [a], a.parent))
        else:
            carpeta = a.parent.parent if a.parent.name.lower() in ('fotos', 'imagenes', 'images') else a.parent
            carpetas.setdefault(carpeta, []).append(a)
    for carpeta, fotos in carpetas.items():
        if len(fotos) >= 8:
            nombre = carpeta.name if carpeta != raiz else entrada.stem
            meta = carpeta / 'escaneo.json'   # zip de la app: trae el nombre que le puso el usuario
            if meta.exists():
                try:
                    nombre = json.loads(meta.read_text()).get('nombre') or nombre
                except Exception:
                    pass
            grupos.append((nombre, sorted(fotos), carpeta))
    # nombres de archivo seguros y únicos
    import re
    grupos = [(re.sub(r'[^\w\-]+', '_', n).strip('_') or 'objeto', a, c) for n, a, c in grupos]
    vistos = {}
    for i, (n, a, c) in enumerate(grupos):
        vistos[n] = vistos.get(n, 0) + 1
        if vistos[n] > 1:
            grupos[i] = (f'{n}_{vistos[n]}', a, c)
    return grupos


def procesar_objeto(nombre, archivos, carpeta, salida, trabajo, calidad='normal', max_fotos=None, radio=None,
                    colores=0):
    trabajo = Path(trabajo) / 'objetos' / nombre
    trabajo.mkdir(parents=True, exist_ok=True)
    lay_zip = next(iter(sorted(Path(carpeta).rglob('pad_layout.json'))), None) if carpeta else None
    layout = cargar_layout(lay_zip)
    max_lado = {'rapida': 1600, 'normal': 2000, 'alta': 3000}.get(calidad, 2000)
    max_fotos = max_fotos or {'rapida': 35, 'normal': 50, 'alta': 80}.get(calidad, 50)
    vistas, _ = preparar_vistas(archivos, trabajo, layout, max_lado=max_lado)
    K, dist, err = calibrar(vistas)
    vistas = elegir(vistas, max_fotos)
    log(f'Uso {len(vistas)} vistas.')
    if len(vistas) < 8:
        raise RuntimeError('Quedaron menos de 8 vistas buenas. Saca fotos desde más ángulos, con el pad completo.')
    resumen = {'objeto': nombre, 'focal_px': float(K[0, 0]), 'distorsion': dist.tolist(), 'error_calibracion_px': err,
               'vistas': [{'nombre': v['nombre'], 'azimut': round(v['azimut'], 1), 'elevacion': round(v['elevacion'], 1),
                           'error_px': round(v['err'], 2)} for v in vistas]}
    nube, _ = reconstruir(vistas, K, dist, trabajo, calidad)
    del vistas
    malla = mallar(nube, layout, salida, nombre, profundidad={'rapida': 9, 'normal': 10, 'alta': 11}.get(calidad, 10),
                   radio=radio)
    resumen['tamano_mm'] = (malla.bounds[1] - malla.bounds[0]).round(1).tolist()
    if colores and colores > 1:
        resumen['colores'], _ = separar_colores(malla, int(colores), salida, nombre)
    Path(salida, f'{nombre}_resumen.json').write_text(json.dumps(resumen, indent=1))
    shutil.rmtree(trabajo, ignore_errors=True)
    return malla


def _correr_aislado(trabajo_json):
    """Proceso hijo: procesa un objeto y deja el resultado en un .json."""
    t = json.loads(Path(trabajo_json).read_text())
    res = {'ok': False}
    try:
        malla = procesar_objeto(t['nombre'], [Path(a) for a in t['archivos']], t['carpeta'], t['salida'],
                                t['trabajo'], t['calidad'], t['max_fotos'], t['radio'], t['colores'])
        res = {'ok': True, 'tamano_mm': (malla.bounds[1] - malla.bounds[0]).round(1).tolist()}
    except Exception as e:
        log(f'No pude con {t["nombre"]}: {e}')
        res = {'ok': False, 'error': str(e)}
    finally:
        shutil.rmtree(Path(t['trabajo']) / 'objetos' / t['nombre'], ignore_errors=True)
    Path(trabajo_json).with_suffix('.res.json').write_text(json.dumps(res))


def procesar(entrada, salida, trabajo='/tmp/matuscan', calidad='normal', max_fotos=None, radio=None, colores=0,
             aislado=True):
    """Procesa todos los objetos de la entrada. Devuelve {nombre: malla o texto de error}.

    Con aislado=True cada objeto corre en su propio proceso de Python: al terminar,
    el sistema recupera toda su memoria (RAM y GPU). Así un ZIP con muchos objetos
    no se va sumando hasta llenar los 12 GB de Colab."""
    import subprocess
    Path(salida).mkdir(parents=True, exist_ok=True)
    grupos = agrupar(entrada, trabajo)
    if not grupos:
        raise RuntimeError('No encontré videos ni carpetas con fotos (mínimo 8 fotos por objeto).')
    log(f'Objetos encontrados: {len(grupos)} -> ' + ', '.join(g[0] for g in grupos))
    resultados = {}
    for i, (nombre, archivos, carpeta) in enumerate(grupos, 1):
        log(f'\n===== [{i}/{len(grupos)}] {nombre} =====')
        if not aislado:
            try:
                resultados[nombre] = procesar_objeto(nombre, archivos, carpeta, salida, trabajo, calidad, max_fotos,
                                                     radio, colores)
            except Exception as e:   # un objeto malo no detiene a los demás
                log(f'No pude con {nombre}: {e}')
                resultados[nombre] = str(e)
            continue
        tj = Path(trabajo) / f'tarea_{i:03d}.json'
        tj.write_text(json.dumps({'nombre': nombre, 'archivos': [str(a) for a in archivos], 'carpeta': str(carpeta),
                                  'salida': str(salida), 'trabajo': str(trabajo), 'calidad': calidad,
                                  'max_fotos': max_fotos, 'radio': radio, 'colores': colores}))
        proc = subprocess.Popen([sys.executable, '-u', str(Path(__file__).resolve()), '--objeto', str(tj)],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        for linea in proc.stdout:   # mostrar el avance del hijo (sin el detalle interno de COLMAP)
            if not (linea[:1] in 'IWE' and linea[1:5].isdigit()):
                print(linea, end='', flush=True)
        proc.wait()
        rj = tj.with_suffix('.res.json')
        res = json.loads(rj.read_text()) if rj.exists() else None
        if res and res.get('ok'):
            import trimesh
            resultados[nombre] = trimesh.load(Path(salida) / f'{nombre}.ply', process=False, force='mesh')
        elif res:
            resultados[nombre] = res.get('error', 'error desconocido')
        elif proc.returncode in (-9, 137):
            resultados[nombre] = 'se acabó la memoria con este objeto (prueba calidad "rapida")'
            log(resultados[nombre])
        else:
            resultados[nombre] = f'el proceso terminó con código {proc.returncode}'
            log(resultados[nombre])
        shutil.rmtree(Path(trabajo) / 'objetos' / nombre, ignore_errors=True)
    return resultados


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--objeto':
        _correr_aislado(sys.argv[2])
        sys.exit(0)
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    procesar(sys.argv[1], sys.argv[2], calidad=sys.argv[3] if len(sys.argv) > 3 else 'normal',
             colores=int(sys.argv[4]) if len(sys.argv) > 4 else 0)
