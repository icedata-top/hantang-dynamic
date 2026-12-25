import assert from "node:assert/strict";
import test from "node:test";
import { classifyVocalSynth } from "./vocalSynth";

const cases: [
  verdict: ReturnType<typeof classifyVocalSynth>,
  why: string,
  video: {
    type_id?: number;
    title?: string;
    tag?: string;
    description?: string;
  },
][] = [
  ["accept", "voicebank in the title", { title: "【洛天依】原创曲" }],
  ["accept", "voicebank in the tags", { tag: "音乐;初音未来" }],
  ["accept", "full-width capitals", { title: "ＭＩＫＵ" }],
  ["reject", "part of a longer word", { title: "amiku" }],
  ["reject", "campaign tag only", { tag: "让虚拟歌手为你唱;音乐" }],
  [
    "reject",
    "campaign tag with a year and round",
    { tag: "虚拟歌手创作赛 2025 第二期" },
  ],
  ["reject", "automatic music tag only", { tag: "发现《初音ミクの消失》" }],
  [
    "accept",
    "voicebank credited as the singer",
    { description: "作曲：某人\n演唱：洛天依" },
  ],
  [
    "unsure",
    "voicebank as the original singer",
    { description: "原唱：洛天依" },
  ],
  [
    "accept",
    "voicebank mentioned in the vocal-synth category",
    { type_id: 30, description: "原唱：洛天依" },
  ],
  ["unsure", "producer only", { description: "原曲：n-buna" }],
  ["unsure", "cut-up human voice", { title: "【人力VOCALOID】" }],
  ["accept", "voice conversion of a voicebank", { title: "AI翻唱 洛天依" }],
  [
    "unsure",
    "voice conversion software",
    { title: "AI翻唱 洛天依", description: "so-vits-svc" },
  ],
  [
    "reject",
    "voice conversion of a producer's song",
    { title: "AI翻唱 n-buna" },
  ],
  ["accept", "ambiguous engine in the category", { type_id: 30, title: "ACE" }],
  ["reject", "ambiguous engine elsewhere", { title: "ACE" }],
  ["accept", "tuning in the category", { type_id: 30, title: "渣调教" }],
  [
    "reject",
    "tuning only as a field of the upload form",
    { type_id: 30, description: "作品类型: 原创曲 调教: 虚拟歌手" },
  ],
  ["reject", "nothing", { type_id: 30, title: "乐队翻唱" }],
];

for (const [verdict, why, video] of cases) {
  test(`${verdict}: ${why}`, () => {
    assert.equal(
      classifyVocalSynth({
        type_id: 3,
        title: "",
        tag: "",
        description: "",
        ...video,
      }),
      verdict,
    );
  });
}
