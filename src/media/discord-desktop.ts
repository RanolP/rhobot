/**
 * A fixed, deterministic read of channels in the Discord desktop app through CuaDriver: the same steps the agent used to
 * take one tool call at a time (check the lock, move the window to a virtual display, Quick Switcher to each channel, read
 * the visible messages, put everything back), run in code so a polling turn costs one call and only new messages come back.
 */
import { cuaCall } from "./desktop.ts";

export type ChannelSpec = { query: string; match?: string; after?: string };
export type ChannelRead = { query: string; title?: string; messages: { key: string; text: string }[]; last?: string; more?: boolean; rest?: boolean; markSent?: boolean; error?: string };
export type ScanResult = { locked: true; reason: string } | { locked: false; channels: ChannelRead[]; restored: boolean; notes: string[] };

type Call = (tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

const BODY_MAX = 600;
const MAX_PAGES = 40;
const MAX_PAGES_UP = 60;
const realSleep = (ms: number): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));

const defaultCall: Call = async (tool, args) => {
  const res = await cuaCall(tool, args);
  return { text: res.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n"), isError: res.isError };
};

/** Pure: messages in a get_window_state markdown tree, oldest first. A message is the innermost AXGroup "author , body , time" right above its AXHeading "author time". */
/** Pure: Discord shows recent times as "오늘 …"/"어제 …"; turn them into "YYYY. M. D. …" so a key still matches on a later day. */
export function absoluteKey(key: string, now: Date): string {
  const date = (back: number): string => {
    const d = new Date(now.getTime() - back * 86_400_000);
    return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
  };
  const rel = key.replace(/(^|\s)(오늘|어제)(?=\s)/, (_m, pre: string, word: string) => `${pre}${date(word === "어제" ? 1 : 0)}`);
  if (rel !== key) return rel;
  // today's messages show only the time ("오전 12:57")
  return /\d{4}\. \d{1,2}\. \d{1,2}\./.test(key) ? key : key.replace(/(^|\s)(오전|오후) (\d{1,2}:\d{2})$/, (_m, pre: string, ap: string, t: string) => `${pre}${date(0)} ${ap} ${t}`);
}

/** guess: the message above was not known, so the date is only assumed to be today. */
type Message = { key: string; text: string; guess?: true };

/** Pure: once the message above a guessed one is read, the guessed one and the run below it take its author and date. */
export function settleDates(all: Message[]): Message[] {
  const out: Message[] = [];
  const time = /(?:오전|오후) \d{1,2}:\d{2}$/;
  for (const m of all) {
    const above = out[out.length - 1];
    const at = time.exec(m.key)?.[0];
    out.push(m.guess && above && !above.guess && at ? { key: above.key.replace(time, at), text: m.text } : m);
  }
  return out;
}

/** before: the message read just above this page, for a page that opens in the middle of one author's run. */
export function parseMessages(tree: string, now: Date = new Date(), before?: Message): Message[] {
  const out: Message[] = [];
  const re = /- AXGroup "((?:(?!\n\s*- AX)[\s\S])*?)"(?: \[[^\n]*\])?(?=\n|$)/g;
  const found = [...tree.matchAll(re)];
  // A reply shows the quoted message before its own heading, so look for the "author time" heading anywhere up to the next group.
  const groups = found.map((m, i) => ({
    body: (m[1] ?? "").trim(),
    heading: /- AXHeading "([^"\n]*(?:오전|오후) \d{1,2}:\d{2})"/.exec(tree.slice(m.index + m[0].length, found[i + 1]?.index))?.[1]?.trim(),
  }));
  for (let i = 0; i < groups.length; i++) {
    let g = groups[i]!;
    // Discord nests each message in two groups with the same label; the inner one carries the heading.
    const next = groups[i + 1];
    const nested = g.heading === undefined && next?.body === g.body;
    if (nested) {
      g = next;
      i++;
    }
    const { body } = g;
    if (!body.includes(" , ")) continue;
    let key = g.heading === undefined ? "" : absoluteKey(g.heading, now);
    let guess = false;
    if (g.heading === undefined && nested) {
      // A follow-up by the same author has no heading, only a time: author and date come from the message above.
      const time = /(?:오전|오후) \d{1,2}:\d{2}$/;
      const at = time.exec(body)?.[0];
      const above = out[out.length - 1] ?? before;
      guess = above === undefined || above.guess === true;
      if (at) key = above && time.test(above.key) ? above.key.replace(time, at) : absoluteKey(`${body.split(" , ")[0]} ${at}`, now);
    }
    if (key === "") continue;
    if (out.some((o) => o.key === key && o.text === body)) continue;
    out.push({ key, text: body.length > BODY_MAX ? `${body.slice(0, BODY_MAX)}…` : body, ...(guess ? { guess } : {}) });
  }
  return out;
}

/** Pure: Quick Switcher options [row, text] in a tree. */
export function parseOptions(tree: string): { row: string; text: string }[] {
  return [...tree.matchAll(/\[(\d+)\] AXStaticText = "([^"\n]*)" \[id=qs-option-\d+/g)].map((m) => ({ row: m[1] ?? "", text: m[2] ?? "" }));
}

const snapshotId = (tree: string): string | undefined => /snapshot_id=(\S+)/.exec(tree)?.[1];
const windowTitle = (tree: string): string | undefined => /AXWindow "([^"\n]*)"/.exec(tree)?.[1];

/** Pure: Quick Switcher query and match that lead back to a window title ("#chan | Server - Discord", "@Name - Discord"). */
export function backTo(title: string): ChannelSpec | undefined {
  const t = title.replace(/ - Discord$/, "");
  const channel = /^#?(.+?) \| (.+)$/.exec(t);
  if (channel) return { query: channel[1] ?? "", match: channel[2] ?? "" };
  if (t.startsWith("@")) return { query: t.slice(1), match: t.slice(1) };
  return undefined;
}

/** Pure: messages after the `after` key; more when that key is not on screen (older ones may have scrolled out). */
export function sinceKey(messages: { key: string; text: string }[], after: string | undefined): { messages: { key: string; text: string }[]; more: boolean } {
  if (after === undefined) return { messages, more: false };
  const i = messages.map((m) => m.key).lastIndexOf(after);
  return i < 0 ? { messages, more: messages.length > 0 } : { messages: messages.slice(i + 1), more: false };
}

/** Pure: append the next page's messages; pages overlap, and the label (author, body, time) tells the ones already read. */
export function mergePage(all: Message[], page: Message[]): Message[] {
  const seen = new Set(all.map((m) => m.text));
  return [...all, ...page.filter((m) => !seen.has(m.text))];
}

/** sleep: the waits for Discord's window to redraw; a check with a fake driver has nothing to wait for. */
export async function discordScan(channels: ChannelSpec[], call: Call = defaultCall, sleep: (ms: number) => Promise<unknown> = realSleep, markRead = false): Promise<ScanResult> {
  const notes: string[] = [];
  const list = await call("list_windows", { app: "Discord" });
  const win = /\(pid (\d+)\) "([^"\n]*)" \[window_id: (\d+)\]/.exec(list.text);
  if (!win) throw new Error(`Discord window not found: ${list.text.slice(0, 300)}`);
  const pid = Number(win[1]);
  const window_id = Number(win[3]);
  const original = win[2] ?? "";
  const bounds = /"bounds":\{"height":(-?\d+),"width":(-?\d+),"x":(-?\d+),"y":(-?\d+)\}/.exec(list.text);
  const w = { pid, window_id };

  const probe = await call("get_window_state", { ...w, query: "AXHeading", max_elements: 5, include_screenshot: false });
  // Only a real lock stops the scan: a window on another Space or off-screen reads empty (or errors) here, and moving it to the virtual display below is what makes it readable.
  if (/screen_locked/.test(probe.text)) return { locked: true, reason: probe.text.slice(0, 300) };

  const display = await call("agent_display", { action: "create", width: 1400, height: 900, session: "rhobot-discord" });
  const d = /"display_id":(\d+),"height":\d+,"width":\d+,"x":(-?\d+),"y":(-?\d+)/.exec(display.text);
  if (display.isError || !d) throw new Error(`agent_display create failed: ${display.text.slice(0, 300)}`);
  const displayId = Number(d[1]);
  let restored = false;
  const reads: ChannelRead[] = [];

  const go = async (spec: ChannelSpec): Promise<{ title?: string; error?: string }> => {
    const typed = await call("run_steps", { ...w, steps: [{ tool: "press_key", args: { key: "k", modifiers: ["cmd"] } }, { tool: "type_text", args: { text: spec.query } }] });
    // A refused step (CuaDriver changes its tools between versions) is told as it is, not as a channel that was not found.
    if (typed.isError) return { error: `could not open the Quick Switcher: ${typed.text.slice(0, 300)}` };
    await sleep(600);
    const qs = await call("get_window_state", { ...w, query: "qs-option", max_elements: 20, include_screenshot: false });
    const options = parseOptions(qs.text);
    const pick = options.find((o) => o.text.includes(spec.query) && (spec.match === undefined || o.text.includes(spec.match)));
    const snap = snapshotId(qs.text);
    if (!pick || !snap) {
      await call("press_key", { ...w, key: "escape" });
      return { error: `no Quick Switcher option for "${spec.query}"${spec.match ? ` in ${spec.match}` : ""} (saw: ${options.map((o) => o.text).join(" | ").slice(0, 200)})` };
    }
    await call("click", { ...w, element_token: `${snap}:${pick.row}` });
    for (let i = 0; i < 3; i++) {
      await sleep(800);
      const head = await call("get_window_state", { ...w, query: "AXHeading", max_elements: 3, include_screenshot: false });
      const title = windowTitle(head.text);
      if (title && title.includes(spec.query) && (spec.match === undefined || title.includes(spec.match))) return { title };
    }
    return { error: `window did not switch to "${spec.query}"` };
  };

  try {
    const moved = await call("set_window_frame", { ...w, x: Number(d[2]), y: Number(d[3]), width: 1400, height: 900 });
    if (/no matching AXWindow/.test(moved.text)) return { locked: true, reason: moved.text.slice(0, 300) };
    await sleep(1000);
    const readChannel = async (spec: ChannelSpec, again: boolean): Promise<ChannelRead> => {
      try {
        const at = await go(spec);
        if (at.error) return { query: spec.query, messages: [], error: at.error };
        // No query: CuaDriver filters the tree line by line, which cuts every multi-line message after its first line.
        let all: Message[] = [];
        for (let i = 0; i < 3 && all.length === 0; i++) {
          if (i > 0) await sleep(800);
          const tree = await call("get_window_state", { ...w, max_elements: 2000, include_screenshot: false });
          all = parseMessages(tree.text);
        }
        // Nothing readable is a failed read, not "no new messages".
        if (all.length === 0) return { query: spec.query, ...(at.title ? { title: at.title } : {}), messages: [], error: "no messages could be read on screen" };
        // Discord opens a channel at its first unread message, not at the newest: page down until nothing new shows.
        let still = 0;
        for (let page = 0; page < MAX_PAGES && still < 2; page++) {
          await call("scroll", { ...w, direction: "down", by: "page", amount: 1 });
          await sleep(still > 0 ? 1200 : 500);
          const tree = await call("get_window_state", { ...w, max_elements: 2000, include_screenshot: false });
          const merged = mergePage(all, parseMessages(tree.text, new Date(), all[all.length - 1]));
          still = merged.length === all.length ? still + 1 : 0;
          all = merged;
        }
        // A channel already read opens at its newest message: page up until the last run's key shows, so nothing between is lost.
        // Pages already read come first on the way up, so the top is told by an unchanged page, not by nothing new.
        let same = 0;
        let before = "";
        for (let page = 0; page < MAX_PAGES_UP && same < 2 && sinceKey(all, spec.after).more; page++) {
          await call("scroll", { ...w, direction: "up", by: "page", amount: 2 });
          await sleep(same > 0 ? 1200 : 800);
          const tree = await call("get_window_state", { ...w, max_elements: 2000, include_screenshot: false });
          const older = parseMessages(tree.text);
          const seen = new Set(all.map((m) => m.text));
          all = settleDates([...older.filter((m) => !seen.has(m.text)), ...all]);
          const now = older.map((m) => m.text).join("\n");
          same = now === before ? same + 1 : 0;
          before = now;
        }
        const { messages, more } = sinceKey(all, spec.after);
        // Nothing new on the first look may be Discord's old copy of the channel (it shows that until it has caught up after a
        // long lock), so such a channel is looked at again after the others and not marked read before that.
        const stale = !again && spec.after !== undefined && messages.length === 0;
        // Escape is Discord's "mark channel as read". Only a channel read with no gap gets it: marking hides what was missed.
        const escape = markRead && !stale && !more && still >= 2 ? await call("press_key", { ...w, key: "escape" }) : undefined;
        if (escape?.isError) notes.push(`"${spec.query}" not marked read: ${escape.text.slice(0, 200)}`);
        return { query: spec.query, ...(at.title ? { title: at.title } : {}), messages: messages.map(({ key, text }) => ({ key, text })), last:all[all.length - 1]!.key, ...(more ? { more } : {}), ...(still < 2 ? { rest: true } : {}), ...(escape && !escape.isError ? { markSent: true } : {}) };
      } catch (error) {
        return { query: spec.query, messages: [], error: error instanceof Error ? error.message : String(error) };
      }
    };
    for (const spec of channels) reads.push(await readChannel(spec, false));
    for (const [i, spec] of channels.entries()) {
      const first = reads[i]!;
      if (spec.after !== undefined && first.error === undefined && first.messages.length === 0) reads[i] = await readChannel(spec, true);
    }
    const back = backTo(original);
    if (back) {
      const r = await go(back);
      if (r.error) notes.push(`could not return to "${original}": ${r.error}`);
    } else notes.push(`no way back to "${original}"`);
  } finally {
    if (bounds) {
      const frame = await call("set_window_frame", { ...w, x: Number(bounds[3]), y: Number(bounds[4]), width: Number(bounds[2]), height: Number(bounds[1]) }).catch((e: unknown) => ({ text: String(e), isError: true }));
      restored = !frame.isError;
      if (!restored) notes.push(`window frame not restored: ${frame.text.slice(0, 200)}`);
    } else notes.push("original bounds unknown; window left on the virtual display's spot");
    const removed = await call("agent_display", { action: "remove", display_id: displayId }).catch((e: unknown) => ({ text: String(e), isError: true }));
    if (removed.isError) notes.push(`virtual display ${displayId} not removed: ${removed.text.slice(0, 200)}`);
  }
  return { locked: false, channels: reads, restored, notes };
}
