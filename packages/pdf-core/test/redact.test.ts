import { readFileSync } from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDocument, PDFName, PDFString, StandardFonts, degrees } from '@cantoo/pdf-lib';
import {
  analyzePdf, buildRedactionReport, comparePagePixels, findTermsOnPage, interpretPage, planRedaction,
  redactPdf, sha256Hex, verifyExtractedText, verifyStructure,
  type RedactionTarget,
} from '@pdf-core';
import type { Box } from '../src/objects';
import { MARKERS, everything, formPdf, photoJpeg, photoPng } from '../../../scripts/fixtures.mjs';
import { nodeCodec } from './node-codec';

const fixture = (f: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${f}`, import.meta.url)));

async function openPdfjsNode(bytes: Uint8Array, password?: string) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const base = new URL('../../../node_modules/pdfjs-dist/', import.meta.url).pathname;
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    password,
    standardFontDataUrl: `${base}standard_fonts/`,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
    verbosity: 0,
  });
  return { doc: await task.promise, close: () => task.destroy() };
}

async function extractTextsNode(bytes: Uint8Array, password?: string): Promise<string[]> {
  const { doc, close } = await openPdfjsNode(bytes, password);
  try {
    const out: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      out.push(tc.items.map((it) => ('str' in it ? `${it.str}${it.hasEOL ? '\n' : ''}` : '')).join(''));
      page.cleanup();
    }
    return out;
  } finally {
    await close();
  }
}

async function renderPixelsNode(bytes: Uint8Array, pageIndex: number, scale = 1.5, password?: string) {
  const { doc, close } = await openPdfjsNode(bytes, password);
  try {
    const page = await doc.getPage(pageIndex + 1);
    const vp = page.getViewport({ scale });
    const cv = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
    const cx = cv.getContext('2d');
    cx.fillStyle = '#ffffff';
    cx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvas: cv as unknown as HTMLCanvasElement, viewport: vp, intent: 'print' }).promise;
    const data = cx.getImageData(0, 0, cv.width, cv.height).data;
    page.cleanup();
    return { width: cv.width, height: cv.height, data, transform: [...vp.transform] };
  } finally {
    await close();
  }
}

function makeRasterizerNode(bytes: Uint8Array, password?: string) {
  return async (pageIndex: number, bars: Box[]) => {
    const { doc, close } = await openPdfjsNode(bytes, password);
    try {
      const page = await doc.getPage(pageIndex + 1);
      const vp = page.getViewport({ scale: 200 / 72 });
      const cv = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
      const cx = cv.getContext('2d');
      cx.fillStyle = '#ffffff';
      cx.fillRect(0, 0, cv.width, cv.height);
      await page.render({ canvas: cv as unknown as HTMLCanvasElement, viewport: vp, intent: 'print' }).promise;
      cx.fillStyle = '#000000';
      const T = vp.transform;
      const ap = (x: number, y: number): [number, number] => [x * T[0] + y * T[2] + T[4], x * T[1] + y * T[3] + T[5]];
      for (const b of bars) {
        const [x0, y0] = ap(b[0], b[1]);
        const [x1, y1] = ap(b[2], b[3]);
        cx.fillRect(Math.min(x0, x1) - 1, Math.min(y0, y1) - 1, Math.abs(x1 - x0) + 2, Math.abs(y1 - y0) + 2);
      }
      page.cleanup();
      return { png: new Uint8Array(cv.toBuffer('image/png')), warnings: 0 };
    } finally {
      await close();
    }
  };
}

function mapBox(b: Box, t: number[]): Box {
  const pts: [number, number][] = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [px, py] of pts) {
    const vx = px * t[0] + py * t[2] + t[4];
    const vy = px * t[1] + py * t[3] + t[5];
    x0 = Math.min(x0, vx);
    y0 = Math.min(y0, vy);
    x1 = Math.max(x1, vx);
    y1 = Math.max(y1, vy);
  }
  return [x0, y0, x1, y1];
}

async function runFullPipeline(input: Uint8Array, extraTerms: string[] = [], password?: string, manualTargets: RedactionTarget[] = []) {
  const { records, result } = await analyzePdf(input, password);
  const termHits = records.flatMap((rec, i) => findTermsOnPage(rec, i, extraTerms));
  const targets: RedactionTarget[] = [
    ...result.hits.map((h) => ({ page: h.page, rects: h.rects, glyphIndices: h.glyphIndices, category: h.category, valueNorm: h.valueNorm })),
    ...termHits.map((h) => ({ page: h.page, rects: h.rects, glyphIndices: h.glyphIndices, category: h.category, valueNorm: h.valueNorm })),
    ...manualTargets,
  ];

  const plan = await planRedaction(input, password, targets);
  const redacted = await redactPdf(input, password, targets, nodeCodec, makeRasterizerNode(input, password));
  const d4bSet = new Set(redacted.rasterizedPages.map((p) => p.page));
  const surgicalBars: Record<number, Box[]> = {};
  for (const [k, v] of Object.entries(plan.barsByPage)) {
    if (!d4bSet.has(Number(k))) surgicalBars[Number(k)] = v;
  }

  const structure = await verifyStructure(redacted.bytes, surgicalBars);
  const beforeTexts = await extractTextsNode(input, password);
  const afterTexts = await extractTextsNode(redacted.bytes);
  const textCheck = verifyExtractedText(beforeTexts, afterTexts, targets);

  let maxOutsideMad = 0;
  let maxInsideChannel = 0;
  let pixelOk = true;
  let checked = 0;
  for (const [pStr, bars] of Object.entries(plan.barsByPage)) {
    const p = Number(pStr);
    if (!bars.length) continue;
    checked++;
    const orig = await renderPixelsNode(input, p, 1.5, password);
    const out = await renderPixelsNode(redacted.bytes, p, 1.5);
    const cmp = comparePagePixels(orig, out, bars.map((b) => mapBox(b, orig.transform)), d4bSet.has(p));
    maxOutsideMad = Math.max(maxOutsideMad, cmp.outsideMad);
    maxInsideChannel = Math.max(maxInsideChannel, cmp.insideMax);
    if (!cmp.ok) pixelOk = false;
  }

  const report = buildRedactionReport({
    inputSha256: await sha256Hex(input),
    outputSha256: await sha256Hex(redacted.bytes),
    pages: result.pages,
    targets,
    rasterizedPages: redacted.rasterizedPages,
    text: textCheck,
    pixels: { ok: pixelOk, pagesChecked: checked, maxOutsideMad, maxInsideChannel, details: 'checked' },
    structure,
  });

  return { redacted, report, beforeTexts, afterTexts, targets };
}

describe('InkBar redaction & triple verification', () => {
  it.each([
    'libreoffice-letter.pdf',
    'chrome-letter.pdf',
    'quartz-letter.pdf',
    'type0-identity-h.pdf',
    'text-operators.pdf',
    'reportlab-invoice.pdf',
    'fpdf2-payslip.pdf',
  ])('redacts %s surgically and passes all 3 checks', async (file) => {
    const input = fixture(file);
    const { redacted, report, afterTexts } = await runFullPipeline(input, ['Ana Ejemplo']);
    expect(redacted.rasterizedPages).toEqual([]);
    expect(report.counts.total).toBeGreaterThan(0);
    expect(report.verification.structure).toEqual({ ok: true, issues: [] });
    expect(report.verification.text.ok).toBe(true);
    expect(report.verification.pixels.ok).toBe(true);

    const raw = await everything(redacted.bytes);
    expect(raw).not.toContain('12345678Z');
    expect(raw).not.toContain('ES9121000418450200051332');
    expect(afterTexts.join('\n')).not.toContain('12345678Z');

    const jsonReport = JSON.stringify(report);
    expect(jsonReport).not.toContain('12345678Z');
    expect(jsonReport).not.toContain('Ana Ejemplo');
    expect(jsonReport).not.toContain(file);
  });

  it('copies shared Form XObjects before editing so page 2 stays intact', async () => {
    const input = fixture('shared-xobject.pdf');
    const { records, result } = await analyzePdf(input);
    expect(records).toHaveLength(2);
    const page1Targets: RedactionTarget[] = result.hits
      .filter((h) => h.page === 0)
      .map((h) => ({ page: h.page, rects: h.rects, glyphIndices: h.glyphIndices, category: h.category, valueNorm: h.valueNorm }));
    expect(page1Targets.length).toBeGreaterThan(0);

    const redacted = await redactPdf(input, undefined, page1Targets, nodeCodec);
    const afterTexts = await extractTextsNode(redacted.bytes);
    expect(afterTexts[0].replace(/\s+/g, '')).not.toContain('12345678Z');
    expect(afterTexts[1].replace(/\s+/g, '')).toContain('12345678Z');
  });

  it('flattens and redacts filled forms and FreeText notes while keeping unredacted values', async () => {
    const input = await formPdf({ appearances: true });
    const { report, afterTexts } = await runFullPipeline(input, [MARKERS.field]);
    expect(report.verification.structure.ok).toBe(true);
    expect(report.verification.text.ok).toBe(true);
    expect(report.verification.pixels.ok).toBe(true);
    expect(afterTexts[0]).not.toContain(MARKERS.field);
    expect(afterTexts[1]).toContain(MARKERS.other);

    const notePdf = fixture('freetext-note.pdf');
    const noteRes = await runFullPipeline(notePdf, ['Ana Ejemplo']);
    expect(noteRes.report.verification.structure.ok).toBe(true);
    expect(noteRes.report.verification.text.ok).toBe(true);
    expect(noteRes.afterTexts.join('\n').toLowerCase()).not.toContain('ana ejemplo');
  });

  it('redacts invisible OCR text layer (Tr 3)', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([400, 300]);
    page.drawText('Visible header stays', { x: 40, y: 240, size: 12, font });
    page.node.Resources()!.set(PDFName.of('Font'), doc.context.obj({ F1: font.ref }));
    page.node.set(
      PDFName.of('Contents'),
      doc.context.register(doc.context.flateStream('BT /F1 12 Tf 3 Tr 40 180 Td (12345678Z) Tj ET\nBT /F1 12 Tf 0 Tr 40 240 Td (Visible header stays) Tj ET')),
    );
    const input = await doc.save();
    const { redacted, report, afterTexts } = await runFullPipeline(input);
    expect(redacted.rasterizedPages).toEqual([]);
    expect(report.verification.text.ok).toBe(true);
    expect(report.verification.structure.ok).toBe(true);
    expect(afterTexts[0]).toContain('Visible header stays');
    expect(afterTexts[0]).not.toContain('12345678Z');
  });

  it('strips ActualText and Alt from both inline BDC dicts and /Resources /Properties', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const ctx = doc.context;
    const page = doc.addPage([400, 300]);
    const propRef = ctx.register(ctx.obj({ ActualText: PDFString.of('12345678Z'), Alt: PDFString.of('12345678Z') }));
    page.node.Resources()!.set(PDFName.of('Font'), ctx.obj({ F1: font.ref }));
    page.node.Resources()!.set(PDFName.of('Properties'), ctx.obj({ MC0: propRef }));
    page.node.set(
      PDFName.of('Contents'),
      ctx.register(ctx.flateStream(
        '/Span << /ActualText (12345678Z) /Alt (12345678Z) >> BDC BT /F1 12 Tf 40 200 Td (12345678Z) Tj ET EMC\n' +
        '/Span /MC0 BDC BT /F1 12 Tf 40 160 Td (Keep visible) Tj ET EMC',
      )),
    );
    const input = await doc.save({ useObjectStreams: false });
    const { redacted, report } = await runFullPipeline(input);
    expect(report.verification.structure.ok).toBe(true);
    expect(report.verification.text.ok).toBe(true);
    expect(await everything(redacted.bytes)).not.toContain('12345678Z');
    const loaded = await PDFDocument.load(redacted.bytes);
    expect(interpretPage(loaded, loaded.getPage(0).node).glyphs.map((g) => g.uni).join('')).toContain('Keep visible');
  });

  it('removes a glyph when a manual bar intersects only its edge (not center)', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([400, 200]);
    page.drawText('SECRET', { x: 100, y: 100, size: 16, font });
    page.drawText('SAFE', { x: 100, y: 40, size: 16, font });
    const input = await doc.save();

    const { records } = await analyzePdf(input);
    const sGlyph = records[0].glyphs.find((g) => g.uni === 'S')!;
    const [gx0, gy0, , gy1] = sGlyph.bbox;
    // Tiny sliver touching only the left 1pt edge of 'S'
    const edgeRect: Box = [gx0 - 1, gy0, gx0 + 0.5, gy1];
    const manual: RedactionTarget = { page: 0, rects: [edgeRect], manual: true, category: 'manual' };
    const redacted = await redactPdf(input, undefined, [manual], nodeCodec);
    const after = await extractTextsNode(redacted.bytes);
    expect(after[0]).not.toContain('SECRET');
    expect(after[0]).toContain('SAFE');
  });

  it('blacks out intersecting DCT images surgically and routes unsupported pages to D4b (including rotated + CropBox)', async () => {
    // 1. Surgical DCT image edit
    const doc1 = await PDFDocument.create({ updateMetadata: false });
    const img = await doc1.embedJpg(photoJpeg(120, 80, { quality: 0.9 }));
    const font1 = await doc1.embedFont(StandardFonts.Helvetica);
    const p1 = doc1.addPage([300, 300]);
    p1.drawImage(img, { x: 40, y: 80, width: 120, height: 80 });
    p1.drawText('12345678Z', { x: 50, y: 110, size: 12, font: font1 });
    const imgRes = await runFullPipeline(await doc1.save());
    expect(imgRes.redacted.rasterizedPages).toEqual([]);
    expect(imgRes.report.verification.pixels.ok).toBe(true);
    expect(imgRes.report.verification.text.ok).toBe(true);

    // 2. D4b fallback on rotated page with displaced CropBox + crossing curve + unsupported SMask
    const doc2 = await PDFDocument.create({ updateMetadata: false });
    const font2 = await doc2.embedFont(StandardFonts.Helvetica);
    const pngImg = await doc2.embedPng(photoPng(40, 40, { alpha: true }));
    const p2 = doc2.addPage([400, 300]);
    p2.setCropBox(20, 10, 360, 280);
    p2.setRotation(degrees(90));
    p2.drawImage(pngImg, { x: 60, y: 60, width: 40, height: 40 });
    p2.drawText('12345678Z', { x: 60, y: 75, size: 12, font: font2 });
    p2.drawText('Survives outside bar', { x: 180, y: 200, size: 12, font: font2 });
    // Force a crossing curved path over the bar
    const prevRef = p2.node.get(PDFName.of('Contents'))!;
    const prevContent = doc2.context.lookup(prevRef);
    const curveStream = doc2.context.register(doc2.context.flateStream('\nq 50 70 m 120 120 180 40 220 90 c S Q\n'));
    p2.node.set(
      PDFName.of('Contents'),
      doc2.context.obj([...(prevContent instanceof PDFArray ? prevContent.asArray() : [prevRef]), curveStream]),
    );
    const d4bInput = await doc2.save({ useObjectStreams: false });
    const d4bRes = await runFullPipeline(d4bInput);
    expect(d4bRes.redacted.rasterizedPages).toHaveLength(1);
    expect(d4bRes.report.verification.structure.ok).toBe(true);
    expect(d4bRes.report.verification.text.ok).toBe(true);
    expect(d4bRes.report.verification.pixels.ok).toBe(true);
  });

  it('unlocks and redacts password-protected PDFs', async () => {
    const input = fixture('aes128-user-password.pdf');
    const { redacted, report, afterTexts } = await runFullPipeline(input, [], 'abrir');
    expect(redacted.encryption).toBe('user-password');
    expect(report.verification.structure.ok).toBe(true);
    expect(report.verification.text.ok).toBe(true);
    expect(report.verification.pixels.ok).toBe(true);
    expect(afterTexts.join('\n')).not.toContain('12345678Z');
  });
});
