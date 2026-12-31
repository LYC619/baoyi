import type { Category } from '../../../src/types'
export const VIDEO_FALLBACK_CATEGORY = '其他'
export const HENTAI_CATEGORY_ID = 'video-hentai'
export const HENTAI_CATEGORY = '里番'
export const VIDEO_CATEGORIES: Category[] = [
  { id: 'video-movie', name: '电影', description: '单部电影', icon: 'film', sort_order: 1, show_in_all: true },
  { id: 'video-series', name: '剧集', description: '连续剧与多集作品', icon: 'tv', sort_order: 2, show_in_all: true },
  { id: 'video-other', name: '其他', description: '短视频、录屏与个人影像', icon: 'inbox', sort_order: 3, show_in_all: true },
  { id: 'video-audio', name: '音频', description: '音乐、播客、有声书和录音', icon: 'music', sort_order: 4, show_in_all: false },
  { id: HENTAI_CATEGORY_ID, name: HENTAI_CATEGORY, description: '成人动画作品', icon: 'flame', sort_order: 5, show_in_all: false }
]
export const VIDEO_CORE_TYPES = VIDEO_CATEGORIES.map(category => category.name)
export function videoTypeFields(category: string): { media_kind: 'video' | 'audio' | 'other'; video_type?: 'movie' | 'series' } {
  if (category === '音频') return { media_kind: 'audio' }
  if (category === '其他') return { media_kind: 'other' }
  if (category === '电影') return { media_kind: 'video', video_type: 'movie' }
  if (category === '剧集') return { media_kind: 'video', video_type: 'series' }
  return { media_kind: 'video' }
}
export const VIDEO_TAGS = ['剧情', '喜剧', '动作', '科幻', '悬疑', '恐怖', '爱情', '战争', '武侠', '犯罪', '传记', '合家欢']
