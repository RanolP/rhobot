/**
 * What an edit can do to a card's description. Apart from html-edit.ts, whose parsers and selectors every process that only
 * names the tool would load too.
 */
export type Op = "replace" | "before" | "after" | "append" | "delete" | "text";
export const OPS: readonly Op[] = ["replace", "before", "after", "append", "delete", "text"];
