import { LoginBusy, openInBrowser } from "../jira/login.ts";
import type { OAuthCallbackFactory } from "./oauth.ts";

/** What the panel shows: where the one MCP login at a time stands. */
export type McpLoginState =
  | { state: "idle" }
  | { state: "waiting-for-browser"; server: string; url?: string }
  | { state: "ok"; server: string }
  | { state: "failed"; server: string; error: string };

type Hub = {
  oauth(server: string): { login(options: { openBrowser: (url: string) => void | Promise<void>; force?: boolean; callback?: OAuthCallbackFactory; timeoutMs?: number; log?: (message: string) => void }): Promise<unknown> } | undefined;
  loggedIn(server: string): Promise<void>;
};

/**
 * The browser login of an OAuth MCP server run inside the host: McpOAuth.login, then the hub forgets the server's failure and tools.
 * start (the control panel) opens the host's browser with the callback on 127.0.0.1:8765; startRemote (the mcp_login tool) takes the
 * callback through the relay and hands the URL back, so the user can approve on any device. One login at a time, for any server.
 */
export class McpLogin {
  readonly #hub: Hub;
  readonly #open: (url: string) => void;
  readonly #timeoutMs: number;
  readonly #log: (message: string) => void;
  #state: McpLoginState = { state: "idle" };

  constructor(options: { hub: Hub; openBrowser?: (url: string) => void; timeoutMs?: number; log?: (message: string) => void }) {
    this.#hub = options.hub;
    this.#open = options.openBrowser ?? openInBrowser;
    this.#timeoutMs = options.timeoutMs ?? 300_000;
    this.#log = options.log ?? ((m) => console.error(m));
  }

  state(): McpLoginState {
    return this.#state;
  }

  /** Begins a login for a server; throws LoginBusy while another runs and Error for a server that does not log in with OAuth. */
  start(server: string): void {
    void this.#begin(server, { open: this.#open });
  }

  /**
   * Begins a login whose callback is the given one (the relay's) and resolves with the authorization URL instead of opening a browser.
   * done hears the outcome once the user approved (or the login failed or timed out).
   */
  startRemote(server: string, callback: OAuthCallbackFactory | undefined, done: (result: { ok: true } | { ok: false; error: string }) => void): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let handed = false;
      const finished = this.#begin(server, { open: (url) => { handed = true; resolve(url); }, ...(callback ? { callback } : {}) });
      void finished.then((result) => {
        if (!handed) reject(new Error(result.ok ? "login finished without an authorization URL" : result.error));
        else done(result);
      });
    });
  }

  #begin(server: string, how: { open: (url: string) => void; callback?: OAuthCallbackFactory }): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.#state.state === "waiting-for-browser") throw new LoginBusy("an MCP login is already running");
    const oauth = this.#hub.oauth(server);
    if (!oauth) throw new Error(`mcp server ${server} does not log in with OAuth`);
    this.#state = { state: "waiting-for-browser", server };
    return this.#run(server, oauth, how);
  }

  async #run(server: string, oauth: NonNullable<ReturnType<Hub["oauth"]>>, how: { open: (url: string) => void; callback?: OAuthCallbackFactory }): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await oauth.login({
        force: true,
        timeoutMs: this.#timeoutMs,
        log: this.#log,
        ...(how.callback ? { callback: how.callback } : {}),
        openBrowser: (url) => {
          this.#state = { state: "waiting-for-browser", server, url };
          how.open(url);
        },
      });
      await this.#hub.loggedIn(server);
      this.#state = { state: "ok", server };
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`mcp login ${server} failed: ${message}`);
      this.#state = { state: "failed", server, error: message };
      return { ok: false, error: message };
    }
  }
}
