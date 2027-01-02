import type { VideoData } from "../types";
import songTitles from "./songTitles.json";

/**
 * Decides from the stored text whether a video is about vocal synthesis
 * (VOCALOID and other singing voicebanks, their songs and community).
 *
 * The patterns run on NFKC-normalized lowercase text and must keep their exact
 * matches, so they use the constants below and `\p{Nd}` in place of `.`, `\s`
 * and `\d`, which match other characters in JavaScript than in Python, where the
 * patterns were developed and measured.
 */

const ANY = String.raw`[^\n]`;
const SPACE = String.raw`\p{White_Space}\x1c-\x1f`;
/** Latin names must not be part of a longer Latin word. */
const A = "(?<![a-z])";
const Z = "(?![a-z])";

const anyOf = (patterns: string[], flags = "u") =>
  new RegExp(patterns.join("|"), flags);

/** The year or round that follows a campaign name. */
const EDITION = String.raw`(?:[·:${SPACE}\-]{0,2}(?:20\p{Nd}\p{Nd}|vol-?\p{Nd}+|第?[一二三四五六七八九十\p{Nd}]+期(?:-\p{Nd}+)?))*`;

/** Campaign names, which participants of any kind attach to their videos. */
const CAMPAIGN = anyOf(
  [
    "让虚拟歌手为你唱",
    "虚拟歌手分享官",
    "ai虚拟之声实验室",
    `虚拟之声创作计划${EDITION}`,
    "虚拟之声",
    `虚拟最强音${EDITION}`,
    `虚拟(?:盛夏|金秋|新春|暖春)之音${EDITION}`,
    String.raw`(?:20\p{Nd}\p{Nd})?vsinger创作激励计划${EDITION}`,
    String.raw`(?:20\p{Nd}\p{Nd})?虚拟歌手贺岁纪`,
    String.raw`(?:20\p{Nd}\p{Nd})?虚拟歌手创作赛${EDITION}`,
    "虚拟歌手创意[^;]{0,10}(?:大赏|大赛)",
    "携手虚拟歌手征服世界吧!?",
    `vsinger盛夏对战${EDITION}`,
    "2023星巢计划",
    `术力口二次元音乐大赛${EDITION}`,
  ],
  "gu",
);

/** Tag that the site adds for the background music. */
const MUSIC_TAG = /发现《[^;]*》/gu;

/** Unambiguous engine, voicebank and community names. */
const NAMES = [
  `tunelab|(?<!人力)vocaloid|ボーカロイド|ボカロ|術力口|术力口|术曲|${A}v家|${A}中v${Z}|${A}v曲`,
  `${A}(?:open)?utau${Z}|${A}utau|${A}cevio|voicevox|voiceroid|voisona|synthesizer ?v|${A}synth ?- ?v|${A}synthv|${A}sv ?studio|${A}ace ?studio|ace虚拟歌姬`,
  `deepvocal|niaoniao|袅袅|diffsinger|x ?studio(?=${ANY}{0,12}(?:歌手|虚拟|ai))|${A}vsinger|${A}vsqx?${Z}|alter/?ego|${A}vocalo${Z}|vocarock|voca ?nico|ボカコレ`,
  String.raw`嫣汐|${A}muta${Z}(?=${ANY}{0,40}(?:填词|中文曲|歌|曲|翻))|${A}sinsy${Z}|${A}neutrino${Z}(?=${ANY}{0,30}(?:no\.|歌|めろう|きりたん|merrow))|战音lorra|${A}voicepeak${Z}|雨歌エル|synthsizer ?v|synthesizerv|feat\.? ?星界|歌声合成|歌聲合成|合成音声|音声合成|无参调教|無参調教|翻调|跨语种调教|网易天音`,
  `初音|${A}(?:hatsune ?)?miku${Z}|${A}miku|ミク(?!ロ|ス|チャ|シ|リ)|镜音|鏡音|巡音|${A}kagamine|megurine|${A}kaito${Z}|${A}meiko${Z}|${A}gumi${Z}|megpoid|神威乐步|がくぽ|がくっぽいど|gackpoid`,
  `${A}[vc]i?[_ ]?flower${Z}|结月缘|結月|结月ゆかり|yuzuki ?yukari|琴叶[茜葵]|琴葉[茜葵]|紲星|绁星|東北きりたん|东北切蒲英|东北俊[达子]|ずんだもん|俊达萌|四国めたん`,
  "重音 ?テト|重音 ?teto|kasane ?teto|重音特托|重音铁头|歌爱雪|歌愛ユキ|kaai ?yuki|猫村(?:いろは|伊吕波|iroha)|音街ウナ|音街鳗|音街鰻|otomachi ?una",
  "闇音|暗音renri|足立レイ|足立零|adachi ?rei|裏命|花隈千冬|知声|小春六花|夏色花梨|さとうささら|佐藤莎莎拉|弦巻マキ|弦卷真纪|弦卷マキ|tsurumaki ?maki",
  `${A}solaria${Z}|eleanor ?forte|宮舞モカ|京町セイカ|唄音|桃音モモ|波音リツ|波音律|namine ?ritsu|健音テイ|雪歌ユフ|メルリ|蒼姫ラピス|苍姬拉碧斯|兎眠りおん|心華|心华|夢眠ネム|${A}galaco|氷山キヨテル`,
  String.raw`${A}meika ?(?:hime|mikoto)|鸣花[姬尊]|鳴花|ゲキヤク|カゼヒキ|ナースロボ|${A}kafu${Z}|可不\(?kafu|音楽的同位体|音乐的同位体|夢ノ結唱|梦之结唱`,
  `洛天依|洛依|天依|luo ?tian ?yi|${A}lty${Z}|(?<![语方宣发谣诺誓预寓留格名序断产传])言和(?![行语论文解我你他]|平)|乐正绫|樂正綾|乐正龙牙|樂正龍牙|阿绫|墨清弦|徵羽摩柯|徴羽摩柯|yuezheng ?(?:ling|longya)|yan ?he${Z}`,
  "星尘(?=infinity|minus|ai|调|翻|原创|v4|sv| ?cover)|诗岸|海依|五维介质|平行四界|东方栀子|幻晓伊|夏语遥|青溯|沨漪|陈水若|龙澄清岚|绮萱|永夜minus|星尘minus|星尘infinity|中国虚拟歌手",
  `プロセカ|project ?sekai|世界计划|プロジェクトセカイ|${A}pjsk|啤酒烧烤|マジカルミライ|magical ?mirai|魔法未来|project ?diva|歌姬计划|${A}pdmm|snow ?miku|雪ミク`,
];
const NAME = anyOf(NAMES);

/** General words for virtual singers, voicebanks and tuning. */
const GENERIC = anyOf([
  `虚拟歌[手姬者唱声]|虚拟唱将|${A}歌姬|ai歌姬|声库|声線?库|音源配布|ust配布|(?:渣|良|神|语)调教|调教[:：]|调校[:：]|調声|调声`,
]);

/** Producers, songs and projects known for vocal-synth music. */
const PRODUCER = anyOf([
  String.raw`${A}maretu|${A}deco\*?27|${A}wowaka|${A}kikuo${Z}|きくお|${A}neru${Z}|いよわ|柊マグネタイト|稲葉曇|稻叶昙|${A}n-?buna|ピノキオピー|pinocchiop|${A}40mp|${A}keeno|みきとp|れるりり|ナユタン星人|かいりきベア|${A}syudou|すりぃ|${A}kanaria|ツミキ|バルーン|${A}r-906|原口沙輔|なきそ|煮ル果実|椎名もた|ハチ\(|古川本舗|じん\(|トーマ|くらげp|${A}giga${Z}|${A}kemu${Z}|サツキ(?=${ANY}{0,6}(?:feat|/))|マサラダ|${A}jamie ?paige|吉田夜世|cosmo@?暴走p`,
  String.raw`全てあなたの所為|全都是你的所做所为|${A}pepoyo${Z}|ぺぽよ|${A}mothy${Z}|悪ノ(?:召使|娘)|陽炎プロジェクト|目隐都市|阳炎project|くるりんご|${A}orangestar${Z}|${A}ilem|纯白p|阿良良木健|鬼面p|${A}h\.k\.君|${A}[a-z]*[\u4e00-\u9fff]{1,4}p调|殿堂曲|传说曲|神话曲|忘川风华录|${A}p主|うみたがり|うらぽしゃ|あだぽしゃ|ぽっぴっぽー|猛独が襲う|ロストワンの号哭|千本桜|千本樱|葱歌|甩葱|アンノウン・マザーグース|强风大背头|強風オールバック|ローリンガール|メルト(?=${ANY}{0,8}ryo)`,
]);

/** Cut-up human voice. */
const CUT_UP_VOICE = anyOf(["人力 ?(?:vocaloid|ボーカロイド|ボカロ|v家)"]);

/** Names that also mean something else. */
const AMBIGUOUS = anyOf([
  String.raw`可不(?![可是能会要知行得过想敢用太好止只容同一就愿])|星界(?=${ANY}{0,6}(?:cevio|sekai|翻|cover|sv))|${A}teto${Z}|重音(?=${ANY}{0,4}(?:sv|翻|cover))|${A}una${Z}|${A}rime${Z}|${A}minus${Z}|${A}stardust${Z}|星尘|海伊|赤羽|苍穹|${A}flower${Z}|${A}yukari${Z}|グミ|${A}cul${Z}|${A}ia${Z}|${A}fukase${Z}|${A}vy[12]${Z}|${A}mayu${Z}|${A}ust${Z}|${A}ustx${Z}|${A}svp${Z}|${A}sv\p{Nd}?${Z}|${A}xin ?hua${Z}|${A}seeu${Z}|狐子|羽累|${A}chis-a|牧心|默辰|${A}ace${Z}|${A}x ?studio|虚拟偶像|黑兔p|雪初音|${A}saki${Z}|${A}weina${Z}|${A}haiyi${Z}|小冰|${A}shian${Z}`,
]);

/** The ambiguous names that are convincing in the vocal-synth category. */
const AMBIGUOUS_ENGINE = anyOf([
  String.raw`${A}(?:ia|ust|ustx|svp|sv\p{Nd}?|ace|x ?studio|flower|vy[12]|cul|fukase|mayu|seeu|minus|stardust|weina|haiyi|shian|chis-a|teto|xin ?hua)${Z}|海伊|赤羽|苍穹|小冰|グミ|雪初音|默辰|牧心`,
]);

/** AI voice conversion. */
const AI_VOICE = anyOf([
  `ai ?翻唱|ai ?cover|ai孙燕姿|${A}ai(?:翻|唱|声|模型)|so-?vits|${A}rvc|${A}svc|音色(?:转换|替换|翻唱)|声音克隆|声线模型|ai音声`,
]);
const AI_VOICE_SOFTWARE = anyOf([`so-?vits|${A}rvc|${A}ddsp`]);

/** A name on a singer or software line, not as music or original singer. */
const CREDIT = anyOf([
  `(?:(?<!原)演唱|(?<!原)歌手|歌者|(?<!原)vocal|(?<!原)唱|歌|软件|软體|工具|声源|声库|音源|引擎|调声软件|应用|调校|调教)[${SPACE}]*[:：/]?[${SPACE}]*[^:：]{0,18}?(?:${NAMES.join("|")})`,
]);
const SOFTWARE = anyOf([
  `tunelab|ace虚拟歌姬|ace ?studio|x ?studio|vsqx?|synthv|synthesizer ?v|cevio|${A}ustx?${Z}`,
]);

/** Field of the old upload form, present whether or not a voice was tuned. */
const UPLOAD_FORM = anyOf(
  [`作品类型 ?: ?(?:原创曲|翻奏曲|原曲翻唱)${ANY}{0,60}?调教`],
  "gu",
);
const TUNING = anyOf(["调教|调校|調声|调声|声库|音源配布|ust配布"]);
const VIRTUAL_SINGER = anyOf(["虚拟歌姬|ai歌姬"]);

/** `tid_v2` of the VOCALOID zone. */
const VOCAL_SYNTH_TID_V2 = 2022;
/** `type_id` of the category VOCALOID·UTAU. */
const VOCAL_SYNTH_TYPE = 30;

/** Engine and voicebank names that are also everyday words. */
const EVERYDAY_NAME = "(?:星尘|星塵|赤羽|苍穹|蒼穹|永夜|海伊|牧心|默辰)";
/** A title bracket that holds nothing but such a name credits the singer. */
const SINGER_BRACKET = anyOf([
  String.raw`【 *${EVERYDAY_NAME} *】|\[ *${EVERYDAY_NAME} *\]`,
]);

export const normalize = (text: string | null) =>
  (text ?? "").normalize("NFKC").toLowerCase();

export const withoutCampaigns = (text: string) =>
  text.replace(MUSIC_TAG, " ").replace(CAMPAIGN, " ");

/*
 * Instrumental performances and AI voice conversion covers are left out even
 * though they often name a voicebank.
 */

/** The source song's singer or author, which says nothing about this video. */
const ORIGINAL_CREDIT = anyOf([`(?:原唱|原曲|本家)${ANY}{0,60}`], "gu");
/** A person sings. */
const HUMAN_SINGING = anyOf([
  `弹唱|清唱|歌ってみた|唱ってみた|うたってみた|covered by|cover(?:ed)? ?: ?@|人声版|人声翻唱|真人翻唱|真人版|人本家|人本:|(?:男|女|少年|少女|正太|御姐|萝莉)声?(?:翻唱|版|cover)|伪男|戏腔|自己唱|我唱|唱的|唱了|终于唱|开口跪|试唱|献唱|i sang`,
]);
const SUNG = anyOf(["翻唱|演唱|歌って(?:もら|いただ)"]);
const PERFORMANCE = anyOf([
  `翻弹|指弹|弹奏|彈奏|演奏(?!会)|独奏|合奏|钢琴(?:版|曲|演奏|即兴)|吉他(?:版|solo|翻|cover)|(?:guitar|piano|bass|drum) ?(?:cover|arrange|ver)|[钢鋼]琴谱|吉他(?:指弹)?谱|贝斯谱|鼓谱|简谱|五线谱|乐谱|${A}tab谱?${Z}|扒谱|口琴|卡祖|尺八|古筝|二胡|琵琶|小提琴|手风琴|萨克斯|八音盒|オルゴール|music ?box|計算器|计算器|penbeat|everyone piano|库乐队${ANY}{0,6}(?:弹|手搓)|弾いてみた|叩いてみた|chiptune|8 ?bit|${A}midi${Z}`,
]);
/** Gear reviews use the same words as performances. */
const GEAR_REVIEW = anyOf(["测评|评测|开箱|联名|选琴"]);
/** Song names that contain a performance word. */
const SONG_NAMES = anyOf(
  [
    "浪人琵琶|琵琶行|琵琶语|赏月独奏|独奏[歌者]|人偶的八音盒|人形姫のオルゴール",
  ],
  "gu",
);
/** Title words for the playing itself or a score, not for an arrangement. */
const PLAYING_TITLE = anyOf([
  `翻[弹彈奏]|指弹|弹奏|彈奏|演奏版|弾いて|叩いて|扒|[谱譜]|计算器|計算器|penbeat|两支笔|[钢鋼]琴(?!版)|吉他(?!版)|贝斯|鼓|二胡|古筝|口琴|小提琴|手风琴|八音盒|music ?box|guitar|bass|drum|${A}tab${Z}|伴奏|纯音乐|【[^】]*琵琶`,
]);
/** A dance animation, written lyrics or a tuning credit: not a performance. */
const DANCE_OR_LYRICS = anyOf([`mmd|填[词詞]`]);
const TUNING_CREDIT = anyOf([
  `(?:调音|調音|${A}tun(?:ing|er)) ?[:/](?! ?(?:降|升|drop|standard|half|[a-g]${Z}))`,
]);
/** In the title beside a voicebank, the voicebank's own song. */
const ORIGINAL_SONG = anyOf(["原创|オリジナル"]);
/** "feat. <voicebank>" in the title says that the voicebank sings. */
const FEATURING = anyOf([String.raw`(?:feat|ft)\.? ?[^;]{0,30}`], "gu");
const TUNED = anyOf([
  `tunelab|调教|调校|調教|调声|調声|调音师|翻调|${A}ustx?${Z}|vsqx?${Z}|synthesizer ?v|synth ?v|cevio|x ?studio|ace ?studio|${A}utau${Z}|无参|${A}(?:ace|sv) ?cover`,
]);

const SYNTH_ENGINE = anyOf([
  `tunelab|synthesizer ?v|synth ?v${Z}|cevio|x ?studio|ace ?studio|ace虚拟歌姬|diffsinger|deepvocal|${A}utau${Z}|${A}muta|夢ノ結唱|梦之结唱|${A}ace${Z}`,
  `synthesize ?v${Z}|vocaloid ?6|${A}(?:vogen|nnsvs|enunu|maghni)`,
  // An app that sings with a voice its user records. Its covers are kept unless
  // conversion software is named too.
  "歌叽歌叽",
]);
const CONVERSION_SOFTWARE = anyOf([
  `so-?vits|${A}(?:rvc|ddsp|vits)${Z}|${A}svc${Z}|音色(?:转换|替换)|声音克隆|声线模型|推理(?:音源|源|步数)|输入源`,
]);
const CONVERSION_WORDS = anyOf([
  // "Mai" is a voicebank, whose last letters are not "AI".
  `(?<!${A}m)ai ?(?:翻唱|cover|翻调)|so-?vits|${A}(?:rvc|ddsp|vits)${Z}|${A}svc${Z}|音色(?:转换|替换)|声音克隆|声线模型|推理(?:音源|源|步数)|输入源|声源 ?: ?${ANY}{0,20}cv`,
]);
/** A title such as "AI<singer>" or "【AI ...】". */
const AI_TITLE = anyOf([
  String.raw`${A}ai(?![a-z虚の])[ \-]?[\u4e00-\u9fffa-z]|【[^】]*${A}ai${Z}[^】]*】|\[ai[^\]]*\]`,
]);
/**
 * "AI" that made the pictures or wrote the lyrics, or the name of the virtual
 * YouTuber Kizuna AI.
 */
const NOT_AI_VOICE = anyOf(
  [`${A}ai ?(?:修复|绘|动画|补帧|超分|填词|作词)|${A}kizuna ?ai${Z}`],
  "gu",
);
const VOICEBANK =
  "(?:洛天依|天依|言和|乐正绫|乐正龙牙|墨清弦|徵羽摩柯|星尘|海伊|苍穹|赤羽|诗岸|牧心|永夜|初音|ミク|miku|镜音|鏡音|巡音|kaito|meiko|gumi|重音|teto|テト|可不|星界|歌爱雪|鲤沅|めろう|merrow|flower|v ?flower|ia)";
/** AIきりたん, also written without the "AI". きりたんぽ is a food. */
const KIRITAN = "きりたん(?!ぽ)|切蒲英|kiritan";
const KIRITAN_TITLE = anyOf([KIRITAN]);
/**
 * AI voicebanks that `VOICEBANK` misses: group and short names of 洛天依 and
 * others, and voicebanks of Synthesizer V, ACE Studio and other engines. A lone
 * 洛 or 绫 must not be part of a longer name: 洛琪希 and 绫波丽 are characters that
 * voices are converted to.
 */
const AI_VOICEBANK_ALIAS = String.raw`(?:南北组|言洛组?|龙墨|乐正兄妹|龙牙|清弦) ?ai${Z}|(?<![\u4e00-\u9fff])(?:言/?)?[洛绫](?:/?[洛绫言尘])* ?ai${Z}|${A}ai ?[洛绫](?![a-z\u4e00-\u9fff])|${A}saki ?ai${Z}|フリモメン ?ai${Z}|(?:起复|起礼) ?ai${Z}|起氏双子|${A}ai ?艾灵`;
/** A real voicebank with "AI" in its name. */
const AI_VOICEBANK = anyOf([
  `${VOICEBANK} ?ai${Z}|${A}ai ?${VOICEBANK}|${KIRITAN}|${AI_VOICEBANK_ALIAS}`,
]);
/** Named together with AI singing, these mean a synthesizer, not conversion. */
const SYNTH_SOFTWARE = anyOf([
  `neutrino|open ?utau|${A}svp${Z}|synth ?v|cevio|voisona|调教|调声`,
]);
const VOICE_CHANGER = anyOf([`so-?vits|${A}(?:rvc|ddsp)${Z}|变声器`]);

const hasVocalSynthWord = (text: string) =>
  [NAME, GENERIC, PRODUCER, CUT_UP_VOICE, AMBIGUOUS].some((p) => p.test(text));

/** Whether the title or description say that a person sings. */
export function namesHumanSinging(
  video: Pick<VideoData, "title" | "description">,
): boolean {
  return HUMAN_SINGING.test(
    `${normalize(video.title)} ; ${normalize(video.description)}`,
  );
}

/** Whether the title, tags or description name a voicebank, engine or community. */
export function namesVirtualSinger(
  video: Pick<VideoData, "title" | "tag" | "description">,
): boolean {
  return NAME.test(
    withoutCampaigns(
      `${normalize(video.title)} ; ${normalize(video.tag)} ; ${normalize(video.description)}`,
    ),
  );
}

/**
 * The kind of video that is never collected, whatever it names: an instrumental
 * performance of a vocal-synth song, or a cover made by AI voice conversion.
 */
export function excludedKind(
  video: Pick<VideoData, "title" | "tag" | "description">,
): "instrumental" | "ai_voice_conversion" | undefined {
  const title = normalize(video.title);
  const tag = normalize(video.tag);
  const description = normalize(video.description);
  const titleAndTag = `${title} ; ${tag.replace(MUSIC_TAG, " ")}`;
  // 人力 is a song cut together from recordings of a voice, and is collected.
  if (titleAndTag.includes("人力")) return undefined;
  const text = `${titleAndTag} ; ${description}`;
  const everything = `${title} ; ${tag} ; ${description}`;

  const engine = SYNTH_ENGINE.test(text);
  const conversion =
    CONVERSION_SOFTWARE.test(text) ||
    (CONVERSION_WORDS.test(text) && !engine && !AI_VOICEBANK.test(titleAndTag));

  const namedInTitle = (part: string) =>
    NAME.test(withoutCampaigns(part)) || AMBIGUOUS_ENGINE.test(part);
  const voicebankSongOrDance = () =>
    !PLAYING_TITLE.test(title.replace(SONG_NAMES, " ")) &&
    (AI_VOICEBANK.test(titleAndTag) ||
      DANCE_OR_LYRICS.test(titleAndTag) ||
      TUNING_CREDIT.test(`${title} ; ${description}`) ||
      (ORIGINAL_SONG.test(title) && namedInTitle(title)));

  if (
    hasVocalSynthWord(withoutCampaigns(everything)) &&
    PERFORMANCE.test(titleAndTag.replace(SONG_NAMES, " ")) &&
    !HUMAN_SINGING.test(`${title} ; ${description}`) &&
    !SUNG.test(text.replace(ORIGINAL_CREDIT, " ")) &&
    !TUNED.test(text) &&
    !conversion &&
    !GEAR_REVIEW.test(title) &&
    !KIRITAN_TITLE.test(title) &&
    !voicebankSongOrDance() &&
    !(title.match(FEATURING) ?? []).some(namedInTitle)
  )
    return "instrumental";

  if (
    (conversion ||
      (AI_TITLE.test(title.replace(NOT_AI_VOICE, " ")) &&
        !engine &&
        !AI_VOICEBANK.test(title))) &&
    !SYNTH_SOFTWARE.test(everything) &&
    (VOICE_CHANGER.test(everything) || !namedInTitle(title))
  )
    return "ai_voice_conversion";
  return undefined;
}

/**
 * - `accept`: names a voicebank, an engine or the community.
 * - `unsure`: may be related, for example only the producer is named, or the
 *   voicebank only as the singer of the background music.
 * - `reject`: no evidence, or a kind that `excludedKind` names.
 */
export function classifyVocalSynth(
  video: Pick<
    VideoData,
    "tid_v2" | "type_id" | "title" | "tag" | "description"
  >,
): "accept" | "unsure" | "reject" {
  if (excludedKind(video)) return "reject";
  // type_id names the zone only when there is no tid_v2.
  const inCategory = video.tid_v2
    ? video.tid_v2 === VOCAL_SYNTH_TID_V2
    : video.type_id === VOCAL_SYNTH_TYPE;
  const title = normalize(video.title);
  const titleAndTag = `${title} ; ${normalize(video.tag)}`;
  const description = normalize(video.description);
  const everything = `${titleAndTag} ; ${description}`;
  const text = withoutCampaigns(everything);
  const aiVoice = AI_VOICE.test(everything);

  if (NAME.test(withoutCampaigns(titleAndTag))) {
    if (!aiVoice) return "accept";
    return NAME.test(withoutCampaigns(title)) && !AI_VOICE_SOFTWARE.test(text)
      ? "accept"
      : "unsure";
  }
  if (NAME.test(text)) {
    if (aiVoice) return "unsure";
    return inCategory || CREDIT.test(description) || SOFTWARE.test(description)
      ? "accept"
      : "unsure";
  }

  // A video can have a `tid_v2` of the general music zone and still be in the
  // category VOCALOID·UTAU, which is enough beside a singer credit.
  if (video.type_id === VOCAL_SYNTH_TYPE && SINGER_BRACKET.test(title))
    return aiVoice ? "unsure" : "accept";

  const weakAiVoice = inCategory ? "unsure" : "reject";
  if (GENERIC.test(text)) {
    if (aiVoice) return weakAiVoice;
    if (TUNING.test(text.replace(UPLOAD_FORM, " ")))
      return inCategory ? "accept" : "unsure";
    if (!VIRTUAL_SINGER.test(text)) return "reject";
    return inCategory && (AMBIGUOUS_ENGINE.test(text) || SOFTWARE.test(text))
      ? "accept"
      : "unsure";
  }
  if (PRODUCER.test(text)) return aiVoice ? weakAiVoice : "unsure";
  if (CUT_UP_VOICE.test(text)) return "unsure";
  if (AMBIGUOUS.test(text)) {
    if (aiVoice) return weakAiVoice;
    return inCategory && AMBIGUOUS_ENGINE.test(text) ? "accept" : "reject";
  }
  return "reject";
}

/*
 * Intake from zones that are not about virtual singers asks for a trace of one.
 * Wrongly rejecting a song costs more than keeping an unrelated video, so the
 * marks below are looser than the evidence `classifyVocalSynth` accepts.
 */

/** An everyday-word name on a singer or software line, or beside an engine. */
const EVERYDAY_NAME_CREDIT = anyOf([
  String.raw`(?:(?<!原)演唱|(?<!原)歌手|歌姬|歌者|(?<!原)vocal|(?<!原)唱|(?<![原词作])歌|声库|音源|声源|引擎|软件)[ \t]*[:/][ \t]*@?[^\n:/;,]{0,12}?${EVERYDAY_NAME}`,
  `${A}(?:sv|ace|utau|x ?studio|cevio) ?${EVERYDAY_NAME}`,
  `${EVERYDAY_NAME} ?(?:sv${Z}|ai${Z})`,
]);
/** "Synthesizer V" as it is often misspelt. */
const MISSPELT_ENGINE = anyOf([
  `${A}s[iy]nt?h?[a-z]{0,3}[sz][a-z]{0,4}r ?v${Z}`,
]);
/** The technique of cutting a song together from recordings of a voice. */
const CUT_UP_WORD = anyOf([
  "人力(?!资源|車|车|发电|成本|物力)|活字(?:乱|亂|印)刷?",
]);
/** Voices of memes and cartoon characters, made to sing other songs. */
const MEME_VOICE = anyOf([
  `哈基米|曼波|咕咕嘎嘎|凑企鹅|叮咚鸡|王小桃|耄耋|鹅企|🐧|音 ?mad|otomad|鬼畜|电棍|原曲不使用|葛平|${A}otto(?!man)`,
]);
/** Voicebanks that the name patterns lack. */
const MORE_VOICEBANKS = anyOf(["彩澄|デフォ子"]);
/** The description names the video that this one is based on. */
const SOURCE_VIDEO = anyOf([
  String.raw`(?:本家|原曲|原版|原作|原创|原：|bgm|参考|描改自)[^\n]{0,20}?(?:bv1[0-9a-z]{9}|${A}sm\p{Nd}{6,}|youtu)`,
]);
/** An original for the voicebank 永夜, or a lyric-writing entry. */
const SONG_WRITING = anyOf(["永夜原创|填词向"]);

const SONG_TITLES = new Set(songTitles);
const BRACKETED = /[([【（〔［][^)\]】）〕］]*[)\]】）〕］]/gu;
const SUBTITLE_SEPARATOR = new RegExp(`[${SPACE}]-[${SPACE}]|/|;`, "u");
const IGNORED_IN_TITLE = new RegExp(`[${SPACE}_.'’。,，、!！?？♡♥★☆~]+`, "gu");

/** The keys under which `songTitles.json` may list a song. */
function songKeys(name: string): string[] {
  const bare = normalize(name).replace(BRACKETED, " ");
  return [bare, bare.split(SUBTITLE_SEPARATOR)[0]].map((part) =>
    part.replace(IGNORED_IN_TITLE, ""),
  );
}

/** A song whose name has a voicebank or producer, or which is a known title. */
const isVirtualSingerSong = (name: string) =>
  classifyVocalSynth({
    type_id: 0,
    title: name,
    tag: "",
    description: "",
  }) !== "reject" || songKeys(name).some((key) => SONG_TITLES.has(key));

/**
 * Whether nothing about a video points to a virtual singer: its title, tags,
 * description and the songs matched to its audio. The kinds that `excludedKind`
 * names count as having a trace: the export rule leaves them out, not this one.
 */
export function lacksVirtualSingerTrace(
  video: Pick<
    VideoData,
    "tid_v2" | "type_id" | "title" | "tag" | "description" | "matchedSongs"
  >,
): boolean {
  if (excludedKind(video) || classifyVocalSynth(video) !== "reject")
    return false;
  const description = normalize(video.description);
  const text = `${normalize(video.title)} ; ${normalize(video.tag)} ; ${description}`;
  const withoutMusicTags = text.replace(MUSIC_TAG, " ");
  return !(
    EVERYDAY_NAME_CREDIT.test(withoutMusicTags) ||
    MISSPELT_ENGINE.test(withoutMusicTags) ||
    CUT_UP_WORD.test(text) ||
    MEME_VOICE.test(text) ||
    MORE_VOICEBANKS.test(text) ||
    SONG_WRITING.test(text) ||
    SOURCE_VIDEO.test(description) ||
    video.matchedSongs?.some(isVirtualSingerSong)
  );
}
