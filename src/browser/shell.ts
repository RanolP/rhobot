/**
 * A headless browser for one job: a page pictured (a chart, a karaoke sheet) or read (web_read). It is spoken to directly, in Chrome's own protocol
 * over a pipe: Playwright, which the tabs a person watches use (hub.ts), takes 0.2 s to load and as long again to open a page (2026-12).
 *
 * Playwright's headless shell is the same Chromium without its windows. It draws the same picture and has a page open after 0.2 s, where the installed
 * Chrome takes 0.6 to 1 s and up to several more to quit. Where it was never installed (`playwright-core install chromium-headless-shell`), Chrome does it.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

/** The installed Chrome or Chromium. */
export function chromePath(): string {
  const path = CHROME_PATHS.find((p) => existsSync(p));
  if (path === undefined) throw new Error("no Chrome/Chromium found; install Google Chrome");
  return path;
}

/** The newest headless shell Playwright has installed. */
function shellPath(): string | undefined {
  const store = join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");
  if (!existsSync(store)) return undefined;
  const builds = readdirSync(store).flatMap((d) => /^chromium_headless_shell-(\d+)$/.exec(d) ?? []).filter((_, i) => i % 2 === 1).map(Number).sort((a, b) => b - a);
  for (const build of builds) {
    const dir = join(store, `chromium_headless_shell-${build}`);
    const file = readdirSync(dir).filter((d) => d.startsWith("chrome-headless-shell")).map((d) => join(dir, d, "chrome-headless-shell")).find((p) => existsSync(p));
    if (file !== undefined) return file;
  }
  return undefined;
}

const FLAGS = [
  "--headless", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-default-apps",
  "--disable-extensions", "--disable-sync", "--disable-field-trial-config", "--disable-renderer-backgrounding", "--metrics-recording-only", "--password-store=basic", "--use-mock-keychain",
  "--force-color-profile=srgb", "--hide-scrollbars", "--mute-audio", "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider",
];

type Said = Record<string, any>;
export type ShellPage = {
  /** The page's main frame. */
  frame: string;
  send: (method: string, params?: object) => Promise<Said>;
  on: (event: string, heard: (params: Said) => void) => void;
  /** Runs a function of its own in the page, whose argument and answer are JSON. */
  evaluate: <T, A = undefined>(run: (arg: A) => T | Promise<T>, arg?: A) => Promise<T>;
  setContent: (html: string) => Promise<void>;
  close: () => Promise<void>;
};
export type Shell = { newPage: (view: { width: number; height: number; scale?: number }) => Promise<ShellPage>; close: () => Promise<void> };

/** proxy: every connection goes through it, those to this Mac too. Without one the pages reach nothing at all. */
export async function openShell({ proxy = "http://127.0.0.1:1" }: { proxy?: string } = {}): Promise<Shell> {
  const profile = await mkdtemp(join(tmpdir(), "rhobot-shell-"));
  // A group of its own, so that a page whose script never yields goes with it.
  const child = spawn(shellPath() ?? chromePath(), [...FLAGS, `--proxy-server=${proxy}`, "--proxy-bypass-list=<-loopback>", `--user-data-dir=${profile}`, "about:blank"], { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const [to, from] = [child.stdio[3] as Writable, child.stdio[4] as Readable];
  const waiting = new Map<number, { resolve: (said: Said) => void; reject: (e: Error) => void; method: string }>();
  const pages = new Map<string, Map<string, (params: Said) => void>>();
  let [last, gone, half] = [0, false, [] as Buffer[]];
  const over = new Promise<void>((resolve) => {
    const end = (why: string) => {
      gone = true;
      for (const w of waiting.values()) w.reject(new Error(`${w.method}: the browser ${why}`));
      waiting.clear();
      to.destroy();
      from.destroy();
      resolve();
    };
    child.on("error", (e) => end(`did not start: ${e.message}`));
    child.on("exit", () => end("is closed"));
  });
  to.on("error", () => {});
  from.on("error", () => {});
  const hear = (said: Said) => {
    if (said["id"] === undefined) return pages.get(said["sessionId"])?.get(said["method"])?.(said["params"] ?? {});
    const asked = waiting.get(said["id"]);
    waiting.delete(said["id"]);
    if (said["error"]) asked?.reject(new Error(`${asked.method}: ${said["error"].message}`));
    else asked?.resolve(said["result"]);
  };
  // Messages end with a NUL; a picture's comes in many parts.
  from.on("data", (part: Buffer) => {
    for (let at = part.indexOf(0); at !== -1; at = part.indexOf(0)) {
      const whole = Buffer.concat([...half, part.subarray(0, at)]).toString();
      [half, part] = [[], part.subarray(at + 1)];
      hear(JSON.parse(whole) as Said);
    }
    if (part.length > 0) half.push(part);
  });
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<Said>((resolve, reject) => {
      if (gone) return reject(new Error(`${method}: the browser is closed`));
      waiting.set(++last, { resolve, reject, method });
      to.write(`${JSON.stringify({ id: last, method, params, sessionId })}\0`);
    });

  const newPage: Shell["newPage"] = async ({ width, height, scale = 1 }) => {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const heard = new Map<string, (params: Said) => void>();
    pages.set(sessionId, heard);
    const say = (method: string, params?: object) => send(method, params, sessionId);
    // A dialog holds the page's script until it is answered.
    heard.set("Page.javascriptDialogOpening", () => void say("Page.handleJavaScriptDialog", { accept: false }).catch(() => {}));
    const [{ frameTree }] = (await Promise.all([say("Page.getFrameTree"), say("Page.enable"), say("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false })])) as [Said, ...Said[]];
    const frame = frameTree.frame.id as string;
    return {
      frame,
      send: say,
      on: (event, f) => void heard.set(event, f),
      evaluate: async (run, arg) => {
        const { result, exceptionDetails } = await say("Runtime.evaluate", { expression: `(${run.toString()})(${JSON.stringify(arg) ?? ""})`, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(`in the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
        return result.value;
      },
      setContent: async (html) => void (await say("Page.setDocumentContent", { frameId: frame, html })),
      close: async () => void (await send("Target.closeTarget", { targetId })),
    };
  };
  const close = async () => {
    try {
      if (!gone && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
    await over;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  };
  try {
    await send("Browser.setDownloadBehavior", { behavior: "deny" });
  } catch (e) {
    await close();
    throw e;
  }
  return { newPage, close };
}
