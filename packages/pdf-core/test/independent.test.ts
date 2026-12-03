// Independent verifier suite (pdfminer.six + pikepdf/qpdf + pypdfium2), run in
// CI via `npm run test:independent` when VERIFY_PYTHON is configured.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDocument, PDFName, StandardFonts, degrees } from '@cantoo/pdf-lib';
import { analyzePdf, findTermsOnPage, planRedaction, redactPdf, type RedactionTarget } from '@pdf-core';
import type { Box } from '../src/objects';
import { photoPng } from '../../../scripts/fixtures.mjs';
import { nodeCodec } from './node-codec';

const PY = process.env.VERIFY_PYTHON;
const SCRIPT = fileURLToPath(new URL('../../../scripts/verify-independent.py', import.meta.url));
const fixture = (f: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${f}`, import.meta.url)));

interface VerifyResult {
  pdfminer: string[][];
  raw: string[];
  structure: string[];
  qpdf: string[];
  pixels: {
    pagina: number;
    difFuera_max: number;
    pixFuera_gt32: number;
    pixFuera_total: number;
    negroDentro_min: number | null;
    d4b: boolean;
    difMediaD4b: number | null;
    tintaOriginal: number | null;
  }[];
}

function makeRasterizerNode(bytes: Uint8Array, password?: string) {
  return async (pageIndex: number, bars: Box[]) => {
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
    const doc = await task.promise;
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
      await task.destroy();
    }
  };
}

async function verifyIndependent(input: Uint8Array, terms: string[], password?: string) {
  const { records, result } = await analyzePdf(input, password);
  const termHits = records.flatMap((rec, i) => findTermsOnPage(rec, i, terms));
  const allHits = [...result.hits, ...termHits];
  const targets: RedactionTarget[] = allHits.map((h) => ({
    page: h.page,
    rects: h.rects,
    glyphIndices: h.glyphIndices,
    category: h.category,
    valueNorm: h.valueNorm,
  }));

  const plan = await planRedaction(input, password, targets);
  const redacted = await redactPdf(input, password, targets, nodeCodec, makeRasterizerNode(input, password));
  const d4b: Record<string, string[]> = {};
  for (const p of redacted.rasterizedPages) d4b[String(p.page)] = p.reasons;

  const work = mkdtempSync(join(tmpdir(), 'inkbar-ind-'));
  try {
    const origPath = join(work, 'orig.pdf');
    const outPath = join(work, 'out.pdf');
    writeFileSync(origPath, input);
    writeFileSync(outPath, redacted.bytes);
    const values = [...new Set(allHits.map((h) => h.label))];
    const stdout = execFileSync(PY!, [SCRIPT, origPath, outPath, '-'], {
      input: JSON.stringify({ values, bars: plan.barsByPage, d4b, password }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout) as VerifyResult;
    return { parsed, plan, redacted };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

describe.runIf(Boolean(PY))('independent oracle verification (pdfminer, pikepdf/qpdf, PDFium)', () => {
  it.each([
    { file: 'libreoffice-letter.pdf', password: undefined },
    { file: 'chrome-letter.pdf', password: undefined },
    { file: 'quartz-letter.pdf', password: undefined },
    { file: 'type0-identity-h.pdf', password: undefined },
    { file: 'text-operators.pdf', password: undefined },
    { file: 'reportlab-invoice.pdf', password: undefined },
    { file: 'fpdf2-payslip.pdf', password: undefined },
    { file: 'freetext-note.pdf', password: undefined },
    { file: 'aes128-user-password.pdf', password: 'abrir' },
  ])('passes pdfminer, raw bytes, structure, qpdf and PDFium pixels for $file', async ({ file, password }) => {
    const { parsed, plan } = await verifyIndependent(fixture(file), ['Ana Ejemplo'], password);
    expect(parsed.pdfminer.every((p) => p.length === 0)).toBe(true);
    expect(parsed.raw).toEqual([]);
    expect(parsed.structure).toEqual([]);
    expect(parsed.qpdf).toEqual([]);
    for (const px of parsed.pixels) {
      const hasBars = (plan.barsByPage[px.pagina]?.length ?? 0) > 0;
      if (hasBars) expect(px.negroDentro_min).toBeGreaterThanOrEqual(0.98);
      expect(px.pixFuera_gt32 / Math.max(1, px.pixFuera_total)).toBeLessThan(0.005);
    }
  });

  it('verifies D4b rasterized rotated page with displaced CropBox via PDFium', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pngImg = await doc.embedPng(photoPng(40, 40, { alpha: true }));
    const p = doc.addPage([400, 300]);
    p.setCropBox(20, 10, 360, 280);
    p.setRotation(degrees(90));
    p.drawImage(pngImg, { x: 60, y: 60, width: 40, height: 40 });
    p.drawText('12345678Z', { x: 60, y: 75, size: 12, font });
    p.drawText('Survives outside bar', { x: 180, y: 200, size: 12, font });
    const prevRef = p.node.get(PDFName.of('Contents'))!;
    const prevContent = doc.context.lookup(prevRef);
    const curveStream = doc.context.register(doc.context.flateStream('\nq 50 70 m 120 120 180 40 220 90 c S Q\n'));
    p.node.set(
      PDFName.of('Contents'),
      doc.context.obj([...(prevContent instanceof PDFArray ? prevContent.asArray() : [prevRef]), curveStream]),
    );

    const { parsed, redacted } = await verifyIndependent(await doc.save({ useObjectStreams: false }), []);
    expect(redacted.rasterizedPages).toHaveLength(1);
    expect(parsed.pdfminer.every((pg) => pg.length === 0)).toBe(true);
    expect(parsed.raw).toEqual([]);
    expect(parsed.structure).toEqual([]);
    expect(parsed.qpdf).toEqual([]);
    expect(parsed.pixels[0].d4b).toBe(true);
    expect(parsed.pixels[0].negroDentro_min).toBeGreaterThanOrEqual(0.98);
    expect(parsed.pixels[0].difMediaD4b).toBeLessThan(8);
  });
});
