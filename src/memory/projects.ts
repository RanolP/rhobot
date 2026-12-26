import type { OkfMemory } from "./okf.ts";

export const PROJECT_STATES = ["active", "paused", "done"] as const;
export type ProjectState = (typeof PROJECT_STATES)[number];
/** One of the user's projects. next: the first thing under its "다음" heading; threads: the ones its text links (/threads/<id>). */
export type Project = { path: string; uuid?: string; title: string; description?: string; state: ProjectState; edited?: string; next?: string; body: string; threads: string[] };

/** The first list item or line under the heading that opens with 다음, without its markup; a ticked item is behind us. */
function nextOf(body: string): string | undefined {
  const lines = body.split("\n");
  const at = lines.findIndex((l) => /^#{1,4}\s+다음/.test(l));
  if (at === -1) return undefined;
  for (const line of lines.slice(at + 1)) {
    if (/^#{1,4}\s/.test(line)) return undefined;
    const text = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
    if (text.trim() === "" || /^\[[xX]\]/.test(text)) continue;
    return text.replace(/^\[ \]\s+/, "").replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1").replace(/\*\*|`/g, "").trim();
  }
  return undefined;
}

/**
 * The user's projects. A thread ends with its job; a project goes on, so where it stands lives in one note of the shared
 * memory: under projects/, type project, tagged status/active, status/paused or status/done (other notes there are its
 * material). The note's links to threads are the only record of which belong to it. Active ones first, the latest edited first.
 */
export function projects(memory: OkfMemory): Project[] {
  const found = memory.list("projects/").flatMap((c): Project[] => {
    const state = c.type === "project" ? PROJECT_STATES.find((s) => c.tags?.includes(`status/${s}`)) : undefined;
    const note = state === undefined ? undefined : memory.concept(c.path);
    if (state === undefined || note === undefined) return [];
    const next = nextOf(note.body);
    return [{
      path: note.path, title: note.title ?? note.path, state, body: note.body,
      threads: [...new Set([...note.body.matchAll(/\/threads\/([A-Za-z0-9_-]+)/g)].map((m) => m[1] as string))],
      ...(note.uuid === undefined ? {} : { uuid: note.uuid }),
      ...(note.description === undefined ? {} : { description: note.description }),
      ...(note.edited === undefined ? {} : { edited: note.edited.slice(0, 10) }),
      ...(next === undefined ? {} : { next }),
    }];
  });
  return found.sort((a, b) => PROJECT_STATES.indexOf(a.state) - PROJECT_STATES.indexOf(b.state) || (b.edited ?? "").localeCompare(a.edited ?? "") || a.title.localeCompare(b.title, "ko"));
}

/** What a thread that is ending leaves to its project, told where it is ended; undefined when no project under way links it. */
export function projectDue(memory: OkfMemory, threadId: string): string | undefined {
  const of = projects(memory).filter((p) => p.state !== "done" && p.threads.includes(threadId));
  return of.length === 0 ? undefined : `project note ${of.map((p) => `${p.path} (${p.title})`).join(", ")} links this thread and outlives it: its result, decisions and what is left undone must be in that note (skill project-track)`;
}
