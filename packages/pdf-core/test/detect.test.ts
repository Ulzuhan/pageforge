import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { detectPage, findTermsOnPage, interpretPage, openPdf, valid } from '@pdf-core';

const fixture = (f: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${f}`, import.meta.url)));

describe('pattern validators', () => {
  it('validates DNI, NIE, CIF, IBAN, card, NSS, Spanish and E.164 phones', () => {
    const cases: [keyof typeof valid, string, boolean][] = [
      ['dni', '12345678Z', true],
      ['dni', '12.345.678-Z', true],
      ['dni', '12345678A', false],
      ['nie', 'X1234567L', true],
      ['nie', 'X-1234567-L', true],
      ['nie', 'X1234567A', false],
      ['cif', 'B12345674', true],
      ['cif', 'B12345675', false],
      ['cif', 'P1234567D', true],
      ['cif', 'Q2826000H', true],
      ['iban', 'ES91 2100 0418 4502 0005 1332', true],
      ['iban', 'ES91-2100-0418-4502-0005-1332', true],
      ['iban', 'ES92 2100 0418 4502 0005 1332', false],
      ['iban', 'DE89370400440532013000', true],
      ['iban', 'GB82WEST12345698765432', true],
      ['tarjeta', '4111 1111 1111 1111', true],
      ['tarjeta', '4111 1111 1111 1112', false],
      ['tarjeta', '5555555555554444', true],
      ['tarjeta', '0000000000000000', false],
      ['nss', '28/12345678/40', true],
      ['nss', '28 1234567 42', true],
      ['nss', '28 1234567 77', false],
      ['telefono', '+34 600 000 000', true],
      ['telefono', '912 345 678', true],
      ['telefono', '512 345 678', false],
      ['telefono', '0034 600000000', true],
      ['telefono', '+1 202 555 0143', true],
      ['telefono', '+44 20 7946 0958', true],
      ['telefono', '+1 123', false],
    ];
    for (const [cat, val, expected] of cases) {
      expect(valid[cat](val), `${cat}: ${val}`).toBe(expected);
    }
  });
});

describe('detectPage & findTermsOnPage', () => {
  it.each([
    'libreoffice-letter.pdf',
    'chrome-letter.pdf',
    'quartz-letter.pdf',
    'reportlab-invoice.pdf',
    'fpdf2-payslip.pdf',
  ])('finds validated personal data in %s', async (file) => {
    const { doc } = await openPdf(fixture(file));
    const hits = doc.getPages().flatMap((p, i) => detectPage(interpretPage(doc, p.node), i));
    const cats = new Set(hits.map((h) => h.category));
    expect(cats.has('dni')).toBe(true);
    expect(cats.has('iban')).toBe(true);
    expect(cats.has('correo')).toBe(true);
  });

  it('finds hyphenated IBANs and generic E.164 phone numbers', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([500, 400]);
    page.drawText('IBAN ES91-2100-0418-4502-0005-1332', { x: 40, y: 300, size: 12, font });
    page.drawText('Phone: +44 20 7946 0958', { x: 40, y: 270, size: 12, font });
    const loaded = await PDFDocument.load(await doc.save(), { updateMetadata: false });
    const hits = detectPage(interpretPage(loaded, loaded.getPage(0).node), 0);
    expect(hits.some((h) => h.category === 'iban' && h.valueNorm.replace(/-/g, '') === 'es9121000418450200051332')).toBe(true);
    expect(hits.some((h) => h.category === 'telefono' && h.valueNorm.includes('+442079460958'))).toBe(true);
  });

  it('matches free terms case-insensitively, accent-insensitively, and across soft/EOL hyphens', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([500, 400]);
    page.drawText('Firmado por Ána Ejemp-', { x: 40, y: 300, size: 12, font });
    page.drawText('lo Prueba', { x: 40, y: 280, size: 12, font });
    page.drawText('Calle\u00ADMayor 10', { x: 40, y: 240, size: 12, font });
    const loaded = await PDFDocument.load(await doc.save(), { updateMetadata: false });
    const rec = interpretPage(loaded, loaded.getPage(0).node);
    const hits = findTermsOnPage(rec, 0, ['ana ejemplo prueba', 'calle mayor']);
    expect(hits).toHaveLength(2);
    expect(hits.every((h) => h.category === 'term' && h.rects.length >= 1)).toBe(true);
  });
});
