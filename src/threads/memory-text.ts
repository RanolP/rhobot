import { outboundOffenders, outboundRefusal } from "../guard/outbound.ts";
import type { MemoryConcept } from "../memory/okf.ts";
import { gateMemoryWrites } from "./shared-writes.ts";

/** Throws on text memory_write would refuse (forged tags, credentials), for a tool whose arguments do not hold the text it writes. */
export function assertMemoryText(tool: string, path: string, concept: MemoryConcept, body: string): void {
  const offenders = outboundOffenders("memory_write", { path, concept, body });
  if (offenders.length > 0) throw new Error(`${path}: ${outboundRefusal(tool, offenders)}`);
  gateMemoryWrites([{ name: "memory_write", description: "", shape: {}, run: () => undefined }])[0]!.run({ path, concept, body });
}
