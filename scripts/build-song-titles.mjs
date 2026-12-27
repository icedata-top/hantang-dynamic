// Writes src/utils/songTitles.json: titles of songs that are mostly uploaded as
// virtual-singer videos. The intake filter looks up the songs matched to a
// video's audio there.
//
// Usage: node scripts/build-song-titles.mjs <counts.tsv[.gz]>
//
// The input has a header line and these tab-separated columns, counted over
// videos already classified as about virtual singers or not: title_key,
// accepted_uploaders, rejected_uploaders, accepted_rows, rejected_rows,
// marked_as_song, credited. title_key is the title as `songKeys` in
// src/utils/vocalSynth.ts writes it.
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const MIN_ACCEPTED_UPLOADERS = 5;
const MIN_ACCEPTED_SHARE = 0.6;

const input = process.argv[2];
if (!input) {
  console.error("Usage: node scripts/build-song-titles.mjs <counts.tsv[.gz]>");
  process.exit(1);
}
const bytes = readFileSync(input);
const lines = (input.endsWith(".gz") ? gunzipSync(bytes) : bytes)
  .toString("utf8")
  .split("\n")
  .slice(1);

const titles = [];
for (const line of lines) {
  const [key, ...counts] = line.split("\t");
  const [accepted, rejected, , , markedAsSong] = counts.map(Number);
  if (
    key &&
    accepted >= MIN_ACCEPTED_UPLOADERS &&
    accepted / (accepted + rejected) >= MIN_ACCEPTED_SHARE &&
    markedAsSong > 0
  ) {
    titles.push(key);
  }
}
titles.sort();

const output = new URL("../src/utils/songTitles.json", import.meta.url);
writeFileSync(output, `${JSON.stringify(titles, null, 2)}\n`);
console.log(`${titles.length} titles`);
