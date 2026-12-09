import { spawn } from "node:child_process";
import type { Credentials } from "./auth.ts";

export type Site = { id: string; url: string };
/** What the panel shows: where the one login at a time stands. */
export type LoginState =
  | { state: "idle" }
  | { state: "waiting-for-browser"; url?: string }
  | { state: "choose-site"; sites: Site[] }
  | { state: "ok"; site: string }
  | { state: "failed"; error: string };

export class LoginBusy extends Error {}

/** Opens a URL in the host's default browser; a failure is silent because the panel also shows the link. */
export const openInBrowser = (url: string): void => {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(command, [url], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
};

type Auth = {
  login(options: { openBrowser: (url: string) => void | Promise<void>; force?: boolean; timeoutMs?: number; log?: (message: string) => void }): Promise<Credentials>;
  credentials(): Promise<Credentials | undefined>;
  save(credentials: Credentials): Promise<void>;
};

/**
 * The login of scripts/jira-login.ts run inside the host for the control panel: JiraAuth.login (browser, callback on 127.0.0.1),
 * then the site choice (automatic with one site). One login at a time; a login or choice not finished in timeoutMs fails.
 * reset() runs after each step that changes credentials, so the Jira client forgets its session and site.
 */
export class JiraLogin {
  readonly #auth: Auth;
  readonly #sites: () => Promise<Site[]>;
  readonly #open: (url: string) => void;
  readonly #reset: () => void;
  readonly #timeoutMs: number;
  readonly #log: (message: string) => void;
  #state: LoginState = { state: "idle" };
  #choice: { resolve: (id: string) => void; sites: Site[]; timer: ReturnType<typeof setTimeout> } | undefined;

  constructor(options: { auth: Auth; sites: () => Promise<Site[]>; openBrowser?: (url: string) => void; reset?: () => void; timeoutMs?: number; log?: (message: string) => void }) {
    this.#auth = options.auth;
    this.#sites = options.sites;
    this.#open = options.openBrowser ?? openInBrowser;
    this.#reset = options.reset ?? (() => undefined);
    this.#timeoutMs = options.timeoutMs ?? 300_000;
    this.#log = options.log ?? ((m) => console.error(m));
  }

  state(): LoginState {
    return this.#state;
  }

  /** Begins a login (force: a new client and a new site choice); throws LoginBusy while another is running. */
  start(force: boolean): void {
    if (this.#state.state === "waiting-for-browser" || this.#state.state === "choose-site") throw new LoginBusy("a Jira login is already running");
    this.#state = { state: "waiting-for-browser" };
    void this.#run(force);
  }

  /** Picks the site while the state is choose-site; throws on an unknown id or any other state. */
  choose(siteId: string): void {
    const choice = this.#choice;
    if (!choice || this.#state.state !== "choose-site") throw new LoginBusy("no site is waiting to be chosen");
    if (!choice.sites.some((s) => s.id === siteId)) throw new Error(`unknown site ${siteId}`);
    clearTimeout(choice.timer);
    this.#choice = undefined;
    choice.resolve(siteId);
  }

  async #run(force: boolean): Promise<void> {
    try {
      const creds = await this.#auth.login({
        force,
        timeoutMs: this.#timeoutMs,
        log: this.#log,
        openBrowser: (url) => {
          this.#state = { state: "waiting-for-browser", url };
          this.#open(url);
        },
      });
      this.#reset();
      const sites = await this.#sites();
      if (sites.length === 0) throw new Error("this login can reach no Atlassian site");
      const first = sites[0] as Site;
      const id = sites.length === 1 ? first.id : await this.#ask(sites);
      await this.#auth.save({ ...((await this.#auth.credentials()) ?? creds), cloud_id: id });
      this.#reset();
      this.#state = { state: "ok", site: sites.find((s) => s.id === id)?.url ?? id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`jira login failed: ${message}`);
      this.#state = { state: "failed", error: message };
    }
  }

  #ask(sites: Site[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#choice = undefined;
        reject(new Error("no site was chosen in time"));
      }, this.#timeoutMs);
      this.#choice = { resolve, sites, timer };
      this.#state = { state: "choose-site", sites };
    });
  }
}
