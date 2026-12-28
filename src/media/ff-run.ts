// FFmpeg run once over sound files, whose report is kept for the caller.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { ffBinary } from "./ff.ts";
import { formatOf } from "./ff-input.ts";

export const ffmpeg = async (args: string[]): Promise<string> => {
  const bin = ffBinary("ffmpeg");
  if (bin === undefined) throw new Error("FFmpeg is not installed");
  return new Promise((resolve) => execFile(bin, ["-hide_banner", "-nostdin", ...args], { timeout: 600_000, maxBuffer: 20_000_000 }, (_e, _out, err) => resolve(String(err))));
};
/** The track as FFmpeg input: its demuxer is named and it may open no other file. */
export const inputOf = async (file: string): Promise<string[]> => {
  const head = Buffer.alloc(16);
  const h = await open(file);
  await h.read(head, 0, 16, 0).finally(() => h.close());
  const format = formatOf(head);
  if (format === undefined || format === "image") throw new Error(`not a sound file this opens: ${file}`);
  return ["-protocol_whitelist", "file", "-f", format, "-i", file];
};
export const made = (file: string, err: string) => {
  if (!existsSync(file)) throw new Error(`FFmpeg: ${err.trim().split("\n").slice(-3).join(" ")}`);
};
