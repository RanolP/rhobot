/**
 * Keeps a chat at its end while it grows, the way assistant-ui's thread viewport does: it follows the content's size (a
 * streamed line, an image that loads late), stops as soon as the reader scrolls up or opens something, and starts again
 * when they are back at the end.
 */
export type Follow = {
  /** Go to the end and follow from there. */
  toEnd: () => void;
  /** Older rows are about to be put on top: keep what is being read where it is. */
  hold: () => void;
  /** A "새 메시지" line is about to be drawn: when what follows it is taller than the box, stop at the line, not at the end. */
  fromLine: () => void;
  stop: () => void;
};

const NEAR = 40;

export function followEnd(box: HTMLElement, content: HTMLElement, onAway: (away: boolean) => void): Follow {
  let follow = true;
  let last = 0;
  // Distance from the end to restore once the rows on top are in.
  let held: number | undefined;
  let toLine = false;
  let away = false;
  const gap = () => box.scrollHeight - box.scrollTop - box.clientHeight;
  const tell = () => {
    const next = !follow && gap() > NEAR;
    if (next !== away) onAway((away = next));
  };
  const pin = () => {
    box.scrollTop = box.scrollHeight;
    const line = toLine ? content.querySelector(".new-rule") : null;
    if (line) {
      toLine = false;
      // Rects are measured on the screen, scrolling in the box's own pixels: on the canvas the two differ by the zoom.
      const at = box.getBoundingClientRect();
      const over = ((line.getBoundingClientRect().top - at.top) * box.offsetHeight) / (at.height || 1) - 16;
      if (over < 0) {
        box.scrollTop += over;
        follow = gap() <= NEAR;
      }
    }
    last = box.scrollTop;
  };
  const onScroll = () => {
    if (gap() <= NEAR) follow = true;
    else if (box.scrollTop < last) follow = false;
    last = box.scrollTop;
    tell();
  };
  // Opening a fold grows the content under the reader's eye: it must not be pulled away to the end.
  const onClick = (e: Event) => {
    if ((e.target as Element | null)?.closest?.("summary")) follow = false;
  };
  const resized = new ResizeObserver(() => {
    if (held !== undefined) {
      box.scrollTop = box.scrollHeight - held;
      last = box.scrollTop;
      held = undefined;
    } else if (follow) pin();
    else if (gap() <= NEAR) follow = true;
    tell();
  });
  box.addEventListener("scroll", onScroll, { passive: true });
  content.addEventListener("click", onClick);
  resized.observe(content);
  resized.observe(box);
  return {
    toEnd: () => {
      follow = true;
      held = undefined;
      toLine = false;
      pin();
      tell();
    },
    hold: () => {
      follow = false;
      held = box.scrollHeight - box.scrollTop;
    },
    fromLine: () => {
      // Someone reading further up stays where they are.
      toLine = follow;
    },
    stop: () => {
      resized.disconnect();
      box.removeEventListener("scroll", onScroll);
      content.removeEventListener("click", onClick);
    },
  };
}
