/**
 * 标签规范化、二级标签解析与按标签分组工具。
 *
 * 二级标签约定用 `/` 分隔，例如 `用途/C盘清理`。
 * 纯函数实现，渲染进程与主进程/自检均可直接导入。
 */

export const MAX_TAG_LENGTH = 40

export interface ParsedTag {
  raw: string
  parent: string
  child: string
  isNested: boolean
}

export interface TagGroup<T> {
  key: string
  label: string
  parent: string
  child: string
  ungrouped: boolean
  items: T[]
}

/**
 * 规范化单个标签：
 * - 全角斜杠 `／` 统一转为 `/`
 * - 去掉 `/` 两端多余空格，合并连续斜杠，去掉首尾斜杠
 * - 截断到 MAX_TAG_LENGTH
 */
export function normalizeTag(raw: string): string {
  const cleaned = String(raw ?? '')
    .replace(/／/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .join('/')
  return cleaned.slice(0, MAX_TAG_LENGTH).trim()
}

/** 将粘贴或输入的多个标签拆分并去重规范化 */
export function normalizeTagList(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of list) {
    const clean = normalizeTag(raw)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/** 拆解单个标签；含 `/` 时第一段为一级前缀，其余为二级名称 */
export function splitTag(tag: string): ParsedTag {
  const raw = normalizeTag(tag)
  const idx = raw.indexOf('/')
  if (idx > 0 && idx < raw.length - 1) {
    return {
      raw,
      parent: raw.slice(0, idx),
      child: raw.slice(idx + 1),
      isNested: true
    }
  }
  return {
    raw,
    parent: raw,
    child: '',
    isNested: false
  }
}

/** 从标签集合中提取所有出现过的一级前缀（按频次降序、中文拼音升序） */
export function extractTagPrefixes(tags: string[]): string[] {
  const counts = new Map<string, number>()
  for (const tag of tags) {
    const parsed = splitTag(tag)
    if (!parsed.isNested) continue
    counts.set(parsed.parent, (counts.get(parsed.parent) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([prefix]) => prefix)
}

/**
 * 按标签对条目分组。
 *
 * - 当 `prefix` 非空（如 `'用途'`）时：只按 `用途/*` 下的二级标签分组，
 *   没有该前缀标签的条目归入末尾的兜底组（`ungrouped: true`）。
 * - 当 `prefix` 为空（全部标签）时：按条目拥有的标签建组；
 *   二级标签排在普通标签前面，且同一前缀的二级标签相邻排列；
 *   没有任何标签的条目归入末尾兜底组。
 */
export function groupItemsByTag<T extends { tags: string[] }>(
  items: T[],
  prefix = ''
): TagGroup<T>[] {
  const cleanPrefix = normalizeTag(prefix)
  const map = new Map<string, TagGroup<T>>()
  const ungrouped: T[] = []

  for (const item of items) {
    const normalized = normalizeTagList(item.tags ?? [])
    const matched = cleanPrefix
      ? normalized.filter((tag) => {
          const parsed = splitTag(tag)
          return parsed.isNested && parsed.parent === cleanPrefix
        })
      : normalized

    if (matched.length === 0) {
      ungrouped.push(item)
      continue
    }

    for (const tag of matched) {
      const parsed = splitTag(tag)
      let group = map.get(tag)
      if (!group) {
        group = {
          key: tag,
          label: cleanPrefix && parsed.isNested ? parsed.child : tag,
          parent: parsed.isNested ? parsed.parent : '',
          child: parsed.isNested ? parsed.child : tag,
          ungrouped: false,
          items: []
        }
        map.set(tag, group)
      }
      group.items.push(item)
    }
  }

  const groups = [...map.values()].sort((a, b) => {
    const aNested = a.parent ? 0 : 1
    const bNested = b.parent ? 0 : 1
    if (aNested !== bNested) return aNested - bNested
    if (a.parent !== b.parent) return a.parent.localeCompare(b.parent, 'zh-CN')
    if (b.items.length !== a.items.length) return b.items.length - a.items.length
    return a.child.localeCompare(b.child, 'zh-CN')
  })

  if (ungrouped.length > 0) {
    groups.push({
      key: '__ungrouped__',
      label: '',
      parent: '',
      child: '',
      ungrouped: true,
      items: ungrouped
    })
  }

  return groups
}
