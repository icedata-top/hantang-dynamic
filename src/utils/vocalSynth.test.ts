import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyVocalSynth,
  excludedKind,
  lacksVirtualSingerTrace,
} from "./vocalSynth";

const cases: [
  verdict: ReturnType<typeof classifyVocalSynth>,
  why: string,
  video: {
    type_id?: number;
    tid_v2?: number;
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
  [
    "accept",
    "VOCALOID zone by tid_v2, whatever the type",
    { tid_v2: 2022, title: "ACE" },
  ],
  [
    "accept",
    "VOCALOID type beside a tid_v2 of 0",
    { type_id: 30, tid_v2: 0, title: "ACE" },
  ],
  [
    "reject",
    "another tid_v2 zone despite the VOCALOID type",
    { type_id: 30, tid_v2: 2027, title: "ACE" },
  ],
  [
    "accept",
    "singer credit in brackets in the category, despite the tid_v2",
    { type_id: 30, tid_v2: 2063, title: "我的北极飞【星尘】", tag: "星尘" },
  ],
  [
    "reject",
    "the same bracket outside the category",
    { type_id: 21, tid_v2: 2047, title: "【星尘】直播切片" },
  ],
  [
    "reject",
    "a longer name in the bracket",
    { type_id: 30, tid_v2: 2027, title: "【星尘斗士】" },
  ],
  ["accept", "tuning in the category", { type_id: 30, title: "渣调教" }],
  [
    "reject",
    "tuning only as a field of the upload form",
    { type_id: 30, description: "作品类型: 原创曲 调教: 虚拟歌手" },
  ],
  ["reject", "nothing", { type_id: 30, title: "乐队翻唱" }],
  ["accept", "TuneLab in the title", { title: "【TuneLab】新曲" }],
  [
    "accept",
    "TuneLab named only in the description",
    { description: "用TuneLab做的" },
  ],
  ["reject", "another name ending in Tune Lab", { title: "V-Tune Laboratory" }],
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
    "AI voicebanks under their group name",
    "【南北组AI翻唱】鱼（Cover：陈绮贞）【EnderP】",
    "洛天依;乐正绫;南北组;乐正绫AI;洛天依AI",
  ],
  [
    undefined,
    "AI voicebanks under their short names",
    "【言/洛/绫AI英文】 在回家动车上调的⟪500 miles⟫【原电影片段付】",
    "洛天依;VOCALOID CHINA;乐正绫;言和",
  ],
  [
    undefined,
    "an AI voicebank under its short name after AI",
    "[双声道/AI洛×V4洛]因为我是活在二次元里的歌姬",
    "洛天依;VOCALOID;洛天依AI",
  ],
  [
    undefined,
    "a Synthesizer V voicebank with AI in its name",
    "【Saki AI】大冢爱《星象仪》",
    "虚拟歌姬;SyhthV;Saki AI",
  ],
  [
    undefined,
    "another such voicebank",
    "【フリモメン AI】快乐星猫",
    "快乐星猫;フリモメン",
    "vsqx：亚小琨 vocal：SV フリモメン",
  ],
  [
    undefined,
    "a voicebank named Mai, whose last letters are not AI",
    "【Mai翻唱】富士山下",
    "虚拟歌手;COVER;翻唱;SV;Mai",
  ],
  [
    undefined,
    "Synthesize V beside AI cover",
    "悬溺一响，水母登场(记得看简介)",
    "SV,海伊,Synthesize V",
    "A Medium5·Haiyi AI cover song.",
  ],
  [
    undefined,
    "a VOCALOID6 voicebank",
    "【SARAH V6 AI】春よ、来い",
    "VOCALOID;日语;VOCALOID6;SARAH",
  ],
  [
    undefined,
    "a Vogen voicebank",
    "【风鸣AI试听】涟漪（传统艺能）【Project Vogen】",
    "翻唱;AI;VOCALOID;虚拟歌手;风鸣;Vogen",
  ],
  [
    undefined,
    "an NNSVS voicebank",
    "【黑昴宿 -AI-】Cat Food / 猫粮【NNSVS Cover】",
    "猫粮;NNSVS;黑昴宿",
    "■調声・フォルマント調整・MIX / ATSUYA ■Vocal / 黒昴宿 -AI- ver.β",
  ],
  [
    undefined,
    "an ENUNU voicebank",
    "【黑昴宿 -AI Song-】埃里卡的哀愁 (エリカの憂い)【ENUNU Cover】",
    "日文翻唱;黑昴宿;ENUNU",
    "■ UST k3ra 様 ■MIX / Tuning ATSUYA ■音源HP (voiceDL)",
  ],
  [
    undefined,
    "an AI voicebank under its given name alone",
    "又开始摸龙牙AI了",
    "Vsinger创作激励计划;乐正龙牙;AI",
  ],
  [
    undefined,
    "a Maghni AI voicebank",
    "【Oliver AI 官方曲】 - Right Where You Are",
    "虚拟歌手;虚拟歌姬;Maghni Al;Oliver AI;VocaTone;Maghni AI",
  ],
  [
    "ai_voice_conversion",
    "a character whose name ends in 洛",
    "【弗洛洛AI翻唱/轻填词】莫愁乡",
    "翻唱;填词;弗洛洛;鸣潮",
  ],
  [
    "ai_voice_conversion",
    "a character whose name starts with 洛",
    "AI洛琪希翻唱",
  ],
  [
    "ai_voice_conversion",
    "a character whose name starts with 绫",
    "AI 绫波丽 云雀",
    "绫波丽;AI;虚拟歌姬",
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
  [
    undefined,
    "a synthetic cover whose lyrics an AI wrote",
    "《舍得》，但是弱智AI填词",
    "AI;AI续写;RWKV;舍得",
    "原曲：王唯旖 - 舍得\n声库：青溯",
  ],
  [
    undefined,
    "the AI voicebank 起复",
    "【起复AI】love is gone",
    "虚拟歌手分享官;原创",
    "演唱：起复\n调校：洛无尘P",
  ],
  [
    undefined,
    "the AI voicebank 起礼",
    "【起礼AI】【风岬】《鱼》“当被世界抛弃的鱼儿，跃入被时间遗忘的浓雾”【2024虚拟歌姬调音赛AC034单品】",
  ],
  [
    undefined,
    "the AI voicebank pair 起氏双子",
    "【起氏双子原创曲】生生恋【七夕贺曲】【AI虚拟歌姬】",
    "AI;起氏双子;起礼;起复",
  ],
  [
    undefined,
    "the AI voicebank 艾灵",
    "【AI艾灵原创】千秋一诺万里山峦，风雅颂人间",
    "虚拟歌手;原创歌曲;AI;艾灵",
    "调校：捉尾\n演唱：艾灵",
  ],
  [
    undefined,
    "an app that sings with a recorded voice",
    "【虚拟小狐狸AI】岩石里的花【翻唱】",
    "AI;翻唱;虚拟歌姬;歌叽歌叽",
    "演唱：虚拟小狐狸AI-歌叽歌叽",
  ],
  [undefined, "TuneLab beside AI cover", "【AI翻唱】新曲", "TuneLab"],
  [undefined, "a piano version made in TuneLab", "【TuneLab】钢琴版"],
  [
    "ai_voice_conversion",
    "that app beside conversion software",
    "【AI扇宝/歌叽歌叽】《快乐小孩》丁真版",
    "扇宝;丁真;歌叽歌叽",
    "使用软件：歌叽歌叽/\n翻唱：AI扇宝\n【AI扇宝】在线语音生成（GPT-SoVITS）",
  ],
];

for (const [kind, why, title, tag = "", description = ""] of kinds) {
  test(`${kind ?? "kept"}: ${why}`, () => {
    const video = { type_id: 30, title, tag, description };
    assert.equal(excludedKind(video), kind);
    assert.equal(classifyVocalSynth(video) === "reject", kind !== undefined);
  });
}

test("no kind: an AI wrote the words of a voicebank's original song", () => {
  const title = "【原创曲・从铮】（AI作词）不夜城";
  assert.equal(excludedKind({ title, tag: "", description: "" }), undefined);
});

const untraced = {
  type_id: 28,
  title: "一首歌",
  tag: "音乐",
  description: "",
};

test("trace: a video that names nothing lacks one", () => {
  assert.equal(lacksVirtualSingerTrace(untraced), true);
  assert.equal(
    lacksVirtualSingerTrace({
      ...untraced,
      matchedSongs: ["一首没人知道的歌"],
    }),
    true,
  );
});

test("trace: looser marks than the export's count", () => {
  for (const overrides of [
    { description: "演唱：星尘" },
    { description: "Synthesiser V" },
    { tag: "活字印刷" },
    { title: "哈基米之歌" },
    { title: "彩澄りりせ" },
    { description: "本家：BV1xx411c7mD" },
    { description: "原曲 sm1234567" },
    { title: "填词向" },
  ]) {
    const video = { ...untraced, ...overrides };
    assert.equal(classifyVocalSynth(video), "reject");
    assert.equal(
      lacksVirtualSingerTrace(video),
      false,
      JSON.stringify(overrides),
    );
  }
});

test("trace: a matched song counts by its name or by the title list", () => {
  for (const song of [
    "你先别急（洛天依 cover）",
    "超主人公",
    "超主人公 (Self Cover)",
    "超主人公 - 某歌手",
  ]) {
    assert.equal(
      lacksVirtualSingerTrace({ ...untraced, matchedSongs: [song] }),
      false,
      song,
    );
  }
});

test("trace: the excluded kinds keep theirs", () => {
  const video = { ...untraced, title: "初音ミク 钢琴演奏" };
  assert.equal(excludedKind(video), "instrumental");
  assert.equal(lacksVirtualSingerTrace(video), false);
});
