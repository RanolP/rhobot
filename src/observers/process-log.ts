import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

const STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/;
/** How much of the file's end is read: enough for hundreds of lines with stack traces, small enough to stay fast. */
const WINDOW = 2 * 1024 * 1024;

/**
 * Prefixes every line written to stdout and stderr with an ISO time stamp, so tailLog's since works on the process log. A line
 * that already starts with a stamp keeps its own. Each stream remembers whether its last write ended a line. onLine gets every
 * finished line, without its stamp, after it is written.
 */
export function stampOutput(now: () => Date = () => new Date(), onLine?: (line: string) => void): void {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    let atLineStart = true;
    let unfinished = "";
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) return write(chunk, ...rest);
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      if (text === "") return write(chunk, ...rest);
      const stamp = `${now().toISOString()} `;
      const lines = text.split("\n");
      const out = lines
        .map((line, i) => {
          const starts = i === 0 ? atLineStart : true;
          const last = i === lines.length - 1;
          if (!starts || (last && line === "") || STAMP.test(line)) return line;
          return stamp + line;
        })
        .join("\n");
      atLineStart = text.endsWith("\n");
      const callback = rest.find((r) => typeof r === "function");
      const written = callback === undefined ? write(out, "utf8") : write(out, "utf8", callback);
      if (onLine !== undefined) {
        const whole = `${unfinished}${text}`.split("\n");
        unfinished = whole.pop() ?? "";
        for (const line of whole) onLine(line.replace(STAMP, "").replace(/^ (?=\S)/, ""));
      }
      return written;
    }) as typeof stream.write;
  }
}

export type LogQuery = { lines: number; query?: string; since?: string; until?: string };

function bound(raw: string | undefined, open: number): number {
  const t = raw === undefined ? open : Date.parse(raw);
  if (Number.isNaN(t)) throw new Error(`since/until must be ISO times: ${raw}`);
  return t;
}

/**
 * The last lines of a log file, optionally only those containing every word of query and stamped from since to until. A line
 * without its own ISO stamp (a stack frame, a continued message) takes the stamp of the stamped line before it.
 */
export function tailLog(file: string | string[], options: LogQuery): string {
  const files = (Array.isArray(file) ? file : [file]).filter((f) => existsSync(f));
  if (files.length === 0) return `(no log at ${String(file)})`;
  const words = (options.query ?? "").toLowerCase().split(/\s+/).filter((w) => w !== "");
  const from = bound(options.since, -Infinity);
  const to = bound(options.until, Infinity);
  const bounded = options.since !== undefined || options.until !== undefined;
  // Several files (the logs of earlier releases too, so a restart does not hide what happened just before it): merged by stamp.
  const kept: { stamp: number; line: string }[] = [];
  for (const f of files) {
    const size = statSync(f).size;
    const start = Math.max(0, size - WINDOW);
    const buffer = Buffer.alloc(size - start);
    const fd = openSync(f, "r");
    try {
      readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      closeSync(fd);
    }
    let all = buffer.toString("utf8").split("\n");
    if (start > 0) all = all.slice(1); // the first line is cut in the middle
    if (all.at(-1) === "") all.pop();
    let stamp: number | undefined;
    for (const line of all) {
      const m = STAMP.exec(line);
      if (m?.[1] !== undefined) stamp = Date.parse(m[1]);
      if (bounded && (stamp === undefined || stamp < from || stamp > to)) continue;
      if (words.length > 0 && !words.every((w) => line.toLowerCase().includes(w))) continue;
      kept.push({ stamp: stamp ?? 0, line });
    }
  }
  if (files.length > 1) kept.sort((a, b) => a.stamp - b.stamp);
  const out = kept.slice(-options.lines).map((k) => k.line);
  return out.length === 0 ? "(no matching lines)" : out.join("\n");
}

/** The running release's log and the other release logs written in the last day, or after an earlier since, oldest first (the running one last). */
export function recentLogs(current: string, dir: string, since?: string): string[] {
  const from = Math.min(Date.now() - 24 * 3_600_000, bound(since, Infinity));
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".log"));
  } catch {
    return [current];
  }
  const others = names
    .map((n) => join(dir, n))
    .filter((f) => f !== current)
    .map((f) => ({ f, at: statSync(f).mtimeMs }))
    .filter((x) => x.at > from)
    .sort((a, b) => a.at - b.at)
    .map((x) => x.f);
  return [...others, current];
}
