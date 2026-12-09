// Drops known-harmless process warnings that flood the process log (and so log_tail).
// CLAUDE_SDK_CAN_USE_TOOL_SHADOWED: the SDK warns on every query of a thread that has both
// allowedTools and canUseTool; self threads route file tools through canUseTool on purpose.
export const SILENCED_WARNINGS = new Set(["CLAUDE_SDK_CAN_USE_TOOL_SHADOWED"]);

export function warningCode(warning: unknown, rest: unknown[]): string | undefined {
  if (warning instanceof Error) {
    const code = (warning as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  const [first, second] = rest;
  if (first && typeof first === "object") {
    const code = (first as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return typeof second === "string" ? second : undefined;
}

export function silenceWarnings(): void {
  const emit = process.emitWarning.bind(process) as (...args: unknown[]) => void;
  process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    const code = warningCode(warning, rest);
    if (code !== undefined && SILENCED_WARNINGS.has(code)) return;
    emit(warning, ...rest);
  }) as typeof process.emitWarning;
}
