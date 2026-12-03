// Rule-based detection with control-digit validation plus case/accent-insensitive
// free-term search (plan §5). Runs on the text reconstructed by interpretPage.
import type { Glyph, PageRecord } from './interpret';
import type { Box } from './objects';

export type Category = 'dni' | 'nie' | 'cif' | 'iban' | 'tarjeta' | 'nss' | 'telefono' | 'correo' | 'matricula' | 'term' | 'manual';
export type Pass = 'espaciado' | 'unido' | 'compacto';

export interface DetectedHit {
  id: string;
  page: number;
  category: Exclude<Category, 'manual'>;
  pass?: Pass;
  glyphIndices: number[];
  rects: Box[];
  label: string;
  valueNorm: string;
}

const DNI_L = 'TRWAGMYFPDXBNJZSQVHLCKE';
const IBAN_LEN: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28,
  EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IS: 26, IT: 27, JO: 30,
  KW: 30, KZ: 20, LB: 28, LI: 21, LT: 20, LU: 20, LV: 21, MA: 28, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24,
  PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SE: 24, SI: 19, SK: 24, SM: 27, TN: 24, TR: 26, UA: 29, VA: 22, XK: 20,
};

const digits = (s: string) => s.replace(/\D/g, '');
const compact = (s: string) => s.replace(/[\s.\-/]/g, '').toUpperCase();

/** Normalizes text for matching and verification: NFKD without marks, lowercase, soft/EOL hyphens removed. */
export function normText(s: string): string {
  return (s || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\u00AD/g, '')
    .replace(/[-\u2010\u2011][ \t]*\n\s*/g, '')
    .replace(/\s+/g, '');
}

const normFold = (s: string) => (s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export const valid = {
  dni(s: string): boolean {
    const c = compact(s);
    return /^\d{8}[A-Z]$/.test(c) && DNI_L[+c.slice(0, 8) % 23] === c[8];
  },
  nie(s: string): boolean {
    const c = compact(s);
    if (!/^[XYZ]\d{7}[A-Z]$/.test(c)) return false;
    const n = String('XYZ'.indexOf(c[0])) + c.slice(1, 8);
    return DNI_L[+n % 23] === c[8];
  },
  cif(s: string): boolean {
    const c = compact(s);
    if (!/^[ABCDEFGHJNPQRSUVW]\d{7}[0-9A-J]$/.test(c)) return false;
    let sum = 0;
    for (let i = 1; i <= 7; i++) {
      let d = +c[i];
      if (i % 2) { d *= 2; d = Math.floor(d / 10) + (d % 10); }
      sum += d;
    }
    const k = (10 - (sum % 10)) % 10;
    const ctrl = c[8];
    if ('PQRSNW'.includes(c[0])) return ctrl === 'JABCDEFGHI'[k];
    if ('ABEH'.includes(c[0])) return ctrl === String(k);
    return ctrl === String(k) || ctrl === 'JABCDEFGHI'[k];
  },
  iban(s: string): boolean {
    const raw = s.replace(/[\s-]/g, '');
    if (!/^[A-Z]{2}/.test(raw)) return false;
    const c = compact(s);
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(c) || IBAN_LEN[c.slice(0, 2)] !== c.length) return false;
    const r = (c.slice(4) + c.slice(0, 4)).replace(/[A-Z]/g, (x) => String(x.charCodeAt(0) - 55));
    let m = 0;
    for (const d of r) m = (m * 10 + +d) % 97;
    return m === 1;
  },
  tarjeta(s: string): boolean {
    const c = digits(s);
    if (c.length < 13 || c.length > 19 || !/^[3-6]/.test(c) || /^(\d)\1+$/.test(c)) return false;
    let t = 0;
    for (let i = 0; i < c.length; i++) {
      let d = +c[c.length - 1 - i];
      if (i % 2) { d *= 2; if (d > 9) d -= 9; }
      t += d;
    }
    return t % 10 === 0;
  },
  nss(s: string): boolean {
    const m = s.replace(/\s/g, '').match(/^(\d{2})[/-]?(\d{7,8})[/-]?(\d{2})$/);
    if (!m) return false;
    const prov = +m[1];
    if (prov < 1 || prov > 53) return false;
    const n = m[2].length === 8 ? BigInt(m[1] + m[2]) : BigInt(prov) * 10000000n + BigInt(m[2]);
    return Number(n % 97n) === +m[3];
  },
  telefono(s: string): boolean {
    const stripped = s.replace(/\s/g, '');
    const c = digits(s);
    if (/^(?:\+|00)/.test(stripped)) {
      const intl = stripped.startsWith('00') ? c.slice(2) : c;
      if (intl.startsWith('34')) return /^34[6789]\d{8}$/.test(intl);
      return /^[1-9]\d{6,14}$/.test(intl);
    }
    return /^[6789]\d{8}$/.test(c);
  },
  correo: () => true,
  matricula: () => true,
};

type RuleCat = Exclude<Category, 'term' | 'manual'>;
const RULES: [RuleCat, RegExp][] = [
  ['correo', /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi],
  ['iban', /(?<![0-9])[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){11,30}/gi],
  ['nie', /(?<![0-9])[XYZ][ -]?(?:\d{7}|\d\.\d{3}\.\d{3})[ -]?[A-Z](?![0-9])/gi],
  ['dni', /(?<![0-9])(?:\d{8}|\d{2}\.\d{3}\.\d{3})[ -]?[A-Z](?![0-9])/gi],
  ['cif', /(?<![0-9])[ABCDEFGHJNPQRSUVW][ -]?\d{7}[ -]?[0-9A-J](?![0-9])/gi],
  ['nss', /(?<![\d/])\d{2}[ /-]\d{7,8}[ /-]\d{2}(?![\d/])|(?<![\d/])\d{11,12}(?![\d/])/g],
  ['tarjeta', /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g],
  ['telefono', /(?<![\d+])(?:(?:\+|00)34[ .-]?)?[6789]\d{2}(?:[ .-]?\d{2,3}){2,3}(?!\d)|(?<![\d+])(?:\+|00)[1-9]\d{0,2}[ .-]?(?:\(?\d{1,4}\)?[ .-]?){2,4}\d{2,4}(?!\d)/g],
  ['matricula', /(?<![A-Z0-9])\d{4}[ -]?[BCDFGHJKLMNPRSTVWXYZ]{3}(?![A-Z0-9])/g],
];

const SOLO_ESPACIADO = new Set<RuleCat>(['correo', 'matricula']);
const CLAVE: Partial<Record<RuleCat, RegExp>> = {
  telefono: /tel|tlf|tfno|m[oó]vil|phone|fax/i,
  tarjeta: /tarjeta|card|visa|mastercard|amex/i,
  nss: /seguridad\s*social|nss|afiliaci/i,
  matricula: /matr[ií]cula|veh[ií]culo|coche|turismo|furgoneta|moto|placa/i,
};
const PISTA_SIEMPRE = new Set<RuleCat>(['matricula']);

function pista(cat: RuleCat, T: string, at: number, s: string): boolean {
  const clue = CLAVE[cat];
  if (!clue) return true;
  if (cat === 'telefono' && /^(\+|00)[1-9]/.test(s.replace(/\s/g, ''))) return true;
  return clue.test(T.slice(Math.max(0, at - 40), at));
}

export interface TextStream { T: string; map: number[] }

/** Reconstructs reading-order text with geometry-derived spaces and line breaks. */
export function pageText(rec: PageRecord): TextStream {
  let T = '';
  const map: number[] = [];
  let prev: Glyph | null = null;
  for (let gi = 0; gi < rec.glyphs.length; gi++) {
    const g = rec.glyphs[gi];
    let u = g.uni ?? '\uFFFD';
    if (/^\s+$/.test(u)) u = ' ';
    if (prev) {
      const q = prev.quad;
      const h = Math.max(1, Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]));
      let dx = prev.baseEnd[0] - prev.base[0];
      let dy = prev.baseEnd[1] - prev.base[1];
      const L = Math.hypot(dx, dy);
      if (L < 1e-6) { dx = 1; dy = 0; } else { dx /= L; dy /= L; }
      const ex = g.base[0] - prev.baseEnd[0];
      const ey = g.base[1] - prev.baseEnd[1];
      const along = ex * dx + ey * dy;
      const perp = Math.abs(ex * dy - ey * dx);
      if (perp >= h * 0.5) { T += '\n'; map.push(-1); }
      else if ((along > h * 0.18 || along < -h) && !/\s$/.test(T)) { T += ' '; map.push(-1); }
    }
    if (u === ' ' && /\s$/.test(T)) { prev = g; continue; }
    for (let i = 0; i < u.length; i++) { T += u[i]; map.push(gi); }
    prev = g;
  }
  return { T, map };
}

function compactText(rec: PageRecord): TextStream {
  let T = '';
  const map: number[] = [];
  rec.glyphs.forEach((g, gi) => {
    const u = g.uni ?? '\uFFFD';
    for (let i = 0; i < u.length; i++) if (!/\s/.test(u[i])) { T += u[i]; map.push(gi); }
  });
  return { T, map };
}

function trimIban(T: string, start: number, len: number): number {
  const pos: number[] = [];
  for (let i = start; i < start + len; i++) if (!/[\s-]/.test(T[i])) pos.push(i);
  for (let L = Math.min(34, pos.length); L >= 15; L--) {
    const s = pos.slice(0, L).map((i) => T[i]).join('');
    if (valid.iban(s)) return pos[L - 1] - start + 1;
  }
  return 0;
}

const union = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** Groups glyph indices on the same line into padded bounding rectangles. */
export function glyphsToRects(rec: PageRecord, indices: number[], pad = 0.5): Box[] {
  const sorted = [...new Set(indices)].filter((i) => i >= 0 && i < rec.glyphs.length).sort((a, b) => a - b);
  const rects: Box[] = [];
  let cur: Box | null = null;
  let last: number | null = null;
  for (const gi of sorted) {
    const b = rec.glyphs[gi].bbox;
    const h = Math.max(1, b[3] - b[1]);
    const sameLine = cur !== null && last !== null && gi - last <= 3
      && Math.abs((b[1] + b[3]) / 2 - (cur[1] + cur[3]) / 2) < h * 0.6
      && b[0] - cur[2] < h * 2;
    if (sameLine && cur) cur = union(cur, b);
    else { if (cur) rects.push(cur); cur = [b[0], b[1], b[2], b[3]]; }
    last = gi;
  }
  if (cur) rects.push(cur);
  return rects.map((r) => [r[0] - pad, r[1] - pad, r[2] + pad, r[3] + pad]);
}

function eolHyphens(pt: TextStream): Set<number> {
  const eol = new Set<number>();
  for (let i = 0; i + 1 < pt.T.length; i++) {
    if (pt.T[i + 1] === '\n' && pt.map[i] >= 0 && /[-\u2010\u2011\u00AD]/.test(pt.T[i])) eol.add(pt.map[i]);
  }
  return eol;
}

/** Runs all validated pattern passes on one page. */
export function detectPage(rec: PageRecord, pageIndex: number): DetectedHit[] {
  const hits: DetectedHit[] = [];
  const usedGlyph = new Set<number>();
  const pt = pageText(rec);
  const passes: [Pass, TextStream][] = [
    ['espaciado', pt],
    ['unido', { T: pt.T.replace(/\n/g, ' '), map: pt.map }],
    ['compacto', compactText(rec)],
  ];
  let seq = 0;

  for (const [pass, { T, map }] of passes) {
    const taken = new Uint8Array(T.length);
    for (const [cat, re] of RULES) {
      if (pass !== 'espaciado' && SOLO_ESPACIADO.has(cat)) continue;
      for (const m of T.matchAll(re)) {
        const at = m.index ?? 0;
        let len = m[0].length;
        if (cat === 'iban') { len = trimIban(T, at, len); if (!len) continue; }
        else if (!valid[cat](m[0])) continue;
        if ((pass !== 'espaciado' || PISTA_SIEMPRE.has(cat)) && !pista(cat, T, at, m[0])) continue;
        if (taken.subarray(at, at + len).some((x) => x)) continue;
        const glyphs = [...new Set(map.slice(at, at + len).filter((x) => x >= 0))];
        if (!glyphs.length || glyphs.some((gi) => usedGlyph.has(gi))) continue;
        taken.fill(1, at, at + len);
        glyphs.forEach((gi) => usedGlyph.add(gi));
        const raw = T.slice(at, at + len).replace(/\s+/g, ' ').trim();
        hits.push({
          id: `p${pageIndex}-${cat}-${++seq}`,
          page: pageIndex,
          category: cat,
          pass,
          glyphIndices: glyphs,
          rects: glyphsToRects(rec, glyphs),
          label: raw,
          valueNorm: normText(raw),
        });
      }
    }
  }
  return hits;
}

/** Searches user-supplied free terms on a page, ignoring case, accents, whitespace and line-break hyphens. */
export function findTermsOnPage(rec: PageRecord, pageIndex: number, terms: string[]): DetectedHit[] {
  if (!rec.glyphs.length || !terms.length) return [];
  const pt = pageText(rec);
  const eol = eolHyphens(pt);
  let S = '';
  const map: number[] = [];
  const skipped: number[] = [];

  rec.glyphs.forEach((g, gi) => {
    if (g.uni === '\u00AD' || eol.has(gi)) { skipped.push(gi); return; }
    for (const ch of normFold(g.uni ?? '')) {
      if (/\s/.test(ch)) continue;
      S += ch;
      map.push(gi);
    }
  });

  const hits: DetectedHit[] = [];
  const seenSpan = new Set<string>();
  let seq = 0;

  for (const term of terms) {
    const nv = normText(term);
    if (!nv) continue;
    for (let i = S.indexOf(nv); i >= 0; i = S.indexOf(nv, i + 1)) {
      const set = new Set<number>();
      for (let j = i; j < i + nv.length; j++) set.add(map[j]);
      const a = map[i];
      const b = map[i + nv.length - 1];
      for (const gi of skipped) if (gi > a && gi < b) set.add(gi);
      const glyphIndices = [...set].sort((x, y) => x - y);
      const spanKey = glyphIndices.join(',');
      if (seenSpan.has(spanKey)) continue;
      seenSpan.add(spanKey);
      hits.push({
        id: `p${pageIndex}-term-${++seq}`,
        page: pageIndex,
        category: 'term',
        glyphIndices,
        rects: glyphsToRects(rec, glyphIndices),
        label: term.trim(),
        valueNorm: nv,
      });
    }
  }
  return hits;
}
