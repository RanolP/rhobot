// The rhobot relay: the host (src/relay/client.ts) keeps one WebSocket to the Durable Object; outside requests reach the host through it.
// - /host            the host's WebSocket; the first message must be {type:"auth", key} matching the HOST_KEY secret.
// - /oauth/callback  an MCP OAuth redirect: the query goes to the host, which matches the state against its waiting login.
// - /secret          the secret page: the value is encrypted in the browser with the host's one-time public key (in the URL fragment).
// - /secret/submit   the encrypted envelope, relayed as is; only the host holds the private key.
// - /w, /w/data      a generative UI widget (show_widget) as a Mini App; the host checks initData and hands the page over.
// - /remote/done    a Claude Code cloud session's task report (POST JSON); the host checks its one-time key.
// - /mcp, /.well-known/oauth-*, /oauth/{authorize,token,register}
//                    plain HTTP answered by the host: rhobot's tools as a public MCP server (Gemini connector) and its OAuth.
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
    return env.RELAY.get(env.RELAY.idFromName("main")).fetch(request);
  },
};

const REPLY_MS = 20_000;
/** Gemini's connector gives a tool call about 60s; the host answers just before that. */
const MCP_REPLY_MS = 58_000;
const MAX_BODY = 64 * 1024;

/** Paths answered by the host as plain HTTP (RelayClient onHttp): the public MCP endpoint and its OAuth server. */
const passthrough = (path) => path === "/mcp" || path.startsWith("/.well-known/oauth-") || path === "/oauth/authorize" || path === "/oauth/token" || path === "/oauth/register";
const FORWARD_HEADERS = ["authorization", "content-type", "accept", "mcp-session-id", "mcp-protocol-version"];
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, accept, mcp-session-id, mcp-protocol-version", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS", "access-control-expose-headers": "mcp-session-id, www-authenticate" };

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
    if (url.pathname === "/remote/done") {
      // A Claude Code cloud session reporting its task (src/relay/remote.ts); the host checks the one-time key in the query.
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const text = await request.text();
      if (text.length > MAX_BODY) return Response.json({ ok: false, message: "too large" }, { status: 413 });
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { text };
      }
      const reply = await this.ask({ type: "remote", query: url.search, body });
      return Response.json({ ok: reply.ok === true, message: reply.message ?? "" }, { status: reply.ok ? 200 : 400 });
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
    if (passthrough(url.pathname)) return this.forward(request, url);
    return new Response("not found", { status: 404 });
  }

  /**
   * A plain HTTP exchange answered by the host (its RelayClient onHttp): the public MCP endpoint for Gemini's connector
   * and the OAuth server in front of it. The relay checks nothing here; the host does all auth.
   */
  async forward(request, url) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    if (body.length > MAX_BODY * 4) return Response.json({ error: "too large" }, { status: 413, headers: CORS });
    const headers = {};
    for (const name of FORWARD_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    const reply = await this.ask({ type: "http", method: request.method, path: url.pathname, query: url.search, headers, body }, url.pathname === "/mcp" ? MCP_REPLY_MS : REPLY_MS);
    const http = reply.http;
    if (!http) return Response.json({ error: "host_unavailable", error_description: reply.message ?? "" }, { status: 503, headers: CORS });
    return new Response(http.body ?? "", { status: http.status ?? 200, headers: { ...CORS, "cache-control": "no-store", ...(http.headers ?? {}) } });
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
  ask(payload, waitMs = REPLY_MS) {
    const ws = this.ctx.getWebSockets().find((s) => s.deserializeAttachment()?.authed);
    if (!ws) return Promise.resolve({ ok: false, message: "rhobot 호스트가 지금 연결되어 있지 않아. 잠시 뒤 다시 해 줘." });
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      setTimeout(() => {
        if (this.pending.delete(id)) resolve({ ok: false, message: "rhobot 호스트가 응답하지 않아." });
      }, waitMs);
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

const SECRET_PAGE = `<!doctype html><html lang="ko"><head>${HEAD}<script async src="https://telegram.org/js/telegram-web-app.js" onload="window.tgInit && tgInit()"></script>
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
