import { onSettled } from "solid-js";
import { bareMark, nextMark } from "../notes.ts";

/** Where the writing goes on after a block is left. */
export type Leave =
  | { to: "none" }
  /** A new block right after it; rest: the text that was behind the caret. */
  | { to: "new"; rest: string }
  | { to: "up" | "down" };

/**
 * One block of a document while it is written, as its markdown source (after Notion: Enter begins the next block and
 * carries a list on, an empty item ends the list, Backspace in an empty block removes it, the arrows walk out of it).
 * leave(text, next) is called once; an empty text means the block is gone.
 */
export function BlockEditor(props: { value: string; caret?: number; placeholder?: string; label: string; single?: boolean; class?: string; leave: (text: string, next: Leave) => void }) {
  let box: HTMLTextAreaElement | undefined;
  let done = false;
  const leave = (text: string, next: Leave) => {
    if (done) return;
    done = true;
    props.leave(text, next);
  };
  const fit = () => {
    if (!box) return;
    box.style.height = "0";
    box.style.height = `${box.scrollHeight}px`;
  };
  const put = (text: string, caret: number) => {
    if (!box) return;
    box.value = text;
    box.setSelectionRange(caret, caret);
    fit();
  };
  onSettled(() => {
    fit();
    box?.focus({ preventScroll: true });
    const at = props.caret ?? props.value.length;
    box?.setSelectionRange(at, at);
    box?.scrollIntoView({ block: "nearest" });
  });
  return (
    <textarea
      ref={(el: HTMLTextAreaElement) => { box = el; }}
      class={props.class ?? "nt-edit"}
      rows={1}
      aria-label={props.label}
      placeholder={props.placeholder ?? ""}
      value={props.value}
      onInput={fit}
      onBlur={(e) => leave(e.currentTarget.value, { to: "none" })}
      onKeyDown={(e) => {
        // Enter that ends a Hangul or kana composition belongs to the input method.
        if (e.isComposing || e.keyCode === 229) return;
        const el = e.currentTarget;
        const text = el.value;
        const at = el.selectionStart;
        const caret = at === el.selectionEnd;
        const many = /^(?:```|>|\s*\|)/.test(text);
        if (e.key === "Escape") leave(text, { to: "none" });
        else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) leave(text, { to: "none" });
        else if (e.key === "Enter" && props.single) leave(text, { to: "down" });
        else if (e.key === "Enter" && !e.shiftKey && !many) {
          if (bareMark(text)) put("", 0);
          else leave(text.slice(0, at), { to: "new", rest: text.slice(el.selectionEnd) });
        } else if (props.single) return;
        else if (e.key === "Backspace" && caret && bareMark(text)) put("", 0);
        else if (e.key === "Backspace" && text === "") leave("", { to: "up" });
        else if (e.key === "Tab" && nextMark(text) !== "") {
          if (!e.shiftKey) put(`  ${text}`, at + 2);
          else if (text.startsWith("  ")) put(text.slice(2), Math.max(0, at - 2));
        } else if (e.key === "ArrowUp" && caret && at === 0) leave(text, { to: "up" });
        else if (e.key === "ArrowDown" && caret && at === text.length) leave(text, { to: "down" });
        else return;
        e.preventDefault();
      }}
    />
  );
}
