// Checks: tool calls as the windows of the work pane show them, credentials covered. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { WINDOWS, WORK_APPS } from "../../src/panel/window-list.ts";
import { learnNames, sayCall, shellUse, usedIn } from "../../src/panel/windows.ts";
import { aboutCall, callLine, editDiff, maskSecrets, pickSource, workEntries as entriesOf } from "../../src/panel/work.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
        const src = (id: string, threadId: string, running: boolean) => ({ id, kind: "task" as const, threadId, title: id, running });
        const [a, b, c] = [src("a", "t1", true), src("b", "t2", true), src("c", "t3", false)];
        assert.deepEqual([pickSource([a, b, c], undefined, undefined), pickSource([a, b, c], "b", undefined), pickSource([a, b, c], "a", "t2"), pickSource([c], undefined, undefined), pickSource([], undefined, undefined)], ["a", "b", "b", "c", undefined]);
        // Beside a chat the pane is that chat's desk: work running elsewhere does not take it over, nor does the last chat's desk stay.
        assert.deepEqual([pickSource([a, c], "c", "t3"), pickSource([a, c], "a", "t3"), pickSource([a, c], "a", "t9")], ["c", "t3", "t9"]);
        {
          // The note keeps the user's words when an event starts the next turn.
          const { askedFor } = await import("../../src/panel/work.ts");
          const event = { id: "e1:turn", kind: "turn" as const, at: "2026-01-01T00:01:00.000Z", text: "배포됨" };
          assert.equal(askedFor({ entries: [event], heard: { id: "m1", at: "2026-01-01T00:00:00.000Z", text: "고쳐 줘" } })?.text, "고쳐 줘");
          assert.equal(askedFor({ entries: [event] })?.text, "배포됨");
        }
        type WorkLog = import("../../src/panel/work.ts").WorkLog;
        const fake = "Zq8".repeat(12);
        for (const leak of [`ghp_${fake}`, `/?token=${fake}`, `Authorization: Bearer ${fake}`, `{\\"password\\":\\"${fake}\\"}`, `https://me:${fake}@host/x`, `curl -u me:${fake} x`, `tool --api-key ${fake}`, `rhobot_panel=${fake}`, `A_SECRET=${fake}`, `-----BEGIN ${"RSA PRIVATE"} KEY-----\n${fake}\n`, fake, "DB_PASSWORD=hunterhunter"]) {
          const shown = maskSecrets(leak);
          assert.ok(!shown.includes("Zq8Zq8") && !shown.includes("hunter") && shown.includes("••••"), shown);
        }
        for (const plain of ["const token = readToken(x)", "token: string", "b2c6419c381e7fe78e67142214acedcee4d2010d", "589b885f-1b1f-4a52-9d4c-0c0f4be0f0aa", "pnpm test 2>&1 | tail -5", "TOKEN=$OTHER run"]) assert.equal(maskSecrets(plain), plain);
        assert.equal(editDiff("a\nb\nc\nd\ne\nf","a\nb\nc\nX\ne\nf"), "  b\n  c\n- d\n+ X\n  e\n  f");
        assert.equal(editDiff("a\na", "a\na\na"), "  a\n  a\n+ a");
        assert.deepEqual([editDiff("same", "same"), editDiff("", "new")], [undefined, "+ new"]);
        const appOf = (tool: string, input?: { [key: string]: unknown }) => usedIn(tool, input).app;
        assert.deepEqual(["Edit", "browser_read", "web_read", "recall", "memory_write", "code_run"].map((t) => appOf(t)), ["editor", "browser", "web", "memory", "memory", "terminal"]);
        // A code search belongs to the editor, whichever tool runs it.
        assert.deepEqual([appOf("Grep"), appOf("Glob"), appOf("lsp"), appOf("git", { command: "grep", args: ["-n", "x", "--", "src"] }), appOf("git", { command: "log" })], ["editor", "editor", "editor", "editor", "repo"]);
        // The toolbox and the terminal are no place for what has a window of its own, whichever way it is called.
        const mcp = (line: string, input?: unknown) => ["mcp__rhobot-core__mcp", { line, input }] as const;
        for (const [app, ...calls] of [
          ["ship", ["self_check"], ["mcp__rhobot-core__self_deploy", {}]],
          ["plan", ["agenda_add"], ["schedule"], ["watch_add"], mcp("fastmail create_event", { title: "x" }), mcp("las calendar_list_events")],
          ["mail", mcp("fastmail search_email --query x | head 3"), ["mcp__fastmail__read_email", {}], ["mail_unsubscribe"]],
          ["work", ["jira_show"], mcp("jira show --key A-1"), ["mcp__rhobot-hub__las__check_in", {}], ["slack_read"], ["scrum"]],
          ["jobs", ["delegate_task"], ["code_task"], ["split_thread"]],
          ["desktop", ["cua"], ["ego_browser"]],
          ["repo", ["github_read"], mcp("github tree --repo a/b")],
          ["web", mcp("executor parallel", { operation: "web_search" }), mcp("executor call", { calls: { path: "tools.parallel.web_search", input: {} } }), ["paper_read"], ["x_bookmarks"]],
          ["tools", ["ToolSearch"], mcp("ls"), mcp("jira search --help"), mcp("search mail"), mcp("somewhere new_tool"), mcp("executor call", { calls: [{ path: "tools.other.list", input: {} }] }), ["correction_log"]],
        ] as [string, ...[string, { [key: string]: unknown }?][]][]) for (const [name, input] of calls) assert.equal(appOf(name, input), app, `${name} ${JSON.stringify(input)}`);
        // What was said or shown to the user is in the chat, in no window beside it.
        for (const t of ["progress", "request_decision", "send_file", "exit"]) assert.equal(appOf(t), undefined, t);
        // A shell line is used where its commands agree it is; a script stays in the terminal.
        for (const [app, ...lines] of [
          ["editor", "cat a.ts | head -20; echo ---; ls src", "cd x && sed -n 1,9p a.ts", "git grep -n 'a && b' -- src | cut -c1-9", "rg x 2>/dev/null"],
          ["repo", "git status --short; echo \"exit=$?\"", "git -C sub log -3 | cat", "git add a && git commit -m \"it's; done\"", "cat a.ts; git diff"],
          ["ship", "export PATH=x:$PATH; pnpm test 2>&1 | tail -5", "A=1 npx tsc --noEmit", "pnpm run test:unit > out.log", "cargo clippy"],
          ["terminal", "python3 - <<'EOF'\ngit log\nEOF", "cat > a.ts <<'EOF'\nx\nEOF", "sed -i s/a/b/ a.ts", "git pull && ./go.sh", "for f in *; do cat $f; done", "pnpm install", "echo 'open", ""],
        ] as const) for (const l of lines) assert.equal(shellUse(l).app, app, l);
        assert.deepEqual([shellUse("git -C sub log -3").verb, shellUse("pnpm run test:unit").verb], ["git log", "pnpm test:unit"]);
        // Every window can be told from the others, and no tool is in two.
        for (const key of ["name", "icon", "color"] as const) assert.equal(new Set(WORK_APPS.map((a) => WINDOWS[a][key])).size, WORK_APPS.length, key);
        const placed = WORK_APPS.flatMap((a) => Object.keys(WINDOWS[a].tools));
        assert.equal(new Set(placed).size, placed.length);
        {
          // What a call is about is said by the name its id was last seen under, also where the answer was cut short.
          const names = new Map<string, string>();
          learnNames(names, {}, '{"results":[{"subject":"First \\"one\\"","from":[{"name":"n"}],"id":"m1","labels":[{"id":"box","name":"Inbox"}]},{"id":"m2","subject":"Second","preview":"cut he');
          learnNames(names, { what: "Look again" }, '{"id":"a1"}');
          assert.deepEqual([...names], [["m1", 'First "one"'], ["m2", "Second"], ["a1", "Look again"]]);
          assert.deepEqual(sayCall(["보관", ["ids"]], { ids: ["m1", "m2", "m9"] }, names), { verb: "보관", target: 'First "one", Second · 외 1개' });
          assert.deepEqual(sayCall(["읽기", ["id"]], { id: "m9" }, names), { verb: "읽기" });
          const say = { tool: (n: string) => n, describe: () => ({ title: "t" }), view: () => ({}), hidden: new Set<string>() };
          const shown = entriesOf([{ key: "k", calls: [
            { name: "agenda_add", input: { what: "Look again", due: "2d" }, result: { text: '{"id":"a1"}' } },
            { name: "agenda_assess", input: { id: "a1", verdict: "wait", note: "not yet" }, result: { text: "{}" } },
            { name: "progress", input: { text: "x" } },
            { name: "self_check", input: {}, result: { text: '{"ok":false,"stage":"typecheck","reason":"r"}' } },
          ] }], false, say, 0);
          assert.deepEqual(shown.entries.map((e) => e.kind === "call" && [e.app, e.verb, e.target, e.note]), [["plan", "할 일 남김", "Look again", "2d"], ["plan", "아직 아님", "Look again", "not yet"]]);
          // A Drive file is said by its name, never by its id.
          const files = entriesOf([{ key: "k", calls: [
            { name: "mcp__rhobot-core__mcp", input: { line: "drive search_files --query x" }, result: { text: '{"files":[{"id":"f1","title":"Score"}]}' } },
            { name: "mcp__rhobot-core__mcp", input: { line: "drive update_file", input: { fileId: "f1", parentId: "p1" } }, result: { text: "{}" } },
            { name: "mcp__rhobot-core__mcp", input: { line: "drive read_file_content --fileId f9" }, result: { text: "{}" } },
          ] }], false, say, 0);
          assert.deepEqual(files.entries.map((e) => e.kind === "call" && [e.app, e.verb, e.target]), [["gdrive", "찾기", "x"], ["gdrive", "옮기기", "Score"], ["gdrive", "읽기", undefined]]);
          // A command is not said again after the verb it opens with.
          const typed = entriesOf([{ key: "k", calls: [["log", ["--no-walk"]], ["status", []], ["log-x", []]].map(([command, args]) => ({ name: "git", input: { command, args } })) }], false, { ...say, describe: (_, i) => ({ title: `git ${(i as { command: string }).command.slice(0, 6).replace("log-x", "log")}` }) }, 9);
          assert.deepEqual(typed.entries.map((e) => e.kind === "call" && [e.verb, aboutCall(e)]), [["git log", "--no-walk"], ["git status", undefined], ["git log", "git log-x"]]);
          // Nor in the one line a small window shows, where a toolbox run is its command alone.
          const ran = entriesOf([{ key: "k", calls: [{ name: "self_review_data", input: { section: "deploys" } }] }], false, { ...say, describe: () => ({ title: "self review data" }) }, 9);
          assert.deepEqual([...typed.entries.slice(0, 2), ...ran.entries].map((e) => e.kind === "call" && callLine(e)), ["git log --no-walk", "git status", "self self_review_data --section deploys"]);
          // A check that came back with a fault is seen to have failed.
          const check = entriesOf([{ key: "k", calls: [{ name: "self_check", input: {}, result: { text: '{"ok":false,"stage":"typecheck","reason":"r"}' } }] }], false, say, 9).entries[0];
          assert.ok(check?.kind === "call" && check.failed && check.target === "typecheck", JSON.stringify(check));
        }
        // The memory window: which document a call opens, and those documents as a tree.
        {
          const { docOf, docRows, workEntries } = await import("../../src/panel/work.ts");
          assert.deepEqual(docOf("recall", { source: "memory", path: "wiki/ai/index.md" }), { doc: "wiki/ai" });
          assert.deepEqual(docOf("recall", { source: "memory", path: "news/2026-12-01/" }), { doc: "news/2026-12-01" });
          assert.deepEqual([docOf("recall", { source: "memory", query: "a b" }), docOf("recall", { query: "a b" })], [{ find: "a b" }, {}]);
          assert.deepEqual([docOf("skill_read", { name: "x" }), docOf("memory_block_append", { label: "me" })], [{ doc: "skills/x" }, { doc: "blocks/me", wrote: true }]);
          assert.deepEqual(docOf("memory_move", { moves: [{ from: "a/b.md", to: "c/b.md" }] }), { doc: "c/b", wrote: true });
          assert.deepEqual(docRows(["wiki", "notes/b", "wiki/a/x", "notes/b"]).map((r) => [r.id, r.depth, r.doc, r.folder]), [["notes", 0, false, true], ["notes/b", 1, true, false], ["wiki", 0, true, true], ["wiki/a", 1, false, true], ["wiki/a/x", 2, true, false]]);
          // An edit shows what it changed, but never of a document the pane may not open, also when named by its uuid.
          const patch = (path: string) => ({ name: "memory_patch", input: { path, old_text: "one", new_text: "two" } });
          const [open, shut, moved] = workEntries([{ key: "k", calls: [patch("notes/a.md"), patch("private/terms.md"), patch("some-id")] }], false, { tool: (n) => n, describe: () => ({ title: "t" }), view: () => ({}), hidden: new Set(), place: (d) => (d === "some-id" ? "private/terms" : d) }, 10).entries;
          assert.ok(open?.kind === "call" && open.diff === "- one\n+ two" && open.doc === "notes/a", JSON.stringify(open));
          for (const e of [shut, moved]) assert.ok(e?.kind === "call" && e.diff === undefined && e.doc === "private/terms", JSON.stringify(e));
        }
  passed = true;
} finally {
  await finish(passed);
}
