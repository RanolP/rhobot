import { z, type ZodRawShape } from "zod";

/**
 * The rhobot tools, defined once for every backend. A backend only exposes them: the Claude Agent SDK as in-process MCP tools
 * (claude-backend.ts), Codex as a local MCP route per run (codex-backend.ts). Name, description, input schema and behaviour live
 * in tools.ts and, for a family that needs little of the host, in a file of its own (worktree-tools.ts, note-tools.ts).
 */
export type NeutralTool = {
  name: string;
  description: string;
  /** The zod shape of the arguments; zod.toJSONSchema gives the JSON schema a protocol needs. */
  shape: ZodRawShape;
  /** Parses the arguments (throws on a bad shape) and runs the tool; the value is text, or JSON for anything else. */
  run(args: unknown): unknown;
};

export const def = <S extends ZodRawShape>(name: string, description: string, shape: S, run: (args: z.infer<z.ZodObject<S>>) => unknown): NeutralTool => {
  const schema = z.object(shape);
  return { name, description, shape, run: (args) => run(schema.parse(args)) };
};

export const STR = z.string();
