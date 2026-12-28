/**
 * Films a karaoke clip without drawing any frame in a browser. Everything the clip will ever show is one still page, the sheet: Chrome takes its picture
 * once (karaoke-still.ts), and each frame is made from the one before it by copying the few rectangles that changed out of that picture (karaoke-frame.ts),
 * straight into FFmpeg.
 */
import { spawn } from "node:child_process";
import { ended, ffBinary } from "./ff.ts";
import { mix, play, smaller, type Pictured } from "./karaoke-frame.ts";
import { videoInput } from "./karaoke-picture.ts";
import { FPS, HEIGHT, WIDTH, type Join, type Sheet } from "./karaoke-size.ts";

/** The video made a ground for letters: so small that its own writing and lines go soft, and dark. */
const GROUND = "scale=480:270:force_original_aspect_ratio=increase:out_color_matrix=bt709:out_range=tv,crop=480:270,format=yuv420p,lutyuv=y=16+(val-16)*0.42:u=128+(val-128)*0.65:v=128+(val-128)*0.65";

/** Opens Chrome for a few clips; close it when they are filmed. Fewer than FPS and shrink (1, 2 or 4: the picture's sides are divided by it) make a rough film, for a check that looks at single frames. painted: pictures the sheets instead of Chrome, for a check that is not about letters. */
export async function openStudio(fps: number = FPS, shrink = 1, painted?: (sheet: Sheet) => Pictured): Promise<{ film: (sheet: Sheet, out: string, join: Join) => Promise<void>; close: () => Promise<void> }> {
  const ffmpeg = ffBinary("ffmpeg");
  if (ffmpeg === undefined) throw new Error("FFmpeg is not installed");
  // Loaded only here: a check that paints its sheets does not run again for a change to how Chrome does it.
  const stills = painted ? undefined : await (await import("./karaoke-still.ts")).openStills(ffmpeg, shrink);
  const [width, high] = [WIDTH / shrink, HEIGHT / shrink];

  const film = async (full: Sheet, out: string, join: Join): Promise<void> => {
    const sheet = smaller(full, shrink);
    const pictured = stills ? await stills.picture(full) : painted!(full);
    if (join.last) {
      // The next clip waits for this picture: it is made ahead of the film.
      const ahead = play(pictured, sheet, fps, shrink);
      for (let n = 0; n < join.to; n++) ahead.to(n);
      join.last(ahead.frame);
    }
    const before = await join.after;
    const { frame, to } = play(pictured, sheet, fps, shrink);
    const mixed = Buffer.alloc(before ? frame.length : 0);
    const colour = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
    // Under the letters: this clip's video, coming up over the one before's as the letters do. Where there is none it is black.
    const under = [...(before ? [{ of: join.behindBefore, from: 0, frames: join.over + 1 }] : []), { of: join.behind, from: join.from / fps, frames: join.to - join.from }];
    const inputs = under.flatMap(({ of, from, frames }) => (of ? ["-ss", String(Math.max(0, of.at + from)), "-t", String(frames / fps + 1), "-an", ...videoInput(of.file)] : []));
    // The black is made in the graph, not an input of its own: with a second input FFmpeg sleeps 10 ms whenever the next frame is not in the pipe yet, which
    // took most of the time (120 small frames in 0.7 s, not 0.2). A video must be one; then more frames wait in the queue.
    const queue = inputs.length > 0 ? ["-thread_queue_size", "32"] : [];
    const grounds = under.map(({ of, from, frames }, i) => `${of ? `[${under.slice(0, i + 1).filter((u) => u.of).length}:v]` : `color=black:s=${width}x${high}:r=${fps},`}${of ? `${of.crop ? `${of.crop},` : ""}fps=${fps},${GROUND},scale=${width}:${high}:flags=fast_bilinear,setsar=1,tpad=start_duration=${Math.max(0, -of.at - from)}:stop=-1:stop_mode=clone,` : ""}trim=end_frame=${frames},settb=1/${fps},setpts=N,format=yuv420p[g${i}]`);
    const graph = [...grounds, ...(before ? [`[g0][g1]xfade=duration=${join.over / fps}:offset=0[g]`] : []), `[${before ? "g" : "g0"}][0:v]overlay=format=yuv420:eof_action=pass,format=yuv420p[out]`].join(";");
    const encode = spawn(ffmpeg, ["-loglevel", "error", ...queue, "-f", "rawvideo", "-pix_fmt", "yuva420p", "-s", `${width}x${high}`, "-r", String(fps), "-i", "-", ...inputs, "-filter_complex", graph, "-map", "[out]", "-frames:v", String(join.to - join.from), "-r", String(fps), "-c:v", "libx264", "-preset", "superfast", "-crf", "23", ...colour, "-video_track_timescale", "15360", "-y", out], { stdio: ["pipe", "ignore", "pipe"] });
    const done = ended(encode);
    done.catch(() => {});
    encode.stdin.on("error", () => {});
    for (let n = 0; n < join.to; n++) {
      to(n);
      if (n < join.from) continue;
      const share = (n - join.from + 1) / (join.over + 1);
      const fading = before !== undefined && share < 1;
      if (fading) mix(before, frame, share, mixed, width);
      // The frame is changed in place, so FFmpeg must have taken it before the next one is made.
      const failed = await new Promise<Error | null | undefined>((r) => encode.stdin.write(fading ? mixed : frame, r));
      if (failed) break;
    }
    encode.stdin.end();
    await done;
  };
  return { film, close: async () => stills?.close() };
}
