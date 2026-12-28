// Checks: a sent video's stream is served in pieces, once it is there. How it is made: video-stream.ts. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { streamHome } from "../../src/media/hls.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { finish, tmp } from "../check-light.ts";
import { get, openPanel } from "../check-panel.ts";

let passed = false;
try {
  const film = join(tmp, "film.mp4");
  writeFileSync(film, "a film");
  const log = [{ direction: "out" as const, event: { id: "v1", type: "file", source: "AgentThread", createdAt: new Date(0).toISOString(), payload: { path: film } } as unknown as Event }];
  const panel = await openPanel({ conversation: (id) => (id === "th" ? { open: true, log, ui: [] } : undefined) });
  const part = (name: string, cookie = true) => get(panel, `/api/threads/th/hls/v1/${name}`, cookie);
  assert.equal((await part("master.m3u8")).status, 404, "a small video is played as it is");
  const made = streamHome(film)!;
  mkdirSync(made, { recursive: true });
  try {
    for (const name of ["master.m3u8", "0.m3u8", "0_init.mp4", "1_1.m4s", "part.log"]) writeFileSync(join(made, name), `the ${name}`);
    const master = await part("master.m3u8");
    assert.deepEqual([master.status, master.headers.get("content-type"), await master.text()], [200, "application/vnd.apple.mpegurl", "the master.m3u8"]);
    const piece = await part("1_1.m4s");
    assert.deepEqual([piece.status, piece.headers.get("content-type"), await piece.text()], [200, "video/mp4", "the 1_1.m4s"]);
    assert.deepEqual([(await part("0.m3u8")).status, (await part("0_init.mp4")).status, (await part("1_9.m4s")).status, (await part("part.log")).status, (await part("..%2Ffilm.mp4")).status, (await part("master.m3u8", false)).status], [200, 200, 404, 404, 404, 401]);
  } finally {
    rmSync(made, { recursive: true });
  }
  await panel.close();
  passed = true;
} finally {
  await finish(passed);
}
