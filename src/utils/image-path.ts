const RESERVED_WIN_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** Sanitize a category/directory segment identically across main & renderer processes. */
export function sanitizeImageDirName(name: string): string {
  const cleaned = (name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '')
  if (!cleaned) return '未分类'
  if (RESERVED_WIN_NAMES.test(cleaned) || cleaned.startsWith('.') || cleaned.toLowerCase() === '__macosx') {
    return '_' + cleaned
  }
  return cleaned
}
