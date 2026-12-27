/** The calls of a transcript's messages (see sessionToolCalls). */
export function toolCallsOf(messages: readonly { type: string; message: unknown }[], whole = false): Map<string, ToolCallRecord[]> {
  const byEvent = new Map<string, ToolCallRecord[]>();
  const byUseId = new Map<string, ToolCallRecord>();
  let current: ToolCallRecord[] | undefined;
  if (whole) byEvent.set("", (current = []));
  for (const m of messages) {
    const blocks = contentBlocks(m.message) as { type?: unknown; text?: unknown; name?: unknown; input?: unknown; id?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown }[];
    if (m.type === "user") {
      // The SDK may put context (a system-reminder) in its own text block ahead of the prompt, so look through every text block.
      // A dispatch (delegate_task) fork's own turn starts with "[background task <id>: title]"; its calls key under that id.
      const marker = /\[(?:event ([^\]]+)\]|background task ([^\]:\s]+):)/;
      const id = blocks
        .map((b) => (b.type === "text" && typeof b.text === "string" ? marker.exec(b.text)?.slice(1).find((x) => x !== undefined) : undefined))
        .findLast((x) => x !== undefined); // the prompt comes after any context block, so a marker quoted in that context loses
      // An event comes back when its turn was suspended or cut: its calls go on in the same list.
      if (id !== undefined && !whole) byEvent.set(id, (current = byEvent.get(id) ?? []));
      for (const b of blocks) {
        const call = b.type === "tool_result" && typeof b.tool_use_id === "string" ? byUseId.get(b.tool_use_id) : undefined;
        if (call !== undefined) call.result = resultOf(b.content, b.is_error === true);
      }
    } else if (m.type === "assistant" && current) {
      for (const b of blocks) {
        if (b.type !== "tool_use" || typeof b.name !== "string") continue;
        const call: ToolCallRecord = { name: b.name, input: b.input };
        current.push(call);
        if (typeof b.id === "string") byUseId.set(b.id, call);
      }
    }
  }
  return byEvent;
}

/** A tool call as the panel shows it: what was called with what, and what came back (the text cut short, the first image). */
export interface ToolCallRecord { name: string; input: unknown; result?: { text?: string; image?: string; error?: true } }

function resultOf(content: unknown, error: boolean): NonNullable<ToolCallRecord["result"]> {
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as { type?: unknown; text?: unknown; source?: { data?: unknown; media_type?: unknown } }[]) : [];
  const text = parts.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n").trim();
  const img = parts.find((p) => p.type === "image" && typeof p.source?.data === "string");
  const image = img === undefined ? undefined : `data:${typeof img.source?.media_type === "string" ? img.source.media_type : "image/png"};base64,${img.source!.data as string}`;
  return { ...(text === "" ? {} : { text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text }), ...(image === undefined ? {} : { image }), ...(error ? { error: true as const } : {}) };
}

export function contentBlocks(message: unknown): { type?: unknown; text?: unknown }[] {
  const content = typeof message === "object" && message !== null && "content" in message ? message.content : undefined;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((b): b is object => typeof b === "object" && b !== null) : [];
}
/**
 * Reads the calls of a thread's sessions merged by event (a later session wins an event both hold), reading again only the
 * sessions whose stamp moved. A long-lived thread has more sessions than toolCallCache holds, so going through that cache
 * alone parsed every one of them again at each step of a running turn (seconds each time). A session without a stamp is
 * always read again. Keeps the 16 threads read last.
 * since (ms): leaves out the sessions last written before it, which hold no turn from then on: after a restart, showing the
 * end of a long thread took seconds for the sessions of weeks ago.
 */
export function mergedSessionCalls(): (threadId: string, sessions: readonly { id: string; stamp: string | undefined; read: () => Promise<Map<string, ToolCallRecord[]> | undefined> }[], since?: number) => Promise<Map<string, ToolCallRecord[]>> {
  type Kept = { key: string | undefined; merged: Map<string, ToolCallRecord[]>; parts: Map<string, { stamp: string; calls: Map<string, ToolCallRecord[]> }> };
  const kept = new Map<string, Kept>();
  // One read per thread at a time: the stream and the page ask together, and the second finds what the first just parsed.
  const reading = new Map<string, Promise<unknown>>();
  return async (threadId, all, since) => {
    const sessions = since === undefined ? all : all.filter((s) => !(Number(/^stat:([\d.]+):/.exec(s.stamp ?? "")?.[1]) < since));
    const run = (reading.get(threadId) ?? Promise.resolve()).then(() => read(threadId, sessions));
    reading.set(threadId, run);
    try {
      return await run;
    } finally {
      if (reading.get(threadId) === run) reading.delete(threadId);
    }
  };
  async function read(threadId: string, sessions: readonly { id: string; stamp: string | undefined; read: () => Promise<Map<string, ToolCallRecord[]> | undefined> }[]) {
    const old = kept.get(threadId);
    const key = sessions.every((s) => s.stamp !== undefined) ? sessions.map((s) => `${s.id}=${s.stamp}`).join("|") : undefined;
    if (key !== undefined && old?.key === key) return old.merged;
    const merged = new Map<string, ToolCallRecord[]>();
    // Those left out this time stay for a read that goes further back.
    const parts: Kept["parts"] = new Map(old?.parts);
    for (const s of sessions) {
      const had = old?.parts.get(s.id);
      const calls = had !== undefined && had.stamp === s.stamp ? had.calls : await s.read().catch(() => undefined);
      if (calls === undefined) continue;
      if (s.stamp !== undefined) parts.set(s.id, { stamp: s.stamp, calls });
      for (const [eventId, list] of calls) if (list.length > 0 || !merged.has(eventId)) merged.set(eventId, list);
    }
    kept.delete(threadId);
    kept.set(threadId, { key, merged, parts });
    if (kept.size > 16) kept.delete(kept.keys().next().value as string);
    return merged;
  }
}
/**
 * Whether the latest turn whose prompt carries marker ran to its end: nothing but the closing assistant text is last in it.
 * Text the agent writes between tool calls is not an end: taken for one, a turn cut mid-work was silently never resumed.
 */
export function turnFinished(messages: readonly { type: string; message: unknown }[], marker: string): boolean {
  // The latest: each redelivery adds a prompt with the same marker. A tool result that quotes the marker is not a prompt.
  const start = messages.findLastIndex((m) => m.type === "user" && contentBlocks(m.message).some((b) => b.type === "text" && typeof b.text === "string" && b.text.includes(marker)));
  if (start < 0) return false;
  let finished = false;
  for (const m of messages.slice(start + 1)) {
    const blocks = contentBlocks(m.message);
    if (m.type === "user") {
      if (blocks.some((b) => b.type === "text")) break; // the next prompt
      finished = false; // tool results: the model still has to answer them
    } else if (m.type === "assistant") {
      // One reply may be stored as several entries (text, then its tool call), so stop_reason tells a text before a call apart.
      const calls = (m.message as { stop_reason?: unknown } | undefined)?.stop_reason === "tool_use" || blocks.some((b) => b.type === "tool_use");
      if (calls) finished = false;
      else if (blocks.some((b) => b.type === "text" && typeof b.text === "string" && b.text !== "")) finished = true;
    }
  }
  return finished;
}
/** The tool calls a message starts (tool_use) or answers (tool_result), by tool use id. */
export function toolUseIds(message: unknown, type: "tool_use" | "tool_result"): string[] {
  const blocks = contentBlocks(message) as { type?: unknown; id?: unknown; tool_use_id?: unknown }[];
  return blocks.filter((b) => b.type === type).map((b) => (type === "tool_use" ? b.id : b.tool_use_id)).filter((id): id is string => typeof id === "string");
}
