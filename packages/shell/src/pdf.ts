// pdf.js, off the main thread and fed from memory, for previews. The file is
// read with the File API and never leaves the browser.
import * as pdfjs from 'pdfjs-dist';
import type { Box } from '@pdf-core/objects';
import { newPdfjsWorker } from './workers';

let pdfjsReady = false;
function setUpPdfjs() {
  if (pdfjsReady) return;
  pdfjs.GlobalWorkerOptions.workerPort = newPdfjsWorker();
  pdfjsReady = true;
}

// Every resource pdf.js may fetch comes from this origin (connect-src 'self').
const BASE = new URL('/pdfjs/', location.href).href;

export type Preview = { doc: pdfjs.PDFDocumentProxy; close: () => Promise<void> };

export async function openForPreview(bytes: ArrayBuffer, password?: string): Promise<Preview> {
  setUpPdfjs();
  // pdf.js TRANSFERS the buffer to its worker and leaves it unusable here: it
  // always gets a copy (a lesson from SignDrop that only a browser test caught).
  // No isEvalSupported: pdf.js 6.5 no longer has it nor uses eval (spike, P1);
  // the CSP, without 'unsafe-eval', is the defence.
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes.slice(0)), password,
    cMapUrl: BASE + 'cmaps/', cMapPacked: true, standardFontDataUrl: BASE + 'standard_fonts/',
    wasmUrl: BASE + 'wasm/', iccUrl: BASE + 'iccs/', useSystemFonts: false, enableXfa: false,
  });
  return { doc: await task.promise, close: () => task.destroy() };
}

/** One page as a PNG blob URL, `width` CSS pixels wide (at the screen's density). The caller revokes it. */
export async function renderThumbnail(doc: pdfjs.PDFDocumentProxy, pageNumber: number, width = 160): Promise<string> {
  const page = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const density = Math.min(2, globalThis.devicePixelRatio || 1);
  const vp = page.getViewport({ scale: (width * density) / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  await page.render({ canvas, viewport: vp, intent: 'print' }).promise;
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
  page.cleanup();
  canvas.width = canvas.height = 0;
  if (!blob) throw new Error('could not draw the page');
  return URL.createObjectURL(blob);
}

export interface RenderedPage {
  width: number;
  height: number;
  transform: number[];
}

/** Draws `pageNumber` (1-based) onto `canvas` and returns its viewport size and PDF->canvas transform. */
export async function renderPageToCanvas(
  doc: pdfjs.PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale = 1.4,
): Promise<RenderedPage> {
  const page = await doc.getPage(pageNumber);
  const vp = page.getViewport({ scale });
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  await page.render({ canvas, viewport: vp, intent: 'print' }).promise;
  page.cleanup();
  return { width: canvas.width, height: canvas.height, transform: [...vp.transform] };
}

/** D4b: renders a page with black bars burned in, counting any pdf.js rendering warnings. */
export async function rasterizePageWithBars(
  doc: pdfjs.PDFDocumentProxy,
  pageNumber: number,
  bars: Box[],
  dpi = 200,
): Promise<{ png: Uint8Array; warnings: number }> {
  let warnings = 0;
  const origWarn = console.warn;
  const origLog = console.log;
  console.warn = (...a: unknown[]) => {
    if (String(a[0]).startsWith('Warning')) warnings++;
    else origWarn(...a);
  };
  console.log = (...a: unknown[]) => {
    if (String(a[0]).startsWith('Warning')) warnings++;
    else origLog(...a);
  };
  const page = await doc.getPage(pageNumber);
  const vp = page.getViewport({ scale: dpi / 72 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2D context');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, viewport: vp, intent: 'print' }).promise;
    ctx.fillStyle = '#000000';
    const T = vp.transform;
    const ap = (x: number, y: number): [number, number] => [x * T[0] + y * T[2] + T[4], x * T[1] + y * T[3] + T[5]];
    for (const b of bars) {
      const [x0, y0] = ap(b[0], b[1]);
      const [x1, y1] = ap(b[2], b[3]);
      ctx.fillRect(Math.min(x0, x1) - 1, Math.min(y0, y1) - 1, Math.abs(x1 - x0) + 2, Math.abs(y1 - y0) + 2);
    }
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('could not encode rasterized page');
    return { png: new Uint8Array(await blob.arrayBuffer()), warnings };
  } finally {
    console.warn = origWarn;
    console.log = origLog;
    page.cleanup();
    canvas.width = canvas.height = 0;
  }
}

/** Extracts text from every page via pdf.js for pre/post redaction verification. */
export async function extractAllPageTexts(doc: pdfjs.PDFDocumentProxy): Promise<string[]> {
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    out.push(
      tc.items
        .map((it) => ('str' in it ? `${it.str}${it.hasEOL ? '\n' : ''}` : ''))
        .join(''),
    );
    page.cleanup();
  }
  return out;
}

/** Renders a page into an RGBA pixel buffer for pixel-difference verification. */
export async function renderPagePixels(
  doc: pdfjs.PDFDocumentProxy,
  pageNumber: number,
  scale = 1.5,
): Promise<{ width: number; height: number; data: Uint8ClampedArray; transform: number[] }> {
  const page = await doc.getPage(pageNumber);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('no 2D context');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, viewport: vp, intent: 'print' }).promise;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    return { width: canvas.width, height: canvas.height, data, transform: [...vp.transform] };
  } finally {
    page.cleanup();
    canvas.width = canvas.height = 0;
  }
}
