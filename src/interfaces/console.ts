import type { Interface } from "./interface.ts";

/** Prints the text of a message: its text field, otherwise the payload itself. */
function render(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (typeof payload === "object" && payload !== null && "text" in payload && typeof payload.text === "string") return payload.text;
  return JSON.stringify(payload, null, 2) ?? "";
}

/** "/answer <requestId> <text>": the terminal's way to answer a request_input, or pick an option (text or 1-based number) of a request_decision. */
export function parseAnswer(line: string): { id: string; text: string } | undefined {
  const match = /^\/answer\s+(\S+)\s+(.+)$/.exec(line.trim());
  return match ? { id: match[1] as string, text: match[2] as string } : undefined;
}

function renderRequest(payload: unknown): string {
  const request = typeof payload === "object" && payload !== null && "request" in payload && typeof payload.request === "object" && payload.request !== null ? (payload.request as { id?: unknown; kind?: unknown; options?: unknown }) : undefined;
  if (request === undefined || typeof request.id !== "string") return "";
  const options = Array.isArray(request.options) ? request.options.map((o, i) => `\n  ${i + 1}) ${String(o)}`).join("") : "";
  return `${options}\n  answer with: /answer ${request.id} <${request.kind === "decision" ? "option or number" : "text"}>`;
}

/** The terminal user's inbox: deliver() only prints, so nothing it shows re-enters the loop. It has no addresses and ignores composing. */
export function createConsole(write: (text: string) => void = (text) => process.stdout.write(text)): Interface {
  return {
    name: "Console",
    describe: "터미널 사용자에게 보여줄 메시지",
    deliver(event) {
      const prefix = event.threadId === undefined ? "" : `[${event.threadId}] `;
      write(`${prefix}${render(event.payload)}${renderRequest(event.payload)}\n`);
    },
  };
}
