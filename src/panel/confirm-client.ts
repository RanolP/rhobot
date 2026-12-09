/**
 * Panel actions never ask and never wait: a click sends its request at once and the UI updates optimistically
 * (the item disappears or changes state immediately); a failure puts it back and shows a toast.
 * No alert(), no confirm(), no modal, no delayed undo toast (the user rejected all three as slow, event a0e31520).
 * toast() is the only helper: non-blocking errors and results.
 * Written without backticks or dollar-brace pairs so it can sit inside the panel's inline script.
 */
export const CONFIRM_SCRIPT = String.raw`
function toastBox() {
  let box = document.getElementById("toasts");
  if (!box) { box = document.createElement("div"); box.id = "toasts"; box.setAttribute("role", "status"); box.setAttribute("aria-live", "polite"); document.body.append(box); }
  return box;
}
function toast(text, tone) {
  const t = document.createElement("div");
  t.className = "toast " + (tone || "bad");
  const label = document.createElement("span");
  label.textContent = text;
  const x = document.createElement("button");
  x.type = "button";
  x.textContent = "✕";
  x.setAttribute("aria-label", "Dismiss");
  x.addEventListener("click", () => t.remove());
  t.append(label, x);
  toastBox().append(t);
  setTimeout(() => t.remove(), tone === "bad" || !tone ? 10000 : 4000);
}
`;

export const CONFIRM_STYLE = `#toasts{position:fixed;right:1rem;bottom:1rem;display:flex;flex-direction:column;gap:.5rem;z-index:1000;max-width:min(26rem,calc(100vw - 2rem))}
.toast{display:flex;gap:.6rem;align-items:center;background:var(--surface);border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:var(--radius-sm);padding:.55rem .7rem;box-shadow:0 6px 20px rgba(0,0,0,.15);white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}
.toast.bad{border-left-color:var(--danger)}.toast.ok{border-left-color:var(--ok)}
.item.settled{opacity:.55}
.toast button{border:0;background:none;padding:0 .2rem;margin-left:auto;color:var(--muted);font-size:12px;flex:none}`;
