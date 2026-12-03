# Independent redaction oracle (CI/tests only; never bundled into the app):
# checks text with pdfminer.six, raw streams/strings + PDF syntax with pikepdf
# (qpdf), structure, and pixels with pypdfium2 (PDFium) + Pillow.
import json
import re
import sys
import unicodedata
import pikepdf
import pypdfium2 as pdfium
from pdfminer.high_level import extract_text
from PIL import Image, ImageChops, ImageDraw

orig_path, out_path, meta_arg = sys.argv[1], sys.argv[2], sys.argv[3]
if meta_arg == '-':
    meta = json.load(sys.stdin)
else:
    with open(meta_arg, encoding='utf-8') as f:
        meta = json.load(f)


def norm(s):
    s = ''.join(c for c in unicodedata.normalize('NFKD', s or '') if not unicodedata.combining(c))
    s = s.lower().replace('\u00ad', '')
    s = re.sub(r'[-\u2010\u2011][ \t]*\n\s*', '', s)
    return re.sub(r'\s+', '', s)


res = {'pdfminer': [], 'raw': [], 'structure': [], 'qpdf': [], 'pixels': []}
vals = [v for v in meta['values'] if norm(v)]

with pikepdf.open(out_path) as pdf:
    # 1. pdfminer per page (line-by-line avoids accidental cross-line joins around gaps)
    for i in range(len(pdf.pages)):
        try:
            raw = re.sub(r'[-\u2010\u2011][ \t]*\n\s*', '', extract_text(out_path, page_numbers=[i]).replace('\u00ad', ''))
            t = '\x00'.join(norm(line) for line in raw.split('\n'))
        except Exception:
            t = ''
        res['pdfminer'].append([v for v in vals if norm(v) in t])

    # 2. Raw bytes across all non-font streams, strings and serialized dicts
    variants = set()
    for v in vals:
        for s in {v, v.replace(' ', '')}:
            variants.add(s.encode('latin-1', 'ignore'))
            variants.add(s.encode('utf-16-be'))

    fontfiles = set()
    for obj in pdf.objects:
        if isinstance(obj, pikepdf.Dictionary) and obj.get('/Type') == '/FontDescriptor':
            for k in ('/FontFile', '/FontFile2', '/FontFile3'):
                if k in obj and obj[k].is_indirect:
                    fontfiles.add(obj[k].objgen)

    hits = set()
    for obj in pdf.objects:
        try:
            data = obj.read_bytes() if isinstance(obj, pikepdf.Stream) and obj.objgen not in fontfiles else None
        except Exception:
            data = None
        blob = (data or b'') + (bytes(obj) if isinstance(obj, pikepdf.String) else b'')
        if isinstance(obj, (pikepdf.Dictionary, pikepdf.Stream)) and hasattr(obj, 'unparse'):
            blob += obj.unparse()
        for vb in variants:
            if len(vb) >= 4 and vb in blob:
                hits.add(vb.decode('latin-1', 'ignore'))
    res['raw'] = sorted(hits)

    # 3. Structure
    root = pdf.Root
    for k in ['/Metadata', '/StructTreeRoot', '/Outlines', '/AcroForm', '/OpenAction', '/AA', '/Names', '/Dests', '/OCProperties']:
        if k in root:
            res['structure'].append('catalog ' + k)
    if '/Info' in pdf.trailer:
        res['structure'].append('trailer /Info')
    for i, p in enumerate(pdf.pages):
        for k in ['/Annots', '/AA', '/Metadata', '/PieceInfo', '/StructParents']:
            if k in p.obj:
                res['structure'].append(f'page {i} {k}')

    # 4. qpdf syntax check
    res['qpdf'] = [str(x) for x in pdf.check_pdf_syntax()]

# 5. Pixels with PDFium (2.0x)
pw = meta.get('password')
A = pdfium.PdfDocument(orig_path, password=pw)
B = pdfium.PdfDocument(out_path)
S = 2.0

A2 = None
with pikepdf.open(orig_path, password=pw or '') as po:
    if '/AcroForm' in po.Root:
        A2 = pdfium.PdfDocument(orig_path, password=pw)
        A.init_forms()


def to_px(pg, x, y):
    l, b, r, t = pg.get_bbox()
    W, Hh = r - l, t - b
    u, v = x - l, y - b
    rot = pg.get_rotation() % 360
    if rot == 90:
        return v * S, u * S
    if rot == 180:
        return (W - u) * S, v * S
    if rot == 270:
        return (Hh - v) * S, (W - u) * S
    return u * S, (Hh - v) * S


def box_px(pg, bar, grow):
    pts = [to_px(pg, bar[0], bar[1]), to_px(pg, bar[2], bar[3]), to_px(pg, bar[0], bar[3]), to_px(pg, bar[2], bar[1])]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return [min(xs) - grow, min(ys) - grow, max(xs) + grow, max(ys) + grow]


for i in range(len(A)):
    a = A[i].render(scale=S).to_pil().convert('L')
    b = B[i].render(scale=S).to_pil().convert('L')
    if b.size != a.size:
        b = b.resize(a.size)
    bars = meta['bars'].get(str(i), [])
    mask = Image.new('L', a.size, 0)
    d = ImageDraw.Draw(mask)
    for bar in bars:
        d.rectangle(box_px(A[i], bar, 3), fill=255)
    diff = ImageChops.difference(a, b)
    diff.paste(0, mask=mask)
    hist = diff.histogram()
    n = sum(hist)
    big = sum(hist[33:])
    if A2 is not None:
        a2 = A2[i].render(scale=S).to_pil().convert('L')
        d2 = ImageChops.difference(a2, b)
        d2.paste(0, mask=mask)
        h2_ = d2.histogram()
        if sum(h2_[33:]) < big:
            a, hist, big = a2, h2_, sum(h2_[33:])

    inner = []
    for bar in bars:
        x0, y0, x1, y1 = box_px(A[i], bar, -2)
        box = (int(x0), int(y0), int(x1), int(y1))
        if box[2] > box[0] and box[3] > box[1]:
            crop = b.crop(box)
            h2 = crop.histogram()
            inner.append(sum(h2[:41]) / max(1, sum(h2)))

    d4b = str(i) in meta.get('d4b', {})
    dif_d4b = None
    tinta = None
    if d4b:
        sm = (max(1, a.width // 4), max(1, a.height // 4))
        a4, b4, m4 = a.resize(sm), b.resize(sm), mask.resize(sm)
        dd = ImageChops.difference(a4, b4)
        dd.paste(0, mask=m4)
        h = dd.histogram()
        dif_d4b = round(sum(k * c for k, c in enumerate(h)) / max(1, sum(h)), 2)
        tinta = round(sum(k * c for k, c in enumerate(ImageChops.invert(a4).histogram())) / max(1, a4.width * a4.height), 2)

    res['pixels'].append({
        'pagina': i,
        'difFuera_max': max(idx for idx, c in enumerate(hist) if c),
        'pixFuera_gt32': big,
        'pixFuera_total': n,
        'negroDentro_min': min(inner) if inner else None,
        'd4b': d4b,
        'difMediaD4b': dif_d4b,
        'tintaOriginal': tinta,
    })

print(json.dumps(res, ensure_ascii=False))
