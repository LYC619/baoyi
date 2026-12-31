/**
 * 漫画杂项标签识别规则（展会编号、汉化组水印、超长纯数字 ID 等）。
 * 规则严格收窄，避免误伤有效标签（如 FF7/FF14、SC2、draw、2024 年份、【纯爱】、去码、中文翻译等）。
 */

const EVENT_TAG_RE =
  /^(?:c\s*\d{2,3}[a-z]?|cm\s*\d{2,3}|comiket\s*\d{1,3}|comic\s*1☆?\s*\d{1,3}|ff\s*[2-9]\d|pf\s*\d{2,3}|sc\s*[2-9]\d|例大祭\s*\d{1,3}|紅樓夢\s*\d{1,3}|红楼梦\s*\d{1,3}|芸カレ\s*\d{1,3}|砲雷撃戦\s*\d{1,3}|サンクリ\s*\d{1,3}|コミケ\s*\d{1,3}|comitia\s*\d{1,3})$/i

const SCANLATION_OR_WATERMARK_RE =
  /(?:^禁漫天堂$|^哔咔$|^嗶咔$|^哔咔漫画$|^嗶咔漫畫$|^绅士漫画$|^紳士漫畫$|^绅士仓库$|^紳士倉庫$|(?:汉化组|漢化組|翻译组|翻譯組|嵌字组|嵌字組|扫图组|掃圖組|个人汉化|個人漢化|个人重嵌|個人重嵌|无断转载|無断転載|梦之行踪|夢之行蹤|ce家族社)$|(?:空气系|空気系|脸肿|臉腫)(?:.{0,8}(?:汉化|漢化|组|組|☆|★))?$|(?:白杨|白楊|鸣凤|鳴鳳).{0,8}(?:汉化|漢化|组|組)$|(?:^|[\s_-])raws?$)/i

const BRACKETED_GROUP_RE =
  /^(?:\[[^\]]{1,40}\]|【[^】]{1,40}】|\([^)]{1,40}\)|（[^）]{1,40}）)$/

const BRACKETED_NOISE_HINT_RE =
  /(?:汉化|漢化|翻译组|翻譯組|社团|社團|嵌字|扫图|掃圖|制作组|製作組|机翻|機翻|comiket|c\d{2,3})/i

const LONG_NUMBER_RE = /^\d{5,}$/

export function isNoisyComicTag(raw: string): boolean {
  const tag = raw.trim()
  if (!tag) return true
  if (EVENT_TAG_RE.test(tag)) return true
  if (SCANLATION_OR_WATERMARK_RE.test(tag)) return true
  if (BRACKETED_GROUP_RE.test(tag) && BRACKETED_NOISE_HINT_RE.test(tag)) return true
  if (LONG_NUMBER_RE.test(tag)) return true
  return false
}

export function filterNoisyComicTags(tags: string[]): string[] {
  return tags.filter((tag) => !isNoisyComicTag(tag))
}
