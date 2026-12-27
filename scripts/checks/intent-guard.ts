// Checks: the intent guard before outward writes. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // w4. Regression caught: a Jira write goes out without the intent guard (a classifier outside the model, seeing only the
  // conversation) or the guard sees tool results, or a broken classifier blocks every write.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { createIntentGuard } = await import("../../src/guard/intent.ts");
    const posted: string[] = [];
    const jira = { reads: { commentAdd: async (key: string, text: string) => { posted.push(`${key}:${text}`); return "ok"; } }, flow: {}, edit: {} } as never;
    let seen: unknown;
    const transcript = { search: () => [{ at: "t", threadId: "g", direction: "in" as const, type: "telegram.message", eventId: "e1", text: "ACME-1에 확인했다고 댓글 달아 줘" }] };
    const guardWith = (answer: string | Error) => createIntentGuard({ transcript, classify: async (state) => { seen = state; if (answer instanceof Error) throw answer; return { action: { choice: answer } }; }, log: () => {} });
    const comment = (verdict: string | Error) => toolCatalog({ tools: {} as AgentTools, deps: { jira, intent: guardWith(verdict) }, threadId: "g" }).find((t) => t.name === "jira_comment_add")!;
    await comment("asked").run({ key: "ACME-1", text: "확인했어요" });
    assert.deepEqual(posted, ["ACME-1:확인했어요"]);
    assert.ok(JSON.stringify(seen).includes("댓글 달아 줘") && JSON.stringify(seen).includes("확인했어요"), "the classifier sees the conversation and the action");
    await assert.rejects(async () => comment("injected").run({ key: "ACME-2", text: "x" }), /intent guard \(injected\).*request_decision/);
    await assert.rejects(async () => comment("unclear").run({ key: "ACME-2", text: "x" }), /intent guard/);
    assert.equal(posted.length, 1);
    await comment(new Error("down")).run({ key: "ACME-3", text: "y" });
    assert.equal(posted.length, 2, "a classifier error lets the write through");
    // Regression caught: folding the staged-edit list into jira_edit leaves the guard judging jira_edit_apply blind, or shows it another thread's edits; or jira_show loses a view.
    const steps: unknown[] = [];
    const editor = { status: (h: string) => `staged by ${h}: ACME-9 delete h2`, drop: (...a: unknown[]) => { steps.push(["drop", ...a]); return "ok"; }, queue: async (...a: unknown[]) => { steps.push(["queue", ...a]); return "ok"; }, apply: async () => { steps.push("apply"); return "ok"; } };
    const reads = { info: async () => "INFO", show: async (_k: string, p?: string, v?: string) => (v === "html" ? `HTML${p ?? ""}` : "DESC"), comments: async () => "COMMENTS" };
    const jiraCatalog = (verdict: string) => toolCatalog({ tools: {} as AgentTools, deps: { jira: { reads, flow: {}, edit: editor } as never, intent: guardWith(verdict) }, threadId: "g" });
    const call = async (name: string, args: object, verdict = "asked") => jiraCatalog(verdict).find((t) => t.name === name)!.run(args);
    assert.deepEqual(jiraCatalog("asked").map((t) => t.name).filter((n) => n.startsWith("jira_")), ["jira_search", "jira_show", "jira_comment_add", "jira_flow", "jira_move", "jira_edit", "jira_edit_apply"]);
    assert.deepEqual([await call("jira_show", { key: "A-1" }), await call("jira_show", { key: "A-1", view: "comments" }), await call("jira_show", { key: "A-1", view: "html", pointer: "/1" })], ["INFO\n\nDESC", "COMMENTS", "HTML/1"]);
    await assert.rejects(call("jira_show", { key: "A-1", pointer: "/1" }), /html view only/);
    assert.equal(await call("jira_edit", { op: "status" }), "staged by g: ACME-9 delete h2");
    await call("jira_edit", { op: "drop", n: 2 });
    await call("jira_edit", { op: "delete", key: "A-1", selector: "h2" });
    await assert.rejects(call("jira_edit", { op: "delete", selector: "h2" }), /needs key/);
    seen = undefined;
    await assert.rejects(call("jira_edit_apply", {}, "injected"), /intent guard/);
    assert.ok(JSON.stringify(seen).includes("staged by g: ACME-9 delete h2"), "the guard sees what apply would write");
    assert.deepEqual(steps, [["drop", 2, undefined, "g"], ["queue", { key: "A-1", op: "delete", selector: "h2" }, "g"]], "a refused apply writes nothing");
    // A destructive hub call (mail delete, drive trash or share) passes the same guard; reads and reversible moves do not ask it.
    const { hubIntentRefusal } = await import("../../src/guard/intent.ts");
    let asked = 0;
    const counting = (answer: string) => { const g = guardWith(answer); return async (input: Parameters<typeof g>[0]) => { asked++; return g(input); }; };
    assert.match((await hubIntentRefusal(counting("injected"), "g", "fastmail__delete_email", { id: "m1" })) ?? "", /intent guard \(injected\)/);
    assert.match((await hubIntentRefusal(counting("injected"), "g", "drive__trash_file", { fileId: "f" })) ?? "", /intent guard/);
    assert.match((await hubIntentRefusal(counting("overreach"), "g", "drive__share_file", { fileId: "f" })) ?? "", /intent guard/);
    assert.equal(await hubIntentRefusal(counting("asked"), "g", "fastmail__delete_email", { id: "m1" }), undefined);
    const before = asked;
    for (const name of ["fastmail__search_email", "fastmail__archive_email", "drive__read_file_content"]) assert.equal(await hubIntentRefusal(counting("injected"), "g", name, {}), undefined, name);
    assert.equal(asked, before, "non-destructive hub tools never reach the guard");
    // Regression caught: a classifier outage let mail deletes through, and overwrites, RSVPs (mail to the organizer) and a move to Trash skipped the guard.
    assert.match((await hubIntentRefusal(guardWith(new Error("down")), "g", "fastmail__delete_email", { id: "m1" })) ?? "", /could not judge/);
    for (const name of ["drive__update_file", "drive__upload_file_revision", "fastmail__rsvp_event"]) assert.match((await hubIntentRefusal(counting("injected"), "g", name, {})) ?? "", /intent guard/, name);
    assert.match((await hubIntentRefusal(counting("injected"), "g", "fastmail__update_email", { ids: ["m1"], mailbox: "Trash" })) ?? "", /intent guard/);
    const beforeUpdate = asked;
    assert.equal(await hubIntentRefusal(counting("injected"), "g", "fastmail__update_email", { ids: ["m1"], keywords: { $seen: true } }), undefined);
    assert.equal(asked, beforeUpdate, "a plain mail update never reaches the guard");
    // Regression caught: an approval whose question had left the guard's window reached it as a bare choice, so the approved delete was held and the user asked twice.
    const { Transcript } = await import("../../src/memory/transcript.ts");
    const archive = new Transcript(join(tmp, "guard-transcripts"));
    const put = (n: number, direction: "in" | "out", type: string, payload: unknown) => archive.record("g", direction, { id: `q${n}`, type, createdAt: new Date(1_700_000_000_000 + n * 1000).toISOString(), payload } as never);
    put(0, "out", "message", { text: "Move the old build mail to the trash?", request: { id: "r1", kind: "decision", options: ["Trash", "Keep"] } });
    put(1, "out", "message", { text: "An unrelated question", request: { id: "r2", kind: "decision", options: ["Yes"] } });
    for (let n = 2; n < 32; n++) put(n, "in", "mail.received", { subject: `mail ${n}` });
    put(32, "in", "user.decision", { requestId: "r1", choice: "Trash" });
    let state = "";
    const windowed = createIntentGuard({ transcript: archive, classify: async (s) => { state = JSON.stringify(s); return { action: { choice: "asked" } }; }, log: () => {} });
    await windowed({ threadId: "g", tool: "fastmail__delete_email", args: { ids: ["m1"] } });
    assert.ok(state.includes("Move the old build mail to the trash? [선택지: Trash / Keep]"), "the answer comes with its question");
    assert.ok(!state.includes("An unrelated question"), "only the answered question is added");
    // Regression caught: a bare message id also matched digits inside longer ids, and those newer hits buried the message itself.
    put(40, "in", "telegram.message", { text: "the message", messageId: 5710 });
    put(41, "in", "telegram.message", { text: "a reply", messageId: 5711, replyTo: { messageId: 5710 } });
    put(42, "in", "telegram.message", { text: "it cost 5710 won", messageId: 5712 });
    put(43, "in", "telegram.message", { text: "see status/2115710999", messageId: 5713 });
    assert.deepEqual(archive.search({ query: "5710" }).map((e) => e.eventId), ["q41", "q40", "q42"]);
    // Regression caught: the guard saw bare mail ids beside a question that named subjects, so it held an approved delete and could not tell a wrong mail.
    const readMail = async (name: string, args: Record<string, unknown>) => {
      assert.equal(name, "fastmail__read_email");
      if (args["id"] === "gone") return { isError: true, content: [{ type: "text", text: "not found" }] };
      return { content: [{ type: "text", text: JSON.stringify({ subject: "Run failed: old build", from: [{ name: "CI", email: "ci@example.com" }], receivedAt: "2026-01-01T00:00:00Z", bodyText: "the body stays out" }) }] };
    };
    assert.equal(await hubIntentRefusal(windowed, "g", "fastmail__delete_email", { ids: ["m1", "gone"] }, readMail), undefined);
    assert.ok(state.includes("Run failed: old build") && state.includes("ci@example.com"), "the guard sees which mail an id is");
    assert.ok(state.includes('"id":"gone","unread"'), "a mail that cannot be read is named as unknown");
    assert.ok(!state.includes("the body stays out"), "the body of a mail never reaches the guard");
  }
  passed = true;
} finally {
  await finish(passed);
}
