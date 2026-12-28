/** Films the cuts of a karaoke video (karaoke.ts) and joins them, each song beginning while the one before it dies away. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { durationOf } from "./ff-input.ts";
import type { Cut } from "./karaoke-cut.ts";
import type { openStudio } from "./karaoke-film.ts";
import { clipSheet } from "./karaoke-sheet.ts";
import { clipSound, FADE } from "./karaoke-sound.ts";
import { ffmpeg, inputOf, made } from "./ff-run.ts";
import { n2 } from "./round.ts";

/** The pictures change over in the middle of the fade, faster: two screens of text over each other cannot be read. */
const DISSOLVE = 1;

/** Makes video.mp4 in the folder out, which is emptied first. starts: when each song begins in it; raised: by how many dB its melody was raised. The studio is closed afterwards, a given one too. */
export async function joinCuts(concept: string, cuts: readonly Cut[], out: string, o: { fps: number; shrink?: number | undefined; loudness?: string | undefined; studio?: ReturnType<typeof openStudio> | undefined; log?: (line: string) => void }): Promise<{ video: string; starts: number[]; raised: number[]; seconds: number }> {
  const { fps, log = () => {} } = o;
  const raised: number[] = [];
  const work = await mkdtemp(join(tmpdir(), "karaoke-"));
  try {
    let at = FADE;
    const starts = cuts.map((c) => n2((at += c.seconds - FADE) - c.seconds));
    const lead = (FADE - DISSOLVE) / 2;
    // Not waited for here: the first clip's sound is made while the browser starts.
    const studio = o.studio ?? import("./karaoke-film.ts").then((m) => m.openStudio(fps, o.shrink));
    try {
      const left = [...cuts.entries()];
      /** The picture each clip ends with, for the one after it. */
      const ends = cuts.map(() => {
        let resolve!: (frame: Buffer) => void;
        return { promise: new Promise<Buffer>((r) => (resolve = r)), resolve };
      });
      // Three at a time: more share the same processor and end no sooner.
      const some = async () => {
        for (let next = left.shift(); next !== undefined; next = left.shift()) {
          const [i, c] = next;
          const [first, last] = [i === 0, i === cuts.length - 1];
          const [head, tail] = [first ? 0 : lead, last ? 0 : FADE - lead];
          const before = cuts[i - 1];
          const join_ = { ...(c.behind ? { behind: c.behind } : {}), ...(before?.behind ? { behindBefore: { ...before.behind, at: before.behind.at + before.seconds - (FADE - lead) } } : {}), from: Math.round(head * fps), to: Math.round((c.seconds - tail) * fps), over: DISSOLVE * fps, ...(i > 0 ? { after: ends[i - 1]!.promise } : {}), ...(tail > 0 ? { last: ends[i]!.resolve } : {}) };
          const sheet = clipSheet({ concept, song: c.song, index: i, total: cuts.length, start: c.start, seconds: c.seconds, lines: c.lines, video: c.behind !== undefined });
          const [sound] = await Promise.all([clipSound(c, join(work, String(i)), { first, last, loudness: o.loudness }), studio.then((s) => s.film(sheet, join(work, `${i}.mp4`), join_))]);
          raised[i] = sound.raised;
          log(`${i + 1}/${cuts.length} ${c.song.title}`);
        }
      };
      await Promise.all([some(), some(), some()]);
    } finally {
      await studio.then((s) => s.close(), () => {});
    }
    await writeFile(join(work, "mp4.txt"), cuts.map((_, i) => `file '${i}.mp4'`).join("\n"));
    const sounds = (await Promise.all(cuts.map((_, i) => inputOf(join(work, `${i}.wav`))))).flat();
    const laid = `${starts.map((s, i) => `[${i + 1}:a]adelay=${Math.round(s * 1000)}:all=1[s${i}]`).join(";")};${starts.map((_, i) => `[s${i}]`).join("")}amix=inputs=${starts.length}:normalize=0,alimiter=limit=0.9:level=0[out]`;
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    const video = join(out, "video.mp4");
    made(video, await ffmpeg(["-f", "concat", "-i", join(work, "mp4.txt"), ...sounds, "-filter_complex", laid, "-map", "0:v", "-map", "[out]", "-c:v", "copy", ...(o.shrink === undefined ? ["-c:a", "aac", "-b:a", "320k"] : ["-c:a", "alac"]), "-movflags", "+faststart", video]));
    const seconds = durationOf(await ffmpeg(["-i", video]));
    if (seconds === undefined || Math.abs(seconds - at) > 0.5) throw new Error(`the joined video is ${seconds}s long, not ${n2(at)}s`);
    return { video, starts, raised, seconds: n2(at) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
