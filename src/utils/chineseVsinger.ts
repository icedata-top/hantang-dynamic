import {
  excludedKind,
  namesHumanSinging,
  normalize,
  withoutCampaigns,
} from "./vocalSynth";

/**
 * Whether a video, and an uploader, are clearly about Chinese virtual singers
 * (中V). Pure functions: the caller brings the stored rows.
 */

export interface ChineseVsingerVideo {
  title: string | null;
  tag: string | null;
  description?: string | null;
  /** The row of `video_content_labels` for this video, when there is one. */
  label?: {
    isSong: string | null;
    isVirtualSinger: string | null;
    isChineseVirtualSingerSong: boolean | null;
  } | null;
}

/**
 * `labeled`: the content label says a virtual singer sings a Chinese song.
 * `named`: the title or a tag names a Chinese virtual singer or 中V.
 */
export type ChineseVsingerEvidence = "labeled" | "named" | null;

/** Names that mean nothing else; everyday words such as 星尘 need context. */
const CHINESE_NAME = new RegExp(
  [
    "洛天依|(?<![今昨明那这每当聊白几半整一])天依|(?<![a-z])luo ?tian ?yi",
    "(?<![语方宣发谣诺誓预寓留格名序断产传])言和(?![行语论文解我你他]|平)",
    "乐正绫|樂正綾|阿绫|乐正龙牙|樂正龍牙|yuezheng ?(?:ling|longya)",
    "墨清弦|徵羽摩柯|徴羽摩柯|诗岸|陈水若|龙澄清岚|幻晓伊|夏语遥|青溯|东方栀子",
    "星尘(?=infinity|minus|ai|调|翻|原创|v4|sv| ?cover)|星尘 ?(?:infinity|minus)|永夜 ?minus",
    "中国虚拟歌手|中文虚拟歌手|(?<![a-z])中v(?![a-z])|(?<![a-z])vsinger",
  ].join("|"),
  "u",
);

export function chineseVsingerVideo(
  video: ChineseVsingerVideo,
): ChineseVsingerEvidence {
  const text = {
    title: video.title ?? "",
    tag: video.tag ?? "",
    description: video.description ?? "",
  };
  // Instrumental performances and AI voice conversions are never collected.
  if (excludedKind(text)) return null;
  const { label } = video;
  if (label?.isChineseVirtualSingerSong) return "labeled";
  // A song that a person sings, whatever it names as its source.
  if (label?.isSong === "是" && label.isVirtualSinger === "否") return null;
  if (!label && namesHumanSinging(text)) return null;
  const named = withoutCampaigns(
    `${normalize(text.title)} ; ${normalize(text.tag)}`,
  );
  return CHINESE_NAME.test(named) ? "named" : null;
}

/** The newest uploads that stand for what an uploader posts now. */
export const RECENT_UPLOADS = 10;

export interface ChineseVsingerCreator {
  total: number;
  chinese: number;
  share: number;
  recentTotal: number;
  recentShare: number;
  /** At least two 中V uploads, and at least half of all and of recent ones. */
  qualifies: boolean;
}

/** `videos` are all known uploads of one uploader, in any order. */
export function chineseVsingerCreator(
  videos: ReadonlyArray<{
    pubdate: number | null;
    evidence: ChineseVsingerEvidence;
  }>,
): ChineseVsingerCreator {
  const count = (list: typeof videos) =>
    list.filter((video) => video.evidence !== null).length;
  const recent = [...videos]
    .sort((a, b) => (b.pubdate ?? 0) - (a.pubdate ?? 0))
    .slice(0, RECENT_UPLOADS);
  const chinese = count(videos);
  const share = videos.length ? chinese / videos.length : 0;
  const recentShare = recent.length ? count(recent) / recent.length : 0;
  return {
    total: videos.length,
    chinese,
    share,
    recentTotal: recent.length,
    recentShare,
    qualifies: chinese >= 2 && share >= 0.5 && recentShare >= 0.5,
  };
}
