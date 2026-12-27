/**
 * A Standard MIDI File's notes as text, one per line: start and length in beats (quarter notes from the file's start) and
 * the MIDI number. The agent can only read text, and a .mid read as text loses every control byte, so its rhythm was guessed.
 */
export function midiText(bytes: Uint8Array): string {
  const b = Buffer.from(bytes);
  if (b.toString("latin1", 0, 4) !== "MThd") throw new Error("not a MIDI file");
  const ppq = b.readUInt16BE(12);
  if (ppq === 0 || ppq & 0x8000) throw new Error("time is in SMPTE frames, not beats");
  const beat = (tick: number) => Number((tick / ppq).toFixed(3));
  const lines = ["# 시작박 길이 MIDI번호 세기 (박은 4분음표, 파일 처음이 0)"];
  let at = 8 + b.readUInt32BE(4);
  for (let track = 1; at + 8 <= b.length; ) {
    const kind = b.toString("latin1", at, at + 4);
    const end = at + 8 + b.readUInt32BE(at + 4);
    if (end > b.length) throw new Error("the file is cut short");
    let p = at + 8;
    at = end;
    if (kind !== "MTrk") continue;
    const varint = () => {
      let v = 0;
      for (;;) {
        const c = b.readUInt8(p++);
        v = v * 128 + (c & 127);
        if (c < 128) return v;
      }
    };
    const open = new Map<number, { tick: number; vel: number }[]>();
    const notes: { tick: number; len: number; pitch: number; vel: number }[] = [];
    const meta: string[] = [];
    let tick = 0;
    let status = 0;
    while (p < end) {
      tick += varint();
      if (b.readUInt8(p) >= 128) status = b.readUInt8(p++);
      if (status === 0xff) {
        const type = b.readUInt8(p++);
        const n = varint();
        const data = b.subarray(p, p + n);
        p += n;
        if (type === 3) meta.push(data.toString("utf8").replace(/[\x00-\x1f]/g, " "));
        else if (type === 0x51 && n === 3) meta.push(`${Number((6e7 / data.readUIntBE(0, 3)).toFixed(2))}BPM @${beat(tick)}`);
        else if (type === 0x58 && n >= 2) meta.push(`${data[0]}/${2 ** data[1]!} @${beat(tick)}`);
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const n = varint(); // Not `p += varint()`: that reads p before varint moves it.
        p += n;
        continue;
      }
      const op = status >> 4;
      if (op < 8 || op > 14) throw new Error(`unknown status byte ${status}`);
      const one = b.readUInt8(p++);
      const two = op === 12 || op === 13 ? 0 : b.readUInt8(p++);
      if (op !== 8 && op !== 9) continue;
      const key = (status & 15) * 128 + one;
      if (op === 9 && two > 0) open.set(key, [...(open.get(key) ?? []), { tick, vel: two }]);
      else {
        const on = open.get(key)?.shift();
        if (on) notes.push({ tick: on.tick, len: tick - on.tick, pitch: one, vel: on.vel });
      }
    }
    notes.sort((x, y) => x.tick - y.tick || x.pitch - y.pitch);
    lines.push(`## 트랙 ${track++}: ${[...meta, `${notes.length}음`].join(", ")}`, ...notes.map((n) => `${beat(n.tick)} ${beat(n.len)} ${n.pitch} ${n.vel}`));
  }
  return `${lines.join("\n")}\n`;
}
