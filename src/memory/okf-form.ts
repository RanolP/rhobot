// What a concept and a skill may hold, apart from the store (okf.ts), so what only checks or describes them does not load it.

/**
 * How a concept's claim is known (provenance label, after Ask-Forget-Repair arXiv 2611.36401: showing where a memory came
 * from cuts acting on stale or wrong memory): observed (rhobot saw it in a tool result or file), told (the user said it),
 * inferred (rhobot's own guess or summary).
 */
export const MEMORY_BASES = ["observed", "told", "inferred"] as const;
export type MemoryBasis = (typeof MEMORY_BASES)[number];

/** A concept's lasting name, in its uuid field. */
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const SKILL_MAX = 8000;
/**
 * A skill that outgrew the limit holds more than one responsibility. Squeezing its wording to fit loses rules and
 * keeps the mix, so the error points at a split by responsibility (a new skill the old one names) instead.
 */
export const skillTooBig = (size: number, patch = false): string =>
  `skill body ${patch ? "would be" : "is"} ${size} chars, over ${SKILL_MAX}: a skill this big mixes responsibilities. Do not squeeze wording to fit; move one responsibility (e.g. a sub-procedure only one step uses) into its own skill with skill_write and leave a one-line pointer to it here`;
