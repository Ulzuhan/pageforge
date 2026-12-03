// Main-thread verification and report helpers (zero @cantoo/pdf-lib dependency):
//  - pdf.js extracted-text check before vs after
//  - pixel comparison inside/outside redaction bars
//  - SHA-256 and sensitive-data-free redaction receipt report
import { normText, type Category } from './detect';
import type { Box } from './objects';

export interface StructureVerification {
  ok: boolean;
  issues: string[];
}

export interface TextVerification {
  ok: boolean;
  details: string;
  leaks: { page: number; remaining: number }[];
}

export interface PixelBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface PixelPageResult {
  ok: boolean;
  insideMax: number;
  outsideMad: number;
  reason?: string;
}

export interface VerifyTarget {
  page: number;
  category: Category;
  valueNorm?: string;
}

export interface RedactionReport {
  tool: 'InkBar';
  version: string;
  date: string;
  inputSha256: string;
  outputSha256: string;
  pages: number;
  counts: {
    total: number;
    byCategory: Partial<Record<Category, number>>;
    byPage: Record<number, number>;
  };
  rasterizedPages: { page: number; reasons: string[]; renderWarnings: number }[];
  verification: {
    text: { ok: boolean; details: string };
    pixels: { ok: boolean; pagesChecked: number; maxOutsideMad: number; maxInsideChannel: number; details: string };
    structure: { ok: boolean; issues: string[] };
  };
}

function insetBox(b: Box, d: number): Box {
  const x0 = b[0] + d;
  const y0 = b[1] + d;
  const x1 = b[2] - d;
  const y1 = b[3] - d;
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : b;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) count++;
  return count;
}

/** Verification 2/3 (text): checks pdf.js-extracted text before vs after without exposing sensitive strings. */
export function verifyExtractedText(
  beforePageTexts: string[],
  afterPageTexts: string[],
  targets: VerifyTarget[],
): TextVerification {
  const perPage = new Map<number, Map<string, number>>();
  for (const t of targets) {
    const vn = t.valueNorm ? normText(t.valueNorm) : '';
    if (!vn) continue;
    let m = perPage.get(t.page);
    if (!m) { m = new Map(); perPage.set(t.page, m); }
    m.set(vn, (m.get(vn) ?? 0) + 1);
  }

  const leaks: { page: number; remaining: number }[] = [];
  for (const [page, counts] of perPage) {
    const before = normText(beforePageTexts[page] ?? '');
    const after = normText(afterPageTexts[page] ?? '');
    for (const [val, redactedCount] of counts) {
      const beforeCount = countOccurrences(before, val);
      const afterCount = countOccurrences(after, val);
      const allowed = Math.max(0, beforeCount - redactedCount);
      if (afterCount > allowed) {
        leaks.push({ page, remaining: afterCount - allowed });
      }
    }
  }

  if (leaks.length) {
    const pages = [...new Set(leaks.map((l) => l.page + 1))].sort((a, b) => a - b).join(', ');
    return { ok: false, details: `Redacted text still detected on page(s): ${pages}.`, leaks };
  }
  return { ok: true, details: 'Zero redacted text occurrences found after extraction.', leaks: [] };
}

/** Verification 3/3 (pixels): opaque dark bars inside, unchanged pixels outside. */
export function comparePagePixels(
  orig: PixelBuffer,
  out: PixelBuffer,
  barPixelRects: Box[],
  isD4b: boolean,
): PixelPageResult {
  if (Math.abs(orig.width - out.width) > 2 || Math.abs(orig.height - out.height) > 2) {
    return {
      ok: false,
      insideMax: 255,
      outsideMad: 255,
      reason: `page dimensions changed (${orig.width}x${orig.height} -> ${out.width}x${out.height})`,
    };
  }
  const w = Math.min(orig.width, out.width);
  const h = Math.min(orig.height, out.height);
  if (!w || !h) return { ok: false, insideMax: 255, outsideMad: 255, reason: 'empty rendered page' };

  const normBar = (b: Box): Box => [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])];
  const bars = barPixelRects.map(normBar);
  const innerBars = bars.map((b) => (b[2] - b[0] >= 6 && b[3] - b[1] >= 6 ? insetBox(b, 2) : b));
  const outerBars = bars.map((b): Box => [b[0] - 3, b[1] - 3, b[2] + 3, b[3] + 3]);

  let insideSum = 0;
  let insideCount = 0;
  let insideMax = 0;
  let outsideDiff = 0;
  let outsideCount = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inInner = innerBars.some((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]);
      const inOuter = outerBars.some((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]);
      const oIdx = (y * orig.width + x) * 4;
      const nIdx = (y * out.width + x) * 4;

      if (inInner) {
        const r = out.data[nIdx];
        const g = out.data[nIdx + 1];
        const b = out.data[nIdx + 2];
        const mx = Math.max(r, g, b);
        if (mx > insideMax) insideMax = mx;
        insideSum += r + g + b;
        insideCount += 3;
      } else if (!inOuter) {
        outsideDiff +=
          Math.abs(orig.data[oIdx] - out.data[nIdx]) +
          Math.abs(orig.data[oIdx + 1] - out.data[nIdx + 1]) +
          Math.abs(orig.data[oIdx + 2] - out.data[nIdx + 2]);
        outsideCount += 3;
      }
    }
  }

  const insideMean = insideCount ? insideSum / insideCount : 0;
  const outsideMad = outsideCount ? outsideDiff / outsideCount : 0;
  const madLimit = isD4b ? 8.0 : 1.5;

  if (insideCount && (insideMean > 15 || insideMax > 40)) {
    return {
      ok: false,
      insideMax,
      outsideMad,
      reason: `bar interior is not opaque black (max ${insideMax}/255, mean ${insideMean.toFixed(1)})`,
    };
  }
  if (outsideMad > madLimit) {
    return {
      ok: false,
      insideMax,
      outsideMad,
      reason: `pixels outside bars changed (MAD ${outsideMad.toFixed(2)} > ${madLimit})`,
    };
  }
  return { ok: true, insideMax, outsideMad };
}

/** SHA-256 hex digest using Web Crypto (works in browser, worker, and Node 22). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface BuildReportInput {
  inputSha256: string;
  outputSha256: string;
  pages: number;
  targets: VerifyTarget[];
  rasterizedPages: { page: number; reasons: string[]; renderWarnings: number }[];
  text: TextVerification;
  pixels: { ok: boolean; pagesChecked: number; maxOutsideMad: number; maxInsideChannel: number; details: string };
  structure: StructureVerification;
  date?: string;
}

/** Builds a sensitive-data-free redaction receipt report (no values, no terms, no file names). */
export function buildRedactionReport(input: BuildReportInput): RedactionReport {
  const byCategory: Partial<Record<Category, number>> = {};
  const byPage: Record<number, number> = {};
  for (const t of input.targets) {
    byCategory[t.category] = (byCategory[t.category] ?? 0) + 1;
    const p1 = t.page + 1;
    byPage[p1] = (byPage[p1] ?? 0) + 1;
  }

  return {
    tool: 'InkBar',
    version: '0.1.0',
    date: input.date ?? new Date().toISOString(),
    inputSha256: input.inputSha256,
    outputSha256: input.outputSha256,
    pages: input.pages,
    counts: {
      total: input.targets.length,
      byCategory,
      byPage,
    },
    rasterizedPages: input.rasterizedPages.map((p) => ({
      page: p.page + 1,
      reasons: p.reasons,
      renderWarnings: p.renderWarnings,
    })),
    verification: {
      text: { ok: input.text.ok, details: input.text.details },
      pixels: input.pixels,
      structure: input.structure,
    },
  };
}
