import { randomUUID } from "node:crypto";
import type { Interface } from "./interface.ts";

export const WEB_CHAT = "WebChat";

/**
 * The panel's chat page. A conversation's address is a chat id the panel makes when it opens the thread; the page reads
 * the thread's journal, so deliver() has nothing to send. Only the typing and draft resources live here, in memory: the
 * page shows "writing..", or the progress draft's text in its place.
 */
export function createWebChat(): { iface: Interface; newAddress(): string; isComposing(address: unknown): boolean; draft(address: unknown): string | undefined } {
  const composing = new Set<unknown>();
  const drafts = new Map<unknown, string>();
  const iface: Interface = {
    name: WEB_CHAT,
    describe: "로컬 웹 패널의 대화 화면에 보일 메시지",
    addressOf(event) {
      const payload = event.payload;
      return typeof payload === "object" && payload !== null && "chatId" in payload ? payload.chatId : undefined;
    },
    deliver() {},
    resources: {
      typing: {
        policy: "shared",
        render(address, holdings) {
          if (holdings.length > 0) composing.add(address);
          else composing.delete(address);
        },
      },
      draft: {
        policy: "mux",
        leaseMs: 10 * 60_000,
        render(address, holdings) {
          const texts = holdings.map((h) => (typeof h.state === "object" && h.state !== null && "text" in h.state && typeof h.state.text === "string" ? h.state.text : "")).filter((t) => t !== "");
          if (texts.length === 0) drafts.delete(address);
          else drafts.set(address, texts.join("\n\n— — —\n\n"));
        },
      },
    },
  };
  return { iface, newAddress: () => randomUUID().slice(0, 8), isComposing: (address) => composing.has(address) || drafts.has(address), draft: (address) => drafts.get(address) };
}
