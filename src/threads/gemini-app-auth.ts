import type { SecretStore } from "../config/secrets.ts";
import { geminiAppUsage, type GeminiAppUsageRow } from "./gemini-app-usage.ts";

/** The keychain secret holding the Gemini app OAuth credential (JSON: { type: "oauth", refresh, access, expires, accountId? }). */
export const GEMINI_APP_OAUTH_SECRET = "gemini-app-oauth";

type Credential = { type: "oauth"; refresh: string; access?: string; expires?: number; accountId?: string };
type Authorize = () => Promise<{ url: string; callback: () => Promise<{ type: string; refresh?: string; access?: string; expires?: number; accountId?: string }> }>;
type Hooks = { auth: { loader: (getAuth: () => Promise<Credential | undefined>) => Promise<{ fetch?: typeof fetch }>; methods: { authorize: Authorize }[] } };
type PluginModule = { createGeminiAppOpenCodePlugin: (deps: { env?: Record<string, string | undefined>; acceptTerms?: boolean }) => (input: { client?: unknown }) => Promise<Hooks> };

/**
 * What rhobot knows of the Gemini app login: logged-out before any, waiting while a sign-in URL is out (url is it),
 * logged-in once a credential is in the keychain, failed when the last sign-in did not finish.
 */
export type GeminiAppLoginState = { state: "logged-out" | "waiting" | "logged-in" | "failed"; at?: string; account?: string; url?: string; error?: string };

export type GeminiAppAuth = {
  loginState(): GeminiAppLoginState;
  /** Starts a Google sign-in and returns the URL to open; acceptTerms also accepts the native Gemini terms of service on finishing. */
  login(options?: { acceptTerms?: boolean }): Promise<{ url: string }>;
  /** Finishes a sign-in from the redirect URL the browser landed on (when that browser is not on this Mac, the localhost page fails to load; its address is pasted here). */
  complete(redirectUrl: string): Promise<void>;
  /** The OpenAI chat-completions fetch over the Gemini app's native protocol, on the stored credential; undefined while logged out. */
  fetch(): Promise<typeof fetch | undefined>;
  /** The app's usage report (per limit pool: share used, window refresh); undefined while logged out or without a live access token. */
  usage(): Promise<GeminiAppUsageRow[] | undefined>;
};

// The package ships plain JS without types; the import is typed here instead of a declaration file.
// Its env stays empty: the package's built-in OAuth client is used, never one from rhobot's environment.
const plugin = async (): Promise<PluginModule> => (await import("opencode-gemini-app" as string)) as PluginModule;

/**
 * The Gemini app login (opencode-gemini-app, its OAuth loopback and native fetch shim): the credential lives in the keychain,
 * refreshed tokens are written back there.
 */
export function geminiAppAuth(store: SecretStore): GeminiAppAuth {
  let state: GeminiAppLoginState = { state: "logged-out" };
  let redirectUri: URL | undefined;
  let loaded: { refresh: string; fetch: typeof fetch } | undefined;

  const read = async (): Promise<Credential | undefined> => {
    const raw = await store.get(GEMINI_APP_OAUTH_SECRET);
    if (raw === undefined || raw === "") return undefined;
    try {
      const c = JSON.parse(raw) as Credential;
      return typeof c.refresh === "string" && c.refresh !== "" ? c : undefined;
    } catch {
      return undefined;
    }
  };
  const write = async (c: Credential) => store.set(GEMINI_APP_OAUTH_SECRET, JSON.stringify(c));
  // Refreshed tokens come back through the plugin's client.auth.set; the account name is kept from the login.
  const client = { auth: { set: async ({ body }: { body: Omit<Credential, "accountId"> }) => { const old = await read(); await write({ ...body, ...(old?.accountId ? { accountId: old.accountId } : {}) }); } } };

  void read().then((c) => { if (c !== undefined && state.state === "logged-out") state = { state: "logged-in", ...(c.accountId ? { account: c.accountId } : {}) }; }, () => {});

  return {
    loginState: () => ({ ...state }),
    async login(options = {}) {
      const hooks = await (await plugin()).createGeminiAppOpenCodePlugin({ env: {}, acceptTerms: options.acceptTerms === true })({ client });
      // The automatic method: a loopback listener on this Mac takes Google's redirect.
      const method = hooks.auth.methods[0];
      if (method === undefined) throw new Error("opencode-gemini-app offers no sign-in method");
      const { url, callback } = await method.authorize();
      const redirect = new URL(url).searchParams.get("redirect_uri");
      redirectUri = redirect === null ? undefined : new URL(redirect);
      state = { state: "waiting", at: new Date().toISOString(), url, ...(state.account ? { account: state.account } : {}) };
      void callback().then(async (r) => {
        if (r.type !== "success" || typeof r.refresh !== "string") {
          state = { state: "failed", at: new Date().toISOString(), error: "Google sign-in did not finish" };
          return;
        }
        await write({ type: "oauth", refresh: r.refresh, ...(r.access ? { access: r.access } : {}), ...(r.expires ? { expires: r.expires } : {}), ...(r.accountId ? { accountId: r.accountId } : {}) });
        loaded = undefined;
        state = { state: "logged-in", at: new Date().toISOString(), ...(r.accountId ? { account: r.accountId } : {}) };
      }, (error: unknown) => {
        state = { state: "failed", at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) };
      }).finally(() => { redirectUri = undefined; });
      return { url };
    },
    async complete(redirectUrl) {
      if (state.state !== "waiting" || redirectUri === undefined) throw new Error("no Gemini app sign-in is waiting; start one first");
      let pasted: URL;
      try { pasted = new URL(redirectUrl.trim()); } catch { throw new Error("paste the whole address the browser landed on (http://127.0.0.1:…/?code=…)"); }
      // Only the waiting loopback listener is ever fetched: the pasted address must be it.
      if (!["127.0.0.1", "localhost"].includes(pasted.hostname) || pasted.port !== redirectUri.port || !pasted.searchParams.has("code")) {
        throw new Error("that is not the redirect of the waiting sign-in (expect http://127.0.0.1:<port>/…?code=…)");
      }
      const target = new URL(`${pasted.pathname}${pasted.search}`, `http://127.0.0.1:${redirectUri.port}`);
      const res = await fetch(target, { redirect: "manual" });
      if (!res.ok) throw new Error(`the sign-in listener refused it (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
    },
    async fetch() {
      const c = await read();
      if (c === undefined) return undefined;
      if (loaded?.refresh === c.refresh) return loaded.fetch;
      const hooks = await (await plugin()).createGeminiAppOpenCodePlugin({ env: {} })({ client });
      const { fetch: f } = await hooks.auth.loader(read);
      if (f === undefined) return undefined;
      loaded = { refresh: c.refresh, fetch: f };
      return f;
    },
    // The access token the fetch shim last refreshed (written back through client.auth.set); a model call just before keeps it live.
    async usage() {
      const c = await read();
      if (c?.access === undefined || (c.expires !== undefined && c.expires <= Date.now() + 30_000)) return undefined;
      return geminiAppUsage(c.access);
    },
  };
}
