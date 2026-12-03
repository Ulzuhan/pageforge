// Structural verification (runs inside pdf-core's worker) plus re-exports of the
// pure verification helpers so @pdf-core consumers keep a single entry point.
import { PDFDocument, PDFRawStream } from '@cantoo/pdf-lib';
import { jpegPayload } from './clean';
import { interpretPage } from './interpret';
import { stripJpeg } from './jpeg';
import { N, look, name, type Box } from './objects';
import { residue } from './sanitize';
import type { StructureVerification } from './verify-client';

export {
  buildRedactionReport, comparePagePixels, sha256Hex, verifyExtractedText,
  type BuildReportInput, type PixelBuffer, type PixelPageResult, type RedactionReport,
  type StructureVerification, type TextVerification, type VerifyTarget,
} from './verify-client';

const center = (b: Box): [number, number] => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
const contains = (r: Box, [x, y]: [number, number]) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3];

/** Verification 1/3 (structure): residue, JPEG metadata, and zero glyphs left under surgical bars. */
export async function verifyStructure(bytes: Uint8Array, surgicalBarsByPage: Record<number, Box[]>): Promise<StructureVerification> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const issues = residue(doc);

  for (const [, s] of doc.context.enumerateIndirectObjects()) {
    if (!(s instanceof PDFRawStream) || name(look(doc.context, s.dict.get(N('Subtype')))) !== 'Image') continue;
    const payload = jpegPayload(doc.context, s);
    if (!payload) continue;
    try {
      if (stripJpeg(payload.bytes).removed.length) issues.push('JPEG metadata');
    } catch {
      /* non-walkable stream left untouched */
    }
  }

  const pages = doc.getPages();
  for (const [pageStr, bars] of Object.entries(surgicalBarsByPage)) {
    const pageIdx = Number(pageStr);
    const page = pages[pageIdx];
    if (!page || !bars.length) continue;
    const rec = interpretPage(doc, page.node);
    const surviving = rec.glyphs.filter((g) => bars.some((b) => contains(b, center(g.bbox))));
    if (surviving.length) issues.push(`page ${pageIdx + 1}: ${surviving.length} glyph(s) remain under bar`);
  }

  return { ok: issues.length === 0, issues: [...new Set(issues)] };
}
