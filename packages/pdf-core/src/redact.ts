// InkBar redaction engine: content-stream surgery (D4), D4b rasterization
// fallback, signature detection, annotation/form flattening, and clean copy.
import {
  PDFArray, PDFBool, PDFDict, PDFDocument, PDFNumber, PDFRawStream, PDFRef, PDFStream,
  type PDFContext, type PDFPage,
} from '@cantoo/pdf-lib';
import { zlibSync } from 'fflate';
import { cleanJpegs, drawFormFields } from './clean';
import { unpredictPng, type ImageCodec } from './compress';
import { detectPage, type Category, type DetectedHit } from './detect';
import { flattenAnnotations } from './flatten';
import { interpretPage, type Glyph, type PageRecord } from './interpret';
import { withoutIcc } from './jpeg';
import {
  N, apply, asDict, bboxOf, filters, get, look, name, num, streamBytes,
  type Box, type Matrix,
} from './objects';
import { openPdf, type Encryption } from './open';
import { sanitizedCopy, XOBJECT_KEYS } from './sanitize';
import { binaryString, ser, type Op, type Token } from './tokenize';

export interface PageMeta {
  index: number;
  cropBox: Box;
  rotate: number;
  glyphs: number;
  unreadable: number;
  images: number;
  scanned: boolean;
}

export interface AnalysisResult {
  pages: number;
  encryption: Encryption;
  producer: string;
  signed: boolean;
  pageInfo: PageMeta[];
  hits: DetectedHit[];
  ms: number;
}

export interface RedactionTarget {
  page: number;
  rects: Box[];
  glyphIndices?: number[];
  manual?: boolean;
  category: Category;
  valueNorm?: string;
}

export interface ImageSupport {
  ok: boolean;
  reason?: string;
  kind?: 'dct' | 'flate';
  n?: 1 | 3;
  predictor?: number;
}

export interface PagePlan {
  page: number;
  bars: Box[];
  d4bReasons: string[];
  remove: Map<string, Glyph[]>;
  imageEdits: { im: PageRecord['images'][number]; sup: Required<Pick<ImageSupport, 'kind' | 'n' | 'predictor'>>; bars: Box[] }[];
  pathRemove: PageRecord['paths'][number][];
}

export interface RedactPlanSummary {
  d4bPages: { page: number; bars: Box[]; reasons: string[] }[];
  barsByPage: Record<number, Box[]>;
}

export interface RedactResult {
  bytes: Uint8Array;
  encryption: Encryption;
  rasterizedPages: { page: number; reasons: string[]; renderWarnings: number }[];
}

const inter = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const inside = (a: Box, b: Box, e = 0.01) => a[0] >= b[0] - e && a[1] >= b[1] - e && a[2] <= b[2] + e && a[3] <= b[3] + e;
const center = (b: Box): [number, number] => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
const contains = (r: Box, [x, y]: [number, number]) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3];
const union = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const det = (m: Matrix) => m[0] * m[3] - m[1] * m[2];
const encodeLatin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);

function invert(m: Matrix): Matrix {
  const d = det(m);
  if (Math.abs(d) < 1e-12) throw new Error('singular matrix');
  const [a, b, c, dd, e, f] = m;
  return [dd / d, -b / d, -c / d, a / d, (c * f - dd * e) / d, (b * e - a * f) / d];
}

function hasSignature(doc: PDFDocument): boolean {
  const ctx = doc.context;
  const isSig = (d: PDFDict | undefined) => {
    if (!d) return false;
    if (name(get(ctx, d, 'FT')) === 'Sig') return true;
    const v = asDict(get(ctx, d, 'V'));
    return v !== undefined && name(get(ctx, v, 'Type')) === 'Sig';
  };
  const acro = asDict(get(ctx, doc.catalog, 'AcroForm'));
  const fields = acro ? look(ctx, acro.get(N('Fields'))) : undefined;
  if (fields instanceof PDFArray) {
    for (const ref of fields.asArray()) if (isSig(asDict(look(ctx, ref)))) return true;
  }
  for (const page of doc.getPages()) {
    const annots = look(ctx, page.node.get(N('Annots')));
    if (!(annots instanceof PDFArray)) continue;
    for (const ref of annots.asArray()) if (isSig(asDict(look(ctx, ref)))) return true;
  }
  return false;
}

/** Opens the PDF, detects digital signatures, and flattens visible forms/annotations into page content. */
export async function prepareDocument(bytes: Uint8Array, password?: string): Promise<{
  doc: PDFDocument; encryption: Encryption; producer: string; signed: boolean;
}> {
  const opened = await openPdf(bytes, password);
  const signed = hasSignature(opened.doc);
  await drawFormFields(opened.doc);
  for (const page of opened.doc.getPages()) flattenAnnotations(opened.doc, page);
  return { doc: opened.doc, encryption: opened.encryption, producer: opened.producer, signed };
}

/** Analyzes every page after flattening annotations/forms and runs pattern detection. */
export async function analyzePdf(bytes: Uint8Array, password?: string): Promise<{
  doc: PDFDocument; records: PageRecord[]; result: AnalysisResult;
}> {
  const t0 = performance.now();
  const prep = await prepareDocument(bytes, password);
  const records: PageRecord[] = [];
  const pageInfo: PageMeta[] = [];
  const hits: DetectedHit[] = [];

  prep.doc.getPages().forEach((page, index) => {
    const rec = interpretPage(prep.doc, page.node);
    records.push(rec);
    const cb = page.getCropBox();
    const rawRot = page.getRotation().angle;
    const rotate = ((rawRot % 360) + 360) % 360;
    const unreadable = rec.glyphs.filter((g) => g.uni === undefined).length;
    const images = rec.images.length + rec.inlineImages.length;
    pageInfo.push({
      index,
      cropBox: [cb.x, cb.y, cb.x + cb.width, cb.y + cb.height],
      rotate,
      glyphs: rec.glyphs.length,
      unreadable,
      images,
      scanned: rec.glyphs.length === 0 && images > 0,
    });
    hits.push(...detectPage(rec, index));
  });

  return {
    doc: prep.doc,
    records,
    result: {
      pages: prep.doc.getPageCount(),
      encryption: prep.encryption,
      producer: prep.producer,
      signed: prep.signed,
      pageInfo,
      hits,
      ms: Math.round(performance.now() - t0),
    },
  };
}

function checkImageStream(ctx: PDFContext, x: PDFStream, requireGray = false): ImageSupport {
  const d = x.dict;
  const g = (k: string) => look(ctx, d.get(N(k)));
  if (g('ImageMask') === PDFBool.True) return { ok: false, reason: '1-bit image mask' };
  if (g('Decode')) return { ok: false, reason: 'image with /Decode' };
  const f = filters(ctx, x);
  if (f.length > 1 || f.some((item) => item !== 'DCTDecode' && item !== 'FlateDecode')) {
    return { ok: false, reason: `image filter ${f.join('+') || 'unknown'}` };
  }
  if ((num(g('BitsPerComponent')) ?? 8) !== 8) return { ok: false, reason: 'non-8-bit image' };
  const cs = g('ColorSpace');
  const csName = cs instanceof PDFArray ? name(look(ctx, cs.get(0))) : name(cs);
  let n: 1 | 3 | undefined;
  if (csName === 'DeviceRGB' && !requireGray) n = 3;
  else if (csName === 'DeviceGray') n = 1;
  else if (csName === 'ICCBased' && cs instanceof PDFArray) {
    const iccN = num(get(ctx, look(ctx, cs.get(1)) as PDFStream | undefined, 'N'));
    if (iccN === 1 || (!requireGray && iccN === 3)) n = iccN;
  }
  if (!n) return { ok: false, reason: `color space ${csName ?? 'unknown'}` };

  let predictor = 1;
  if (f.length === 0 || f[0] === 'FlateDecode') {
    let dp = g('DecodeParms');
    if (dp instanceof PDFArray) {
      if (dp.size() !== 1) return { ok: false, reason: 'image DecodeParms array' };
      dp = look(ctx, dp.get(0));
    }
    if (dp instanceof PDFDict) {
      predictor = num(get(ctx, dp, 'Predictor')) ?? 1;
      if (predictor !== 1 && (predictor < 10 || predictor > 15)) {
        return { ok: false, reason: `TIFF predictor ${predictor}` };
      }
      if (predictor >= 10) {
        const w = num(g('Width')) ?? 0;
        const pCols = num(get(ctx, dp, 'Columns')) ?? 1;
        const pColors = num(get(ctx, dp, 'Colors')) ?? 1;
        const pBits = num(get(ctx, dp, 'BitsPerComponent')) ?? 8;
        if (pCols !== w || pColors !== n || pBits !== 8) {
          return { ok: false, reason: 'unsupported PNG predictor parameters' };
        }
      }
    }
    return { ok: true, kind: 'flate', n, predictor };
  }
  return { ok: true, kind: 'dct', n, predictor: 1 };
}

export function imageSupport(ctx: PDFContext, x: PDFStream): ImageSupport {
  const base = checkImageStream(ctx, x, false);
  if (!base.ok) return base;
  const sm = look(ctx, x.dict.get(N('SMask')));
  if (sm !== undefined) {
    if (!(sm instanceof PDFStream)) return { ok: false, reason: 'unsupported image SMask' };
    const smSup = checkImageStream(ctx, sm, true);
    if (!smSup.ok || smSup.kind !== 'flate') {
      return { ok: false, reason: `unsupported image SMask (${smSup.reason ?? 'not Flate'})` };
    }
  }
  return base;
}

/** Plans surgical removal vs D4b rasterization for one page. */
export function planPage(doc: PDFDocument, pageIndex: number, rec: PageRecord, targets: RedactionTarget[]): PagePlan {
  const ctx = doc.context;
  const d4b = new Set<string>();
  const remove = new Map<string, Glyph[]>();
  const pathRemove: PageRecord['paths'][number][] = [];
  const imageEdits: PagePlan['imageEdits'] = [];
  if (!targets.length) return { page: pageIndex, bars: [], d4bReasons: [], remove, imageEdits, pathRemove };

  const bars: Box[] = [];
  const manualBars: boolean[] = [];
  const selectedGlyphs = new Set<number>();

  for (const t of targets) {
    if (t.manual) {
      for (const r of t.rects) {
        let box: Box = [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
        rec.glyphs.forEach((g, gi) => {
          if (inter(g.bbox, box)) {
            selectedGlyphs.add(gi);
            box = union(box, g.bbox);
          }
        });
        bars.push(box);
        manualBars.push(true);
      }
      continue;
    }
    if (t.glyphIndices?.length) {
      for (const gi of t.glyphIndices) if (gi >= 0 && gi < rec.glyphs.length) selectedGlyphs.add(gi);
    }
    for (const r of t.rects) {
      let box: Box = [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
      if (t.glyphIndices?.length) {
        for (const gi of t.glyphIndices) {
          const g = rec.glyphs[gi];
          if (g && inter(g.bbox, box)) box = union(box, g.bbox);
        }
      }
      bars.push(box);
      manualBars.push(false);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    rec.glyphs.forEach((g, gi) => {
      const c = center(g.bbox);
      const bi = bars.findIndex((b, idx) => (manualBars[idx] ? inter(g.bbox, b) : contains(b, c)));
      if (bi < 0) return;
      if (!selectedGlyphs.has(gi)) {
        selectedGlyphs.add(gi);
        changed = true;
      }
      const next = union(bars[bi], g.bbox);
      if (next[0] !== bars[bi][0] || next[1] !== bars[bi][1] || next[2] !== bars[bi][2] || next[3] !== bars[bi][3]) {
        bars[bi] = next;
        changed = true;
      }
    });
  }

  for (const gi of selectedGlyphs) {
    const g = rec.glyphs[gi];
    if (!g.font.ok) d4b.add(g.font.reason ?? 'unsupported font');
    if (g.renderMode >= 4) d4b.add('text used as clipping path');
    if (!g.fontSize) d4b.add('zero font size');
    const key = `${g.stream}|${g.op}`;
    const list = remove.get(key) ?? [];
    list.push(g);
    remove.set(key, list);
  }

  if (rec.glyphs.some((g) => g.uni === undefined)) d4b.add('unreadable text on page');
  if (rec.unknown.length) d4b.add(`broken resources: ${rec.unknown[0].what}`);
  if (rec.marked.some((m) => m.tag === 'OC')) d4b.add('optional content layer on page');

  for (const gu of rec.gsUses) {
    const st = rec.streams.get(gu.stream);
    const gsDict = st ? get(ctx, get(ctx, st.resources, 'ExtGState') as PDFDict | undefined, gu.name) : undefined;
    const smask = gsDict instanceof PDFDict ? look(ctx, gsDict.get(N('SMask'))) : undefined;
    if (smask instanceof PDFDict && smask.has(N('G'))) {
      d4b.add('soft-mask group on page');
      break;
    }
  }

  for (const im of rec.images) {
    const hits = bars.filter((b) => inter(b, im.bbox));
    if (!hits.length) continue;
    if (Math.abs(det(im.ctm)) < 1e-12) { d4b.add('singular image matrix'); continue; }
    const sup = imageSupport(ctx, im.obj);
    if (!sup.ok || !sup.kind || !sup.n || !sup.predictor) d4b.add(sup.reason ?? 'unsupported image');
    else imageEdits.push({ im, sup: { kind: sup.kind, n: sup.n, predictor: sup.predictor }, bars: hits });
  }

  if (rec.inlineImages.some((x) => bars.some((b) => inter(b, x.bbox)))) d4b.add('inline image under bar');
  if (rec.shadings.length) d4b.add('shading on page');

  for (const p of rec.paths) {
    if (!p.paint) continue;
    const hit = bars.find((b) => inter(b, p.bbox));
    if (!hit) continue;
    if (inside(p.bbox, hit)) {
      if (p.clip) d4b.add('clipping path under bar');
      else pathRemove.push(p);
    } else if (p.curve) {
      d4b.add('curved path crossing bar');
    }
  }

  return { page: pageIndex, bars, d4bReasons: [...d4b], remove, imageEdits, pathRemove };
}

function rewriteText(opRec: Op, removed: Glyph[]): string {
  const gone = new Set(removed.map((g) => `${g.element}:${g.offset}`));
  const comp = new Map(removed.map((g) => [`${g.element}:${g.offset}`, g.compensation]));
  const bpc = removed[0].font.bytesPerCode;
  const o = opRec.operands;
  const elems: Token[] = opRec.op === 'TJ' && o[0]?.t === 'arr' ? o[0].v : [o[o.length - 1]];
  const out: (Token | number)[] = [];
  let buf: number[] = [];

  const flush = () => {
    if (buf.length) {
      out.push({ t: 'str', bytes: Uint8Array.from(buf) });
      buf = [];
    }
  };
  const pushNum = (n: number) => {
    flush();
    const last = out[out.length - 1];
    if (typeof last === 'number') out[out.length - 1] = last + n;
    else out.push(n);
  };

  elems.forEach((e, el) => {
    if (e.t === 'num') { pushNum(e.v); return; }
    if (e.t !== 'str') return;
    for (let ci = 0; ci + bpc <= e.bytes.length; ci += bpc) {
      const id = `${el}:${ci}`;
      if (gone.has(id)) {
        const c = comp.get(id);
        if (c !== null && c !== undefined) pushNum(c);
      } else {
        for (let k = 0; k < bpc; k++) buf.push(e.bytes[ci + k]);
      }
    }
  });
  flush();

  const tj = `[${out.map((x) => ser(x)).join(' ')}] TJ`;
  if (opRec.op === "'") return `T* ${tj}`;
  if (opRec.op === '"') return `${ser(o[0])} Tw ${ser(o[1])} Tc T* ${tj}`;
  return tj;
}

async function decodeImagePixels<S>(
  ctx: PDFContext, x: PDFStream, kind: 'dct' | 'flate', n: 1 | 3, predictor: number, codec: ImageCodec<S>,
): Promise<{ w: number; h: number; px: Uint8Array }> {
  const w = num(get(ctx, x, 'Width')) ?? 0;
  const h = num(get(ctx, x, 'Height')) ?? 0;
  if (w < 1 || h < 1) throw new Error('invalid image dimensions');
  if (kind === 'dct') {
    const raw = x instanceof PDFRawStream ? x.contents : streamBytes(ctx, x);
    const img = await codec.fromJpeg(withoutIcc(raw));
    let rgba: Uint8ClampedArray;
    try { rgba = await codec.toPixels(img, w, h); } finally { codec.release?.(img); }
    const px = new Uint8Array(w * h * n);
    for (let i = 0, j = 0; i < rgba.length; i += 4) {
      if (n === 3) { px[j++] = rgba[i]; px[j++] = rgba[i + 1]; px[j++] = rgba[i + 2]; }
      else px[j++] = rgba[i];
    }
    return { w, h, px };
  }
  let raw = streamBytes(ctx, x);
  if (predictor >= 10) raw = unpredictPng(raw, w, h, n);
  if (raw.length < w * h * n) throw new Error('short flate image data');
  return { w, h, px: new Uint8Array(raw.subarray(0, w * h * n)) };
}

function paintRegion(px: Uint8Array, w: number, h: number, n: number, ctm: Matrix, bars: Box[], value: number) {
  const inv = invert(ctm);
  for (const b of bars) {
    const pts = ([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]] as [number, number][])
      .map(([x, y]) => apply(inv, x, y))
      .map(([u, v]): [number, number] => [u * w, (1 - v) * h]);
    const [x0, y0, x1, y1] = bboxOf(pts);
    for (let y = Math.max(0, Math.floor(y0) - 1); y < Math.min(h, Math.ceil(y1) + 1); y++) {
      for (let x = Math.max(0, Math.floor(x0) - 1); x < Math.min(w, Math.ceil(x1) + 1); x++) {
        for (let k = 0; k < n; k++) px[(y * w + x) * n + k] = value;
      }
    }
  }
}

function buildFlateImage(ctx: PDFContext, orig: PDFStream, px: Uint8Array): PDFRawStream {
  const nd = orig.dict.clone(ctx);
  for (const k of ['Length', 'Filter', 'DecodeParms', ...XOBJECT_KEYS]) nd.delete(N(k));
  nd.set(N('Filter'), N('FlateDecode'));
  return PDFRawStream.of(nd, zlibSync(px));
}

/** Applies D4 surgery on a single page. */
export async function applyPage<S>(
  doc: PDFDocument, page: PDFPage, rec: PageRecord, plan: PagePlan, codec: ImageCodec<S>,
): Promise<void> {
  const ctx = doc.context;
  const edits = new Map<string, Map<number, string>>();
  const addRes = new Map<string, Map<string, PDFRef>>();
  const updatedProps = new Map<string, PDFDict>();
  const dirty = new Set<string>();
  const usedNames = new Map<string, Set<string>>();

  const edit = (s: string, k: number, txt: string) => {
    let m = edits.get(s);
    if (!m) { m = new Map(); edits.set(s, m); }
    m.set(k, txt);
    dirty.add(s);
  };

  const namesFor = (s: string) => {
    let set = usedNames.get(s);
    if (set) return set;
    const res = rec.streams.get(s)?.resources;
    const old = res ? get(ctx, res, 'XObject') : undefined;
    set = new Set(old instanceof PDFDict ? old.keys().map((k) => k.decodeText()) : []);
    usedNames.set(s, set);
    return set;
  };

  let nameSeq = 0;
  const addX = (s: string, ref: PDFRef) => {
    const taken = namesFor(s);
    while (taken.has(`KC${++nameSeq}`)) { /* advance past existing names */ }
    const nm = `KC${nameSeq}`;
    taken.add(nm);
    let m = addRes.get(s);
    if (!m) { m = new Map(); addRes.set(s, m); }
    m.set(nm, ref);
    dirty.add(s);
    return nm;
  };

  for (const [key, gl] of plan.remove) {
    const sep = key.lastIndexOf('|');
    const s = key.slice(0, sep);
    const k = Number(key.slice(sep + 1));
    const st = rec.streams.get(s);
    if (st) edit(s, k, rewriteText(st.ops[k], gl));
  }

  for (const p of plan.pathRemove) {
    for (let k = p.op0; k <= p.op1; k++) edit(p.stream, k, '');
  }

  // Strip ActualText / Alt / E from marked content (inline dicts and /Resources /Properties references).
  for (const m of rec.marked) {
    const pr = m.props;
    const st = rec.streams.get(m.stream);
    if (!st || !pr) continue;
    if (pr.t === 'dict' && ['ActualText', 'Alt', 'E'].some((x) => x in pr.v)) {
      const v = { ...pr.v };
      delete v.ActualText;
      delete v.Alt;
      delete v.E;
      edit(m.stream, m.op, `${ser(st.ops[m.op].operands[0])} ${ser({ t: 'dict', v })} ${m.operator}`);
    } else if (pr.t === 'name') {
      const propsDict = asDict(get(ctx, st.resources, 'Properties'));
      const entry = propsDict ? asDict(look(ctx, propsDict.get(N(pr.v)))) : undefined;
      if (entry && ['ActualText', 'Alt', 'E'].some((x) => entry.has(N(x)))) {
        let clonedProps = updatedProps.get(m.stream);
        if (!clonedProps && propsDict) {
          clonedProps = propsDict.clone(ctx);
          updatedProps.set(m.stream, clonedProps);
        }
        if (clonedProps) {
          const cleanEntry = entry.clone(ctx);
          cleanEntry.delete(N('ActualText'));
          cleanEntry.delete(N('Alt'));
          cleanEntry.delete(N('E'));
          clonedProps.set(N(pr.v), ctx.register(cleanEntry));
          dirty.add(m.stream);
        }
      }
    }
  }

  for (const ie of plan.imageEdits) {
    const { im, sup } = ie;
    const { w, h, px } = await decodeImagePixels(ctx, im.obj, sup.kind, sup.n, sup.predictor, codec);
    paintRegion(px, w, h, sup.n, im.ctm, ie.bars, 0);
    const st = buildFlateImage(ctx, im.obj, px);
    const sm = look(ctx, im.obj.dict.get(N('SMask')));
    if (sm instanceof PDFStream) {
      const smSup = checkImageStream(ctx, sm, true);
      if (smSup.ok && smSup.kind === 'flate' && smSup.predictor) {
        const d = await decodeImagePixels(ctx, sm, 'flate', 1, smSup.predictor, codec);
        paintRegion(d.px, d.w, d.h, 1, im.ctm, ie.bars, 255);
        st.dict.set(N('SMask'), ctx.register(buildFlateImage(ctx, sm, d.px)));
      }
    }
    edit(im.stream, im.op, `/${addX(im.stream, ctx.register(st))} Do`);
  }

  const rebuild = (s: string) => {
    const st = rec.streams.get(s)!;
    const e = edits.get(s);
    return st.ops
      .map((o, k) => (e?.has(k) ? e.get(k)! : binaryString(st.bytes.subarray(o.start, o.end))))
      .filter((t) => t !== '')
      .join('\n');
  };

  const cloneRes = (res: PDFDict | undefined, add?: Map<string, PDFRef>, newProps?: PDFDict) => {
    const r = ctx.obj({}) as PDFDict;
    if (res) for (const [k, v] of res.entries()) r.set(k, v);
    if (add?.size) {
      const old = res ? get(ctx, res, 'XObject') : undefined;
      const x = ctx.obj({}) as PDFDict;
      if (old instanceof PDFDict) for (const [k, v] of old.entries()) x.set(k, v);
      for (const [nm, ref] of add) x.set(N(nm), ref);
      r.set(N('XObject'), x);
    }
    if (newProps) r.set(N('Properties'), newProps);
    return r;
  };

  // Copy-on-write Form XObjects from inside out.
  for (const fu of [...rec.formUses].reverse()) {
    if (!dirty.has(fu.key)) continue;
    const orig = look(ctx, fu.ref);
    if (!(orig instanceof PDFStream)) continue;
    const st = ctx.flateStream(encodeLatin1(rebuild(fu.key)));
    for (const [k, v] of orig.dict.entries()) {
      const nm = k.decodeText();
      if (nm !== 'Length' && nm !== 'Filter' && nm !== 'DecodeParms' && !XOBJECT_KEYS.includes(nm)) st.dict.set(k, v);
    }
    if (addRes.has(fu.key) || updatedProps.has(fu.key)) {
      const baseRes = asDict(get(ctx, orig.dict, 'Resources')) ?? rec.streams.get(fu.key)?.resources;
      st.dict.set(N('Resources'), cloneRes(baseRes, addRes.get(fu.key), updatedProps.get(fu.key)));
    }
    edit(fu.parent, fu.op, `/${addX(fu.parent, ctx.register(st))} Do`);
  }

  const barOps = plan.bars
    .map((b) => `q 0 0 0 rg ${b[0].toFixed(3)} ${b[1].toFixed(3)} ${(b[2] - b[0]).toFixed(3)} ${(b[3] - b[1]).toFixed(3)} re f Q`)
    .join('\n');
  const content = `q\n${rebuild('page')}\nQ\n${barOps}\n`;
  page.node.set(N('Contents'), ctx.register(ctx.flateStream(encodeLatin1(content))));
  if (addRes.has('page') || updatedProps.has('page')) {
    page.node.set(N('Resources'), cloneRes(rec.streams.get('page')?.resources, addRes.get('page'), updatedProps.get('page')));
  }
}

/** D4b: replaces a page entirely with its flattened raster image. */
export async function replaceWithRaster(doc: PDFDocument, page: PDFPage, pngBytes: Uint8Array): Promise<void> {
  const ctx = doc.context;
  const im = await doc.embedPng(pngBytes);
  const cb = page.getCropBox();
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  const [W, H] = rot % 180 ? [cb.height, cb.width] : [cb.width, cb.height];
  const [x0, y0] = rot ? [0, 0] : [cb.x, cb.y];
  for (const k of ['CropBox', 'BleedBox', 'TrimBox', 'ArtBox']) page.node.delete(N(k));
  page.node.set(N('MediaBox'), ctx.obj([x0, y0, x0 + W, y0 + H]));
  page.node.set(N('Rotate'), PDFNumber.of(0));
  page.node.set(N('Resources'), ctx.obj({ XObject: { InkRaster: im.ref } }));
  page.node.set(N('Contents'), ctx.register(ctx.flateStream(`q ${W} 0 0 ${H} ${x0} ${y0} cm /InkRaster Do Q\n`)));
}

/** Plans redaction across the document, returning which pages require D4b rasterization. */
export async function planRedaction(bytes: Uint8Array, password: string | undefined, targets: RedactionTarget[]): Promise<RedactPlanSummary> {
  const prep = await prepareDocument(bytes, password);
  const byPage = new Map<number, RedactionTarget[]>();
  for (const t of targets) {
    const list = byPage.get(t.page) ?? [];
    list.push(t);
    byPage.set(t.page, list);
  }
  const d4bPages: RedactPlanSummary['d4bPages'] = [];
  const barsByPage: Record<number, Box[]> = {};

  prep.doc.getPages().forEach((page, index) => {
    const list = byPage.get(index);
    if (!list?.length) return;
    const rec = interpretPage(prep.doc, page.node);
    const plan = planPage(prep.doc, index, rec, list);
    barsByPage[index] = plan.bars;
    if (plan.d4bReasons.length) d4bPages.push({ page: index, bars: plan.bars, reasons: plan.d4bReasons });
  });

  return { d4bPages, barsByPage };
}

/** Applies D4 surgery + D4b rasters, cleans JPEGs and builds a sanitized output PDF. */
export async function applyRedaction<S>(
  bytes: Uint8Array,
  password: string | undefined,
  targets: RedactionTarget[],
  codec: ImageCodec<S>,
  rasters?: Map<number, { png: Uint8Array; warnings: number }>,
): Promise<RedactResult> {
  const prep = await prepareDocument(bytes, password);
  const byPage = new Map<number, RedactionTarget[]>();
  for (const t of targets) {
    const list = byPage.get(t.page) ?? [];
    list.push(t);
    byPage.set(t.page, list);
  }

  const rasterizedPages: RedactResult['rasterizedPages'] = [];
  const pages = prep.doc.getPages();

  for (let index = 0; index < pages.length; index++) {
    const list = byPage.get(index);
    if (!list?.length) continue;
    const page = pages[index];
    const rec = interpretPage(prep.doc, page.node);
    const plan = planPage(prep.doc, index, rec, list);
    if (plan.d4bReasons.length) {
      const r = rasters?.get(index);
      if (!r) throw new Error(`missing D4b raster for page ${index + 1}`);
      await replaceWithRaster(prep.doc, page, r.png);
      rasterizedPages.push({ page: index, reasons: plan.d4bReasons, renderWarnings: r.warnings });
    } else {
      await applyPage(prep.doc, page, rec, plan, codec);
    }
  }

  cleanJpegs(prep.doc, { images: 0, cleaned: 0, exif: 0, gps: 0, xmp: 0, other: 0, bytes: 0 });
  const { doc: out } = await sanitizedCopy(prep.doc);
  for (const [, o] of out.context.enumerateIndirectObjects()) {
    const d = o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : undefined;
    if (!d) continue;
    for (const k of XOBJECT_KEYS) d.delete(N(k));
  }
  const outBytes = await out.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
  return { bytes: outBytes, encryption: prep.encryption, rasterizedPages };
}

/** Single-call convenience wrapper for Node tests and pipelines. */
export async function redactPdf<S>(
  bytes: Uint8Array,
  password: string | undefined,
  targets: RedactionTarget[],
  codec: ImageCodec<S>,
  rasterize?: (pageIndex: number, bars: Box[]) => Promise<{ png: Uint8Array; warnings: number }>,
): Promise<RedactResult> {
  const summary = await planRedaction(bytes, password, targets);
  const rasters = new Map<number, { png: Uint8Array; warnings: number }>();
  if (summary.d4bPages.length) {
    if (!rasterize) throw new Error('D4b rasterizer required for unsupported pages');
    for (const p of summary.d4bPages) rasters.set(p.page, await rasterize(p.page, p.bars));
  }
  return applyRedaction(bytes, password, targets, codec, rasters);
}
