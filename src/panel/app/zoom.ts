/**
 * Click an image in the conversation (a sent screenshot, a show_ui image) to see it over the whole window.
 * Listens on the document, since surfaces and message rows come and go.
 * It opens fitted to the window. The wheel (or a trackpad pinch, which arrives as a ctrl-wheel) zooms toward the
 * pointer, a click zooms 2.5x into the clicked spot or back to fit, dragging pans; a click outside the image or
 * Escape closes.
 */
const ZOOMABLE = ".msg img.shot, .steps img.shot, .surface img.ui-image";
const MAX = 8;

export function installZoom() {
  document.addEventListener("click", (e) => {
    const img = (e.target as Element | null)?.closest?.(ZOOMABLE);
    // In a minItemWidth grid a Button is a compact card, and its thumbnail belongs to the button.
    if (!(img instanceof HTMLImageElement) || img.closest(".ui-grid .ui-button") || e.button !== 0 || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    open(img.src, img.alt);
  });
}

function open(src: string, alt: string) {
  const dialog = document.createElement("dialog");
  dialog.className = "zoom";
  dialog.setAttribute("aria-label", alt === "" ? "image" : alt);
  const big = document.createElement("img");
  big.src = src;
  big.alt = alt;
  big.draggable = false;
  dialog.append(big);
  // The image's offset (x, y) and scale over its fitted size; scale 1 is fit.
  let x = 0;
  let y = 0;
  let s = 1;
  const paint = () => {
    big.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    dialog.classList.toggle("zoomed", s > 1);
  };
  // Scale to `to`, keeping the image point under (cx, cy) in place.
  const zoomAt = (to: number, cx: number, cy: number) => {
    const next = Math.min(MAX, Math.max(1, to));
    const r = big.getBoundingClientRect();
    // The point under the cursor, relative to the image's untransformed centre.
    const ox = cx - (r.left + r.width / 2);
    const oy = cy - (r.top + r.height / 2);
    x += ox - (ox * next) / s;
    y += oy - (oy * next) / s;
    s = next;
    if (s === 1) x = y = 0;
    paint();
  };
  dialog.addEventListener("wheel", (e) => {
    e.preventDefault();
    zoomAt(s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY);
  }, { passive: false });
  let drag: { px: number; py: number; moved: boolean } | undefined;
  big.addEventListener("pointerdown", (e) => {
    drag = { px: e.clientX, py: e.clientY, moved: false };
    big.setPointerCapture(e.pointerId);
  });
  big.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.px;
    const dy = e.clientY - drag.py;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    drag.px = e.clientX;
    drag.py = e.clientY;
    if (s > 1) {
      x += dx;
      y += dy;
      paint();
    }
  });
  big.addEventListener("pointerup", () => setTimeout(() => (drag = undefined)));
  big.addEventListener("click", (e) => {
    e.stopPropagation();
    if (drag?.moved) return;
    zoomAt(s > 1 ? 1 : 2.5, e.clientX, e.clientY);
  });
  // A click on the backdrop (the dialog itself, not the image) closes it.
  dialog.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
