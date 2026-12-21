import { callbackResult, type OAuthCallback, type OAuthCallbackFactory } from "../mcp/oauth.ts";

/** Keychain names of the relay (relay/, scripts/relay-deploy.ts): its https URL and the key the host authenticates with. */
export const RELAY_SECRETS = { url: "relay-url", hostKey: "relay-host-key" } as const;

/** A request the relay forwards; the host answers each with a reply of the same id. */
export type RelayRequest =
  | { id: string; type: "oauth"; query: string }
  | { id: string; type: "secret"; envelope: unknown }
  | { id: string; type: "app"; initData: string }
  | { id: string; type: "widget"; initData: string; widget: string }
  | { id: string; type: "xbookmarks"; initData: string; offset?: number; query?: string; sort?: string }
  | { id: string; type: "remote"; query: string; body: unknown }
  | { id: string; type: "remote-progress"; query: string; body: unknown }
  | { id: string; type: "xsearch"; query: string; body: unknown };
export type RelayReply = { ok: boolean; message?: string };

type Socket = Pick<WebSocket, "send" | "close" | "readyState"> & {
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
};

export type RelayClientOptions = {
  /** Read on every connection attempt, so a relay deployed while rhobot runs is picked up without a restart. */
  config: () => Promise<{ url: string; key: string } | undefined>;
  /** Handles a forwarded secret envelope (src/relay/secrets.ts). */
  onSecret?: (envelope: unknown) => Promise<RelayReply>;
  /** The Telegram Mini App board (the relay's /app): initData proves the user; the reply's message is the board (Telegram HTML). */
  onApp?: (initData: string) => Promise<RelayReply>;
  /** A generative UI widget page (the relay's /w, src/relay/widgets.ts): initData proves the user; the reply's message is {title, html}. */
  onWidget?: (initData: string, id: string) => RelayReply | Promise<RelayReply>;
  /** The X bookmark inbox Mini App (the relay's /xb): initData proves the user; the reply's message is one page as JSON. */
  onXBookmarks?: (initData: string, page: { offset?: number; query?: string; sort?: string }) =>RelayReply | Promise<RelayReply>;
  /** A cloud session's report (/remote/done, src/relay/remote.ts): its query (task id and key) and JSON body. */
  onRemote?: (query: string, body: unknown) => RelayReply | Promise<RelayReply>;
  /** That session's hook pushing transcript lines (/remote/progress): same query, body {from, lines}. */
  onRemoteProgress?: (query: string, body: unknown) => RelayReply | Promise<RelayReply>;
  /** A Grok Bot routine's X search result (/x/done, src/relay/x-search.ts): its query (request id and token) and JSON body. */
  onXSearch?: (query: string, body: unknown) => RelayReply | Promise<RelayReply>;
  /** The relay became reachable at url (each connection). */
  onReady?: (url: string) => void;
  log?: (message: string) => void;
  connect?: (url: string) => Socket;
  /** Delay before checking the keychain again while no relay is configured. */
  idleRetryMs?: number;
};

const PING_MS = 30_000;
const DEAD_MS = 90_000;

/**
 * The host's side of the relay: one outbound WebSocket to the Durable Object, re-opened with backoff when it drops.
 * It carries OAuth callbacks to the login waiting on their state, and secret envelopes to the intake.
 */
export class RelayClient {
  readonly #options: RelayClientOptions;
  readonly #log: (message: string) => void;
  readonly #waiting = new Map<string, (query: URLSearchParams) => void>();
  #socket: Socket | undefined;
  #url: string | undefined;
  #ready = false;
  #stopped = true;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ping: ReturnType<typeof setInterval> | undefined;
  #lastSeen = 0;
  #backoff = 1_000;

  constructor(options: RelayClientOptions) {
    this.#options = options;
    this.#log = options.log ?? ((m) => console.error(m));
  }

  /** The relay's https base URL once it is configured (connected or not). */
  url(): string | undefined {
    return this.#url;
  }

  status(): { state: "not-configured" | "connecting" | "connected"; url?: string } {
    if (this.#url === undefined) return { state: "not-configured" };
    return { state: this.#ready ? "connected" : "connecting", url: this.#url };
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    void this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearInterval(this.#ping);
    this.#socket?.close(1000, "host stopping");
    this.#socket = undefined;
    this.#ready = false;
  }

  /** An OAuth callback through the relay: the redirect is the relay's /oauth/callback and the code arrives over the socket. */
  oauthCallback(): OAuthCallbackFactory {
    return (state): OAuthCallback => {
      if (this.#url === undefined) throw new Error("the relay is not set up: run node scripts/relay-deploy.ts on the host");
      let finish: (result: { code?: string; error?: string }) => void = () => undefined;
      const arrived = new Promise<{ code?: string; error?: string }>((resolve) => (finish = resolve));
      this.#waiting.set(state, (query) => finish(callbackResult(query, state)));
      return { redirect: `${this.#url}/oauth/callback`, arrived, close: () => this.#waiting.delete(state) };
    };
  }

  /** Answers one forwarded request; exposed for the check script. */
  async handle(request: RelayRequest): Promise<RelayReply> {
    if (request.type === "oauth") {
      const query = new URLSearchParams(request.query);
      const waiter = this.#waiting.get(query.get("state") ?? "");
      if (!waiter) return { ok: false, message: "기다리는 로그인이 없어. 만료됐거나 이미 처리됐어." };
      this.#waiting.delete(query.get("state") ?? "");
      waiter(query);
      return query.has("error") ? { ok: false, message: `인증이 거절됐어: ${query.get("error")}` } : { ok: true, message: "rhobot이 받았어. 이 창은 닫아도 돼." };
    }
    if (request.type === "secret") return this.#options.onSecret ? this.#options.onSecret(request.envelope) : { ok: false, message: "시크릿 입력을 받지 않아." };
    if (request.type === "app") return this.#options.onApp && typeof request.initData === "string" ? this.#options.onApp(request.initData) : { ok: false, message: "앱을 열 수 없어." };
    if (request.type === "widget") return this.#options.onWidget && typeof request.initData === "string" && typeof request.widget === "string" ? this.#options.onWidget(request.initData, request.widget) : { ok: false, message: "위젯을 열 수 없어." };
    if (request.type === "xbookmarks") return this.#options.onXBookmarks && typeof request.initData === "string" ? this.#options.onXBookmarks(request.initData, { ...(typeof request.offset === "number" ? { offset: request.offset } : {}), ...(typeof request.query === "string" ? { query: request.query } : {}), ...(typeof request.sort === "string" ? { sort: request.sort } : {}) }) : { ok: false, message: "북마크 인박스를 열 수 없어." };
    if (request.type === "remote-progress") return this.#options.onRemoteProgress && typeof request.query === "string" ? this.#options.onRemoteProgress(request.query, request.body) : { ok: false, message: "remote tasks are off" };
    if (request.type === "remote") return this.#options.onRemote && typeof request.query === "string" ? this.#options.onRemote(request.query, request.body) : { ok: false, message: "remote tasks are off" };
    if (request.type === "xsearch") return this.#options.onXSearch && typeof request.query === "string" ? this.#options.onXSearch(request.query, request.body) : { ok: false, message: "x search is off" };
    return { ok: false, message: "unknown request" };
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    let config: { url: string; key: string } | undefined;
    try {
      config = await this.#options.config();
    } catch (error) {
      this.#log(`relay: config not readable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.#stopped) return;
    if (!config) {
      this.#url = undefined;
      this.#timer = setTimeout(() => void this.#connect(), this.#options.idleRetryMs ?? 60_000);
      return;
    }
    this.#url = config.url.replace(/\/+$/, "");
    const wsUrl = `${this.#url.replace(/^http/, "ws")}/host`;
    let socket: Socket;
    try {
      socket = (this.#options.connect ?? ((u) => new WebSocket(u) as unknown as Socket))(wsUrl);
    } catch (error) {
      this.#log(`relay: cannot open ${wsUrl}: ${error instanceof Error ? error.message : String(error)}`);
      return this.#retry();
    }
    this.#socket = socket;
    this.#lastSeen = Date.now();
    socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth", key: config.key })));
    socket.addEventListener("message", (event) => {
      this.#lastSeen = Date.now();
      const data = typeof event.data === "string" ? event.data : "";
      if (data === "pong") return;
      let message: { type?: unknown; id?: unknown };
      try {
        message = JSON.parse(data) as typeof message;
      } catch {
        return;
      }
      if (message.type === "ready") {
        this.#ready = true;
        this.#backoff = 1_000;
        this.#log(`relay: connected to ${this.#url}`);
        if (this.#url !== undefined) {
          try {
            this.#options.onReady?.(this.#url);
          } catch (error) {
            this.#log(`relay: onReady failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return;
      }
      if (typeof message.id !== "string") return;
      const id = message.id;
      void this.handle(message as RelayRequest)
        .catch((error: unknown): RelayReply => ({ ok: false, message: error instanceof Error ? error.message : String(error) }))
        .then((reply) => { if (this.#socket === socket) socket.send(JSON.stringify({ type: "reply", id, ok: reply.ok, ...(reply.message === undefined ? {} : { message: reply.message }) })); });
    });
    const dropped = () => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      if (this.#ready) this.#log("relay: disconnected");
      this.#ready = false;
      clearInterval(this.#ping);
      this.#retry();
    };
    socket.addEventListener("close", dropped);
    socket.addEventListener("error", dropped);
    clearInterval(this.#ping);
    this.#ping = setInterval(() => {
      if (this.#socket !== socket) return;
      if (Date.now() - this.#lastSeen > DEAD_MS) {
        socket.close(4001, "no pong");
        return dropped();
      }
      if (socket.readyState === 1) socket.send("ping");
    }, PING_MS);
  }

  #retry(): void {
    if (this.#stopped) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#connect(), this.#backoff);
    this.#backoff = Math.min(this.#backoff * 2, 60_000);
  }
}
