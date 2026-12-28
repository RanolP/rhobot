// A panel with nothing behind it, for the checks of one page, route or stream: a check names only the deps it looks at.
// The whole round with an orchestrator behind the panel is checks/panel-http.ts.
import { type PanelDeps, startPanel } from "../src/panel/panel.ts";
import { ask } from "./check-http.ts";
import { logs } from "./check-light.ts";

const nothing: PanelDeps = {
  inbox: () => [],
  threads: () => [],
  schedules: () => [],
  requests: () => [],
  answer: () => false,
  close: () => false,
  journal: () => [],
  mcp: () => [],
  mcpLogin: { state: () => ({ state: "idle" }), start: () => undefined },
  sources: () => [],
  jira: async () => ({ state: "not-logged-in" }),
  jiraLogin: { state: () => ({ state: "idle" }), start: () => {}, choose: () => {} },
  conversation: () => undefined,
  uiAction: () => false,
  endedThreads: () => [],
  closeThread: () => undefined,
  toolCalls: async () => new Map(),
  composing: () => false,
  busy: () => new Set(),
  chatSend: () => "",
};

type Options = Omit<Parameters<typeof startPanel>[0], "port" | "token" | "deps" | "log">;

/** webBuild: as if a web process served the pages, else each stream bundles the browser app (panel-app.ts, panel-bundle.ts). */
export const openPanel = (deps: Partial<PanelDeps> = {}, options: Options = {}) => startPanel({ port: 0, token: "tok", webBuild: () => "web", deps: { ...nothing, ...deps }, log: (m) => logs.push(m), ...options });

const signedIn = { Cookie: "rhobot_panel=tok" };

export const get = (panel: { port: number }, path: string, cookie = true, headers: Record<string, string> = {}) => ask(panel.port, path, { headers: { ...(cookie ? signedIn : {}), ...headers } });

export const post = (panel: { port: number }, path: string, body: unknown, cookie = true) =>
  ask(panel.port, path, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? signedIn : {}) }, body: JSON.stringify(body) });
