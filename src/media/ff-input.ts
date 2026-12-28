// What a file is to FFmpeg: the demuxer that opens it, and the length it prints. On its own so its users load neither measure.ts nor frames.ts.

/** What a file is by its first bytes: a picture, or the FFmpeg demuxer that opens it. Its name and content-type are only claims. */
export function formatOf(b: Uint8Array): "image" | "wav" | "ogg" | "flac" | "aac" | "mp3" | "mov" | "matroska" | undefined {
  const s = Buffer.from(b.subarray(0, 16)).toString("latin1");
  if (/^(\x89PNG|\xff\xd8\xff|GIF8|BM|II\*\0|MM\0\*|RIFF[\s\S]{4}WEBP)/.test(s)) return "image";
  if (/^RIFF[\s\S]{4}WAVE/.test(s)) return "wav";
  if (s.startsWith("OggS")) return "ogg";
  if (s.startsWith("fLaC")) return "flac";
  if (s.startsWith("\x1aE\xdf\xa3")) return "matroska";
  if (s.slice(4, 8) === "ftyp") return /^(avif|avis|heic|heix|mif1)/.test(s.slice(8)) ? undefined : "mov";
  if (/^\xff[\xf0\xf1\xf8\xf9]/.test(s)) return "aac";
  if (/^(ID3|\xff[\xe2-\xff])/.test(s)) return "mp3";
  return undefined;
}

/** The length FFmpeg prints for an input, in seconds. */
export function durationOf(stderr: string): number | undefined {
  const m = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  return m === null ? undefined : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
