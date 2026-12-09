/** What the control panel shows per event source; lastPollAt and lastError are ISO times and text, absent until there is one. */
export type SourceStatus = { source: string; target: string; lastPollAt?: string; lastError?: string };
