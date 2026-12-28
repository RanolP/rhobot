// Checks: files in a conversation: pasted, uploaded, sent, played. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { ffBinary } from "../../src/media/video.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import type { Item, ItemOf } from "../../src/panel/log-types.ts";
import { logItems } from "../../src/panel/log-items.ts";
import { STRETCH } from "../../src/panel/panel.ts";
import { FILE_MARK, IMAGE_MARK, saveBlob, saveUpload } from "../../src/panel/uploads.ts";
import { finish, tmp } from "../check-light.ts";
import { get, openPanel } from "../check-panel.ts";

let passed = false;
try {
      const of = <K extends Item["kind"]>(kind: K, ...args: Parameters<typeof logItems>) => logItems(...args).log.filter((x): x is ItemOf<K> => x.kind === kind);
      // A pasted image is saved, rides in the text as a mark, and shows as an image (not the mark) in the user's bubble; a typed mark is not trusted.
      {
        const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        const saved = saveUpload(join(tmp, "uploads"), png);
        assert.ok(saved !== undefined && saved.endsWith(".png") && saveUpload(join(tmp, "uploads"), "data:text/html;base64,PGI+") === undefined);
        const imgEv = { id: "ev5", type: "webchat.message", source: "WebChat", createdAt: new Date(0).toISOString(), payload: { text: `look\n[이미지: ${saved}]\n[파일: /tmp/x/a b.csv (3 bytes)]` } } as unknown as Event;
        const log = [{ direction: "in" as const, event: imgEv }];
        const [img] = of("msg", log, new Map(), [], { id: "th", title: (t) => t });
        // The text is what was typed (the page matches its own sent message by it); files are named, images are links.
        assert.deepEqual([img?.text, img?.files, img?.images], ["look", ["a b.csv"], ["/api/threads/th/image?ev=ev5&i=0"]]);
        // The image route serves the files the log names and nothing else.
        const pi = await openPanel({ conversation: (id) => (id === "th" ? { open: true, log, ui: [] } : undefined) });
        const shown = await get(pi, "/api/threads/th/image?ev=ev5&i=0");
        assert.deepEqual([shown.status, shown.headers.get("content-type")], [200, "image/png"]);
        for (const path of ["/api/threads/th/image?ev=ev5&i=1", "/api/threads/th/image?ev=nope&i=0", "/api/threads/no/image?ev=ev5&i=0"]) assert.equal((await get(pi, path)).status, 404, path);
        assert.equal((await get(pi, "/api/threads/th/image?ev=ev5&i=0", false)).status, 401);
        // Regression caught: a file rhobot sent showed only its name in the web chat, with nothing to open.
        const fileEv = { id: "ev6", type: "file", source: "AgentThread", createdAt: new Date(0).toISOString(), payload: { content: "# 가\n", fileName: "분석 (1).md", text: "[파일 분석 (1).md]" } } as unknown as Event;
        log.push({ direction: "out" as "in", event: fileEv });
        const sentFile = of("msg", log, new Map(), [], { id: "th", title: (t) => t }).at(-1);
        assert.deepEqual([sentFile?.text, sentFile?.download], ["", { name: "분석 (1).md", href: "/api/threads/th/file?ev=ev6" }]);
        const got = await get(pi, "/api/threads/th/file?ev=ev6");
        assert.deepEqual([got.status, got.headers.get("content-disposition"), await got.text()], [200, `attachment; filename*=UTF-8''${encodeURIComponent("분석")}%20%281%29.md`, "# 가\n"]);
        for (const path of ["/api/threads/th/file?ev=ev5", "/api/threads/no/file?ev=ev6"]) assert.equal((await get(pi, path)).status, 404, path);
        assert.equal((await get(pi, "/api/threads/th/file?ev=ev6", false)).status, 401);
        await pi.close();
        assert.equal("x [이미지: /etc/a.png]".replace(IMAGE_MARK, ""), "x ");
      }
      // A sent video plays in the panel: the player gets the stretch it asks for, and only a video of the thread's own log is served.
      {
        const film = join(tmp, "film.mp4");
        (await import("node:fs")).writeFileSync(film, "0123456789");
        const sent = (id: string, payload: unknown) => ({ direction: "out" as const, event: { id, type: "file", source: "AgentThread", createdAt: new Date(0).toISOString(), payload } as unknown as Event });
        const log = [sent("v1", { path: film, fileName: "떼창.mp4" }), sent("v2", { content: "x", fileName: "a.mp4" })];
        const [shown, typed] = of("msg", log, new Map(), [], { id: "th", title: (t) => t });
        assert.deepEqual([shown?.download?.video, typed?.download?.video], ["/api/threads/th/video?ev=v1", undefined]);
        const pv = await openPanel({ conversation: (id) => (id === "th" ? { open: true, log, ui: [] } : undefined) });
        const ask = async (range?: string, ev = "v1") => {
          const r = await get(pv, `/api/threads/th/video?ev=${ev}`, true, range === undefined ? {} : { Range: range });
          return [r.status, r.headers.get("content-range"), await r.text()];
        };
        assert.deepEqual(await ask(), [200, null, "0123456789"]);
        assert.deepEqual(await ask("bytes=0-"), [206, "bytes 0-9/10", "0123456789"]);
        assert.deepEqual(await ask("bytes=3-5"), [206, "bytes 3-5/10", "345"]);
        assert.deepEqual(await ask("bytes=-2"), [206, "bytes 8-9/10", "89"]);
        assert.deepEqual(await ask("bytes=10-"), [416, "bytes */10", ""]);
        assert.equal((await ask(undefined, "v2"))[0], 404);
        assert.equal((await get(pv, "/api/threads/th/video?ev=v1", false)).status, 401);
        // Regression caught: each video of a conversation was loaded to show its first moment, and "from here on" was answered with all the rest: the one being watched waited behind them.
        assert.equal(shown?.download?.still, "/api/threads/th/still?ev=v1");
        (await import("node:fs")).writeFileSync(film, Buffer.alloc(STRETCH + 10, 97));
        assert.equal((await ask("bytes=5-"))[1], `bytes 5-${STRETCH + 4}/${STRETCH + 10}`);
        assert.equal((await ask(`bytes=${STRETCH}-`))[1], `bytes ${STRETCH}-${STRETCH + 9}/${STRETCH + 10}`);
        assert.equal((await get(pv, "/api/threads/th/still?ev=v1")).status, 404);
        (await import("node:child_process")).execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=0.3:size=320x240:rate=10", "-pix_fmt", "yuv420p", "-y", film]);
        const still = await get(pv, "/api/threads/th/still?ev=v1");
        assert.deepEqual([still.status, still.headers.get("content-type"), (await still.bytes()).subarray(0, 2).toString("hex")], [200, "image/jpeg", "ffd8"]);
        await pv.close();
      }
      // Any attached file is saved under its own name; a zip is also unpacked (no escaping the folder); a typed mark is stripped.
      {
        const { readFileSync: rf } = await import("node:fs");
        const { Readable } = await import("node:stream");
        const txt = await saveBlob(join(tmp, "uploads"), "../notes.csv", Readable.from([Buffer.from("a,b")]));
        // Regression caught: a file over the old 12MB/16MB caps was dropped; an upload streams to disk at any size.
        const big = await saveBlob(join(tmp, "uploads"), "big.bin", Readable.from(Array.from({ length: 20 }, () => Buffer.alloc(1024 * 1024))));
        assert.ok(big.endsWith(`(${20 * 1024 * 1024} bytes)]`), big);
        const txtPath = /^\[파일: (\S+) \(3 bytes\)\]$/.exec(txt ?? "")?.[1];
        assert.ok(txtPath?.endsWith("/notes.csv") && rf(txtPath, "utf8") === "a,b", txt);
        // a stored (uncompressed) zip with one entry under a folder and one trying to climb out
        const entry = (name: string, body: string, at: number) => {
          const n = Buffer.from(name), d = Buffer.from(body);
          const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(d.length, 18); local.writeUInt32LE(d.length, 22); local.writeUInt16LE(n.length, 26);
          const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(d.length, 20); central.writeUInt32LE(d.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(at, 42);
          return { local: Buffer.concat([local, n, d]), central: Buffer.concat([central, n]) };
        };
        const a = entry("boards/2026-11-02.jsonl", "{}", 0);
        const b = entry("../../evil.txt", "x", a.local.length);
        const cd = Buffer.concat([a.central, b.central]);
        const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(2, 8); eocd.writeUInt16LE(2, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(a.local.length + b.local.length, 16);
        const zip = Buffer.concat([a.local, b.local, cd, eocd]);
        const line = await saveBlob(join(tmp, "uploads"), "old.zip", Readable.from([zip]));
        const out = /풀린 폴더 (\S+) \(2개\)\]$/.exec(line ?? "")?.[1];
        assert.ok(out?.endsWith("/old") && rf(join(out, "boards/2026-11-02.jsonl"), "utf8") === "{}" && rf(join(out, "evil.txt"), "utf8") === "x", line);
        // Regression caught: a .mid read as text hides control bytes, so lengths over 127 ticks (here 144 = 0x81 0x10) were guessed.
        // And a SysEx (the GM reset many files open with) skipped short, which shifted every later note.
        const track = [0, 0xff, 3, 1, 0x41, 0, 0xf0, 5, 0x7e, 0x7f, 9, 1, 0xf7, 0, 0x90, 65, 100, 0x81, 0x10, 0x80, 65, 64, 24, 0x90, 67, 90, 48, 67, 0, 0, 0xff, 0x2f, 0];
        const mid = Buffer.from([...Buffer.from("MThd"), 0, 0, 0, 6, 0, 0, 0, 1, 0, 96, ...Buffer.from("MTrk"), 0, 0, 0, track.length, ...track]);
        const midLine = await saveBlob(join(tmp, "uploads"), "my song.mid", Readable.from([mid]));
        const list = /, 음 목록 (\/.+\.mid\.txt)\]$/.exec(midLine)?.[1];
        assert.ok(list !== undefined, midLine);
        assert.deepEqual(rf(list, "utf8").trim().split("\n").slice(1), ["## 트랙 1: A, 2음", "0 1.5 65 100", "1.75 0.5 67 90"]);
        const broken = await saveBlob(join(tmp, "uploads"), "bad.mid", Readable.from([Buffer.from("nope")]));
        assert.ok(broken.includes("음 풀기 실패"), broken);
        for (const l of [midLine, broken]) assert.equal(`hi\n${l}`.replace(FILE_MARK, ""), "hi");
        assert.equal("hi\n[파일: /etc/passwd (1 bytes)]".replace(FILE_MARK, ""), "hi");
        assert.deepEqual([txt, line].map((l) => `hi\n${l}`.replace(FILE_MARK, "")), ["hi", "hi"], "every line saveBlob writes is a mark");
        // Regression caught: words typed in the shape of a mark vanished from the message before the agent read it.
        for (const typed of ["[파일: 보고서] 어디 갔어?", "[이미지: a.png]라고만 떠", "[이미지: 표] 말고 [b.png] 봐 줘"]) assert.equal(typed.replace(IMAGE_MARK, "").replace(FILE_MARK, ""), typed);
      }
  passed = true;
} finally {
  await finish(passed);
}
