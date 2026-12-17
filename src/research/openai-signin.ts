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
    const finish = (status: number, text: string, outcome: string) => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text);
      server.close();
      if (running === server) running = undefined;
      onDone(outcome);
    };
    if (url.searchParams.get("state") !== state) return void res.writeHead(400).end("state mismatch");
    const code = url.searchParams.get("code");
    if (!code) return finish(400, "로그인이 취소됐어.", `failed: ${url.searchParams.get("error") ?? "no code"}`);
    void (async () => {
      try {
        const tokens = await postForm({ grant_type: "authorization_code", code, redirect_uri: `http://127.0.0.1:${port}/auth/callback`, client_id: CLIENT_ID, code_verifier: verifier }, doFetch);
        const idToken = tokens.id_token;
        if (typeof idToken !== "string") throw new Error("no id_token");
        onDone(`claims: ${orgClaimsSummary(idToken)}`);
        const exchanged = await postForm({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", client_id: CLIENT_ID, requested_token: "openai-api-key", subject_token: idToken, subject_token_type: "urn:ietf:params:oauth:token-type:id_token" }, doFetch);
        const key = exchanged.access_token;
        if (typeof key !== "string" || !key) throw new Error("no API key in the exchange");
        await save(key);
        finish(200, "로그인 됐어. 이 창은 닫아도 돼.", "stored");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The exchange needs an API (Platform) organization on the account; a ChatGPT-only account has none yet.
        if (message.includes("missing organization_id")) {
          return finish(500, "로그인은 됐지만 이 계정에 OpenAI API 조직이 없어. https://platform.openai.com 에 같은 계정으로 들어가 조직을 만든 뒤 다시 로그인해 줘.", "failed: no API organization on the account (create one at platform.openai.com, then sign in again)");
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
