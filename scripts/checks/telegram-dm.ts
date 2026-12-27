// Checks: the Telegram DM interface. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mock } from "node:test";
import { createDiscordDm } from "../../src/interfaces/discord-dm.ts";
import { createTelegramDm, telegramStickers } from "../../src/interfaces/telegram-dm.ts";
import { ToolImage, toolResult } from "../../src/threads/tool-result.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

/** Runs a send whose first request fails, moving the clock over the half second before the second. */
async function pastRetryWait<T>(send: () => T | Promise<T>,failed: () => boolean): Promise<T> {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const sent = send();
    await until(failed, "the first request");
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(500);
    return await sent;
  } finally {
    mock.timers.reset();
  }
}

let passed = false;
try {
  // ax. Regression caught: Telegram sends a decision without inline buttons or an input with force_reply, loses the reply->request map on restart, or lets a stranger's button press answer.
  const axSent: { reply_markup?: { inline_keyboard?: { text: string; callback_data: string }[][]; force_reply?: boolean }; text: string }[] = [];
  let axUpdates: unknown[] = [];
  let axMessageId = 100;
  let axCallbackAnswers = 0;
  const axEdits: Record<string, unknown>[] = [];
  const axFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (method === "getUpdates") return new Response(JSON.stringify({ ok: true, result: axUpdates.filter((u) => (u as { update_id: number }).update_id >= body.offset) }));
    if (method === "sendMessage") { axSent.push(body); return new Response(JSON.stringify({ ok: true, result: { message_id: ++axMessageId } })); }
    if (method === "answerCallbackQuery") axCallbackAnswers++;
    if (method === "editMessageText" || method === "editMessageReplyMarkup") axEdits.push({ method, ...body });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as typeof fetch;
  const axState = join(tmp, "tg", "ax.json");
  const axSubmitted: { type: string; payload: unknown }[] = [];
  const axSubmit = (_source: string, input: { type: string; payload?: unknown }) => { axSubmitted.push({ type: input.type, payload: input.payload }); };
  const axTg = () => createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, fetch: axFetch, log: (m) => logs.push(m) });
  const axA = axTg();
  const ev = (payload: unknown) => ({ id: "ax", type: "message", source: "AgentThread", payload, createdAt: "" });
  await axA.iface.deliver(ev({ text: "Deploy?", request: { id: "r1", kind: "decision", options: ["yes", "no"] } }), { attempt: 1, address: 9 });
  await axA.iface.deliver(ev({ text: "Name?", request: { id: "r2", kind: "input" } }), { attempt: 1, address: 9 });
  assert.deepEqual(axSent[0]?.reply_markup?.inline_keyboard, [[{ text: "yes", callback_data: "d:r1:0" }], [{ text: "no", callback_data: "d:r1:1" }]]);
  // An input carries no force_reply: clients keep an unanswered one as a sticky reply bar shown on every visit.
  assert.equal(axSent[1]?.reply_markup?.force_reply, undefined);
  const axB = axTg(); // restart: the maps come from the state file
  axUpdates = [
    { update_id: 1, callback_query: { id: "cb0", from: { id: 99 }, data: "d:r1:0" } },
    { update_id: 2, callback_query: { id: "cb1", from: { id: 7 }, data: "d:r1:1" } },
    { update_id: 3, message: { chat: { id: 9 }, from: { id: 7 }, text: "unrelated" } },
    { update_id: 4, message: { chat: { id: 9 }, from: { id: 7 }, text: "Ranolp", reply_to_message: { message_id: 102 } } },
  ];
  await axB.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [
    { type: "user.decision", payload: { requestId: "r1", choice: "no" } },
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "unrelated" } },
    { type: "user.input", payload: { requestId: "r2", text: "Ranolp" } },
  ]);
  assert.equal(axCallbackAnswers, 2); // every button press stops the spinner, allowed or not
  // A pressed decision loses its buttons (the text shows the choice); a second press answers nothing and only strips the buttons.
  await axA.iface.deliver(ev({ text: "Ship?", request: { id: "r3", kind: "decision", options: ["deploy", "discard"] } }), { attempt: 1, address: 9 });
  const axC = axTg();
  const axPress = (update_id: number) => ({ update_id, callback_query: { id: `cb${update_id}`, from: { id: 7 }, data: "d:r3:0", message: { message_id: 500, chat: { id: 9 }, text: "Ship?" } } });
  axUpdates = [axPress(5), axPress(6)];
  axSubmitted.length = 0;
  await axC.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [{ type: "user.decision", payload: { requestId: "r3", choice: "deploy" } }]);
  assert.deepEqual(axEdits, [
    { method: "editMessageText", chat_id: 9, message_id: 500, text: "Ship?\n\n✅ deploy" },
    { method: "editMessageReplyMarkup", chat_id: 9, message_id: 500, reply_markup: { inline_keyboard: [] } },
  ]);
  // An initiative's message carries 👍/👎/🔕 (after a link button); a press records the outcome, keeps the link and submits nothing; an unknown id is told so.
  axSent.length = 0;
  await axA.iface.deliver(ev({ text: "PR 리뷰 밀렸어\nhttps://x.y", body: "PR 리뷰 밀렸어", button: { text: "열기", url: "https://x.y" }, initiative: "i1" }), { attempt: 1, address: 9 });
  const fbRows = axSent[0]?.reply_markup?.inline_keyboard;
  assert.deepEqual(fbRows?.[1]?.map((b) => b.callback_data), ["f:i1:accepted", "f:i1:rejected", "f:i1:stop"]);
  const fbGot: [string, string][] = [];
  const fbTg = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, fetch: axFetch, log: (m) => logs.push(m), onFeedback: (id, outcome) => { if (id !== "i1") throw new Error(`no initiative ${id}`); fbGot.push([id, outcome]); } });
  const fbMarkup = { inline_keyboard: fbRows };
  axUpdates = [
    { update_id: 20, callback_query: { id: "cb20", from: { id: 7 }, data: "f:i1:stop", message: { message_id: 510, chat: { id: 9 }, text: "PR 리뷰 밀렸어", reply_markup: fbMarkup } } },
    { update_id: 21, callback_query: { id: "cb21", from: { id: 7 }, data: "f:zz:accepted", message: { message_id: 511, chat: { id: 9 }, text: "x" } } },
  ];
  axSubmitted.length = 0;
  axEdits.length = 0;
  await fbTg.pollOnce(axSubmit);
  assert.deepEqual(fbGot, [["i1", "stop"]]);
  assert.deepEqual(axSubmitted, []);
  assert.deepEqual(axEdits[0], { method: "editMessageText", chat_id: 9, message_id: 510, text: "PR 리뷰 밀렸어\n\n🔕 그만", reply_markup: { inline_keyboard: [fbRows?.[0]] } });
  assert.equal(axEdits[1]?.["method"], "editMessageReplyMarkup");
  logs.splice(0, logs.length, ...logs.filter((m) => !m.includes("feedback zz")));
  // A sticker reaches the agent (emoji, set, ids; an animated one is viewed by its thumbnail); a set lists every sticker; a still file comes back as an image.
  axUpdates = [{ update_id: 7, message: { message_id: 600, chat: { id: 9 }, from: { id: 7 }, sticker: { file_id: "F1", emoji: "😀", set_name: "Pack", is_animated: true, thumbnail: { file_id: "T1" } } } }];
  axSubmitted.length = 0;
  await axC.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [{ type: "telegram.message", payload: { chatId: 9, userId: 7, text: "", sticker: { fileId: "F1", kind: "animated", emoji: "😀", setName: "Pack", viewFileId: "T1" }, messageId: 600 } }]);
  const stFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (u.endsWith("/getStickerSet")) return new Response(JSON.stringify({ ok: true, result: { name: body.name, title: "My Pack", stickers: [{ file_id: "S0", emoji: "🙂", set_name: body.name }, { file_id: "S1", emoji: "😢", is_video: true, thumbnail: { file_id: "T2" } }] } }));
    if (u.endsWith("/getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: body.file_id === "S0" ? "stickers/a.webp" : "stickers/b.webm" } }));
    if (u.includes("/file/botTOKEN/stickers/")) return new Response(new Uint8Array([1, 2, 3]));
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const st = telegramStickers({ token: "TOKEN", fetch: stFetch });
  assert.deepEqual(await st.set("Pack"), { name: "Pack", title: "My Pack", stickers: [{ index: 0, fileId: "S0", kind: "static", emoji: "🙂", viewFileId: "S0" }, { index: 1, fileId: "S1", kind: "video", emoji: "😢", viewFileId: "T2" }] });
  assert.deepEqual(await st.file("S0"), { kind: "image", data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "image/webp" });
  // Regression caught: a video sticker (.webm) read as a file went to speech-to-text instead of naming its thumbnail.
  await assert.rejects(st.file("S1"), /viewFileId/);
  // A photo (largest size) or document reaches the agent with its caption as text; a reply names the message it answers.
  axUpdates = [
    { update_id: 8, message: { message_id: 601, chat: { id: 9 }, from: { id: 7 }, caption: "look", photo: [{ file_id: "P0", file_size: 10 }, { file_id: "P1", file_size: 99 }] } },
    { update_id: 9, message: { message_id: 602, chat: { id: 9 }, from: { id: 7 }, document: { file_id: "D1", file_name: "a.log", mime_type: "text/plain" } } },
    { update_id: 10, message: { message_id: 603, chat: { id: 9 }, from: { id: 7 }, text: "this", reply_to_message: { message_id: 42, text: "earlier", from: { id: 1, is_bot: true } } } },
  ];
  axSubmitted.length = 0;
  await axC.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "look", file: { kind: "photo", fileId: "P1", size: 99 }, messageId: 601 } },
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "", file: { kind: "document", fileId: "D1", fileName: "a.log", mimeType: "text/plain" }, messageId: 602 } },
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "this", replyTo: { messageId: 42, text: "earlier", fromBot: true }, messageId: 603 } },
  ]);
  // An outgoing reply carries reply_parameters; a file goes out as multipart sendDocument / sendPhoto.
  axSent.length = 0;
  await axA.iface.deliver(ev({ text: "re", replyTo: 603 }), { attempt: 1, address: 9 });
  assert.deepEqual((axSent[0] as { reply_parameters?: unknown } | undefined)?.reply_parameters, { message_id: 603, allow_sending_without_reply: true });
  const upForms: { url: string; form: FormData }[] = [];
  const upTg = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, log: (m) => logs.push(m), fetch: (async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.body instanceof FormData) upForms.push({ url: String(url), form: init.body });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as typeof fetch });
  await upTg.iface.deliver({ id: "f1", type: "file", source: "AgentThread", payload: { content: "hello", fileName: "h.txt", caption: "cap", replyTo: 5 }, createdAt: "" }, { attempt: 1, address: 9 });
  const upPath = join(tmp, "tg", "pic.png");
  await writeFile(upPath, new Uint8Array([1, 2]));
  await upTg.iface.deliver({ id: "f2", type: "file", source: "AgentThread", payload: { path: upPath, asPhoto: true }, createdAt: "" }, { attempt: 1, address: 9 });
  assert.ok(upForms[0]?.url.endsWith("/sendDocument") && upForms[1]?.url.endsWith("/sendPhoto"));
  assert.equal(upForms[0]?.form.get("caption"), "cap");
  assert.equal(upForms[0]?.form.get("reply_parameters"), JSON.stringify({ message_id: 5, allow_sending_without_reply: true }));
  assert.equal(await (upForms[0]?.form.get("document") as File).text(), "hello");
  assert.equal((upForms[1]?.form.get("photo") as File).name, "pic.png");
  // Deliveries go one at a time. Regression caught: a file upload with no time limit stalls every later event, and one dropped connection loses the file.
  let dropped = 0;
  const dropTg = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, log: (m) => logs.push(m), fetch: (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/sendDocument")) {
      assert.ok(init?.signal instanceof AbortSignal, "an upload has a time limit");
      if (dropped++ === 0) throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }));
  }) as typeof fetch });
  assert.deepEqual((await pastRetryWait(() => dropTg.iface.deliver({ id: "f3", type: "file", source: "AgentThread", payload: { content: "x", fileName: "x.txt" }, createdAt: "" }, { attempt: 1, address: 9 }), () => dropped > 0) as { messageIds?: number[] } | undefined)?.messageIds, [77]);
  assert.equal(dropped, 2);
  // Discord's sends keep the same promise.
  {
    const realFetch = globalThis.fetch;
    let tries = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      assert.ok(init?.signal instanceof AbortSignal, "a Discord call has a time limit");
      if (tries++ === 0) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ id: "1" }));
    }) as typeof fetch;
    try {
      await pastRetryWait(() => createDiscordDm({ token: "T", log: (m) => logs.push(m) }).iface.deliver(ev({ text: "hi" }), { attempt: 1, address: "123" }), () => tries > 0);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(tries, 2);
  }
  // telegram_file_read: an image comes back as one, text as text, binary is refused.
  const frFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (u.endsWith("/getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: { I: "photos/x.jpg", T: "documents/a.log", B: "documents/b.bin" }[body.file_id as string] } }));
    if (u.endsWith("/photos/x.jpg")) return new Response(new Uint8Array([9]));
    if (u.endsWith("/documents/a.log")) return new Response("line 1\n");
    if (u.endsWith("/documents/b.bin")) return new Response(new Uint8Array([0xff, 0xfe, 0x00]));
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const fr = telegramStickers({ token: "TOKEN", fetch: frFetch });
  assert.deepEqual(await fr.file("I"), { kind: "image", data: Buffer.from([9]).toString("base64"), mimeType: "image/jpeg" });
  assert.deepEqual(await fr.file("T"), { kind: "text", text: "line 1\n" });
  await assert.rejects(fr.file("B"), /cannot be read/);
  const stImage = await toolResult(() => new ToolImage("AQID", "image/webp"));
  assert.deepEqual(stImage, { content: [{ type: "image", data: "AQID", mimeType: "image/webp" }] });
  passed = true;
} finally {
  await finish(passed);
}
