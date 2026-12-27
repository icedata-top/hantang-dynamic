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
    "instrumental",
    "score that copies the singer credit",
    "【Bass TAB谱】六月的空蝉 - 5u5h1",
    "贝斯;VOCALOID",
    "vocal:ミク",
  ],
  [
    "instrumental",
    "played on the erhu, with the original's tuning credit",
    "【二胡】超燃！｜权御天下",
    "演奏;二胡;民乐;独奏",
    "洛天依《权御天下》 作词:ST 作曲:乌龟 调音:挨批熊",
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
    "【AIきりたん】SPEED TUBE【P-MODEL cover】",
    "虚拟歌手;AIきりたん;ΤεΛτΑ / Teltaizm",
    "「SPEED TUBE」をAIきりたんに歌ってもらいました。去年作った鏡音レンver.",
  ],
  [
    undefined,
    "voicebank with AI in its name over a MIDI backing",
    "[AIきりたん] RIDE THE BLUE LIMBO 平沢進 Susumu Hirasawa[Synthesia]",
    "AI;平泽进;MIDI;平沢進;東北きりたん;SusumuHirasawa",
  ],
  [
    undefined,
    "AIきりたん without the AI, score attached",
    "[きりたん] 原子力 Genshiryoku (Nuclear Power) ステルスマン Stealthman",
    "MIDI;AI;VOCALOID;平泽进;KIRITAN;平沢進;東北きりたん",
    "Vocal：東北きりたん/KIRITAN 伴奏はTuxguitarをwavで出力したものです。",
  ],
  [
    undefined,
    "AIきりたん with lyrics and score attached",
    "【AI めろう&きりたん】オレンジ色の風（歌词/乐谱付）",
    "音乐;AI MERROW;NEUTRINO;东北切蒲英;AI KIRITAN",
  ],
  [
    undefined,
    "a voicebank asked to sing",
    "【猫村いろは】メルト(Piano ver.)【カバー】",
    "COVER;VOCALOID;猫村いろは",
    "原简介:猫村さんの体験版を入手したkumanomiが、名曲のカバーをしようとしたようです。◆他制作曲→mylist/17984144◆がちゃぽさんにも歌っていただいた→nm12612382",
  ],
  [
    undefined,
    "an AI voicebank over a piano arrangement",
    "【洛天依AI】最后的夏季 钢琴版（老歌新唱）",
    "VOCALOID CHINA;钢琴版;洛天依;洛天依AI",
  ],
  [
    undefined,
    "another voicebank with AI in its name",
    "【虚拟歌姬唱古曲】青玉案 元夕 辛弃疾  宋词元宵之一【九宫大成南北词宫谱】【鲤沅ai】",
    "音乐研究所;虚拟歌姬;古风",
  ],
  [
    undefined,
    "a voicebank's original song",
    "【洛天依原创曲】再卑微也要继续演奏 【PV附】",
    "原创曲;洛天依;VOCALOID CHINA",
  ],
  [
    undefined,
    "tuning credit on an arrangement",
    "【洛天依】烟花易冷 Piano Ver.【Cover】",
    "洛天依;VOCALOID",
    "原曲：周杰伦 - 《烟花易冷》 调音：Rico",
  ],
  [
    undefined,
    "lyrics written for an arrangement",
    "【歌愛ユキ】精卫 琵琶版填词",
    "VOCALOID;琵琶;歌愛ユキ",
  ],
  [
    undefined,
    "instrument word in the song's name",
    "【jin(自然之敌P)】赏月独奏【IA】",
    "VOCALOID;自然之敌P;JIN",
  ],
  [
    undefined,
    "dance animation to a song about the pipa",
    "【乐正绫MMD】将军呐，可否在弹一曲这断弦琵琶。（浪人琵琶）",
    "古风;乐正绫;舞蹈MMD",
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
  [
    undefined,
    "human singing over a guitar",
    "「请你再慢一点」《告死鸟》吉他翻唱",
    "翻唱总动员,中文VOCALOID,吉他翻唱,洛天依",
  ],
  [
    undefined,
    "cut-up human voice with a piano arrangement",
    "【APH】法叔的天之弱（piano.ver）【人力VOCALOID】",
    "人力VOCALOID;APH;天之弱 PIANO VER",
  ],
  [
    undefined,
    "cut-up voice beside conversion software",
    "哈基米音乐剧：普通disco",
    "鬼畜,洛天依,普通disco,人力vocaloid,ai,曼波,哈基米,RVC",
  ],
  [
    undefined,
    "the virtual YouTuber Kizuna AI",
    "【Mirai】Kizuna Ai 二创音乐（制作 by negi)",
    "音乐;虚拟歌姬;原创音乐;虚拟歌手;Kizuna AI",
  ],
  [
    undefined,
    "news read by voicebanks",
    "【言洛语调】相声组的《新闻联播》和天气预报！言和与洛天依的生贺/专辑宣发！【洛天依×言和AI语调校】",
    "洛天依,虚拟歌姬,言和,VOCALOID CHINA",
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
    "【AI洛天依×中古汉语】洛天依用中古汉语为你朗诵《洛神赋》！",
    "古汉语;洛天依;朗诵;AI;语调教",
  ],
];

for (const [kind, why, title, tag = "", description = ""] of kinds) {
  test(`${kind ?? "kept"}: ${why}`, () => {
    const video = { type_id: 30, title, tag, description };
    assert.equal(excludedKind(video), kind);
    assert.equal(classifyVocalSynth(video) === "reject", kind !== undefined);
  });
}
