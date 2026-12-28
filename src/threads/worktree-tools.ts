// The tools on the agent's own source worktree that need nothing else of the host: reading it (git, lsp), moving and deleting in
// it, and the benches over its commits.
import { z } from "zod";
import { def, STR, type NeutralTool } from "./tool-def.ts";

/** The worktree, and what makes it: it is made lazily, at the first tool that needs it. */
type Worktree = { worktree: string; ensure?(): Promise<unknown> };

/** Moves whole lines between two files of the self worktree byte for byte, so a long block is not written out twice (Write, then Edit) with a chance of a slip. */
export function selfMoveTool({ worktree, ensure }: Worktree): NeutralTool {
  return def(
    "self_move",
    "Move whole lines from one file of your own source worktree to another, byte for byte: use it to split a file or move a long block instead of writing the text out again. from, to: paths under src, scripts, config or docs (from also under a git-ignored scratch folder .tmp-*, to keep a draft that turned out well), absolute or relative to the worktree; to is created when missing, else the lines go at its end. start, end: 1-based line numbers, both included. first, last: how line start and line end begin (after indentation), checked before anything is written, so a stale line number moves nothing. Imports and exports are yours to fix after. Returns {moved, to_line}.",
    { from: STR, to: STR, start: z.number().int().min(1), end: z.number().int().min(1), first: STR.min(1), last: STR.min(1) },
    async ({ from, to, start, end, first, last }) => {
      await ensure?.();
      const { resolve, relative, sep, dirname, basename, join } = await import("node:path");
      const { lstat, readFile, realpath, writeFile } = await import("node:fs/promises");
      const refuse = (why: string): never => { throw new Error(`self_move: ${why}; nothing was moved`); };
      const root = await realpath(worktree);
      // The parent is resolved through symlinks and the file itself may not be one, so neither path leads out of the worktree.
      const locate = async (p: string, scratch = false): Promise<{ abs: string; exists: boolean; id?: string }> => {
        const given = resolve(worktree, p);
        const parent = await realpath(dirname(given)).catch(() => refuse(`no such directory: ${p}`));
        const abs = join(parent, basename(given));
        const [top, ...rest] = relative(root, abs).split(sep);
        const allowed = ["src", "scripts", "config", "docs"].includes(top ?? "") || (scratch && (top ?? "").startsWith(".tmp-"));
        if (!allowed || rest.length === 0) refuse(`not under src, scripts, config or docs: ${p}`);
        const s = await lstat(abs).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? undefined : refuse(error.message)));
        if (s !== undefined && !s.isFile()) refuse(`not a file: ${p}`);
        return { abs, exists: s !== undefined, ...(s ? { id: `${s.dev}:${s.ino}` } : {}) };
      };
      const [source, target] = [await locate(from, true), await locate(to)];
      if (!source.exists) refuse(`no such file: ${from}`);
      // By inode, not by path: src/a.ts and src/A.ts are one file on a case-insensitive disk.
      if (source.id === target.id) refuse("from and to are the same file");
      // Split after each newline, so the pieces joined are the file again whatever its last line ends with.
      const lines = (await readFile(source.abs, "utf8")).split(/(?<=\n)/);
      if (end < start || end > lines.length) refuse(`lines ${start}-${end} are not in ${from} (${lines.length} lines)`);
      for (const [n, head] of [[start, first], [end, last]] as const) {
        const line = lines[n - 1] ?? "";
        if (!line.trimStart().startsWith(head.trimStart())) refuse(`line ${n} begins with ${JSON.stringify(line.trimStart().slice(0, 80))}, not ${JSON.stringify(head.slice(0, 80))}`);
      }
      const before = target.exists ? await readFile(target.abs, "utf8") : "";
      const head = before === "" || before.endsWith("\n") ? before : `${before}\n`;
      const block = lines.splice(start - 1, end - start + 1).join("");
      // The target first: a failure between the two writes leaves the block twice, never lost.
      await writeFile(target.abs, head + (block.endsWith("\n") ? block : `${block}\n`));
      await writeFile(source.abs, lines.join(""));
      return { moved: end - start + 1, to_line: head.split("\n").length };
    },
  );
}

/** Deletes files in the self worktree (Write and Edit cannot): files only, inside the worktree, never under .git; self_deploy commits the deletion. */
export function selfRemoveTool({ worktree, ensure }: Worktree): NeutralTool {
  return def("self_rm", "Delete files from your own source worktree (Write and Edit cannot): paths are absolute or relative to the worktree, files only (no directories), none that git ignores, never under .git. The next self_deploy commits the deletion like any edit. Returns {removed}, and for files never committed saved: {path: blob}, whose text git show <blob> still gives.", { paths: z.array(STR).min(1).max(50) }, async ({ paths }) => {
    await ensure?.();
    const { resolve, relative, isAbsolute, sep, dirname, basename, join } = await import("node:path");
    const { lstat, rm, realpath } = await import("node:fs/promises");
    // Symlinks are resolved on the parent directory, so a linked directory (e.g. a shared node_modules) cannot lead outside.
    const root = await realpath(worktree);
    const inside = (rel: string) => rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    const targets: { abs: string; rel: string }[] = [];
    for (const p of paths) {
      const given = resolve(worktree, p);
      if (!inside(relative(worktree, given))) throw new Error(`self_rm: outside the worktree: ${p}; nothing was removed`);
      const parent = await realpath(dirname(given)).catch(() => undefined);
      if (parent === undefined) throw new Error(`self_rm: no such file: ${p}; nothing was removed`);
      const abs = join(parent, basename(given));
      const rel = relative(root, abs);
      if (!inside(rel)) throw new Error(`self_rm: resolves outside the worktree: ${p}; nothing was removed`);
      const lower = rel.toLowerCase(); // macOS file systems ignore case: .GIT is .git
      if (lower === ".git" || lower.startsWith(`.git${sep}`)) throw new Error(`self_rm: refusing .git: ${p}; nothing was removed`);
      const s = await lstat(abs).catch(() => undefined);
      if (s === undefined) throw new Error(`self_rm: no such file: ${rel}; nothing was removed`);
      if (!s.isFile() && !s.isSymbolicLink()) throw new Error(`self_rm: not a file: ${rel}; nothing was removed`);
      targets.push({ abs, rel });
    }
    // A deletion stays recoverable: a tracked file from history, a new one from the blob stored here first. Files git ignores
    // (secrets, dependencies) are out of reach.
    const { execFile } = await import("node:child_process");
    const git = (args: string[]) => new Promise<string>((ok, fail) => {
      execFile("git", ["-C", root, ...args], { maxBuffer: 1_000_000, timeout: 15_000 }, (err, stdout) => (err ? fail(new Error(`self_rm: git ${args[0]} failed: ${err.message}; nothing was removed`)) : ok(stdout)));
    });
    const listed = async (...flags: string[]) => new Set((await git(["--literal-pathspecs", "ls-files", "-z", ...flags, "--", ...targets.map((t) => t.rel)])).split("\0"));
    const tracked = await listed();
    const fresh = await listed("--others", "--exclude-standard");
    const saved: Record<string, string> = {};
    const untracked = targets.filter((t) => !tracked.has(t.rel.split(sep).join("/")));
    const refused = untracked.filter((t) => !fresh.has(t.rel.split(sep).join("/")));
    if (refused.length > 0) throw new Error(`self_rm: git ignores ${refused.map((t) => t.rel).join(", ")}; nothing was removed`);
    for (const t of untracked) if (!(await lstat(t.abs)).isFile()) throw new Error(`self_rm: a new symlink cannot be kept for recovery: ${t.rel}; nothing was removed`);
    for (const t of untracked) saved[t.rel] = (await git(["hash-object", "-w", "--no-filters", "--", t.abs])).trim();
    for (const t of targets) await rm(t.abs);
    return { removed: targets.map((t) => t.rel), ...(untracked.length > 0 ? { saved } : {}) };
  });
}

/** Code navigation in the worktree through a language server (src/threads/lsp.ts), one per worktree, shared across calls. */
export function lspTool({ worktree, ensure }: Worktree): NeutralTool {
  return def(
    "lsp",
    `Read-only code navigation in rhobot's source worktree (its path is under Additional working directories in # Environment) through TypeScript's language server: definition (where a name is defined), references (every use), hover (its type and doc), diagnostics (type errors of a file, without a full self_check), symbols (a file's outline). path: relative to the worktree; line: 1-based; give symbol (the name on that line) instead of character (1-based). Faster and more exact than Grep for "who calls this" or "what type is this". The first call starts the server (a few seconds).`,
    { action: z.enum(["definition", "references", "hover", "diagnostics", "symbols"]), path: STR, line: z.number().int().min(1).optional(), character: z.number().int().min(1).optional(), symbol: STR.optional() },
    async (input) => {
      await ensure?.(); // the worktree is made lazily at the first file tool; before that it is an empty directory
      const { lspQuery } = await import("./lsp.ts");
      return lspQuery(worktree, { action: input.action, path: input.path, ...(input.line === undefined ? {} : { line: input.line }), ...(input.character === undefined ? {} : { character: input.character }), ...(input.symbol === undefined ? {} : { symbol: input.symbol }) });
    },
  );
}

/** Measures the deploy reviewer: its prompt on past commits (optionally with a seeded defect) judged by Claude or an OpenAI model. */
export function reviewBenchTool({ worktree, ensure }: Worktree): NeutralTool {
  return def(
    "review_bench",
    `Experiment on the deploy reviewer: run its review prompt (no tools, one turn) on past commits of rhobot's worktree and return each verdict {safe, confidence, summary, findings} with cost and tokens. reviewer: claude:<model> (subscription, e.g. claude:opus) or openai:<model> (the promotional-credit key, secret openai-credit-api-key); reviewer "openai:models" lists the model ids that key can call instead; reviewer "openai:signin" starts Sign in with ChatGPT (Codex CLI's OAuth flow) and returns a URL the user opens in a browser on this Mac within 15 min (only when the user asked for it; finishing the sign-in is their consent): the API key it yields is stored apart as openai-chatgpt-signin-key, never over a pasted credit key, and is used only when no credit key is stored; it bills the API org the user picks at sign-in (outcome in the process log as [openai-signin]). items: [{sha, edits?: [{find, replace}] applied to the diff text to seed a defect (keep it inside a hunk's + lines), label?}], at most 12 per call. effort: reasoning effort of either vendor (default: the model's own). Nothing is committed or deployed. An openai: reviewer sends the commit messages and diffs of rhobot's own source to OpenAI: only past commits of this worktree (whose source the private-term gate keeps free of private data), and only once the user has stored the credit key or finished Sign in with ChatGPT for this experiment.`,
    { reviewer: STR, items: z.array(z.object({ sha: STR, edits: z.array(z.object({ find: STR, replace: z.string() })).optional(), label: STR.optional() })).max(12).optional(), effort: z.enum(["low", "medium", "high", "xhigh"]).optional(), concurrency: z.number().int().min(1).max(6).optional() },
    async (a) => {
      await ensure?.();
      const b = await import("../research/review-bench.ts");
      const secrets = (await import("../config/secrets.ts"));
      const store = secrets.keyringStore();
      const deps = { worktree, claudeToken: () => store.get(secrets.SECRET_NAMES.claudeToken), openaiKey: async () => (await store.get(b.OPENAI_CREDIT_SECRET)) ?? store.get(b.OPENAI_SIGNIN_SECRET) };
      if (a.reviewer === "openai:signin") {
        const s = await import("../research/openai-signin.ts");
        return s.startChatgptSignin((key) => store.set(b.OPENAI_SIGNIN_SECRET, key), (outcome) => console.log(`[openai-signin] ${outcome}`));
      }
      if (a.reviewer === "openai:models") return b.openaiModels(deps);
      return b.reviewBench(deps, { reviewer: a.reviewer, items: a.items ?? [], ...(a.effort === undefined ? {} : { effort: a.effort }), ...(a.concurrency === undefined ? {} : { concurrency: a.concurrency }) });
    },
  );
}

/** Shows what a prompt edit changes: the same conversation under the prompt file before and after it. */
export function promptBenchTool({ worktree, ensure }: Worktree): NeutralTool {
  return def(
    "prompt_bench",
    `Replay a conversation under two or more versions of a prompt file of rhobot's worktree and return what the model would do next under each (tool calls it would make, message it would send), to see whether a prompt edit changes behaviour before or after self_deploy. Nothing runs or is sent: no tools, one turn, on the Claude subscription. refs: commits to compare, the old one first (e.g. ["<sha>^", "<sha>"]; commit the edit first). cases: {label, conversation}: the lines leading up to the event, ending with it, copied from recall, plus whatever facts the turn had. Take the case that caused the edit and one or two neighbours it should not change. repeat: answers per version (default 3; one alone may be chance). file: default config/agent-thread.md. Only that file is the system prompt: memory blocks and skills are absent unless written into the conversation. You read and judge the answers.`,
    { refs: z.array(STR).min(2).max(3), cases: z.array(z.object({ label: STR, conversation: STR })).min(1).max(6), repeat: z.number().int().min(1).max(5).optional(), file: STR.optional(), model: STR.optional(), effort: z.enum(["low", "medium", "high", "xhigh"]).optional() },
    async (a) => {
      await ensure?.();
      const b = await import("../research/prompt-bench.ts");
      const secrets = await import("../config/secrets.ts");
      const token = (await secrets.keyringStore().get(secrets.SECRET_NAMES.claudeToken))?.trim();
      if (!token) throw new Error("Claude token is not stored");
      const versions = await b.promptVersions(worktree, a.file ?? "config/agent-thread.md", a.refs);
      return b.promptBench(b.claudeAsk(token, a.model ?? "opus", a.effort), versions, a.cases, a.repeat ?? 3);
    },
  );
}

const GIT_SUBCOMMANDS =["log", "show", "diff", "blame", "grep", "status", "ls-files", "rev-parse", "branch"] as const;
/** Flags that write files, run programs or change the repo; refused whatever the subcommand. */
const GIT_DENIED = /^(--output|--ext-diff|--textconv|--exec|--open-files-in-pager|-O|-c|--git-dir|--work-tree|--config|-D|-d|-m|-M|-f|--delete|--move|--force|--set-upstream|--edit)(=|$)/;

/** Read-only git on rhobot's own worktree: a fixed subcommand list, no shell, writing flags refused, output capped. */
export function gitTool({ worktree, ensure }: Worktree): NeutralTool {
  return def("git", `Read-only git on rhobot's source worktree. command: ${GIT_SUBCOMMANDS.join(" | ")}; args: extra arguments (e.g. log: ["-n","10","--oneline","--","src/x.ts"]; blame: ["-L","10,40","--","src/x.ts"]; grep: ["-n","pattern","--","src"]). Output is capped at 100KB.`, { command: z.enum(GIT_SUBCOMMANDS), args: z.array(z.string()).optional() }, async ({ command, args }) => {
    const rest = args ?? [];
    for (const a of rest) if (GIT_DENIED.test(a) || (command === "branch" && !/^(--list|-l|-a|-r|-v|-vv|--show-current|--contains|--merged|--no-merged)$/.test(a) && a.startsWith("-"))) throw new Error(`git: argument not allowed: ${a}`);
    if (command === "branch" && rest.some((a) => !a.startsWith("-") && !rest.includes("--list") && !rest.includes("--contains"))) throw new Error("git branch: only listing is allowed");
    await ensure?.();
    const { execFile } = await import("node:child_process");
    return await new Promise<string>((resolve, reject) => {
      execFile("git", ["--no-pager", "-C", worktree, command, ...rest], { maxBuffer: 100_000, timeout: 15_000 }, (err, stdout, stderr) => {
        // git grep exits 1 with nothing on stderr when nothing matches: an answer, not a failure
        if (err && !stdout && command === "grep" && (err as { code?: unknown }).code === 1 && !stderr) resolve("(no matches)");
        else if (err && !stdout) reject(new Error(`git ${command} failed: ${String(stderr || err.message).slice(0, 500)}`));
        else resolve(stdout.length >= 100_000 ? `${stdout}\n[truncated]` : stdout);
      });
    });
  });
}
