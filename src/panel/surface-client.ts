/**
 * The browser side of A2UI v1.0 (Basic catalog): paints a `.surface` element from its data-json (components and data model) with plain DOM calls.
 * Written without backticks or dollar-brace pairs so it can sit inside the panel's inline script.
 * Inputs write into the surface's client data model; a Button resolves its context and posts the action to /api/ui/action.
 */
export const SURFACE_SCRIPT = String.raw`
const GLYPHS = { check: "✓", close: "✕", add: "+", remove: "−", search: "⌕", star: "★", warning: "⚠", info: "ℹ", home: "⌂", settings: "⚙", mail: "✉", edit: "✎", delete: "✖", arrowForward: "→", arrowBack: "←", favorite: "♥", send: "➤", help: "?" };
const JUSTIFY = { start: "flex-start", center: "center", end: "flex-end", spaceBetween: "space-between", spaceAround: "space-around", spaceEvenly: "space-evenly", stretch: "stretch" };
const ALIGN = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" };
const segs = (path) => (path === "" || path === "/" ? [] : path.replace(/^\//, "").split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~")));
const absPath = (path, scope) => (path.startsWith("/") ? path : scope + "/" + path);
const getAt = (root, path) => segs(path).reduce((node, key) => (node !== null && typeof node === "object" ? node[key] : undefined), root);
function setAt(surface, path, value) {
  const keys = segs(path);
  if (keys.length === 0) return;
  if (typeof surface._model !== "object" || surface._model === null) surface._model = {};
  let node = surface._model;
  keys.slice(0, -1).forEach((key, i) => {
    if (typeof node[key] !== "object" || node[key] === null) node[key] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    node = node[key];
  });
  node[keys[keys.length - 1]] = value;
}
const show = (v) => (v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
function resolve(surface, value, scope) {
  if (typeof value === "string") return value.startsWith("@@") ? value.slice(1) : value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  if (typeof value["@path"] === "string") return getAt(surface._model, absPath(value["@path"], scope));
  if (typeof value["@call"] === "string") {
    if (value["@call"] !== "formatString") return "";
    const args = value.args || {};
    return show(resolve(surface, args.value, scope)).replace(new RegExp("[$][{]([^}]*)[}]", "g"), (_, p) => show(getAt(surface._model, absPath(p.trim(), scope))));
  }
  return value;
}
const bound = (value) => (value !== null && typeof value === "object" && typeof value["@path"] === "string" ? value["@path"] : undefined);
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function postAction(surface, name, context) {
  fetch("/api/ui/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId: document.body.dataset.thread, surfaceId: surface.dataset.surface, action: { name, context }, dataModel: surface._model }) })
    .then(async (res) => { if (!res.ok) toast(await res.text()); })
    .catch((e) => toast(String(e)));
}
function childIds(surface, children, scope) {
  if (Array.isArray(children)) return children.map((id) => [id, scope]);
  if (children && typeof children === "object" && typeof children.path === "string" && typeof children.componentId === "string") {
    const base = absPath(children.path, scope);
    const list = getAt(surface._model, base);
    const count = Array.isArray(list) ? list.length : list && typeof list === "object" ? Object.keys(list).length : 0;
    const keys = Array.isArray(list) ? list.map((_, i) => String(i)) : list && typeof list === "object" ? Object.keys(list) : [];
    return keys.slice(0, count).map((key) => [children.componentId, base + "/" + key]);
  }
  return [];
}
function build(surface, id, scope, depth) {
  const c = surface._comps[id];
  if (!c) return el("div", "ui-unknown", "(missing component " + id + ")");
  if (depth > 40) return el("div", "ui-unknown", "(too deep)");
  const r = (v) => resolve(surface, v, scope);
  const sub = (childId) => (typeof childId === "string" ? build(surface, childId, scope, depth + 1) : el("span"));
  const repaint = () => paint(surface);
  const label = (text, node) => { const wrap = el("label", "ui-field"); if (text) wrap.appendChild(el("span", "ui-label", show(text))); wrap.appendChild(node); return wrap; };
  const write = (value) => { const p = bound(c.value); if (p !== undefined) setAt(surface, absPath(p, scope), value); };
  let node;
  switch (c.component) {
    case "Text": {
      const tag = { h1: "h1", h2: "h2", h3: "h3", h4: "h4", h5: "h5" }[c.variant] || "p";
      // tone (rhobot extension): add | change | remove colors the text like a diff.
      const tone = show(r(c.tone));
      node = el(tag, "ui-text" + (c.variant === "caption" ? " ui-caption" : "") + (/^(add|change|remove)$/.test(tone) ? " ui-tone-" + tone : ""), show(r(c.text)));
      break;
    }
    case "Image": {
      const url = String(show(r(c.url)));
      node = /^(https?:|data:image\/)/.test(url) ? el("img", "ui-image") : url === "" || url === "undefined" ? el("span") : el("span", "ui-unknown", "(image)");
      if (node.tagName === "IMG") { node.src = url; node.alt = show(r(c.description)); }
      break;
    }
    case "Icon": { const name = String(show(r(typeof c.name === "object" ? c.name : c.name))); node = el("span", "ui-icon", GLYPHS[name] || name); node.title = name; break; }
    case "Row": case "Column": {
      node = el("div", "ui-" + c.component.toLowerCase());
      if (c.justify) node.style.justifyContent = JUSTIFY[c.justify] || "";
      if (c.align) node.style.alignItems = ALIGN[c.align] || "";
      childIds(surface, c.children, scope).forEach(([cid, s]) => node.appendChild(build(surface, cid, s, depth + 1)));
      break;
    }
    case "List": {
      node = el("div", c.direction === "horizontal" ? "ui-row ui-list" : "ui-column ui-list");
      childIds(surface, c.children, scope).forEach(([cid, s]) => node.appendChild(build(surface, cid, s, depth + 1)));
      break;
    }
    case "Card": node = el("div", "ui-card"); node.appendChild(sub(c.child)); break;
    case "Divider": node = el(c.axis === "vertical" ? "span" : "hr", c.axis === "vertical" ? "ui-vdivider" : "ui-divider"); break;
    case "Button": {
      node = el("button", "ui-button" + (c.variant === "primary" ? " primary" : c.variant === "borderless" ? " borderless" : ""));
      node.type = "button";
      node.appendChild(sub(c.child));
      node.addEventListener("click", () => {
        const fn = c.action && c.action.functionCall;
        if (fn && fn.call === "openUrl") {
          const url = String(show(resolve(surface, fn.args && fn.args.url, scope)));
          if (/^https?:/.test(url)) window.open(url, "_blank", "noopener");
          return;
        }
        const event = c.action && c.action.event;
        if (!event || typeof event.name !== "string") return;
        const context = {};
        Object.keys(event.context || {}).forEach((k) => { context[k] = resolve(surface, event.context[k], scope); });
        postAction(surface, event.name, context);
      });
      break;
    }
    case "TextField": {
      const variant = c.variant;
      const input = variant === "longText" ? el("textarea") : el("input");
      if (variant !== "longText") input.type = variant === "number" ? "number" : variant === "obscured" ? "password" : "text";
      input.value = show(r(c.value));
      if (c.placeholder) input.placeholder = show(r(c.placeholder));
      input.addEventListener("input", () => write(variant === "number" && input.value !== "" ? Number(input.value) : input.value));
      node = label(r(c.label), input);
      break;
    }
    case "CheckBox": {
      const input = el("input"); input.type = "checkbox"; input.checked = r(c.value) === true;
      input.addEventListener("change", () => { write(input.checked); repaint(); });
      node = el("label", "ui-check"); node.appendChild(input); node.appendChild(el("span", "", show(r(c.label))));
      break;
    }
    case "ChoicePicker": {
      const multi = c.variant === "multipleSelection";
      const current = r(c.value);
      const chosen = Array.isArray(current) ? current.map(String) : current === undefined || current === null ? [] : [String(current)];
      const group = el("div", "ui-choices");
      const name = "pick-" + id + "-" + scope;
      (c.options || []).forEach((option) => {
        const input = el("input"); input.type = multi ? "checkbox" : "radio"; input.name = name; input.value = String(option.value);
        input.checked = chosen.includes(String(option.value));
        input.addEventListener("change", () => {
          const next = multi ? (input.checked ? chosen.concat(input.value) : chosen.filter((v) => v !== input.value)) : [input.value];
          write(next); repaint();
        });
        const item = el("label", "ui-check"); item.appendChild(input); item.appendChild(el("span", "", show(r(option.label))));
        group.appendChild(item);
      });
      node = label(r(c.label), group);
      break;
    }
    case "Slider": {
      const input = el("input"); input.type = "range";
      input.min = c.min === undefined ? 0 : c.min; input.max = c.max === undefined ? 100 : c.max;
      if (c.steps) input.step = (Number(input.max) - Number(input.min)) / c.steps;
      input.value = r(c.value) === undefined ? input.min : r(c.value);
      const readout = el("span", "ui-readout", input.value);
      input.addEventListener("input", () => { readout.textContent = input.value; write(Number(input.value)); });
      const row = el("span", "ui-sliderrow"); row.appendChild(input); row.appendChild(readout);
      node = label(r(c.label), row);
      break;
    }
    case "DateTimeInput": {
      const input = el("input");
      input.type = c.enableDate !== false && c.enableTime ? "datetime-local" : c.enableTime && c.enableDate === false ? "time" : "date";
      input.value = show(r(c.value));
      input.addEventListener("change", () => write(input.value));
      node = label(r(c.label), input);
      break;
    }
    case "Tabs": {
      node = el("div", "ui-tabs");
      const tabs = Array.isArray(c.tabs) ? c.tabs : [];
      // collapsible (rhobot extension): no tab is open at first, and clicking the open tab closes it again, so the bar alone is a row of chips.
      const collapsible = c.collapsible === true;
      const state = (surface._tab = surface._tab || {});
      const index = state[id] === undefined ? (collapsible ? -1 : 0) : Math.min(state[id], tabs.length - 1);
      const bar = el("div", "ui-tabbar");
      if (collapsible) node.classList.add(index < 0 ? "closed" : "opened");
      tabs.forEach((tab, i) => {
        const b = el("button", "ui-tab" + (i === index ? " on" : ""), show(r(tab.title))); b.type = "button";
        b.setAttribute("aria-expanded", String(i === index));
        b.addEventListener("click", () => { state[id] = collapsible && i === index ? -1 : i; repaint(); });
        bar.appendChild(b);
      });
      node.appendChild(bar);
      if (tabs[index]) node.appendChild(sub(tabs[index].child));
      break;
    }
    case "Modal": {
      node = el("div", "ui-modal");
      // Keyed by component and scope: a Modal inside a List template opens only for its own item.
      const state = (surface._open = surface._open || {});
      const key = id + "@" + scope;
      const trigger = sub(c.trigger);
      trigger.addEventListener("click", () => { state[key] = true; repaint(); });
      node.appendChild(trigger);
      if (state[key]) {
        const overlay = el("div", "ui-overlay");
        const dialog = el("div", "ui-dialog");
        const close = el("button", "ui-button borderless", "✕"); close.type = "button";
        close.addEventListener("click", () => { state[key] = false; repaint(); });
        dialog.appendChild(close); dialog.appendChild(sub(c.content)); overlay.appendChild(dialog); node.appendChild(overlay);
      }
      break;
    }
    default: node = el("div", "ui-unknown", "(unsupported component " + show(c.component) + ")");
  }
  return node;
}
function paint(surface) {
  surface.textContent = "";
  surface.appendChild(build(surface, "root", "", 0));
}
function renderSurface(surface) {
  try {
    const spec = JSON.parse(surface.dataset.json);
    surface._comps = {};
    (spec.components || []).forEach((c) => { surface._comps[c.id] = c; });
    surface._model = spec.dataModel === undefined ? {} : spec.dataModel;
    paint(surface);
  } catch (e) { surface.textContent = "(surface could not be shown: " + e + ")"; }
}
`;
