// Asks a server on this machine, for the checks: what fetch answers, by node's plain client. The first fetch of a process
// loads node's own (undici) and the parser it brings, 25 ms of CPU of a panel check's 260 (2026-12), in every one of them.
import { request } from "node:http";

/** An event stream as it comes; cancel ends it, and a read that waits then says done. */
export type Stream = { read: () => Promise<{ done?: boolean; value?: Uint8Array }>; cancel: () => Promise<void> };
/** Read to its end, but an event stream, which has none: stream() reads that. */
export type Answer = {
  status: number;
  headers: { get: (name: string) => string | null };
  text: () => Promise<string>;
  json: () => Promise<unknown>;
  bytes: () => Promise<Buffer>;
  stream: () => Stream;
};

export function ask(port: number, path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const asked = request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      const said = (whole: Buffer, stream: Answer["stream"]) => resolve({
        status: res.statusCode ?? 0,
        headers: { get: (name) => { const value = res.headers[name.toLowerCase()]; return value === undefined ? null : [value].flat().join(", "); } },
        text: async () => whole.toString(),
        json: async () => JSON.parse(whole.toString()) as unknown,
        bytes: async () => whole,
        stream,
      });
      if (res.headers["content-type"]?.startsWith("text/event-stream")) {
        return said(Buffer.alloc(0), () => {
          const parts = res[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
          let over = false;
          const read = async () => {
            try {
              return await parts.next();
            } catch (error) {
              if (over) return { done: true };
              throw error;
            }
          };
          return { read, cancel: async () => { over = true; res.destroy(); } };
        });
      }
      const parts: Buffer[] = [];
      res.on("data", (part: Buffer) => parts.push(part));
      res.on("end", () => said(Buffer.concat(parts), () => { throw new Error(`${path} answered no stream`); }));
      res.on("error", reject);
    });
    asked.on("error", reject);
    asked.end(body);
  });
}
