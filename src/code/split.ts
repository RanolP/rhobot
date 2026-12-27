// Code tasks that go along when their thread is split.

/** CodeTasks.adopt: moves code tasks from the splitting thread to the one it opened. */
export type AdoptCodeTasks = (ids: readonly string[], from: string, to: string) => { id: string; title: string; state: string }[];

/** Moves the code tasks a thread.split payload names (codeTasks, from) to the new thread and returns the line telling its first turn which ones it now owns. */
export function splitCodeTasksLine(adopt: AdoptCodeTasks, threadId: string, payload: unknown): string | undefined {
  const { codeTasks, from } = (payload ?? {}) as { codeTasks?: unknown; from?: unknown };
  if (!Array.isArray(codeTasks) || codeTasks.length === 0 || typeof from !== "string") return undefined;
  const ids = codeTasks.filter((id): id is string => typeof id === "string");
  const moved = adopt(ids, from, threadId);
  const missing = ids.filter((id) => !moved.some((t) => t.id === id));
  return `[코딩 작업을 이 스레드로 옮겨 뒀다. 새로 시작하지 말고, 도는 작업은 code.done을 기다리고 끝난 작업은 code_status로 보고 이어 간다:\n${[...moved.map((t) => `- ${t.id} (${t.state}): ${t.title}`), ...missing.map((id) => `- ${id}: 옮기지 못함`)].join("\n")}]`;
}
