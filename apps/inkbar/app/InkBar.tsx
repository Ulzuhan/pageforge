import { useEffect, useMemo, useRef, useState } from 'react';
import type * as pdfjs from 'pdfjs-dist';
import type { Category, DetectedHit } from '@pdf-core/detect';
import type { Box } from '@pdf-core/objects';
import type { RedactionTarget } from '@pdf-core/redact';
import {
  buildRedactionReport, comparePagePixels, sha256Hex, verifyExtractedText,
  type RedactionReport,
} from '@pdf-core/verify-client';
import {
  Download, EncryptionNotice, FilePicker, Notice, PasswordPrompt, SizeNotice, TOO_LARGE, Working,
  baseName, extractAllPageTexts, inkbarAnalyze, inkbarApply, inkbarPlan, inkbarSearchTerms, inkbarVerifyStructure,
  openForPreview, plural, rasterizePageWithBars, renderPagePixels, size, CoreError,
  type InkBarAnalysis,
} from '@shell';
import { PageStage, type StageBox } from './PageStage';

interface ManualBox {
  id: string;
  page: number;
  rect: Box;
}

type DocPhase =
  | { phase: 'idle' }
  | { phase: 'reading'; name: string }
  | { phase: 'password'; name: string; wrong: boolean }
  | { phase: 'failed'; name: string; message: string }
  | { phase: 'ready'; file: File; password?: string; analysis: InkBarAnalysis; preview: pdfjs.PDFDocumentProxy };

type RunPhase =
  | { phase: 'idle' }
  | { phase: 'working'; step: string }
  | { phase: 'error'; message: string }
  | {
      phase: 'done';
      bytes: ArrayBuffer;
      reportBytes: ArrayBuffer;
      report: RedactionReport;
      allPassed: boolean;
    };

const CAT_LABEL: Record<Category, string> = {
  dni: 'DNI',
  nie: 'NIE',
  cif: 'CIF / NIF',
  iban: 'IBAN',
  tarjeta: 'Card',
  nss: 'Social Security',
  telefono: 'Phone',
  correo: 'E-mail',
  matricula: 'Licence plate',
  term: 'Custom terms',
  manual: 'Manual boxes',
};

const CAT_ORDER: Category[] = ['dni', 'nie', 'cif', 'iban', 'tarjeta', 'nss', 'telefono', 'correo', 'matricula', 'term', 'manual'];

function mapBoxToPixels(b: Box, t: number[]): Box {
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

export function InkBar() {
  const [docState, setDocState] = useState<DocPhase>({ phase: 'idle' });
  const [runState, setRunState] = useState<RunPhase>({ phase: 'idle' });
  const [pageIdx, setPageIdx] = useState(0);
  const [terms, setTerms] = useState<string[]>([]);
  const [termDraft, setTermDraft] = useState('');
  const [termHits, setTermHits] = useState<DetectedHit[]>([]);
  const [disabledIds, setDisabledIds] = useState<Set<string>>(new Set());
  const [manualBoxes, setManualBoxes] = useState<ManualBox[]>([]);

  const fileRef = useRef<File | null>(null);
  const previewCloseRef = useRef<(() => Promise<void>) | null>(null);
  const turnRef = useRef(0);
  const manualSeqRef = useRef(1);

  useEffect(() => () => {
    turnRef.current++;
    void previewCloseRef.current?.();
  }, []);

  const reportUrl = useMemo(
    () => (runState.phase === 'done' && runState.allPassed
      ? URL.createObjectURL(new Blob([runState.reportBytes], { type: 'application/json' }))
      : null),
    [runState],
  );
  useEffect(() => () => { if (reportUrl) URL.revokeObjectURL(reportUrl); }, [reportUrl]);

  async function openFile(f: File, password?: string) {
    const mine = ++turnRef.current;
    await previewCloseRef.current?.();
    previewCloseRef.current = null;
    setRunState({ phase: 'idle' });
    setTerms([]);
    setTermDraft('');
    setTermHits([]);
    setDisabledIds(new Set());
    setManualBoxes([]);
    setPageIdx(0);

    if (f.size >= TOO_LARGE) {
      setDocState({ phase: 'failed', name: f.name, message: `${f.name} is too large to work on in a browser tab.` });
      return;
    }
    setDocState({ phase: 'reading', name: f.name });

    let analysis: InkBarAnalysis;
    try {
      analysis = await inkbarAnalyze(f, password);
    } catch (e) {
      if (mine !== turnRef.current) return;
      const code = e instanceof CoreError ? e.code : 'failed';
      if (code === 'password' || code === 'wrong-password') {
        setDocState({ phase: 'password', name: f.name, wrong: code === 'wrong-password' });
      } else {
        setDocState({ phase: 'failed', name: f.name, message: 'This file could not be read as a PDF.' });
      }
      return;
    }
    if (mine !== turnRef.current) return;

    try {
      const opened = await openForPreview(await f.arrayBuffer(), password);
      if (mine !== turnRef.current) { await opened.close(); return; }
      previewCloseRef.current = opened.close;
      setDocState({ phase: 'ready', file: f, password, analysis, preview: opened.doc });
    } catch {
      if (mine !== turnRef.current) return;
      setDocState({ phase: 'failed', name: f.name, message: 'The browser renderer could not open this PDF.' });
    }
  }

  async function syncTerms(nextTerms: string[]) {
    if (docState.phase !== 'ready') return;
    setTerms(nextTerms);
    setRunState({ phase: 'idle' });
    if (!nextTerms.length) { setTermHits([]); return; }
    try {
      const hits = await inkbarSearchTerms(docState.analysis.docId, nextTerms, docState.file, docState.password);
      setTermHits(hits);
    } catch {
      setTermHits([]);
    }
  }

  function addTerm() {
    const clean = termDraft.trim();
    if (!clean) return;
    setTermDraft('');
    if (terms.some((t) => t.toLowerCase() === clean.toLowerCase())) return;
    void syncTerms([...terms, clean]);
  }

  function toggleHit(id: string) {
    setRunState({ phase: 'idle' });
    setDisabledIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setCategoryActive(cat: Exclude<Category, 'manual'>, active: boolean) {
    if (docState.phase !== 'ready') return;
    setRunState({ phase: 'idle' });
    const all = [...docState.analysis.hits, ...termHits].filter((h) => h.category === cat);
    setDisabledIds((prev) => {
      const next = new Set(prev);
      for (const h of all) {
        if (active) next.delete(h.id);
        else next.add(h.id);
      }
      return next;
    });
  }

  function addManualBox(rect: Box) {
    const id = `manual-${pageIdx}-${manualSeqRef.current++}`;
    setRunState({ phase: 'idle' });
    setManualBoxes((prev) => [...prev, { id, page: pageIdx, rect }]);
  }

  function removeManualBox(id: string) {
    setRunState({ phase: 'idle' });
    setManualBoxes((prev) => prev.filter((m) => m.id !== id));
  }

  const allHits = useMemo(
    () => (docState.phase === 'ready' ? [...docState.analysis.hits, ...termHits] : []),
    [docState, termHits],
  );

  const activeTargets: RedactionTarget[] = useMemo(() => {
    const targets: RedactionTarget[] = [];
    for (const h of allHits) {
      if (disabledIds.has(h.id)) continue;
      targets.push({
        page: h.page,
        rects: h.rects,
        glyphIndices: h.glyphIndices,
        category: h.category,
        valueNorm: h.valueNorm,
      });
    }
    for (const m of manualBoxes) {
      targets.push({ page: m.page, rects: [m.rect], manual: true, category: 'manual' });
    }
    return targets;
  }, [allHits, disabledIds, manualBoxes]);

  const stageBoxes: StageBox[] = useMemo(() => {
    const list: StageBox[] = [];
    for (const h of allHits) {
      if (h.page !== pageIdx) continue;
      for (const r of h.rects) {
        list.push({ id: h.id, rect: r, active: !disabledIds.has(h.id), manual: false, label: `${CAT_LABEL[h.category]}: ${h.label}` });
      }
    }
    for (const m of manualBoxes) {
      if (m.page !== pageIdx) continue;
      list.push({ id: m.id, rect: m.rect, active: true, manual: true, label: 'Manual box (click to remove)' });
    }
    return list;
  }, [allHits, disabledIds, manualBoxes, pageIdx]);

  async function executeRedaction() {
    if (docState.phase !== 'ready' || !activeTargets.length) return;
    const { file, password, analysis, preview } = docState;
    setRunState({ phase: 'working', step: 'Planning redaction' });

    try {
      const plan = await inkbarPlan(file, password, activeTargets);
      const d4bSet = new Set(plan.d4bPages.map((p) => p.page));
      const pagesWithBars = Object.keys(plan.barsByPage)
        .map(Number)
        .filter((p) => plan.barsByPage[p]?.length);

      setRunState({ phase: 'working', step: 'Rendering pages and extracting baseline text' });
      const rasters: { page: number; png: ArrayBuffer; warnings: number }[] = [];
      for (const p of plan.d4bPages) {
        const r = await rasterizePageWithBars(preview, p.page + 1, p.bars, 200);
        const pngCopy = new Uint8Array(r.png).buffer;
        rasters.push({ page: p.page, png: pngCopy, warnings: r.warnings });
      }

      const beforeTexts = await extractAllPageTexts(preview);
      const origPixels = new Map<number, Awaited<ReturnType<typeof renderPagePixels>>>();
      for (const p of pagesWithBars) {
        origPixels.set(p, await renderPagePixels(preview, p + 1, 1.5));
      }

      setRunState({ phase: 'working', step: 'Applying redaction and cleaning file' });
      const applied = await inkbarApply(file, password, activeTargets, rasters);

      setRunState({ phase: 'working', step: 'Running triple verification' });
      const surgicalBars: Record<number, Box[]> = {};
      for (const p of pagesWithBars) {
        if (!d4bSet.has(p)) surgicalBars[p] = plan.barsByPage[p];
      }

      const structure = await inkbarVerifyStructure(applied.bytes, surgicalBars);

      const outPreview = await openForPreview(applied.bytes, undefined);
      let afterTexts: string[] = [];
      let maxOutsideMad = 0;
      let maxInsideChannel = 0;
      let pixelOk = true;
      let pixelFailReason = '';

      try {
        afterTexts = await extractAllPageTexts(outPreview.doc);
        for (const p of pagesWithBars) {
          const orig = origPixels.get(p)!;
          const outPx = await renderPagePixels(outPreview.doc, p + 1, 1.5);
          const barRects = plan.barsByPage[p].map((b) => mapBoxToPixels(b, orig.transform));
          const cmp = comparePagePixels(orig, outPx, barRects, d4bSet.has(p));
          maxOutsideMad = Math.max(maxOutsideMad, cmp.outsideMad);
          maxInsideChannel = Math.max(maxInsideChannel, cmp.insideMax);
          if (!cmp.ok) {
            pixelOk = false;
            pixelFailReason = `Page ${p + 1}: ${cmp.reason ?? 'pixel check failed'}`;
            break;
          }
        }
      } finally {
        await outPreview.close();
      }

      const textCheck = verifyExtractedText(beforeTexts, afterTexts, activeTargets);
      const pixelsCheck = {
        ok: pixelOk,
        pagesChecked: pagesWithBars.length,
        maxOutsideMad: Number(maxOutsideMad.toFixed(3)),
        maxInsideChannel,
        details: pixelOk
          ? `Checked ${plural(pagesWithBars.length, 'page')}: bars opaque, max outside MAD ${maxOutsideMad.toFixed(2)}/255.`
          : pixelFailReason,
      };

      const inputBytes = new Uint8Array(await file.arrayBuffer());
      const outputBytes = new Uint8Array(applied.bytes);
      const [inputSha256, outputSha256] = await Promise.all([sha256Hex(inputBytes), sha256Hex(outputBytes)]);

      const report = buildRedactionReport({
        inputSha256,
        outputSha256,
        pages: analysis.pages,
        targets: activeTargets,
        rasterizedPages: applied.rasterizedPages,
        text: textCheck,
        pixels: pixelsCheck,
        structure,
      });
      const reportBytes = new TextEncoder().encode(JSON.stringify(report, null, 2) + '\n').buffer;
      const allPassed = textCheck.ok && pixelsCheck.ok && structure.ok;

      setRunState({
        phase: 'done',
        bytes: applied.bytes,
        reportBytes,
        report,
        allPassed,
      });
    } catch (e) {
      setRunState({ phase: 'error', message: (e as Error)?.message || 'Redaction failed.' });
    }
  }

  const ready = docState.phase === 'ready' ? docState : null;
  const pageMeta = ready?.analysis.pageInfo[pageIdx];

  return (
    <section className="tool">
      <Notice tone="info">
        InkBar detects validated patterns automatically; add names, addresses or draw boxes yourself. Always review every page before sending.
      </Notice>

      <FilePicker
        accept="application/pdf,.pdf"
        label="Choose a PDF to review and redact"
        onFiles={([f]) => { fileRef.current = f; void openFile(f); }}
      />

      {docState.phase === 'reading' && <Working what={`Reading and analyzing ${docState.name}`} />}
      {docState.phase === 'password' && (
        <PasswordPrompt
          name={docState.name}
          wrong={docState.wrong}
          onSubmit={(pw) => { if (fileRef.current) void openFile(fileRef.current, pw); }}
        />
      )}
      {docState.phase === 'failed' && <p className="status error" data-testid="status">{docState.message}</p>}

      {ready && (
        <>
          <div className="chosen">
            <strong>{ready.file.name}</strong>
            <span>{size(ready.file.size)} · {plural(ready.analysis.pages, 'page')}</span>
            {ready.analysis.producer && <span className="muted">Producer: {ready.analysis.producer}</span>}
          </div>
          <SizeNotice bytes={ready.file.size} />
          <EncryptionNotice encryption={[ready.analysis.encryption]} />
          {ready.analysis.signed && (
            <Notice tone="warn">This PDF carries a digital signature. Redacting it removes the signature in the saved copy.</Notice>
          )}
          {pageMeta?.scanned && (
            <Notice tone="warn">Page {pageIdx + 1} has no text layer (scanned image). InkBar v0.1 does not run OCR; draw boxes over sensitive regions manually.</Notice>
          )}

          <div className="ink-workspace">
            <div className="ink-canvas-pane">
              <div className="ink-pager">
                <button type="button" disabled={pageIdx <= 0} onClick={() => setPageIdx((p) => Math.max(0, p - 1))} data-testid="prev-page">
                  Previous
                </button>
                <span data-testid="page-indicator">Page {pageIdx + 1} of {ready.analysis.pages}</span>
                <button
                  type="button"
                  disabled={pageIdx >= ready.analysis.pages - 1}
                  onClick={() => setPageIdx((p) => Math.min(ready.analysis.pages - 1, p + 1))}
                  data-testid="next-page"
                >
                  Next
                </button>
                <span className="muted">Drag on the page to draw a redaction box; click a box to toggle or remove it.</span>
              </div>
              <PageStage
                doc={ready.preview}
                pageNumber={pageIdx + 1}
                boxes={stageBoxes}
                onToggleBox={(id) => {
                  if (id.startsWith('manual-')) removeManualBox(id);
                  else toggleHit(id);
                }}
                onAddManual={addManualBox}
              />
            </div>

            <aside className="ink-sidebar">
              <div className="ink-terms">
                <label htmlFor="ink-term-input"><strong>Custom terms (names, addresses)</strong></label>
                <form className="ink-terms-row" onSubmit={(e) => { e.preventDefault(); addTerm(); }}>
                  <input
                    id="ink-term-input"
                    type="text"
                    value={termDraft}
                    onChange={(e) => setTermDraft(e.target.value)}
                    placeholder="Add a name or term…"
                    data-testid="term-input"
                  />
                  <button type="submit" data-testid="term-add">Add</button>
                </form>
                {terms.length > 0 && (
                  <div className="ink-chips">
                    {terms.map((t) => (
                      <span className="ink-chip" key={t}>
                        {t}
                        <button type="button" aria-label={`Remove ${t}`} onClick={() => void syncTerms(terms.filter((x) => x !== t))}>×</button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="ink-groups" data-testid="findings">
                {allHits.length === 0 && manualBoxes.length === 0 && (
                  <p className="muted">No patterns found yet. Add custom terms or draw boxes directly on the page.</p>
                )}

                {CAT_ORDER.map((cat) => {
                  if (cat === 'manual') {
                    if (!manualBoxes.length) return null;
                    return (
                      <div className="ink-group" key="manual">
                        <div className="ink-group-head">
                          <span>{CAT_LABEL.manual} ({manualBoxes.length})</span>
                        </div>
                        {manualBoxes.map((m, idx) => (
                          <div className="ink-hit" key={m.id}>
                            <span className="ink-hit-page">p.{m.page + 1}</span>
                            <span>Box #{idx + 1}</span>
                            <button type="button" onClick={() => removeManualBox(m.id)}>Remove</button>
                          </div>
                        ))}
                      </div>
                    );
                  }
                  const list = allHits.filter((h) => h.category === cat);
                  if (!list.length) return null;
                  const activeCount = list.filter((h) => !disabledIds.has(h.id)).length;
                  return (
                    <div className="ink-group" key={cat}>
                      <div className="ink-group-head">
                        <span>{CAT_LABEL[cat]} ({activeCount}/{list.length})</span>
                        <button type="button" onClick={() => setCategoryActive(cat, activeCount < list.length)}>
                          {activeCount < list.length ? 'Select all' : 'Clear'}
                        </button>
                      </div>
                      {list.map((h) => (
                        <div className="ink-hit" key={h.id}>
                          <label>
                            <input
                              type="checkbox"
                              checked={!disabledIds.has(h.id)}
                              onChange={() => toggleHit(h.id)}
                            />
                            <span>{h.label}</span>
                          </label>
                          <span className="ink-hit-page">p.{h.page + 1}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                className="primary"
                disabled={!activeTargets.length || runState.phase === 'working'}
                onClick={() => void executeRedaction()}
                data-testid="redact-run"
              >
                {runState.phase === 'working' ? 'Redacting…' : `Redact and verify (${activeTargets.length})`}
              </button>
            </aside>
          </div>

          {runState.phase === 'working' && <Working what={runState.step} />}
          {runState.phase === 'error' && <Notice tone="error">{runState.message}</Notice>}

          {runState.phase === 'done' && (
            <div className="result" data-testid="inkbar-result">
              {!runState.allPassed && (
                <Notice tone="error">Verification failed. Download is blocked so no leaked data can leave.</Notice>
              )}

              <ul className="ink-checks">
                <li className={`ink-check ${runState.report.verification.text.ok ? 'ok' : 'fail'}`} data-testid="verify-text">
                  <strong>Text check:</strong> {runState.report.verification.text.ok ? 'PASS' : 'FAIL'} — {runState.report.verification.text.details}
                </li>
                <li className={`ink-check ${runState.report.verification.pixels.ok ? 'ok' : 'fail'}`} data-testid="verify-pixels">
                  <strong>Pixel check:</strong> {runState.report.verification.pixels.ok ? 'PASS' : 'FAIL'} — {runState.report.verification.pixels.details}
                </li>
                <li className={`ink-check ${runState.report.verification.structure.ok ? 'ok' : 'fail'}`} data-testid="verify-structure">
                  <strong>Structure check:</strong> {runState.report.verification.structure.ok ? 'PASS — zero residual metadata or glyphs under bars.' : `FAIL — ${runState.report.verification.structure.issues.join(', ')}`}
                </li>
              </ul>

              {runState.report.rasterizedPages.length > 0 && (
                <Notice tone="warn">
                  Rasterized pages (D4b fallback):{' '}
                  {runState.report.rasterizedPages
                    .map((p) => `p.${p.page} (${p.reasons.join(', ')}${p.renderWarnings ? `; ${p.renderWarnings} render warning(s)` : ''})`)
                    .join('; ')}.
                </Notice>
              )}

              {runState.allPassed && (
                <>
                  <Download
                    bytes={runState.bytes}
                    name={`${baseName(ready.file.name)}-redacted.pdf`}
                    mime="application/pdf"
                  />
                  {reportUrl && (
                    <a
                      className="link"
                      href={reportUrl}
                      download={`${baseName(ready.file.name)}-redaction-report.json`}
                      data-testid="download-report"
                    >
                      Download redaction report (JSON, counts only)
                    </a>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
