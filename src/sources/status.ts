/**
 * What the control panel shows per event source; lastPollAt and lastError are ISO times and text, absent until there is one.
 * title and group: a watched source's label (what it is, its category), when the agent gave one.
 */
export type SourceStatus = { source: string; target: string; lastPollAt?: string; lastError?: string; title?: string; group?: string };
