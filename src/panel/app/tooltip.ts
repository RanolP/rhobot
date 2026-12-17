import { autoUpdate, computePosition, flip, offset, shift } from "@floating-ui/dom";

/**
 * A hover/focus label for an icon-only control, placed by Floating UI (flips and shifts to stay on screen).
 * Use as a ref: <a ref={tooltip("Status")} …>. The control keeps its aria-label; the label is for sighted pointer users.
 */
export function tooltip(label: string, placement: "top" | "right" | "bottom" | "left" = "top") {
  return (anchor: HTMLElement) => {
    let tip: HTMLDivElement | undefined;
    let stop: (() => void) | undefined;
    const show = () => {
      if (tip) return;
      tip = document.createElement("div");
      tip.className = "tooltip";
      tip.setAttribute("role", "tooltip");
      tip.textContent = label;
      document.body.append(tip);
      const el = tip;
      stop = autoUpdate(anchor, el, () => {
        void computePosition(anchor, el, { placement, strategy: "fixed", middleware: [offset(6), flip(), shift({ padding: 6 })] }).then(({ x, y }) => {
          Object.assign(el.style, { left: `${x}px`, top: `${y}px` });
        });
      });
    };
    const hide = () => {
      stop?.();
      stop = undefined;
      tip?.remove();
      tip = undefined;
    };
    anchor.addEventListener("mouseenter", show);
    anchor.addEventListener("focus", show);
    anchor.addEventListener("mouseleave", hide);
    anchor.addEventListener("blur", hide);
    // A click navigates; the label should not linger over the next view.
    anchor.addEventListener("click", hide);
  };
}
