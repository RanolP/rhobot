import { Entry } from "@napi-rs/keyring";

export const SERVICE = "rhobot";
export const SECRET_NAMES = { claudeToken: "claude-code-oauth-token", routerApiKey: "router-api-key", telegramBotToken: "telegram-bot-token", jiraCredentials: "jira-credentials", panelToken: "panel-token" } as const;

/** Where the user gets each secret, shown when it is asked for or found missing. */
const SECRET_HINTS: Record<string, string> = {
  [SECRET_NAMES.claudeToken]: "Run `claude setup-token` (official Claude Code command) and paste the token it prints.",
};
SECRET_HINTS[SECRET_NAMES.telegramBotToken] = "Talk to @BotFather on Telegram, send /newbot, and paste the token it gives.";
const hintFor = (name: string) => (SECRET_HINTS[name] ? ` ${SECRET_HINTS[name]}` : "");

/** Secrets never contain whitespace; a pasted token wrapped by the terminal carries line breaks and spaces. */
export const normalizeSecret = (raw: string) => raw.replace(/\s+/g, "");

export interface SecretStore {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
}

/** The platform secure store (macOS Keychain, Windows Credential Manager, Secret Service). */
export function keyringStore(): SecretStore {
  return {
    async get(name) {
      return new Entry(SERVICE, name).getPassword() ?? undefined;
    },
    async set(name, value) {
      new Entry(SERVICE, name).setPassword(value);
    },
  };
}

/**
 * A keyring secret read synchronously, cached for ttlMs (a value stored with secret_request shows up within that time).
 * For lookups on hot synchronous paths (the agent list); undefined when missing or unreadable.
 */
export function cachedKeyringGet(ttlMs = 60_000): (name: string) => string | undefined {
  const cache = new Map<string, { at: number; value: string | undefined }>();
  return (name) => {
    const hit = cache.get(name);
    if (hit !== undefined && Date.now() - hit.at < ttlMs) return hit.value;
    let value: string | undefined;
    try {
      value = new Entry(SERVICE, name).getPassword() ?? undefined;
    } catch {
      value = undefined;
    }
    cache.set(name, { at: Date.now(), value });
    return value;
  };
}

export type AskSecret = (name: string) => Promise<string>;

/** Runs task, retrying when it throws: waits 1s, 3s, 9s between tries, then rethrows the last error. */
export async function retryThrown<T>(task: () => Promise<T>, onRetry?: (attempt: number, error: unknown) => void, delaysMs: number[] = [1_000, 3_000, 9_000]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      const delay = delaysMs[attempt];
      if (delay === undefined) throw error;
      onRetry?.(attempt + 1, error);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** A secret already stored is returned; a missing one is asked once, stored, and then found. Values are never logged. */
export function secretsFrom(
  store: SecretStore,
  ask: AskSecret | undefined,
): {
  require(name: string): Promise<string>;
  /** Like require, but a stored value that check rejects is replaced by a new one asked on the TTY (up to 3 tries). */
  requireValid(name: string, check: (value: string) => Promise<boolean>): Promise<string>;
} {
  return {
    async requireValid(name, rawCheck) {
      // A check that throws (the network, not a rejection) is retried a few times: a blip at startup should not fail a deploy probe.
      const check = (value: string) => retryThrown(() => rawCheck(value), (attempt, error) => process.stderr.write(`${name} check failed (${error instanceof Error ? error.message : String(error)}); retry ${attempt}\n`));
      const stored = await store.get(name);
      if (stored && (await check(stored))) return stored;
      if (!ask) {
        throw new Error(
          stored
            ? `stored secret "${name}" was rejected and there is no terminal to ask on: run rhobot once in a terminal.${hintFor(name)}`
            : `secret "${name}" is missing and there is no terminal to ask on: run rhobot once in a terminal.${hintFor(name)}`,
        );
      }
      if (stored) process.stderr.write(`stored ${name} was rejected\n`);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const value = normalizeSecret(await ask(name));
        if (!value) throw new Error(`secret "${name}" was left empty`);
        if (await check(value)) {
          await store.set(name, value);
          return value;
        }
        process.stderr.write(`${name} was rejected\n`);
      }
      throw new Error(`secret "${name}" was rejected 3 times`);
    },
    async require(name) {
      const found = await store.get(name);
      if (found) return found;
      if (!ask) throw new Error(`secret "${name}" is missing and there is no terminal to ask on: run rhobot once in a terminal.${hintFor(name)}`);
      const value = normalizeSecret(await ask(name));
      if (!value) throw new Error(`secret "${name}" was left empty`);
      await store.set(name, value);
      return value;
    },
  };
}

/** Hidden-input prompt on the TTY; undefined when stdin or stderr is not a terminal. */
export function ttyAsk(): AskSecret | undefined {
  const { stdin, stderr } = process;
  if (!stdin.isTTY || !stderr.isTTY) return undefined;
  return (name) =>
    new Promise((resolve, reject) => {
      if (SECRET_HINTS[name]) stderr.write(`${SECRET_HINTS[name]}\n`);
      stderr.write(`Enter ${name} (input hidden): `);
      // Bracketed paste: newlines inside a paste are part of the token, not Enter.
      const PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";
      stderr.write("\x1b[?2004h");
      let value = "", esc = "", inPaste = false;
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding("utf8");
      const done = (fn: () => void) => {
        stderr.write("\x1b[?2004l");
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off("data", onData);
        stderr.write("\n");
        fn();
      };
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (esc || ch === "\x1b") {
            esc += ch;
            if (esc === PASTE_START) { inPaste = true; esc = ""; }
            else if (esc === PASTE_END) { inPaste = false; esc = ""; }
            else if (!PASTE_START.startsWith(esc) && !PASTE_END.startsWith(esc)) esc = ""; // other escape keys are ignored
            continue;
          }
          if (inPaste) { value += ch; continue; }
          if (ch === "\r" || ch === "\n") return done(() => resolve(value));
          if (ch === "\x03") return done(() => reject(new Error("cancelled")));
          if (ch === "\x7f" || ch === "\b") value = value.slice(0, -1);
          else value += ch;
        }
      };
      stdin.on("data", onData);
    });
}
