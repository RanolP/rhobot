import { createSignal, For } from "solid-js";

const COLORS = ["#18181b", "#d70015", "#0071e3", "#1a7f37"];
const STYLE = `
.sketch{border:1px solid var(--border);border-radius:14px;padding:.8rem;background:var(--surface,#fff);color:inherit;max-width:96vw}
.sketch::backdrop{background:rgba(0,0,0,.35)}
.sketch canvas{display:block;width:min(900px,90vw);aspect-ratio:3/2;background:#fff;border:1px solid var(--border);border-radius:8px;touch-action:none;cursor:crosshair}
.sketch .tools{display:flex;gap:.4rem;align-items:center;margin-top:.6rem}
.sketch .tools .sp{flex:1}
.sketch .dot{width:1.4rem;height:1.4rem;border-radius:50%;border:2px solid transparent;padding:0;cursor:pointer}
.sketch .dot.on{border-color:var(--text,#18181b);outline:2px solid var(--surface,#fff);outline-offset:-4px}
.sketch .tools button:not(.dot){padding:.3rem .8rem;border:1px solid var(--border);border-radius:2em;background:none;color:inherit;cursor:pointer}
.sketch .tools button.go{background:var(--accent,#0071e3);border-color:transparent;color:#fff}
`;

/**
 * A drawing pad for explaining by sketch: the picture is attached to the message as a PNG, like a pasted image.
 * Strokes are kept as point lists so undo redraws without them; the canvas is drawn at device scale for sharp lines.
 */
export function Sketch(props: { onDone: (name: string, url: string) => void }) {
  let dialog!: HTMLDialogElement;
  let canvas!: HTMLCanvasElement;
  const [color, setColor] = createSignal(COLORS[0] as string);
  const [width, setWidth] = createSignal(3);
  type Stroke = { color: string; width: number; pts: [number, number][] };
  let strokes: Stroke[] = [];
  let drawing: Stroke | undefined;

  const fit = () => {
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
    redraw();
  };
  const redraw = () => {
    const g = canvas.getContext("2d")!;
    const dpr = canvas.width / (canvas.getBoundingClientRect().width || 1);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.lineCap = "round";
    g.lineJoin = "round";
    for (const s of strokes) {
      g.strokeStyle = s.color;
      g.lineWidth = s.width;
      g.beginPath();
      s.pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      if (s.pts.length === 1) g.lineTo(s.pts[0]![0] + 0.1, s.pts[0]![1]);
      g.stroke();
    }
  };
  const at = (e: PointerEvent): [number, number] => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const down = (e: PointerEvent) => {
    canvas.setPointerCapture(e.pointerId);
    drawing = { color: color(), width: e.pointerType === "pen" ? width() * (0.5 + e.pressure) : width(), pts: [at(e)] };
    strokes.push(drawing);
    redraw();
  };
  const move = (e: PointerEvent) => {
    if (!drawing) return;
    drawing.pts.push(at(e));
    redraw();
  };
  const up = () => (drawing = undefined);

  const open = () => {
    strokes = [];
    dialog.showModal();
    requestAnimationFrame(fit);
  };
  const done = () => {
    if (strokes.length) props.onDone(`sketch-${Date.now()}.png`, canvas.toDataURL("image/png"));
    dialog.close();
  };

  return (
    <>
      <button type="button" title="그려서 첨부" aria-label="그려서 첨부" onClick={open}>✏️</button>
      <dialog
        ref={dialog}
        class="sketch"
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "z") (e.preventDefault(), strokes.pop(), redraw());
          else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") (e.preventDefault(), done());
        }}
      >
        <style>{STYLE}</style>
        <canvas ref={canvas} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
        <div class="tools">
          <For each={COLORS}>
            {(c) => <button type="button" class={`dot${color() === c ? " on" : ""}`} style={{ background: c }} aria-label={c} onClick={() => setColor(c)} />}
          </For>
          <button type="button" title="굵기" onClick={() => setWidth(width() === 3 ? 8 : 3)}>{width() === 3 ? "가늘게" : "굵게"}</button>
          <button type="button" title="지우개" onClick={() => setColor("#fff")}>지우개</button>
          <button type="button" title="되돌리기 (⌘Z)" onClick={() => (strokes.pop(), redraw())}>↶</button>
          <button type="button" onClick={() => ((strokes = []), redraw())}>전부 지우기</button>
          <span class="sp" />
          <button type="button" onClick={() => dialog.close()}>취소</button>
          <button type="button" class="go" title="⌘Enter" onClick={done}>첨부</button>
        </div>
      </dialog>
    </>
  );
}
