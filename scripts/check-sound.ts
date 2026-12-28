// A sound whose right answer a check knows, written here: an FFmpeg started for it took longer than all its samples do.
import { writeFileSync } from "node:fs";

const RATE = 44_100;
/** Writes a 16-bit mono WAV, each sample (-1 to 1) asked for by its second, in order; its path. */
export function writeWav(file: string, seconds: number, sample: (t: number) => number): string {
  const wav = Buffer.alloc(44 + seconds * RATE * 2);
  wav.write("RIFF", 0, "latin1"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8, "latin1"); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24); wav.writeUInt32LE(RATE * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36, "latin1"); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < seconds * RATE; i++) wav.writeInt16LE(Math.round(sample(i / RATE) * 32_767), 44 + i * 2);
  writeFileSync(file, wav);
  return file;
}
