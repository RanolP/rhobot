import type { Touch } from "../core/index.ts";
import type { NeutralTool } from "./tool-def.ts";

/** Told what a thread reads, by name only. */
export type Touched = (threadId: string, kind: Touch["kind"], names: readonly string[]) => void;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const texts = (values: unknown[]): string[] => values.filter((value): value is string => typeof value === "string");

/** The notes and the other threads a finished call showed the thread. Read from its result, so what a filter took out of that does not count. */
function shown(tool: string, args: unknown, result: unknown, threadId: string): { note?: string[]; thread?: string[] } {
  const a = isRecord(args) ? args : {};
  if (tool === "skill_read" && typeof a["name"] === "string") return { note: [`skills/${a["name"]}.md`] };
  if (tool !== "recall") return {};
  const rows = Array.isArray(result) ? result.filter(isRecord) : [];
  if (a["source"] === "memory") return { note: typeof a["path"] === "string" ? (typeof result === "string" && !a["path"].endsWith("/") ? [a["path"]] : []) : texts(rows.map((row) => row["path"])) };
  if (a["source"] === undefined || a["source"] === "conversation") return { thread: texts(rows.map((row) => row["threadId"])).filter((id) => id !== threadId) };
  return {};
}

/** The same tools, each call written down: the tool as it is called, what it showed once it is back. noteAt: the path of a note named by its uuid. */
export function touching(tools: readonly NeutralTool[], threadId: string | undefined, touched: Touched | undefined, noteAt: (ref: string) => string = (ref) => ref): NeutralTool[] {
  if (threadId === undefined || touched === undefined) return [...tools];
  return tools.map((tool) => ({
    ...tool,
    run: async (args: unknown) => {
      touched(threadId, "tool", [tool.name]);
      const result = await tool.run(args);
      const { note = [], thread = [] } = shown(tool.name, args, result, threadId);
      if (note.length > 0) touched(threadId, "note", note.map(noteAt));
      if (thread.length > 0) touched(threadId, "thread", thread);
      return result;
    },
  }));
}
