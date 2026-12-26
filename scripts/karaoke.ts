// Makes a random-chorus karaoke video from a memory note, without a model.
// Run: node scripts/karaoke.ts <note path in memory> [concept] [how many songs] [seed]. Without a concept it lists them.
import { makeKaraoke, songsOfNote } from "../src/media/karaoke.ts";

const [note, concept, count, seed] = process.argv.slice(2);
if (note === undefined) throw new Error("give the note's path in memory, e.g. karaoke.md");
const concepts = await songsOfNote(note);
if (concept === undefined) for (const c of concepts) console.log(`${c.name}: ${c.songs.length}곡, 반주 주소 있음 ${c.songs.filter((s) => s.backing !== undefined).length}곡`);
else {
  const made = await makeKaraoke(concepts, { concept, ...(count === undefined ? {} : { count: Number(count) }), ...(seed === undefined ? {} : { seed: Number(seed) }), log: (l) => console.log(l) });
  console.log(`영상 ${made.video}\n설명 ${made.description}`);
}
