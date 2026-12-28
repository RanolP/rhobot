// Checks: the mail secretary's record of handled mail and the model's answers. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
    // Mail secretary: the handled mail is kept with both answers, a correction replaces it, private bits never leave, a dead model loses no row
    {
      const s = await import("../../src/mail/secretary.ts");
      const { OkfMemory } = await import("../../src/memory/okf.ts");
      const { OUTBOUND_GATED, outsideWorkOffenders } = await import("../../src/guard/outbound.ts");
      const memory = new OkfMemory(await mkdtemp(join(tmp, "secretary-")));
      memory.write(s.SECRETARY_NOTE, { type: "dataset" }, "checkpoint: tinker://x/final\n\n```system\nsort it\n```\n\n```jsonl\n```\n");
      let asked = 0;
      const deps = { memory, chat: async (a: { checkpoint: string; messages: { content: string }[] }) => { asked++; assert.equal(a.checkpoint, "tinker://x/final"); assert.equal(a.messages[1]?.content, "feed: Shop\ntitle: Sale"); return { content: "0" }; } };
      const mail = { id: "m1", feed: "Shop", title: "Sale" };
      assert.deepEqual(await s.mailJudge(deps, mail), { model: { label: 0 } });
      assert.equal((await s.mailJudge(deps, { ...mail, label: 0, source: "rule" }))["agreed"], true);
      // The user's correction: same mail, new label, the model's own answer kept and not asked for again.
      assert.equal((await s.mailJudge(deps, { ...mail, label: 2, line: "Shop — 결제가 실패했어.", source: "user" }))["agreed"], false);
      assert.equal(asked, 2);
      const rows = () => s.secretaryNote(memory.concept(s.SECRETARY_NOTE)!.body).rows;
      assert.deepEqual(rows().map((r) => [r.id, r.label, r.pred, r.source]), [["m1", 2, 0, "user"]]);
      assert.deepEqual(s.secretaryScore(rows())["silentlyLost"], ["Shop | Sale"]);
      const down = await s.mailJudge({ memory, chat: async () => { throw new Error("Tinker 503"); } }, { id: "m2", feed: "npm", title: "Published @scope/pkg@1.13.0", label: 1, line: "배포 성공했어." });
      assert.deepEqual([down["model"], down["recorded"], rows().length], [{ failed: "Tinker 503" }, true, 2]);
      for (const title of ["code 482 913", "to someone@example.com", "see https://example.com/x", "card 1234-5678-9012"]) await assert.rejects(s.mailJudge(deps, { ...mail, title }), /refused/);
      assert.deepEqual([s.parseAnswer("1\nnpm — 됐어."), s.parseAnswer("2"), s.parseAnswer("maybe 2")], [{ label: 1, line: "npm — 됐어." }, { label: 2 }, {}]);
      assert.ok(OUTBOUND_GATED.has("mail_judge") && outsideWorkOffenders("mail_judge", { title: "ACME release" }, ["acme"]).length === 1);
    }
  passed = true;
} finally {
  await finish(passed);
}
