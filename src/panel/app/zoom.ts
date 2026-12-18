/**
 * Click an image in the conversation (a sent screenshot, a show_ui image) to see it over the whole window.
 * The log is repainted from HTML, so this listens on the document instead of on each image.
 * Fit to the window first; clicking the enlarged image shows it at its real size (scroll to pan); a click outside it or Escape closes.
 */
const ZOOMABLE = ".msg img.shot, .surface img.ui-image";

export function installZoom() {
  document.addEventListener("click", (e) => {
    const img = (e.target as Element | null)?.closest?.(ZOOMABLE);
    if (!(img instanceof HTMLImageElement) || e.button !== 0 || e.metaKey || e.ctrlKey) return;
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
  dialog.append(big);
  big.addEventListener("click", (e) => {
    e.stopPropagation();
    dialog.classList.toggle("actual");
  });
  // A click on the backdrop (the dialog itself, not the image) closes it.
  dialog.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
