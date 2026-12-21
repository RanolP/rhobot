// The rhobot relay: the host (src/relay/client.ts) keeps one WebSocket to the Durable Object; outside requests reach the host through it.
// - /host            the host's WebSocket; the first message must be {type:"auth", key} matching the HOST_KEY secret.
// - /oauth/callback  an MCP OAuth redirect: the query goes to the host, which matches the state against its waiting login.
// - /secret          the secret page: the value is encrypted in the browser with the host's one-time public key (in the URL fragment).
// - /secret/submit   the encrypted envelope, relayed as is; only the host holds the private key.
// - /w, /w/data      a generative UI widget (show_widget) as a Mini App; the host checks initData and hands the page over.
// - /remote/done    a Claude Code cloud session's task report (POST JSON); the host checks its one-time key.
// - /remote/progress the same session's hook pushing new transcript lines (POST JSON {from, lines}); same key.
// - /x/done         a Grok Bot routine's X search result (POST JSON); the host checks its one-time token.
// The relay stores nothing and sees no plaintext secret.
import { DurableObject } from "cloudflare:workers";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/") return new Response("rhobot relay\n", { headers: { "content-type": "text/plain" } });
    // The secret page also opens as a Telegram Mini App, which Telegram Web and Desktop frame from telegram.org.
    if (pathname === "/secret") return html(SECRET_PAGE, 200, { "content-security-policy": "frame-ancestors https://web.telegram.org https://*.telegram.org" });
    // The bot's menu button opens this as a Mini App: it shows the host's status board, for the user Telegram's initData proves.
    if (pathname === "/app") return html(APP_PAGE, 200, { "content-security-policy": "frame-ancestors https://web.telegram.org https://*.telegram.org" });
    // A generative UI widget (show_widget) as a Mini App: the shell fetches the page for the user initData proves and runs it sandboxed.
    if (pathname === "/w") return html(WIDGET_PAGE, 200, { "content-security-policy": "frame-ancestors https://web.telegram.org https://*.telegram.org" });
    // The X bookmark inbox as a Mini App: the untriaged bookmarks, a page at a time from the host.
    if (pathname === "/xb") return html(XB_PAGE, 200, { "content-security-policy": "frame-ancestors https://web.telegram.org https://*.telegram.org" });
    return env.RELAY.get(env.RELAY.idFromName("main")).fetch(request);
  },
};

const REPLY_MS = 20_000;
const MAX_BODY = 64 * 1024;

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    /** Replies the host owes, by request id; in memory only (a request in flight keeps the object awake). */
    this.pending = new Map();
    // Keep-alive pings are answered without waking a hibernated object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/host") return this.host(request);
    if (url.pathname === "/oauth/callback") {
      const reply = await this.ask({ type: "oauth", query: url.search });
      return html(page(reply.ok ? "인증 완료" : "인증 실패", reply.message ?? (reply.ok ? "rhobot이 받았어. 이 창은 닫아도 돼." : "")), reply.ok ? 200 : 400);
    }
    if (url.pathname === "/secret/submit") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const text = await request.text();
      if (text.length > MAX_BODY) return Response.json({ ok: false, message: "too large" }, { status: 413 });
      let envelope;
      try {
        envelope = JSON.parse(text);
      } catch {
        return Response.json({ ok: false, message: "bad request" }, { status: 400 });
      }
      const reply = await this.ask({ type: "secret", envelope });
      return Response.json({ ok: reply.ok === true, message: reply.message ?? "" }, { status: reply.ok ? 200 : 400 });
    }
    if (url.pathname === "/remote/done" || url.pathname === "/remote/progress") {
      // A Claude Code cloud session reporting its task, or its hook pushing transcript lines (src/relay/remote.ts); the host checks the task's key in the query.
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const text = await request.text();
      if (text.length > MAX_BODY) return Response.json({ ok: false, message: "too large" }, { status: 413 });
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { text };
      }
      const reply = await this.ask({ type: url.pathname === "/remote/done" ? "remote" : "remote-progress", query: url.search, body });
      return Response.json({ ok: reply.ok === true, message: reply.message ?? "" }, { status: reply.ok ? 200 : 400 });
    }
    if (url.pathname === "/x/done") {
      // A Grok Bot routine's X search result (src/relay/x-search.ts); the host checks the one-time token in the query.
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const text = await request.text();
      if (text.length > 4 * MAX_BODY) return Response.json({ ok: false, message: "too large" }, { status: 413 });
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return Response.json({ ok: false, message: "the body is not JSON" }, { status: 400 });
      }
      const reply = await this.ask({ type: "xsearch", query: url.search, body });
      return Response.json({ ok: reply.ok === true, message: reply.message ?? "" }, { status: reply.ok ? 200 : 403 });
    }
    if (url.pathname === "/app/data") {
      // The Mini App's initData goes to the host, which checks its signature with the bot token and answers with the board.
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const text = await request.text();
      if (text.length > MAX_BODY) return Response.json({ ok: false, message: "too large" }, { status: 413 });
      let initData;
      try {
        initData = JSON.parse(text).initData;
      } catch {
        initData = undefined;
      }
      if (typeof initData !== "string" || initData === "") return Response.json({ ok: false, message: "텔레그램 안에서 열어 줘." }, { status: 400 });
      const reply = await this.ask({ type: "app", initData });
      return Response.json({ ok: reply.ok === true, message: reply.message ?? "" }, { status: reply.ok ? 200 : 403, headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/w/data") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const text = await request.text();
      if (text.length > MAX_BODY) return Response.json({ ok: false, message: "too large" }, { status: 413 });
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = {};
      }
      if (typeof body.initData !== "string" || body.initData === "") return Response.json({ ok: false, message: "텔레그램 안에서 열어 줘." }, { status: 400 });
      if (typeof body.id !== "string") return Response.json({ ok: false, message: "잘못된 위젯 링크야." }, { status: 400 });
      const reply = await this.ask({ type: "widget", initData: body.initData, widget: body.id });
      return Response.json({ ok: reply.ok === true, message: reply.message ?? "" }, { status: reply.ok ? 200 : 403, headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/xb/data") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const text = await request.text();
      if (text.length > MAX_BODY) return Response.json({ ok: false, message: "too large" }, { status: 413 });
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = {};
      }
      if (typeof body.initData !== "string" || body.initData === "") return Response.json({ ok: false, message: "텔레그램 안에서 열어 줘." }, { status: 400 });
      const page = { ...(Number.isInteger(body.offset) ? { offset: body.offset } : {}), ...(typeof body.query === "string" ? { query: body.query.slice(0, 200) } : {}), ...(typeof body.sort === "string" ? { sort: body.sort.slice(0, 20) } : {}) };
      const reply = await this.ask({ type: "xbookmarks", initData: body.initData, ...page });
      return Response.json({ ok: reply.ok === true, message: reply.message ?? "" }, { status: reply.ok ? 200 : 403, headers: { "cache-control": "no-store" } });
    }
    return new Response("not found", { status: 404 });
  }

  host(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a websocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return ws.close(1008, "bad message");
    }
    if (!ws.deserializeAttachment()?.authed) {
      if (msg?.type !== "auth" || typeof msg.key !== "string" || !this.env.HOST_KEY || !(await sameSecret(msg.key, this.env.HOST_KEY))) return ws.close(1008, "unauthorized");
      // One host at a time: a new connection replaces the old one.
      for (const other of this.ctx.getWebSockets()) if (other !== ws && other.deserializeAttachment()?.authed) other.close(4000, "replaced");
      ws.serializeAttachment({ authed: true });
      ws.send(JSON.stringify({ type: "ready" }));
      return;
    }
    if (msg?.type === "reply" && typeof msg.id === "string") {
      const resolve = this.pending.get(msg.id);
      if (resolve) {
        this.pending.delete(msg.id);
        resolve(msg);
      }
    }
  }

  webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  /** Sends a request to the host and waits for its {type:"reply", id, ok, message}. */
  ask(payload) {
    const ws = this.ctx.getWebSockets().find((s) => s.deserializeAttachment()?.authed);
    if (!ws) return Promise.resolve({ ok: false, message: "rhobot 호스트가 지금 연결되어 있지 않아. 잠시 뒤 다시 해 줘." });
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      setTimeout(() => {
        if (this.pending.delete(id)) resolve({ ok: false, message: "rhobot 호스트가 응답하지 않아." });
      }, REPLY_MS);
      ws.send(JSON.stringify({ ...payload, id }));
    });
  }
}

/** Constant-time comparison through digests of both sides. */
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;color:#222}textarea{width:100%;box-sizing:border-box;font:14px ui-monospace,monospace;min-height:6rem}button{font-size:1rem;padding:.5rem 1.2rem;margin-top:.6rem}code{background:#eee;padding:0 .3rem}.muted{color:#777;font-size:.9rem}</style>`;

const page = (title, body) => `<!doctype html><html lang="ko"><head>${HEAD}<title>${escape(title)}</title></head><body><h2>${escape(title)}</h2><p>${escape(body)}</p></body></html>`;

const html = (body, status = 200, frame = { "x-frame-options": "DENY" }) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...frame } });

// The status board as a Mini App. The host's answer is Telegram HTML; only its tags (b, i, u, s, code, pre, a, blockquote)
// survive here, rebuilt as DOM nodes, so nothing else in it can run.
const APP_PAGE = `<!doctype html><html lang="ko"><head>${HEAD}<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>body{background:var(--tg-theme-bg-color,#fff);color:var(--tg-theme-text-color,#222);margin:1rem auto}a{color:var(--tg-theme-link-color,#2563eb)}.muted{color:var(--tg-theme-hint-color,#777)}code,pre{background:var(--tg-theme-secondary-bg-color,#eee);border-radius:.3rem}pre{padding:.5rem;white-space:pre-wrap}#board{white-space:pre-wrap;word-break:break-word}button{background:var(--tg-theme-button-color,#2563eb);color:var(--tg-theme-button-text-color,#fff);border:0;border-radius:.4rem}</style>
<title>rhobot</title></head><body>
<h2>rhobot</h2>
<div id="board" class="muted">불러오는 중...</div>
<button id="again">새로고침</button>
<script>
const tg = window.Telegram && window.Telegram.WebApp;
if (tg) { tg.ready(); tg.expand(); }
const ALLOWED = { B: "b", STRONG: "b", I: "i", EM: "i", U: "u", INS: "u", S: "s", STRIKE: "s", DEL: "s", CODE: "code", PRE: "pre", A: "a", BLOCKQUOTE: "blockquote" };
function rebuild(from, to) {
  for (const node of from.childNodes) {
    if (node.nodeType === 3) { to.append(node.textContent); continue; }
    if (node.nodeType !== 1) continue;
    const tag = ALLOWED[node.tagName];
    if (!tag) { rebuild(node, to); continue; }
    const el = document.createElement(tag);
    if (tag === "a") {
      const href = node.getAttribute("href") || "";
      if (/^https?:\\/\\//i.test(href)) { el.href = href; el.addEventListener("click", (e) => { if (tg) { e.preventDefault(); tg.openLink(href); } }); }
    }
    rebuild(node, el);
    to.append(el);
  }
}
async function load() {
  const board = document.getElementById("board");
  if (!tg || !tg.initData) { board.textContent = "텔레그램 메뉴 버튼으로 열어 줘."; return; }
  board.className = "muted";
  board.textContent = "불러오는 중...";
  try {
    const res = await fetch("/app/data", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: tg.initData }) });
    const out = await res.json().catch(() => ({}));
    board.textContent = "";
    board.className = out.ok ? "" : "muted";
    if (!out.ok) { board.textContent = out.message || ("실패: " + res.status); return; }
    rebuild(new DOMParser().parseFromString(out.message || "", "text/html").body, board);
  } catch (err) {
    board.textContent = "실패: " + err;
  }
}
document.getElementById("again").addEventListener("click", load);
load();
</script></body></html>`;

// A widget page (src/relay/widgets.ts) runs in an iframe sandboxed to scripts only (opaque origin: no cookies, no parent access,
// no navigation or popups), and its own CSP shuts the network, so the agent's HTML can draw and react but not call out.
const WIDGET_PAGE = `<!doctype html><html lang="ko"><head>${HEAD}<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>html,body{height:100%}body{background:var(--tg-theme-bg-color,#fff);color:var(--tg-theme-text-color,#222);margin:0;max-width:none;padding:0}#msg{padding:1rem}iframe{border:0;width:100%;height:100vh;display:block}</style>
<title>rhobot</title></head><body><div id="msg" class="muted">불러오는 중...</div>
<script>
const tg = window.Telegram && window.Telegram.WebApp;
if (tg) { tg.ready(); tg.expand(); }
const msg = document.getElementById("msg");
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";
function theme() {
  const p = (tg && tg.themeParams) || {};
  const v = (k, d) => (typeof p[k] === "string" && /^#[0-9a-fA-F]{3,8}$/.test(p[k]) ? p[k] : d);
  const dark = tg && tg.colorScheme === "dark";
  return ":root{color-scheme:" + (dark ? "dark" : "light") + ";--bg:" + v("bg_color", dark ? "#17212b" : "#fff") + ";--fg:" + v("text_color", dark ? "#f5f5f5" : "#222") + ";--hint:" + v("hint_color", "#888") + ";--accent:" + v("button_color", "#2563eb") + ";--accent-fg:" + v("button_text_color", "#fff") + ";--card:" + v("secondary_bg_color", dark ? "#232e3c" : "#f1f1f4") + ";--link:" + v("link_color", "#2563eb") + "}body{margin:0;padding:12px;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,sans-serif}";
}
async function load() {
  const id = new URLSearchParams(location.search).get("id") || "";
  if (!tg || !tg.initData) { msg.textContent = "텔레그램 안에서 열어 줘."; return; }
  try {
    const res = await fetch("/w/data", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: tg.initData, id }) });
    const out = await res.json().catch(() => ({}));
    if (!out.ok) { msg.textContent = out.message || ("실패: " + res.status); return; }
    const w = JSON.parse(out.message);
    document.title = w.title || "rhobot";
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    const head = '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + CSP + '"><meta name="viewport" content="width=device-width,initial-scale=1"><style>' + theme() + "</style>";
    frame.srcdoc = /<head[^>]*>/i.test(w.html) ? w.html.replace(/<head[^>]*>/i, (m) => m + head) : "<!doctype html><html><head>" + head + "</head><body>" + w.html + "</body></html>";
    msg.remove();
    document.body.append(frame);
  } catch (err) {
    msg.textContent = "실패: " + err;
  }
}
load();
</script></body></html>`;

// The X bookmark inbox: the bookmarks not yet triaged, newest first, like a mail inbox. Text goes in with textContent only.
const XB_PAGE = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
*{box-sizing:border-box}body{margin:0;background:var(--tg-theme-bg-color,#fff);color:var(--tg-theme-text-color,#222);font:15px/1.4 -apple-system,system-ui,sans-serif}
header{position:sticky;top:0;z-index:2;background:var(--tg-theme-bg-color,#fff);padding:12px 14px 10px;border-bottom:1px solid var(--tg-theme-section-separator-color,rgba(128,128,128,.2))}
h1{font-size:17px;margin:0}.sub{color:var(--tg-theme-hint-color,#888);font-size:13px;margin-top:2px}
input{width:100%;margin-top:8px;min-height:40px;border-radius:10px;border:0;background:var(--tg-theme-secondary-bg-color,#f1f1f4);color:inherit;padding:0 12px;font-size:15px}
.bar{display:flex;gap:8px;align-items:flex-end}.bar input{flex:1;min-width:0}select{flex:none;min-height:40px;border-radius:10px;border:0;background:var(--tg-theme-secondary-bg-color,#f1f1f4);color:inherit;padding:0 8px;font-size:15px}
ul{list-style:none;margin:0;padding:0}li{border-bottom:1px solid var(--tg-theme-section-separator-color,rgba(128,128,128,.15))}
button.row{all:unset;box-sizing:border-box;display:flex;gap:10px;width:100%;padding:12px 14px;cursor:pointer;min-height:44px}
button.row:focus-visible{outline:2px solid var(--tg-theme-button-color,#2563eb);outline-offset:-2px}
.av{flex:none;width:38px;height:38px;border-radius:50%;display:grid;place-items:center;font-weight:600;background:var(--tg-theme-secondary-bg-color,#eef);color:var(--tg-theme-button-color,#2563eb)}
.bd{flex:1;min-width:0}.top{display:flex;gap:6px;align-items:baseline}
.nm{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:55%}
.hd{color:var(--tg-theme-hint-color,#888);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1}
.dt{color:var(--tg-theme-hint-color,#888);font-size:13px;flex:none}
.tx{margin-top:2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;opacity:.85}
li.sel button.row{background:var(--tg-theme-secondary-bg-color,#eef2ff)}
.go{min-height:44px;padding:0 18px;border:0;border-radius:10px;background:var(--tg-theme-button-color,#2563eb);color:var(--tg-theme-button-text-color,#fff);font-size:15px}
.st{padding:20px;text-align:center;color:var(--tg-theme-hint-color,#888)}
html,body{height:100%}#app{display:grid;grid-template-columns:1fr;height:100vh}
#side,#read{overflow-y:auto;min-width:0}#read{display:none}
body.reading #side{display:none}body.reading #read{display:block}
@media (min-width:720px){#app{grid-template-columns:minmax(300px,38%) 1fr}#side{border-right:1px solid var(--tg-theme-section-separator-color,rgba(128,128,128,.2))}#read,body.reading #read{display:block}body.reading #side{display:block}#back{display:none}}
.rd{max-width:680px;margin:0 auto;padding:16px 20px 40px}
.rh{display:flex;gap:12px;align-items:center;padding-bottom:14px;border-bottom:1px solid var(--tg-theme-section-separator-color,rgba(128,128,128,.2))}
.rh .av{width:46px;height:46px;font-size:18px}.rn{font-weight:600;font-size:17px}.rm{color:var(--tg-theme-hint-color,#888);font-size:13px}
.rb{white-space:pre-wrap;word-break:break-word;font-size:16px;line-height:1.6;margin:16px 0}
.lab{color:var(--tg-theme-hint-color,#888);font-size:12px;margin-top:18px}
.orig{white-space:pre-wrap;word-break:break-word;color:var(--tg-theme-hint-color,#777);font-size:14px;line-height:1.5;margin:4px 0 18px;padding-left:10px;border-left:3px solid var(--tg-theme-section-separator-color,rgba(128,128,128,.3))}
#back{all:unset;cursor:pointer;color:var(--tg-theme-link-color,#2563eb);min-height:44px;display:inline-flex;align-items:center;padding:0 16px}
.empty{display:grid;place-items:center;height:100%;color:var(--tg-theme-hint-color,#888)}
</style><title>X 북마크 인박스</title></head><body>
<div id="app"><div id="side">
<header><h1>X 북마크 인박스</h1><div class="sub" id="sub">불러오는 중...</div><div class="bar"><input id="q" type="search" placeholder="작성자·내용 검색" aria-label="검색"><select id="sort" aria-label="정렬"><option value="saved">북마크한 순</option><option value="new">최신 글</option><option value="old">오래된 글</option><option value="author">작성자</option></select></div></header>
<ul id="list"></ul><div class="st" id="st"></div></div>
<div id="read"><div class="empty">왼쪽에서 북마크를 골라 줘.</div></div></div>
<script>
const tg = window.Telegram && window.Telegram.WebApp;
if (tg) { tg.ready(); tg.expand(); }
const list = document.getElementById("list"), st = document.getElementById("st"), sub = document.getElementById("sub"), q = document.getElementById("q");
let offset = 0, matched = Infinity, busy = false, query = "", gen = 0;
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
function day(d) { if (!d) return ""; const t = new Date(d); if (isNaN(t)) return ""; const now = new Date(); return t.getFullYear() === now.getFullYear() ? (t.getMonth() + 1) + "/" + t.getDate() : String(t.getFullYear()).slice(2) + "/" + (t.getMonth() + 1) + "/" + t.getDate(); }
const side = document.getElementById("side"), read = document.getElementById("read");
const wide = window.matchMedia("(min-width:720px)");
function closeReader() { document.body.classList.remove("reading"); if (tg && tg.BackButton) tg.BackButton.hide(); }
if (tg && tg.BackButton) tg.BackButton.onClick(closeReader);
function avatar(name) { return el("span", "av", Array.from(name)[0].toUpperCase()); }
// The reading pane: the Korean draft first, the original under it, like a mail body.
function showPost(b, li) {
  for (const s of list.querySelectorAll("li.sel")) s.classList.remove("sel");
  li.classList.add("sel");
  const name = b.name || b.author || "?";
  const rd = el("div", "rd"), rh = el("div", "rh"), who = el("div");
  const full = b.date ? new Date(b.date).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" }) : "";
  who.append(el("div", "rn", name), el("div", "rm", "@" + (b.author || "") + (full ? " · " + full : "")));
  rh.append(avatar(name), who);
  const back = el("button", "", "‹ 목록"); back.id = "back"; back.addEventListener("click", closeReader);
  rd.append(back, rh, el("div", "rb", b.ko || b.text || ""));
  if (b.ko) rd.append(el("div", "lab", "원문"), el("div", "orig", b.text || ""));
  const go = el("button", "go", "X에서 열기");
  const href = b.url || ("https://x.com/" + b.author + "/status/" + b.id);
  go.addEventListener("click", () => { if (tg) tg.openLink(href); else window.open(href); });
  rd.append(go);
  read.textContent = ""; read.append(rd); read.scrollTop = 0;
  if (!wide.matches) { document.body.classList.add("reading"); if (tg && tg.BackButton) tg.BackButton.show(); }
}
function row(b) {
  const li = el("li"), btn = el("button", "row");
  const name = b.name || b.author || "?";
  btn.append(avatar(name));
  const bd = el("span", "bd"), top = el("span", "top");
  top.append(el("span", "nm", name), el("span", "hd", "@" + (b.author || "")), el("span", "dt", day(b.date)));
  bd.append(top, el("span", "tx", b.ko || b.text || ""));
  btn.append(bd);
  btn.addEventListener("click", () => showPost(b, li));
  li.append(btn);
  return li;
}
async function load() {
  if (busy || offset >= matched) return;
  if (!tg || !tg.initData) { sub.textContent = "텔레그램 안에서 열어 줘."; return; }
  busy = true; const mine = gen; st.textContent = "불러오는 중...";
  try {
    const res = await fetch("/xb/data", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: tg.initData, offset, query, sort: sortSel.value }) });
    const out = await res.json().catch(() => ({}));
    if (mine !== gen) return;
    if (!out.ok) { st.textContent = out.message || ("실패: " + res.status); matched = offset; return; }
    const page = JSON.parse(out.message);
    matched = page.matched;
    sub.textContent = query ? ("검색 결과 " + page.matched + "개 · 남은 북마크 " + page.left + "개") : ("정리 안 된 북마크 " + page.left + "개");
    for (const b of page.rows) list.append(row(b));
    offset += page.rows.length;
    st.textContent = offset >= matched ? (matched === 0 ? "맞는 북마크가 없어." : "끝이야.") : "";
  } catch (err) {
    if (mine === gen) { st.textContent = "실패: " + err; matched = offset; }
  } finally {
    if (mine === gen) busy = false;
  }
  // The observer fires only on a change, so keep filling while the bottom is still in view.
  if (mine === gen && matched !== Infinity && offset < matched && st.getBoundingClientRect().top < side.getBoundingClientRect().bottom + 600) load();
}
let timer;
function reload() { gen++; busy = false; query = q.value.trim(); offset = 0; matched = Infinity; list.textContent = ""; side.scrollTop = 0; load(); }
q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(reload, 300); });
const sortSel = document.getElementById("sort");
try { const s = localStorage.getItem("xb-sort"); if (s) sortSel.value = s; } catch {}
sortSel.addEventListener("change", () => { try { localStorage.setItem("xb-sort", sortSel.value); } catch {} clearTimeout(timer); reload(); });
new IntersectionObserver((e) => { if (e[0].isIntersecting) load(); }, { root: side, rootMargin: "600px" }).observe(st);
load();
</script></body></html>`;

const SECRET_PAGE =`<!doctype html><html lang="ko"><head>${HEAD}<script async src="https://telegram.org/js/telegram-web-app.js" onload="window.tgInit && tgInit()"></script>
<style>body{background:var(--tg-theme-bg-color,#fff);color:var(--tg-theme-text-color,#222)}.muted{color:var(--tg-theme-hint-color,#777)}code{background:var(--tg-theme-secondary-bg-color,#eee)}textarea{background:var(--tg-theme-secondary-bg-color,#fff);color:inherit}</style>
<title>rhobot 시크릿 입력</title></head><body>
<h2>rhobot 시크릿 입력</h2>
<p>이름: <code id="name">?</code> <span id="replaces" class="muted"></span></p>
<form id="form"><textarea id="value" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="값을 붙여 넣어"></textarea><br><button id="go">저장</button></form>
<p id="status" class="muted">값은 이 브라우저에서 암호화되어 rhobot 호스트만 풀 수 있어. 릴레이와 에이전트는 값을 보지 못해.</p>
<script>
const $ = (id) => document.getElementById(id);
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
// Inside Telegram (a web_app button) this is a Mini App; elsewhere window.Telegram.WebApp has no initData and nothing changes.
// telegram-web-app.js loads async so the form shows at once; it may finish before or after this script runs.
let tg;
function tgInit() {
  if (tg || !(window.Telegram && window.Telegram.WebApp)) return;
  tg = window.Telegram.WebApp;
  tg.ready();
  tg.expand();
}
tgInit();
let req;
try {
  // The request rides in ?r= (links before it used the fragment).
  const param = new URLSearchParams(location.search).get("r") || location.hash.slice(1);
  const raw = param.replace(/-/g, "+").replace(/_/g, "/");
  req = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))));
} catch { req = undefined; }
if (!req || !req.id || !req.name || !req.key) { $("status").textContent = "링크가 잘못됐어."; $("form").hidden = true; }
else {
  $("name").textContent = req.name;
  if (req.replaces) $("replaces").textContent = "(이미 있는 값을 바꿔)";
  if (req.exp && Date.now() > req.exp) { $("status").textContent = "링크가 만료됐어. 새로 요청해 줘."; $("form").hidden = true; }
}
$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const value = $("value").value;
  if (!value.trim()) return;
  $("go").disabled = true;
  $("status").textContent = "암호화해서 보내는 중...";
  try {
    const pub = await crypto.subtle.importKey("jwk", req.key, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["wrapKey"]);
    const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(req.id) }, aes, new TextEncoder().encode(value));
    const wrapped = await crypto.subtle.wrapKey("raw", aes, pub, { name: "RSA-OAEP" });
    $("value").value = "";
    const res = await fetch("/secret/submit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: req.id, wrapped: b64u(wrapped), iv: b64u(iv), data: b64u(data) }) });
    const out = await res.json().catch(() => ({}));
    $("status").textContent = out.ok ? "저장됐어. 이 창은 닫아도 돼." : "실패: " + (out.message || res.status);
    if (out.ok) {
      $("form").hidden = true;
      history.replaceState(null, "", location.pathname);
      // Inside Telegram the bot's own message confirms it, so the Mini App closes at once.
      if (tg && tg.initData) { if (tg.HapticFeedback) tg.HapticFeedback.notificationOccurred("success"); tg.close(); }
    }
    else $("go").disabled = false;
  } catch (err) {
    $("status").textContent = "실패: " + err;
    $("go").disabled = false;
  }
});
</script></body></html>`;
