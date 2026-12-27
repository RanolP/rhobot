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
// What the user sets is kept by the server a moment after, one value per path (here: this page only). An edit lies over
// what the server sends until that has it: rev is where the thread's record stood once the edit was in it.
const unsaved = new Set();
function keep(surface, path, value, here) {
  if (surface._rev === undefined) return;
  surface._edits = surface._edits || new Map();
  surface._edits.set(path, { value, sent: here === true });
  if (here === true) return;
  // The conversation it was set in, also when another is on screen by the time it is sent.
  surface._thread = document.body.dataset.thread;
  unsaved.add(surface);
  clearTimeout(surface._saving);
  surface._saving = setTimeout(() => saveEdits(surface), 600);
}
function saveEdits(surface) {
  clearTimeout(surface._saving);
  unsaved.delete(surface);
  const edits = [...(surface._edits || [])].filter(([, e]) => !e.sent);
  if (edits.length === 0) return Promise.resolve();
  edits.forEach(([, e]) => { e.sent = true; });
  return fetch("/api/ui/edit", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId: surface._thread, surfaceId: surface.dataset.surface, edits: edits.map(([path, e]) => ({ path, value: e.value })) }) })
    .then(async (res) => {
      if (!res.ok) throw new Error(await res.text());
      const rev = (await res.json()).rev;
      edits.forEach(([, e]) => { e.rev = rev; });
    })
    // Still set here, and sent again with the next one.
    .catch((e) => { edits.forEach(([, x]) => { x.sent = false; }); toast(e.message || String(e)); });
}
addEventListener("pagehide", () => [...unsaved].forEach(saveEdits));
function postAction(surface, name, context) {
  // As they are at the press.
  const threadId = document.body.dataset.thread, dataModel = structuredClone(surface._model);
  saveEdits(surface).then(() => fetch("/api/ui/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId, surfaceId: surface.dataset.surface, action: { name, context }, dataModel }) }))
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
// Chart (rhobot extension): line or bar chart drawn as SVG, with crossing markers, a hover readout and live redraw when a Slider or number field changes the data model.
const SVGNS = "http://www.w3.org/2000/svg";
const PALETTE = ["#2563eb", "#dc2626", "#16a34a", "#d97706", "#7c3aed", "#0891b2"];
function svgEl(tag, attrs, parent) {
  const n = document.createElementNS(SVGNS, tag);
  Object.keys(attrs || {}).forEach((k) => n.setAttribute(k, String(attrs[k])));
  if (parent) parent.appendChild(n);
  return n;
}
const num = (v) => { if (v === null || v === "" || typeof v === "boolean") return undefined; const n = Number(v); return Number.isFinite(n) ? n : undefined; };
function niceTicks(lo, hi, count) {
  if (!(hi > lo)) hi = lo + 1;
  const raw = (hi - lo) / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const out = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.999; v += step) out.push(Math.round(v / step) * step);
  return out;
}
function fmtNum(v) {
  const a = Math.abs(v);
  const cut = (x, s) => (Math.round(x * 10) / 10) + s;
  if (a >= 1e9) return cut(v / 1e9, "B");
  if (a >= 1e6) return cut(v / 1e6, "M");
  if (a >= 1e4) return cut(v / 1e3, "k");
  return String(Math.round(v * 100) / 100);
}
const fmtFull = (v, unit) => (v === undefined ? "–" : v.toLocaleString(undefined, { maximumFractionDigits: 2 }) + (unit || ""));
function interp(pts, x) {
  if (pts.length === 0 || x < pts[0][0] || x > pts[pts.length - 1][0]) return undefined;
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const xa = pts[i - 1][0], ya = pts[i - 1][1], xb = pts[i][0], yb = pts[i][1];
      return xb === xa ? yb : ya + ((yb - ya) * (x - xa)) / (xb - xa);
    }
  }
  return pts[pts.length - 1][1];
}
function chartSeries(surface, c, scope) {
  const r = (v) => resolve(surface, v, scope);
  const xMin = num(r(c.xMin)), xMax = num(r(c.xMax));
  const list = r(c.series);
  return (Array.isArray(list) ? list : []).map((s, i) => {
    s = s && typeof s === "object" ? s : {};
    let points = [];
    if (s.linear && typeof s.linear === "object") {
      // y = intercept + slope * x over [xMin, xMax]; both may be bound to the data model so a Slider moves the line.
      const a = num(r(s.linear.intercept)) || 0, b = num(r(s.linear.slope)) || 0;
      const lo = xMin === undefined ? 0 : xMin, hi = xMax === undefined ? lo + 10 : xMax;
      points = [[lo, a + b * lo], [hi, a + b * hi]];
    } else {
      const raw = r(s.points);
      if (Array.isArray(raw)) {
        points = raw.map((p) => (Array.isArray(p) ? [r(p[0]), num(r(p[1]))] : p && typeof p === "object" ? [r(p.x), num(r(p.y))] : [undefined, undefined]))
          .filter((p) => p[0] !== undefined && p[0] !== null && p[1] !== undefined);
      }
    }
    return { name: show(r(s.name)) || "series " + (i + 1), color: typeof s.color === "string" ? s.color : PALETTE[i % PALETTE.length], dashed: s.dashed === true, points };
  });
}
function drawChart(surface, c, scope, host) {
  host.textContent = "";
  const r = (v) => resolve(surface, v, scope);
  const unit = show(r(c.unit)), xUnit = show(r(c.xUnit));
  const bar = c.type === "bar";
  const series = chartSeries(surface, c, scope);
  const all = [].concat.apply([], series.map((s) => s.points));
  if (all.length === 0) { host.appendChild(el("p", "ui-caption", "(no data)")); return; }
  const W = 640, H = 300, L = 52, R = 14, T = 14, B = 34;
  const numericX = !bar && all.every((p) => num(p[0]) !== undefined);
  const cats = [];
  if (!numericX) all.forEach((p) => { const k = show(p[0]); if (!cats.includes(k)) cats.push(k); });
  if (numericX) series.forEach((s) => { s.points = s.points.map((p) => [num(p[0]), p[1]]).sort((a, b) => a[0] - b[0]); });
  const xs = numericX ? all.map((p) => num(p[0])) : [];
  let x0 = numericX ? Math.min.apply(null, xs) : 0, x1 = numericX ? Math.max.apply(null, xs) : Math.max(cats.length - 1, 1);
  if (x1 === x0) x1 = x0 + 1;
  const ysv = all.map((p) => p[1]);
  let y0 = Math.min.apply(null, ysv), y1 = Math.max.apply(null, ysv);
  if (bar || c.yFromZero === true) { y0 = Math.min(0, y0); y1 = Math.max(0, y1); }
  const yt = niceTicks(y0, y1, 5);
  y0 = Math.min(y0, yt[0]); y1 = Math.max(y1, yt[yt.length - 1]);
  if (y1 === y0) y1 = y0 + 1;
  const pw = W - L - R, ph = H - T - B;
  const band = pw / Math.max(cats.length, 1);
  const sx = (x) => (numericX ? L + ((x - x0) / (x1 - x0)) * pw : bar ? L + band * (x + 0.5) : L + (cats.length > 1 ? (x / (cats.length - 1)) * pw : pw / 2));
  const sy = (y) => T + ((y1 - y) / (y1 - y0)) * ph;
  const svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img" });
  const label = show(r(c.title));
  if (label) svg.setAttribute("aria-label", label);
  yt.filter((v) => v >= y0 && v <= y1).forEach((v) => {
    svgEl("line", { x1: L, x2: W - R, y1: sy(v), y2: sy(v), class: v === 0 ? "ui-chart-zero" : "ui-chart-grid" }, svg);
    svgEl("text", { x: L - 6, y: sy(v) + 4, "text-anchor": "end", class: "ui-chart-tick" }, svg).textContent = fmtNum(v);
  });
  if (numericX) {
    niceTicks(x0, x1, 6).filter((v) => v >= x0 && v <= x1).forEach((v) => {
      svgEl("text", { x: sx(v), y: H - B + 16, "text-anchor": "middle", class: "ui-chart-tick" }, svg).textContent = fmtNum(v);
    });
  } else {
    const every = Math.max(1, Math.ceil(cats.length / 10));
    cats.forEach((k, i) => { if (i % every === 0) svgEl("text", { x: sx(i), y: H - B + 16, "text-anchor": "middle", class: "ui-chart-tick" }, svg).textContent = k.length > 12 ? k.slice(0, 11) + "…" : k; });
  }
  const xl = show(r(c.xLabel)), yl = show(r(c.yLabel));
  if (xl) svgEl("text", { x: W - R, y: H - 2, "text-anchor": "end", class: "ui-chart-tick" }, svg).textContent = xl;
  if (yl) svgEl("text", { x: L, y: T - 3, class: "ui-chart-tick" }, svg).textContent = yl;
  const valueAt = (s, x) => (numericX ? interp(s.points, x) : (s.points.find((p) => show(p[0]) === cats[x]) || [])[1]);
  if (bar) {
    const gw = (band * 0.8) / Math.max(series.length, 1);
    series.forEach((s, si) => cats.forEach((k, ci) => {
      const v = valueAt(s, ci);
      if (v === undefined) return;
      const top = Math.min(sy(v), sy(0)), h = Math.max(1, Math.abs(sy(v) - sy(0)));
      svgEl("rect", { x: L + band * ci + band * 0.1 + gw * si, y: top, width: Math.max(1, gw - 2), height: h, fill: s.color, rx: 2 }, svg);
    }));
  } else {
    series.forEach((s) => {
      const pts = s.points.map((p) => (numericX ? [sx(p[0]), sy(p[1])] : [sx(cats.indexOf(show(p[0]))), sy(p[1])]));
      svgEl("polyline", { points: pts.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" "), fill: "none", stroke: s.color, "stroke-width": 2.2, "stroke-linejoin": "round", "stroke-dasharray": s.dashed ? "6 4" : "none" }, svg);
      if (pts.length <= 40) pts.forEach((p) => svgEl("circle", { cx: p[0], cy: p[1], r: 2.5, fill: s.color }, svg));
    });
    // Crossings: where two numeric series meet (break-even points), marked and labelled with their x.
    if (numericX && c.crossings !== false) {
      for (let i = 0; i < series.length; i++) for (let j = i + 1; j < series.length; j++) {
        const a = series[i], b = series[j];
        const grid = a.points.concat(b.points).map((p) => p[0]).filter((x, k, arr) => arr.indexOf(x) === k).sort((p, q) => p - q);
        for (let k = 1; k < grid.length; k++) {
          const xa = grid[k - 1], xb = grid[k];
          const da = (interp(a.points, xa) ?? NaN) - (interp(b.points, xa) ?? NaN), db = (interp(a.points, xb) ?? NaN) - (interp(b.points, xb) ?? NaN);
          if (!Number.isFinite(da) || !Number.isFinite(db) || (da === 0 && db === 0)) continue;
          let xc;
          if (da === 0 && k === 1) xc = xa;
          else if (db === 0) xc = xb;
          else if (da !== 0 && (da > 0) !== (db > 0)) xc = xa + ((xb - xa) * da) / (da - db);
          else continue;
          const yc = interp(a.points, xc);
          if (yc === undefined) continue;
          svgEl("circle", { cx: sx(xc), cy: sy(yc), r: 5, class: "ui-chart-cross" }, svg);
          svgEl("text", { x: sx(xc), y: sy(yc) - 9, "text-anchor": "middle", class: "ui-chart-crosslabel" }, svg).textContent = fmtFull(Math.round(xc * 100) / 100, xUnit);
        }
      }
    }
  }
  const guide = svgEl("line", { y1: T, y2: H - B, class: "ui-chart-guide", visibility: "hidden" }, svg);
  const tip = el("div", "ui-chart-tip");
  tip.hidden = true;
  const hit = svgEl("rect", { x: L, y: T, width: pw, height: ph, fill: "transparent" }, svg);
  const move = (clientX) => {
    const box = svg.getBoundingClientRect();
    if (box.width === 0) return;
    const px = ((clientX - box.left) / box.width) * W;
    let x, gx, head;
    if (numericX) { x = x0 + ((px - L) / pw) * (x1 - x0); x = Math.min(x1, Math.max(x0, x)); gx = sx(x); head = fmtFull(Math.round(x * 100) / 100, xUnit); }
    else { x = bar ? Math.floor((px - L) / band) : Math.round(((px - L) / pw) * Math.max(cats.length - 1, 1)); x = Math.min(cats.length - 1, Math.max(0, x)); gx = sx(x); head = cats[x]; }
    guide.setAttribute("x1", gx); guide.setAttribute("x2", gx); guide.setAttribute("visibility", "visible");
    tip.textContent = "";
    tip.appendChild(el("div", "ui-chart-tiphead", head));
    series.forEach((s) => {
      const line = el("div");
      const sw = el("span", "ui-chart-sw"); sw.style.background = s.color;
      line.appendChild(sw); line.appendChild(document.createTextNode(s.name + ": " + fmtFull(valueAt(s, x), unit)));
      tip.appendChild(line);
    });
    tip.hidden = false;
    tip.style.left = Math.min(80, Math.max(20, (gx / W) * 100)) + "%";
  };
  const leave = () => { guide.setAttribute("visibility", "hidden"); tip.hidden = true; };
  hit.addEventListener("mousemove", (e) => move(e.clientX));
  hit.addEventListener("mouseleave", leave);
  hit.addEventListener("touchstart", (e) => { if (e.touches[0]) move(e.touches[0].clientX); }, { passive: true });
  hit.addEventListener("touchmove", (e) => { if (e.touches[0]) move(e.touches[0].clientX); }, { passive: true });
  if (label) host.appendChild(el("p", "ui-chart-title", label));
  host.appendChild(svg);
  host.appendChild(tip);
  if (series.length > 1 || c.legend === true) {
    const legend = el("div", "ui-chart-legend");
    series.forEach((s) => { const item = el("span"); const sw = el("span", "ui-chart-sw"); sw.style.background = s.color; item.appendChild(sw); item.appendChild(document.createTextNode(s.name)); legend.appendChild(item); });
    host.appendChild(legend);
  }
}
// Html (rhobot extension): a page the agent wrote for this one use, when no component fits it. It runs in an opaque origin with
// no network, so it reaches neither the panel nor the outside; rhobot.set(value) is its only way out, into the bound value.
const HTML_HEAD = '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; media-src data: blob:; font-src data:">'
  + "<style>:root{color-scheme:light dark;--bg:light-dark(#fff,#1a2140);--card:light-dark(#e6eefb,#252e54);--border:light-dark(#c3d0ea,#3a4775);--fg:light-dark(#1a2540,#eef2ff);--hint:light-dark(#53607f,#adb9de);--accent:light-dark(#a01f80,#ff9bdc)}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif}</style>";
function htmlPage(html, value) {
  const json = (JSON.stringify(value === undefined ? null : value) || "null").replace(/</g, "\\u003c");
  return "<!doctype html><html><head>" + HTML_HEAD + "<scr" + "ipt>window.rhobot={value:" + json + ",set(v){this.value=v;parent.postMessage({rhobotSet:true,value:v},'*')}}</scr" + "ipt></head><body>" + html + "</body></html>";
}
addEventListener("message", (e) => {
  if (!e.data || e.data.rhobotSet !== true) return;
  [...document.querySelectorAll("iframe.ui-html")].forEach((f) => { if (f.contentWindow === e.source && f._set) f._set(e.data.value); });
});
const redrawCharts = (surface) => (surface._charts || []).forEach((f) => f());
function build(surface, id, scope, depth) {
  const c = surface._comps[id];
  if (!c) return el("div", "ui-unknown", "(missing component " + id + ")");
  if (depth > 40) return el("div", "ui-unknown", "(too deep)");
  const r = (v) => resolve(surface, v, scope);
  const sub = (childId) => (typeof childId === "string" ? build(surface, childId, scope, depth + 1) : el("span"));
  const repaint = () => paint(surface);
  const label = (text, node) => { const wrap = el("label", "ui-field"); if (text) wrap.appendChild(el("span", "ui-label", show(text))); wrap.appendChild(node); return wrap; };
  // A password goes with the button that sends it and is written down nowhere before.
  const write = (value) => { const p = bound(c.value); if (p !== undefined) { setAt(surface, absPath(p, scope), value); keep(surface, absPath(p, scope), value, c.variant === "obscured"); } };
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
      // minItemWidth (rhobot extension): a Row becomes a grid of equal columns at least this many px wide, wrapping to the panel's width.
      if (c.component === "Row" && Number(c.minItemWidth) > 0) {
        node.classList.add("ui-grid");
        node.style.display = "grid";
        node.style.gridTemplateColumns = "repeat(auto-fill, minmax(min(100%, " + Number(c.minItemWidth) + "px), 1fr))";
      }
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
      input.addEventListener("input", () => { write(variant === "number" && input.value !== "" ? Number(input.value) : input.value); redrawCharts(surface); });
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
      input.addEventListener("input", () => { readout.textContent = input.value; write(Number(input.value)); redrawCharts(surface); });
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
    case "Chart": {
      node = el("div", "ui-chart");
      const host = node;
      const draw = () => { try { drawChart(surface, c, scope, host); } catch (e) { host.textContent = "(chart could not be drawn: " + e + ")"; } };
      (surface._charts = surface._charts || []).push(draw);
      draw();
      break;
    }
    case "Html": {
      node = el("iframe", "ui-html");
      node.sandbox = "allow-scripts allow-downloads";
      node.allow = "autoplay";
      node.title = show(r(c.title));
      node.style.height = Math.min(1600, Math.max(80, Number(c.height) || 360)) + "px";
      node._set = write;
      node.srcdoc = htmlPage(show(r(c.html)), r(c.value));
      break;
    }
    // Site (rhobot extension): the live page of a dev server (code_serve), and of nothing else; an opaque origin keeps it off the panel.
    case "Site": {
      const src = String(show(r(c.src)));
      if (!/^\/api\/dev\/[0-9a-f]{32}\/$/.test(src)) { node = el("div", "ui-unknown", "(not a dev server's page)"); break; }
      node = el("iframe", "ui-site");
      node.sandbox = "allow-scripts allow-forms allow-modals allow-downloads";
      node.title = show(r(c.title));
      node.src = src;
      break;
    }
    default: node = el("div", "ui-unknown", "(unsupported component " + show(c.component) + ")");
  }
  return node;
}
function paint(surface) {
  // In a window of its own the surface is what scrolls.
  const top = surface.scrollTop;
  surface.textContent = "";
  surface._charts = [];
  surface.appendChild(build(surface, "root", "", 0));
  surface.scrollTop = top;
}
function renderSurface(surface) {
  try {
    const spec = JSON.parse(surface.dataset.json);
    const before = JSON.stringify([surface._comps, surface._model]);
    surface._comps = {};
    (spec.components || []).forEach((c) => { surface._comps[c.id] = c; });
    surface._model = spec.dataModel === undefined ? {} : spec.dataModel;
    surface._rev = spec.rev;
    (surface._edits || new Map()).forEach((e, path, edits) => {
      if (e.rev !== undefined && spec.rev >= e.rev) edits.delete(path);
      else setAt(surface, path, e.value);
    });
    // The user's own input come back is on screen already; painted again it would take a button from under the pointer.
    if (JSON.stringify([surface._comps, surface._model]) === before) return;
    paint(surface);
  } catch (e) { surface.textContent = "(surface could not be shown: " + e + ")"; }
}
`;
