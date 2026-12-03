import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type * as pdfjs from 'pdfjs-dist';
import type { Box } from '@pdf-core/objects';
import { renderPageToCanvas, type RenderedPage } from '@shell';

export interface StageBox {
  id: string;
  rect: Box;
  active: boolean;
  manual: boolean;
  label: string;
}

function pdfBoxToSvg(b: Box, t: number[]): [number, number, number, number] {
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
  return [x0, y0, x1 - x0, y1 - y0];
}

function svgToPdfPoint(vx: number, vy: number, t: number[]): [number, number] {
  const det = t[0] * t[3] - t[1] * t[2];
  if (Math.abs(det) < 1e-12) return [0, 0];
  const dx = vx - t[4];
  const dy = vy - t[5];
  return [(t[3] * dx - t[2] * dy) / det, (-t[1] * dx + t[0] * dy) / det];
}

export function PageStage({
  doc,
  pageNumber,
  boxes,
  onToggleBox,
  onAddManual,
}: {
  doc: pdfjs.PDFDocumentProxy | null;
  pageNumber: number;
  boxes: StageBox[];
  onToggleBox: (id: string) => void;
  onAddManual: (rect: Box) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [vp, setVp] = useState<RenderedPage>({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] });
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  useEffect(() => {
    if (!doc || !canvasRef.current) return;
    let alive = true;
    renderPageToCanvas(doc, pageNumber, canvasRef.current, 1.4)
      .then((res) => { if (alive) setVp(res); })
      .catch(() => {});
    return () => { alive = false; };
  }, [doc, pageNumber]);

  const svgPoint = (e: PointerEvent<SVGSVGElement>): [number, number] => {
    const svg = svgRef.current!;
    const r = svg.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * vp.width, ((e.clientY - r.top) / r.height) * vp.height];
  };

  function handlePointerDown(e: PointerEvent<SVGSVGElement>) {
    if (e.button !== 0) return;
    if ((e.target as Element | null)?.closest('[data-box-id]')) return;
    const [x, y] = svgPoint(e);
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic mouse events */ }
    setDrag({ x0: x, y0: y, x1: x, y1: y });
  }

  function handlePointerMove(e: PointerEvent<SVGSVGElement>) {
    if (!drag) return;
    const [x, y] = svgPoint(e);
    setDrag((prev) => (prev ? { ...prev, x1: x, y1: y } : null));
  }

  function handlePointerUp(e: PointerEvent<SVGSVGElement>) {
    if (!drag) return;
    const [x, y] = svgPoint(e);
    const x0 = Math.min(drag.x0, x);
    const y0 = Math.min(drag.y0, y);
    const x1 = Math.max(drag.x0, x);
    const y1 = Math.max(drag.y0, y);
    setDrag(null);
    if (x1 - x0 < 4 || y1 - y0 < 4) return;
    const [px0, py0] = svgToPdfPoint(x0, y0, vp.transform);
    const [px1, py1] = svgToPdfPoint(x1, y1, vp.transform);
    onAddManual([Math.min(px0, px1), Math.min(py0, py1), Math.max(px0, px1), Math.max(py0, py1)]);
  }

  return (
    <div className="ink-stage">
      <canvas ref={canvasRef} />
      <svg
        ref={svgRef}
        className="ink-overlay"
        viewBox={`0 0 ${vp.width} ${vp.height}`}
        data-testid="page-overlay"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        {boxes.map((b) => {
          const [x, y, w, h] = pdfBoxToSvg(b.rect, vp.transform);
          const cls = `ink-box ${b.active ? 'active' : 'inactive'}${b.manual ? ' manual' : ''}`;
          return (
            <rect
              key={b.id}
              data-box-id={b.id}
              className={cls}
              x={x}
              y={y}
              width={Math.max(1, w)}
              height={Math.max(1, h)}
              onClick={(ev) => {
                ev.stopPropagation();
                onToggleBox(b.id);
              }}
            >
              <title>{b.label}</title>
            </rect>
          );
        })}
        {drag && (
          <rect
            className="ink-box draft"
            x={Math.min(drag.x0, drag.x1)}
            y={Math.min(drag.y0, drag.y1)}
            width={Math.abs(drag.x1 - drag.x0)}
            height={Math.abs(drag.y1 - drag.y0)}
          />
        )}
      </svg>
    </div>
  );
}
