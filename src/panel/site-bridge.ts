/**
 * How a dev server's page (code_serve, the Site component) reaches its own server from inside the panel.
 * - The page has an opaque origin, so its requests carry no cookie. On loopback the key in the path is pass enough, but behind a
 *   tunnel with a login in front (Cloudflare Access) every one of them is turned away: no lists, no fonts, no saving.
 * - So the page asks the panel (postMessage), and the panel, which is logged in, makes the request: to that server's path and
 *   nowhere else, no redirect followed, since the panel's cookie goes with it.
 * Both are written without backticks or dollar-brace pairs, as they sit inside inline scripts.
 */

/** The panel's side. A message {devAsk, url, method, headers, body} is answered with a head, chunks and an end; devAsk 0: a new page. */
export const SITE_PANEL_SCRIPT = String.raw`
addEventListener("message", async (e) => {
  const m = e.data;
  if (!m || (m.devAsk === undefined && m.devStop === undefined)) return;
  const frame = [...document.querySelectorAll("iframe.ui-site")].find((f) => f.contentWindow === e.source);
  if (!frame) return;
  const open = frame._asks || (frame._asks = new Map());
  if (m.devStop !== undefined) { const one = open.get(m.devStop); if (one) one.abort(); return; }
  if (m.devAsk === 0) { open.forEach((one) => one.abort()); return; }
  const tell = (part, move) => { if (frame.contentWindow) frame.contentWindow.postMessage(Object.assign({ devAnswer: m.devAsk }, part), "*", move || []); };
  const stop = new AbortController();
  open.set(m.devAsk, stop);
  // An event stream never ends by itself: a window that was closed must not leave it open.
  const watch = setInterval(() => { if (!frame.isConnected) stop.abort(); }, 5000);
  try {
    const base = frame.getAttribute("src");
    const url = new URL(String(m.url), location.origin + base);
    if (url.origin !== location.origin || !url.pathname.startsWith(base)) throw new Error("not this server's path");
    const headers = {};
    ["accept", "content-type"].forEach((name) => { if (m.headers && typeof m.headers[name] === "string") headers[name] = m.headers[name]; });
    const r = await fetch(url.pathname + url.search, { method: m.method, headers, body: m.body, redirect: "error", signal: stop.signal });
    tell({ status: r.status, statusText: r.statusText, headers: [...r.headers] });
    const reader = r.body ? r.body.getReader() : undefined;
    for (let part = reader && await reader.read(); part && !part.done; part = await reader.read()) tell({ chunk: part.value });
    tell({ end: true });
  } catch (error) { tell({ failed: String((error && error.message) || error) }); }
  finally { clearInterval(watch); open.delete(m.devAsk); }
});
`;

/** The page's side: a function of the server's path in the panel. Opened on its own (no panel around it) the page asks directly. */
export const SITE_PAGE_SCRIPT = String.raw`(b) => {
  const o = location.origin;
  // The server writes its paths from its own root ("/api/list"), which here is the panel's.
  const f = (u) => {
    const s = String(u);
    if (s.startsWith(b) || s.startsWith("//")) return s;
    if (s.startsWith("/")) return b + s.slice(1);
    if (s.startsWith(o + "/") && !s.startsWith(o + b)) return o + b + s.slice(o.length + 1);
    return s;
  };
  const F = window.fetch.bind(window), XO = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u, ...r) { return XO.call(this, m, f(u), ...r); };
  if (window.parent === window) {
    const E = window.EventSource;
    window.fetch = (u, i) => F(u instanceof Request ? u : f(u), i);
    window.EventSource = class extends E { constructor(u, i) { super(f(u), i); } };
    return;
  }
  const waiting = new Map(), mine = Math.random();
  let n = 0;
  const say = (m) => window.parent.postMessage(m, "*");
  addEventListener("message", (e) => {
    const got = e.source === window.parent && e.data ? waiting.get(e.data.devAnswer) : undefined;
    if (!got) return;
    e.stopImmediatePropagation();
    got(e.data);
  });
  say({ devAsk: 0 });
  window.fetch = async (u, i) => {
    const q = new Request(u instanceof Request ? u : f(u), i), url = f(q.url);
    if (!url.startsWith(o + b)) return F(q);
    q.signal.throwIfAborted();
    const body = q.method === "GET" || q.method === "HEAD" ? undefined : await q.arrayBuffer();
    const id = mine + ":" + ++n;
    return new Promise((done, fail) => {
      let out;
      const stop = () => { waiting.delete(id); say({ devStop: id }); };
      const stream = new ReadableStream({ start(c) { out = c; }, cancel: stop });
      const broken = (error) => { waiting.delete(id); fail(error); out.error(error); };
      waiting.set(id, (m) => {
        if (m.status !== undefined) done(new Response([204, 205, 304].includes(m.status) || q.method === "HEAD" ? null : stream, { status: m.status, statusText: m.statusText, headers: m.headers }));
        else if (m.chunk) out.enqueue(m.chunk);
        else if (m.failed) broken(new TypeError(m.failed));
        else { waiting.delete(id); out.close(); }
      });
      q.signal.addEventListener("abort", () => { if (waiting.has(id)) { stop(); broken(q.signal.reason); } });
      say({ devAsk: id, url, method: q.method, headers: Object.fromEntries(q.headers), body });
    });
  };
  window.EventSource = class EventSource extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
    readyState = 0; onopen = null; onmessage = null; onerror = null; withCredentials = false;
    #end = new AbortController(); #last = "";
    constructor(u) { super(); this.url = new URL(f(u), location.href).href; this.#run(); }
    close() { this.readyState = 2; this.#end.abort(); }
    #tell(e) { this.dispatchEvent(e); const on = this["on" + e.type]; if (["open", "message", "error"].includes(e.type) && typeof on === "function") on.call(this, e); }
    async #run() {
      while (this.readyState !== 2) {
        try {
          const headers = { accept: "text/event-stream" };
          const r = await window.fetch(this.url, { headers, signal: this.#end.signal });
          if (!r.ok) throw new Error(String(r.status));
          this.readyState = 1;
          this.#tell(new Event("open"));
          const reader = r.body.getReader(), text = new TextDecoder();
          let rest = "", data = [], type = "";
          for (let part = await reader.read(); !part.done; part = await reader.read()) {
            const lines = (rest + text.decode(part.value, { stream: true })).split("\n");
            rest = lines.pop();
            for (const raw of lines) {
              const line = raw.replace(/\r$/, "");
              if (line === "") {
                if (data.length) this.#tell(new MessageEvent(type || "message", { data: data.join("\n"), lastEventId: this.#last, origin: o }));
                data = []; type = "";
                continue;
              }
              const at = line.indexOf(":"), name = at < 0 ? line : line.slice(0, at), value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "");
              if (name === "data") data.push(value);
              else if (name === "event") type = value;
              else if (name === "id") this.#last = value;
            }
          }
        } catch { /* closed, or cut off: the loop decides */ }
        if (this.readyState === 2) return;
        this.readyState = 0;
        this.#tell(new Event("error"));
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  };
  // A font by address is loaded by the browser itself, without a way through the panel: its bytes are asked for instead.
  const FF = window.FontFace;
  if (FF) window.FontFace = class extends FF {
    #name; #from; #how;
    constructor(name, source, how) {
      super(name, source, how);
      this.#name = name; this.#how = how;
      const m = typeof source === "string" ? /^\s*url\(\s*["']?([^"')]+)/.exec(source) : null;
      this.#from = m && !/^(data|blob):/.test(m[1]) ? m[1] : undefined;
    }
    async load() {
      if (this.#from === undefined) return super.load();
      const r = await window.fetch(this.#from);
      if (!r.ok) throw new Error("font " + r.status);
      return new FF(this.#name, await r.arrayBuffer(), this.#how).load();
    }
  };
}`;
