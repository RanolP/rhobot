// What the memory tools (src/tools/memory) are given in a run: the stores, the gates on a write, and the sweep after one.
import * as form from "../memory/okf-form.ts";
import { supersede } from "../memory/supersede.ts";
import { untrustedInputs } from "../supervisor/tier.ts";
import * as times from "../todo/when.ts";
import { memoryCatalog as catalog } from "../tools/memory/index.ts";
import { sharedWriteGate } from "./shared-writes.ts";
import type { ToolRun } from "./tools.ts";

export function memoryCatalog({ tools, deps, threadId }: ToolRun): ReturnType<typeof catalog> {
  const { memory, transcript, review, ruleCritic, supersede: judge } = deps;
  const incoming = (): string[] => (threadId === undefined || transcript?.incomingTypes === undefined ? [] : [...transcript.incomingTypes(threadId)]);
  const tainted = () => untrustedInputs(incoming());
  return catalog({
    threadId, memory, transcript, logs: review?.logs, listThreads: () => tools.listThreads(), form, times, rank: () => import("../memory/rank-eval.ts"),
    gate: memory === undefined ? (offered) => offered : sharedWriteGate({ memory, critic: ruleCritic, incoming, tainted, ask: (question, options) => tools.requestDecision(question, options).id }),
    // The writer stays append-only; the memory deletes what the new note supersedes, in the background. Not from a thread
    // that read third-party text: a planted note must not be able to delete good ones.
    written: (path) => {
      if (memory === undefined || judge === undefined || tainted().length > 0) return;
      void supersede(memory, path, judge)
        .then((gone) => { for (const g of gone) console.log(`memory: deleted ${g.path}, superseded by ${path} (${g.why})`); })
        .catch((error) => console.error(`memory: supersede check of ${path} failed: ${error instanceof Error ? error.message : String(error)}`));
    },
  });
}
