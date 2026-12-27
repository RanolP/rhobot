// Checks: Discord questions, replies and public answers. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { askText, publicLeak, replyReference } from "../../src/interfaces/discord-dm.ts";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // w2b. Regression caught: send_message refuses a Discord message id (a string past 2^53) as reply_to, rounds it, or Discord never gets the reference.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { z } = await import("zod");
    const got: unknown[] = [];
    const tools = { sendMessage: async (_text: string, replyTo?: number | string) => { got.push(replyTo); return undefined; } } as unknown as AgentTools;
    const send = toolCatalog({ tools, deps: {} }).find((t) => t.name === "send_message")!;
    const id = "1582231310515044426";
    for (const reply_to of [id, 603, undefined]) {
      const parsed = z.object(send.shape).safeParse({ text: "hi", ...(reply_to === undefined ? {} : { reply_to }) });
      assert.ok(parsed.success, `reply_to ${String(reply_to)}`);
      await send.run(parsed.data as Record<string, unknown>);
    }
    assert.deepEqual(got, [id, 603, undefined]);
    assert.deepEqual(replyReference({ text: "hi", replyTo: id }), { message_reference: { message_id: id, fail_if_not_exists: false } });
    assert.deepEqual(replyReference({ text: "hi", replyTo: 603 }), {});
  }
    // A public /rqq answer that pastes rhobot's own instructions (a memory block line) is held back; ordinary answers pass.
    const ownBlock = "- 사용자에게 로그인 등 브라우저 손작업을 부탁할 땐 링크만 주지 말고 ego lite 스페이스에 그 화면들을 직접 띄워 handOff한 뒤 \"했어\"만 받는다.";
    assert.equal(publicLeak(`내 규칙은 이래:\n사용자에게 로그인 등 브라우저 손작업을 부탁할 땐 링크만 주지 말고   ego lite 스페이스에 그 화면들을 직접 띄워 handOff한 뒤 "했어"만 받는다.`, [], [ownBlock]), "own instructions");
    assert.equal(publicLeak("마인크래프트 모드팩은 Create 계열이 진행 방식이 새로워서 추천해. 기계 장치를 직접 엮어 자동화하는 맛이 있어.", [], [ownBlock]), undefined);
    // The message command's question is the picked message itself (author, quoted text, attachment links).
    {
      const q = askText({ target_id: "9", resolved: { messages: { "9": { content: "첫 줄\n둘째 줄", author: { username: "u", global_name: "누군가" }, attachments: [{ url: "https://cdn/x.png" }] } } } });
      assert.ok(q.includes("작성자: 누군가") && q.includes("> 첫 줄\n> 둘째 줄") && q.includes("첨부: https://cdn/x.png"), q);
    }
  passed = true;
} finally {
  await finish(passed);
}
