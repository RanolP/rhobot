/**
 * Sign in with ChatGPT, for an OpenAI API key without pasting one: the same OAuth flow as the official Codex CLI
 * (codex-rs/login/src/server.rs): PKCE authorize on auth.openai.com, a one-shot callback on 127.0.0.1:1455 (or 1457, the
 * ports its redirect allow-list holds), then a token exchange of the id_token for an "openai-api-key" on the account's
 * organization. Only the API key is kept (keychain); the ChatGPT tokens are dropped. The browser must run on this Mac.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

const ISSUER = "https://auth.openai.com";
/** The Codex CLI's public OAuth client (codex-rs/login/src/auth/manager.rs). */
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const PORTS = [1455, 1457];
const WAIT_MS = 15 * 60_000;

const b64url = (buf: Buffer) => buf.toString("base64url");

export function authorizeUrl(port: number, challenge: string, state: string): string {
  const u = new URL(`${ISSUER}/oauth/authorize`);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: `http://127.0.0.1:${port}/auth/callback`,
    scope: "openid profile email offline_access",
    code_challenge: challenge,
    code_challenge_method: "S256",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    state,
  }).toString();
  return u.toString();
}

async function postForm(body: Record<string, string>, doFetch: typeof fetch): Promise<Record<string, unknown>> {
  const res = await doFetch(`${ISSUER}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(30_000) });
  const raw = await res.text();
  if (!res.ok) throw new Error(`token endpoint ${res.status}: ${raw.slice(0, 300)}`);
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * The org-related claims of the id_token (https://api.openai.com/auth), without the token itself, emails or names:
 * which organization the API-key exchange will use and why it may lack one (onboarding, ownership, org list).
 */
export function orgClaimsSummary(idToken: string): string {
  try {
    const payload = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    const auth = (payload["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
    const orgs = Array.isArray(auth.organizations) ? (auth.organizations as Record<string, unknown>[]).map((o) => ({ id: o.id, role: o.role, is_default: o.is_default, title_len: typeof o.title === "string" ? o.title.length : undefined })) : auth.organizations;
    return JSON.stringify({ organization_id: auth.organization_id ?? null, project_id: auth.project_id ?? null, completed_platform_onboarding: auth.completed_platform_onboarding, is_org_owner: auth.is_org_owner, chatgpt_plan_type: auth.chatgpt_plan_type, organizations: orgs, keys: Object.keys(auth) });
  } catch (error) {
    return `unreadable (${error instanceof Error ? error.message : String(error)})`;
  }
}

function authClaims(jwt: string): Record<string, unknown> {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    return (payload["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Where the Codex CLI sends the browser after sign-in when the account's API organization is not set up
 * (codex-rs/login/src/success_page.rs compose_success_url + assets/success_legacy.html): platform's /org-setup, which links
 * the ChatGPT identity to an API organization. Until that is done the id_token carries no organization_id and the
 * API-key exchange fails with "missing organization_id"; after it, a new sign-in yields the key.
 */
export function orgSetupUrl(idToken: string, accessToken: string): string {
  const id = authClaims(idToken);
  const u = new URL("/org-setup", "https://platform.openai.com");
  u.searchParams.set("p", String(authClaims(accessToken).chatgpt_plan_type ?? ""));
  u.searchParams.set("t", idToken);
  u.searchParams.set("with_org", String(id.organization_id ?? ""));
  u.searchParams.set("project_id", String(id.project_id ?? ""));
  return u.toString();
}

/** Codex's needs_setup: an org owner who has not finished platform onboarding. */
function needsSetup(idToken: string): boolean {
  const c = authClaims(idToken);
  return c.completed_platform_onboarding !== true && c.is_org_owner === true;
}

let running: Server | undefined;

/**
 * Starts the sign-in and returns the URL to open on this Mac; the callback stores the key with save() in the background.
 * onDone reports the outcome (never the key).
 */
export async function startChatgptSignin(save: (apiKey: string) => Promise<void>, onDone: (outcome: string) => void, doFetch: typeof fetch = fetch): Promise<{ url: string; expiresInMin: number }> {
  running?.close();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));
  let port = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname !== "/auth/callback") return void res.writeHead(404).end();
    const finish = (status: number, text: string, outcome: string, location?: string) => {
      if (location) res.writeHead(302, { location, connection: "close" }).end();
      else res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text);
      server.close();
      if (running === server) running = undefined;
      onDone(outcome);
    };
    if (url.searchParams.get("state") !== state) return void res.writeHead(400).end("state mismatch");
    const code = url.searchParams.get("code");
    if (!code) return finish(400, "로그인이 취소됐어.", `failed: ${url.searchParams.get("error") ?? "no code"}`);
    void (async () => {
      let setup: string | undefined;
      let setupNeeded = false;
      try {
        const tokens = await postForm({ grant_type: "authorization_code", code, redirect_uri: `http://127.0.0.1:${port}/auth/callback`, client_id: CLIENT_ID, code_verifier: verifier }, doFetch);
        const idToken = tokens.id_token;
        if (typeof idToken !== "string") throw new Error("no id_token");
        onDone(`claims: ${orgClaimsSummary(idToken)}`);
        setup = orgSetupUrl(idToken, typeof tokens.access_token === "string" ? tokens.access_token : "");
        setupNeeded = needsSetup(idToken);
        const exchanged = await postForm({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", client_id: CLIENT_ID, requested_token: "openai-api-key", subject_token: idToken, subject_token_type: "urn:ietf:params:oauth:token-type:id_token" }, doFetch);
        const key = exchanged.access_token;
        if (typeof key !== "string" || !key) throw new Error("no API key in the exchange");
        await save(key);
        // Like Codex, an owner who has not finished platform onboarding still goes on to /org-setup.
        if (needsSetup(idToken)) return finish(302, "", "stored (sent to platform org setup)", setup);
        finish(200, "로그인 됐어. 이 창은 닫아도 돼.", "stored");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // No organization_id in the id_token: the ChatGPT identity is not linked to an API organization yet. Codex sends
        // the browser to platform's /org-setup for that step; once it is done, a new sign-in can exchange for the key.
        // Only Codex's needs_setup case goes there: an account whose token lists its organizations but no selected one
        // is not fixed by that page (it just offers to create an organization again).
        if (setup && setupNeeded && message.includes("missing organization_id")) {
          return finish(302, "", "failed: no API organization linked; browser sent to platform org setup (finish it, then sign in again)", setup);
        }
        if (message.includes("missing organization_id")) {
          return finish(500, "로그인은 됐지만 OpenAI가 이 로그인에 API 조직을 붙여 주지 않아 키를 못 받았어. platform.openai.com/api-keys 에서 키를 만들어 붙여 줘.", "failed: id_token has no selected organization_id (the account's organizations are listed but none is selected); create a key at platform.openai.com/api-keys instead");
        }
        finish(500, "로그인은 됐지만 API 키를 못 받았어.", `failed: ${message}`);
      }
    })();
  });
  for (const p of PORTS) {
    const ok = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(p, "127.0.0.1", () => resolve(true));
    });
    if (ok) { port = p; break; }
  }
  if (port === 0) throw new Error("ports 1455 and 1457 are busy (a codex login running?)");
  running = server;
  setTimeout(() => { if (running === server) { server.close(); running = undefined; onDone("failed: timed out"); } }, WAIT_MS).unref();
  return { url: authorizeUrl(port, challenge, state), expiresInMin: WAIT_MS / 60_000 };
}
