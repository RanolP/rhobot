/** A tool value shown to the model as an image (base64 data), not as JSON text. */
export class ToolImage {
  readonly data: string;
  readonly mimeType: string;
  constructor(data: string, mimeType: string) {
    this.data = data;
    this.mimeType = mimeType;
  }
}

/** A tool result of several parts (text and images), as another MCP server returned it. */
export class ToolParts {
  readonly parts: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  constructor(parts: ToolParts["parts"]) {
    this.parts = parts;
  }
}

/** A tool result: a string is text, a ToolImage is an image, any other value is JSON; a failure is the message (isError), so the agent can correct its call. */
export async function toolResult(body: () => unknown): Promise<{ isError?: true; content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] }> {
  try {
    const value = await body();
    if (value instanceof ToolImage) return { content: [{ type: "image", data: value.data, mimeType: value.mimeType }] };
    if (value instanceof ToolParts) return { content: value.parts.length ? value.parts : [{ type: "text", text: "(empty result)" }] };
    return { content: [{ type: "text" as const, text: typeof value === "string" ? value : (JSON.stringify(value) ?? "") }] };
  } catch (error) {
    return { isError: true as const, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
  }
}
/**
 * Size of a tool result as the agent will read it, so the ledger shows which tools fill the context: text in chars, images
 * by count (their base64 is not read as text). Empty when it cannot be measured.
 */
export const resultSize = (value: unknown): { chars?: number; images?: number } => {
  if (typeof value === "string") return { chars: value.length };
  if (value instanceof ToolImage) return { images: 1 };
  if (value instanceof ToolParts) {
    const texts = value.parts.flatMap((p) => (p.type === "text" ? [p.text.length] : []));
    const images = value.parts.length - texts.length;
    return { ...(texts.length === 0 ? {} : { chars: texts.reduce((a, b) => a + b, 0) }), ...(images === 0 ? {} : { images }) };
  }
  try {
    const chars = JSON.stringify(value)?.length;
    return chars === undefined ? {} : { chars };
  } catch {
    return {};
  }
};
