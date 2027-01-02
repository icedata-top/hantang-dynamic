import assert from "node:assert/strict";
import { test } from "node:test";
import { chineseVsingerCreator, chineseVsingerVideo } from "./chineseVsinger";

const video = (title: string, tag = "") => ({ title, tag });
const label = (
  isSong: string,
  isVirtualSinger: string,
  isChineseVirtualSingerSong = false,
) => ({ isSong, isVirtualSinger, isChineseVirtualSingerSong });

test("a label or a Chinese singer's name marks a video", () => {
  assert.equal(
    chineseVsingerVideo({ ...video("无名"), label: label("是", "是", true) }),
    "labeled",
  );
  assert.equal(chineseVsingerVideo(video("【洛天依原创】歌")), "named");
  assert.equal(chineseVsingerVideo(video("歌", "言和,翻唱")), "named");
});

test("everyday words, people singing and excluded kinds do not", () => {
  assert.equal(chineseVsingerVideo(video("今天依然是好天气")), null);
  assert.equal(chineseVsingerVideo(video("语言和行为")), null);
  assert.equal(chineseVsingerVideo(video("【清唱】洛天依的歌")), null);
  assert.equal(chineseVsingerVideo(video("AI洛天依翻唱", "so-vits")), null);
  assert.equal(
    chineseVsingerVideo({ ...video("洛天依的歌"), label: label("是", "否") }),
    null,
  );
  assert.equal(chineseVsingerVideo(video("【初音ミク】歌")), null);
});

test("an uploader needs two such videos and half of all and recent ones", () => {
  const uploads = (evidence: Array<"named" | null>) =>
    evidence.map((e, i) => ({ pubdate: i, evidence: e }));
  assert.equal(chineseVsingerCreator(uploads(["named"])).qualifies, false);
  assert.equal(
    chineseVsingerCreator(uploads(["named", "named", null])).qualifies,
    true,
  );
  const movedOn = uploads([
    ...Array<"named">(20).fill("named"),
    ...Array<null>(6).fill(null),
    ...Array<"named">(4).fill("named"),
  ]);
  assert.equal(chineseVsingerCreator(movedOn).share > 0.5, true);
  assert.equal(chineseVsingerCreator(movedOn).qualifies, false);
});
