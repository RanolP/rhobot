import type { OkfMemory } from "../memory/okf.ts";

/** The system prompt with the memory blocks and the skill index (src/memory/okf.ts) appended; a failure to read either leaves it out. */
export function withBlocks(prompt: string, memory: Pick<OkfMemory, "renderBlocks"> & Partial<Pick<OkfMemory, "renderSkills">> | undefined): string {
  if (memory === undefined) return prompt;
  let out = prompt.trimEnd();
  try {
    out += `\n\n${memory.renderBlocks()}`;
  } catch {
    // leave the blocks out
  }
  try {
    if (memory.renderSkills !== undefined) out += `\n\n${memory.renderSkills()}`;
  } catch {
    // leave the skills out
  }
  return out === prompt.trimEnd() ? prompt : out;
}
