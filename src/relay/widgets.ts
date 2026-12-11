import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { RelayReply } from "./client.ts";

const ID = /^[A-Za-z0-9_-]{16,64}$/;
/** One widget page; the relay's socket carries it whole. */
export const MAX_WIDGET_HTML = 200 * 1024;
const TTL_MS = 30 * 24 * 3_600_000;

export type WidgetStoreOptions = {
  dir: string;
  /** The relay's https base URL, or undefined while it is not set up. */
  relayUrl: () => string | undefined;
  /** The Mini App user check (Telegram initData); undefined: the user is not allowed. */
  verify: (initData: string) => number | undefined;
  now?: () => number;
};

/**
 * Generative UI widgets (after Antigravity's /generative_ui): the agent writes one self-contained HTML page, kept here under an
 * unguessable id; the relay's /w page opens it as a Telegram Mini App and draws it in a sandboxed iframe (scripts only, no
 * network, no same origin). The page itself is handed out only to the allowed Telegram user, proven by the Mini App's initData.
 */
export class WidgetStore {
  readonly #options: WidgetStoreOptions;
  readonly #now: () => number;

  constructor(options: WidgetStoreOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  save(title: string, html: string): { id: string; url: string } {
    const base = this.#options.relayUrl();
    if (base === undefined) throw new Error("the relay is not set up: the user runs node scripts/relay-deploy.ts on the host");
    if (html.trim() === "") throw new Error("html is empty");
    if (Buffer.byteLength(html) > MAX_WIDGET_HTML) throw new Error(`html is over ${MAX_WIDGET_HTML / 1024} KB; make it smaller`);
    mkdirSync(this.#options.dir, { recursive: true });
    this.#sweep();
    const id = randomBytes(18).toString("base64url");
    const file = `${this.#options.dir}/${id}.json`;
    writeFileSync(`${file}.tmp`, JSON.stringify({ title: title.slice(0, 120), html }));
    renameSync(`${file}.tmp`, file);
    return { id, url: `${base}/w?id=${id}` };
  }

  /** The relay's /w/data: the page for the allowed user, as JSON text {title, html}. */
  open(initData: string, id: string): RelayReply {
    if (this.#options.verify(initData) === undefined) return { ok: false, message: "텔레그램 안에서 허용된 사용자만 열 수 있어." };
    if (!ID.test(id)) return { ok: false, message: "잘못된 위젯 링크야." };
    try {
      return { ok: true, message: readFileSync(`${this.#options.dir}/${id}.json`, "utf8") };
    } catch {
      return { ok: false, message: "없어졌거나 만료된 위젯이야." };
    }
  }

  #sweep(): void {
    try {
      for (const name of readdirSync(this.#options.dir)) {
        const path = `${this.#options.dir}/${name}`;
        if (this.#now() - statSync(path).mtimeMs > TTL_MS) unlinkSync(path);
      }
    } catch {
      // a sweep that fails leaves old widgets; saving still works
    }
  }
}
