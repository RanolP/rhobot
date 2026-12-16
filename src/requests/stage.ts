/** The marker that opens a held request's stage section (the AI deploy review's progress): from it to the end is the stage. */
export const STAGE_MARK = "🤖 ";

/** The message text with its stage section (the last line starting with STAGE_MARK, to the end) replaced by stage; appended when there is none. */
export function withStage(text: string, stage: string): string {
  const lines = text.split("\n");
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]?.startsWith(STAGE_MARK)) {
      at = i;
      break;
    }
  }
  const kept = at === -1 ? lines : lines.slice(0, at);
  return [...kept, stage].join("\n");
}
