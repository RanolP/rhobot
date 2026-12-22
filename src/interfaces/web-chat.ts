import { randomUUID } from "node:crypto";
import type { Interface } from "./interface.ts";

export const WEB_CHAT = "WebChat";

/**
 * The panel's chat page. A conversation's address is a chat id the panel makes when it opens the thread; the page reads
 * the thread's journal, so deliver() has nothing to send. Only the typing and draft resources live here, in memory: the
 * page shows "writing..", or the progress draft's text in its place. Several threads may share one address (a thread
 * opened from the conversation inherits it), but each has its own page, so both are kept per holder and read by thread.
 */
export function createWebChat(): { iface: Interface; newAddress(): string; composing(address: unknown, threadId: string): boolean | string } {
  const typing = new Map<unknown, Set<string>>();
  const drafts = new Map<unknown, Map<string, string>>();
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
        // mux, not shared: shared draws only the first holder, and each thread's page needs its own.
        policy: "mux",
        render(address, holdings) {
          if (holdings.length > 0) typing.set(address, new Set(holdings.map((h) => h.holder)));
          else typing.delete(address);
        },
      },
      draft: {
        policy: "mux",
        leaseMs: 10 * 60_000,
        render(address, holdings) {
          const texts = new Map<string, string>();
          for (const { holder, state } of holdings) if (typeof state === "object" && state !== null && "text" in state && typeof state.text === "string" && state.text !== "") texts.set(holder, state.text);
          if (texts.size === 0) drafts.delete(address);
          else drafts.set(address, texts);
        },
      },
    },
  };
  return { iface, newAddress: () => randomUUID().slice(0, 8), composing: (address, threadId) => drafts.get(address)?.get(threadId) ?? typing.get(address)?.has(threadId) ?? false };
}
