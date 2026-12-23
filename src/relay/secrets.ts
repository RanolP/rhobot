import { createDecipheriv, createPrivateKey, generateKeyPairSync, privateDecrypt, constants, randomBytes, type KeyObject } from "node:crypto";
import type { SecretStore } from "../config/secrets.ts";
import type { RelayReply } from "./client.ts";

/** Secret names the agent may ask for: keychain account names, never the relay's own keys. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,99}$/;
/** The keychain entry of the pages still open, with their private keys. */
const OPEN_PAGES = "secret-pages";
const RESERVED = new Set(["relay-host-key", "relay-url", OPEN_PAGES]);
const MAX_VALUE = 32 * 1024;

/** Takes the value instead of the keychain (e.g. an OAuth redirect address finishing a login); a refusal goes back to the page. */
export type SecretConsumer = (value: string) => { ok: boolean; error?: string };
type Pending = { threadId: string; name: string; key: KeyObject; expiresAt: number; consume?: SecretConsumer };
/** A page as stored: its private key as PEM. */
type Saved = { threadId: string; name: string; key: string; expiresAt: number };

export type SecretIntakeOptions = {
  store: SecretStore;
  /** The relay's https base URL, or undefined while it is not set up. */
  relayUrl: () => string | undefined;
  /** Called after the value is in the keychain: the name only, never the value. */
  onStored: (threadId: string, name: string) => void;
  ttlMs?: number;
  now?: () => number;
};

/**
 * One-time secret pages: request() makes a fresh RSA key pair and a link to the relay's /secret page with the public key in the
 * fragment; the browser encrypts the value (AES-256-GCM, key wrapped with RSA-OAEP-256, the request id as associated data) and the
 * relay forwards the envelope. receive() decrypts with the private key held only on this host, stores the value and forgets the request.
 * The value goes from the envelope to the keychain and nowhere else: no event, log or tool result carries it.
 */
export class SecretIntake {
  readonly #options: SecretIntakeOptions;
  readonly #pending = new Map<string, Pending>();
  readonly #now: () => number;

  constructor(options: SecretIntakeOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async request(threadId: string, name: string, consume?: SecretConsumer): Promise<{ url: string; expiresAt: string }> {
    if (!NAME.test(name) || RESERVED.has(name)) throw new Error(`secret name "${name}" is not allowed: letters, digits and . _ : @ - (up to 100), not a relay key`);
    const base = this.#options.relayUrl();
    if (base === undefined) throw new Error("the relay is not set up: the user runs node scripts/relay-deploy.ts on the host");
    this.#sweep();
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const id = randomBytes(18).toString("base64url");
    const expiresAt = this.#now() + (this.#options.ttlMs ?? 15 * 60_000);
    // A login being finished (consume) ends with the process that started it; any other page must still work after a restart.
    if (consume) this.#pending.set(id, { threadId, name, key: privateKey, expiresAt, consume });
    else await this.#save({ ...(await this.#saved()), [id]: { threadId, name, key: privateKey.export({ type: "pkcs8", format: "pem" }) as string, expiresAt } });
    const replaces = consume === undefined && (await this.#options.store.get(name)) !== undefined;
    // The request (a public key, nothing secret) rides in the query, not the fragment: a Telegram Mini App
    // (web_app button) appends its own launch parameters to the fragment.
    const request = Buffer.from(JSON.stringify({ id, name, key: publicKey.export({ format: "jwk" }), exp: expiresAt, ...(replaces ? { replaces: true } : {}) })).toString("base64url");
    return { url: `${base}/secret?r=${request}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  async receive(envelope: unknown): Promise<RelayReply> {
    this.#sweep();
    const e = (typeof envelope === "object" && envelope !== null ? envelope : {}) as Record<string, unknown>;
    const { id, wrapped, iv, data } = e;
    if (typeof id !== "string" || typeof wrapped !== "string" || typeof iv !== "string" || typeof data !== "string") return { ok: false, message: "잘못된 요청이야." };
    const saved = await this.#saved();
    const kept = Object.hasOwn(saved, id) ? saved[id] : undefined;
    const pending: Pending | undefined = this.#pending.get(id) ?? (kept && { ...kept, key: createPrivateKey(kept.key) });
    if (!pending) return { ok: false, message: "만료됐거나 이미 쓴 링크야. 새로 요청해 줘." };
    let value: string;
    try {
      const aesKey = privateDecrypt({ key: pending.key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(wrapped, "base64url"));
      const sealed = Buffer.from(data, "base64url");
      if (sealed.length > MAX_VALUE + 16 || sealed.length < 16) return { ok: false, message: "값이 너무 크거나 비었어." };
      const decipher = createDecipheriv("aes-256-gcm", aesKey, Buffer.from(iv, "base64url"));
      decipher.setAAD(Buffer.from(id));
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      value = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString("utf8").trim();
    } catch {
      return { ok: false, message: "복호화에 실패했어. 링크를 새로 받아 줘." };
    }
    if (value === "") return { ok: false, message: "값이 비었어." };
    this.#pending.delete(id);
    if (kept) await this.#save(Object.fromEntries(Object.entries(saved).filter(([other]) => other !== id)));
    if (pending.consume) {
      const result = pending.consume(value);
      return result.ok ? { ok: true, message: "로그인 마무리 중이야. 창 닫아도 돼." } : { ok: false, message: `처리 못 했어: ${result.error ?? "알 수 없는 오류"}` };
    }
    await this.#options.store.set(pending.name, value);
    this.#options.onStored(pending.threadId, pending.name);
    return { ok: true, message: `${pending.name} 저장됐어.` };
  }

  /** The open pages, expired ones left out. Their private keys are secrets, so they live in the keychain. */
  async #saved(): Promise<Record<string, Saved>> {
    const raw = await this.#options.store.get(OPEN_PAGES);
    const all = raw === undefined ? {} : (JSON.parse(raw) as Record<string, Saved>);
    return Object.fromEntries(Object.entries(all).filter(([, p]) => p.expiresAt >= this.#now()));
  }

  #save(pages: Record<string, Saved>): Promise<void> {
    return this.#options.store.set(OPEN_PAGES, JSON.stringify(pages));
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, p] of this.#pending) if (p.expiresAt < now) this.#pending.delete(id);
  }
}
