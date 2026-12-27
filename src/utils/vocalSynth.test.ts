import assert from "node:assert/strict";
import test from "node:test";
import { classifyVocalSynth, excludedKind } from "./vocalSynth";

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
    "reject",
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

const kinds: [
  kind: ReturnType<typeof excludedKind>,
  why: string,
  title: string,
  tag?: string,
  description?: string,
][] = [
  [
    "instrumental",
    "bass cover",
    "吹けば青嵐，肆虐吧  薰风（又三郎贝斯cover）",
    "贝斯;翻弹;COVER;n-buna;ヨルシカ",
  ],
  [
    "instrumental",
    "guitar arrangement",
    "【吉他改编】消えない温度 (不会消失的温度) - MIMI,可不",
    "VOCALOID;吉他指弹;可不",
  ],
  ["instrumental", "tab", "【TAB】虐情 [MARETU]", "MARETU;电吉他;TAB"],
  [
    "instrumental",
    "played on a calculator, said only in the tags",
    "谁来合拍？",
    "pepoyo;用計算器彈奏超主人公",
  ],
  [
    "ai_voice_conversion",
    "conversion software",
    "【AI爱音】 牵丝戏",
    "翻唱;虚拟歌手",
    "声源：千早爱音（CV:立石凛）\n软件：sovits4.0",
  ],
  [
    "ai_voice_conversion",
    "conversion software with a voicebank in the title",
    "【AI洛天依】 Faded",
    "翻唱;洛天依;AI翻唱",
    "音频由SoVITS 4.0 AI生成。",
  ],
  [
    "ai_voice_conversion",
    "an AI singer named only in the title",
    "【AI拉碧丝】明日DISCO-翻唱",
    "翻唱;AI",
  ],
  [
    undefined,
    "voicebank with AI in its name",
    "【AIきりたん】「Snow Rain」【NEUTRINO】 动画『魔法少女奈叶AS』插曲",
    "虚拟歌手;AIきりたん;NEUTRINO",
  ],
  [
    undefined,
    "remake of an original song",
    "【洛天依原创|AI重置】相思子",
    "洛天依原创曲",
  ],
  [
    undefined,
    "synthesizer software beside AI cover",
    "【AI青叶纺】All Save Challenge/オールセーブチャレンジ",
    "OpenUtau;AI翻唱",
  ],
  [
    undefined,
    "AI that restored the pictures",
    "【4K/AI修复/120帧】1/6 -out of the gravity",
    "初音未来",
  ],
  [
    undefined,
    "sung by a voicebank over an arrangement",
    "【東方Vocal】月、想ふ時  -Piano Arrange- / feat. 重音テトSV2",
    "VOCALOID;重音テト",
  ],
  [
    undefined,
    "sung and played",
    "鲁冰花（洛天依钢琴弹唱版片段）",
    "演奏;洛天依;钢琴弹唱",
  ],
  [
    undefined,
    "band cover with a singer",
    "【MyGO】猛独が襲う 猛独侵袭 破镜乐队Cover",
    "电吉他;翻唱;演奏;COVER",
  ],
  [undefined, "human singing", "【翻唱】中华粘土娘", "洛天依"],
  [undefined, "cut-up human voice", "【红日】期末来了！", "人力VOCALOID"],
  [
    undefined,
    "news",
    "专属中文V家的百科网站来啦！这是VC百科全新的开始哦~",
    "VOCALOID,洛天依",
  ],
  [
    undefined,
    "review of goods that are an instrument",
    "洛天依联名琴有多甜？新手第一把电吉他选它！",
    "电吉他,洛天依,乐器演奏,测评",
  ],
  [
    undefined,
    "speech",
    "言和诗朗诵丨你是人间的四月天丨语调教丨情人节摸鱼",
    "言和;语调教;诗朗诵",
  ],
];

for (const [kind, why, title, tag = "", description = ""] of kinds) {
  test(`${kind ?? "kept"}: ${why}`, () => {
    const video = { type_id: 30, title, tag, description };
    assert.equal(excludedKind(video), kind);
    assert.equal(classifyVocalSynth(video) === "reject", kind !== undefined);
  });
}
