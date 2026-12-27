/**
 * The tools every turn sees in full: talking to the user, ending the turn, memory, agenda and the self-edit loop.
 * The rest (browser, Jira, code tasks, routing, Telegram extras, ...) stay deferred: their names are listed and
 * ToolSearch (SEARCH_TOOL) loads a schema when a turn needs it, so the prompt carries a fraction of the ~110 definitions.
 * Chosen by 14-day call counts (self_review_data tools); move a tool here when turns keep searching for it.
 */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  "start_message", "send_message", "react", "progress", "request_input", "request_decision",
  "exit", "handoff", "schedule",
  "memory_write", "memory_block_replace", "recall",
  "agenda_add", "agenda_assess", "agenda_close", "agenda_list",
  "web_read", "web_search", "skill_read", "self_check", "self_deploy", "git",
  // One definition stands for every connected MCP server's tools, so its text must be in sight for them to be found.
  "mcp",
]);
