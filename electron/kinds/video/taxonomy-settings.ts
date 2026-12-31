import { transaction } from '../../workspace/validation.ts'
import type { SqlDb } from '../../services/storage/schema.ts'
import { updateEpisode, updateVideo } from './db.ts'
import type { VideoTaxonomy, VideoTaxonomyEdit } from '../../../src/types/video-taxonomy.ts'

interface TaggedEpisode { id: string; resource_id: string; tags: string }
interface Row { id: string; name: string; collection_name: string; tags: string; hanime_tags: string; parts: TaggedEpisode[] }
const parse = (value: string): string[] => JSON.parse(value || '[]')
function rows(db: SqlDb, hentai: boolean | 'video' | 'audio' | 'hentai', withEpisodes = true): Row[] {
  const adult = hentai === true || hentai === 'hentai'
  const audio = hentai === 'audio'
  const scope = `v.category ${adult ? '=' : '!='} ? ${adult ? '' : audio ? "AND v.media_kind='audio'" : "AND v.media_kind!='audio'"}`
  const works = db.prepare(`SELECT id, COALESCE(NULLIF(name_zh,''), NULLIF(name_en,''), file_name) AS name, collection_name, tags,
    ${adult ? 'hanime_tags' : "'[]'"} AS hanime_tags FROM video v WHERE ${scope} ORDER BY name`).all('里番') as Row[]
  for (const work of works) work.parts = []
  if (withEpisodes) {
    const byId = new Map(works.map(work => [work.id, work]))
    const parts = db.prepare(`SELECT e.id,e.resource_id,e.tags FROM episode e JOIN video v ON v.id=e.resource_id
      WHERE ${scope} AND e.tags!='[]'`).all('里番') as TaggedEpisode[]
    for (const part of parts) byId.get(part.resource_id)!.parts.push(part)
  }
  return works
}
export function videoTaxonomy(db: SqlDb, hentai: boolean | 'video' | 'audio' | 'hentai'): VideoTaxonomy {
  const works = rows(db, hentai), groups = new Map<string, number>(), tags = new Map<string, number>()
  for (const work of works) {
    groups.set(work.collection_name, (groups.get(work.collection_name) || 0) + 1)
    for (const tag of new Set([...parse(work.tags), ...parse(work.hanime_tags), ...work.parts.flatMap(episode => parse(episode.tags))])) tags.set(tag, (tags.get(tag) || 0) + 1)
  }
  const list = (counts: Map<string, number>) => [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  return { works: works.map(({ id, name }) => ({ id, name })), groups: list(groups), tags: list(tags) }
}
export function editVideoTaxonomy(db: SqlDb, edit: VideoTaxonomyEdit): number {
  if (!edit || !['groups', 'tags'].includes(edit.field) || (edit.from !== null && typeof edit.from !== 'string') || (edit.to !== null && (typeof edit.to !== 'string' || !edit.to.trim() || edit.to.trim().length > 80))) throw new Error('分组或标签名称无效')
  if (edit.from === null && (edit.to === null || !Array.isArray(edit.ids) || !edit.ids.length)) throw new Error('请先选择作品')
  return transaction(db, () => {
    const scope = edit.scope || edit.hentai
    const all = rows(db, scope, edit.field === 'tags' && edit.from !== null), target = edit.to?.trim() ?? null
    const ids = edit.from === null ? new Set(edit.ids) : null
    if (ids && [...ids].some(id => !all.some(work => work.id === id))) throw new Error('作品已变化或不属于当前设置范围，请刷新后重试')
    const replace = (value: string) => [...new Set(parse(value).flatMap(tag => tag === edit.from ? target === null ? [] : [target] : [tag]))]
    let changed = 0
    for (const work of all) {
      if (ids && !ids.has(work.id)) continue
      if (edit.field === 'groups') {
        if (!ids && work.collection_name !== edit.from) continue
        if (work.collection_name === (target || '')) continue
        updateVideo(db, work.id, { collection_name: target || '' }); changed++
      } else if (ids) {
        const tags = parse(work.tags)
        if (tags.includes(target!)) continue
        updateVideo(db, work.id, { tags: [...tags, target!] }); changed++
      } else {
        const parts = work.parts, tags = replace(work.tags)
        const matches = parse(work.tags).includes(edit.from!) || parse(work.hanime_tags).includes(edit.from!) || parts.some(part => parse(part.tags).includes(edit.from!))
        if (!matches || target === edit.from) continue
        updateVideo(db, work.id, { tags, ...(scope === true || scope === 'hentai' ? {hanime_tags: replace(work.hanime_tags)} : {}) })
        for (const part of parts) if (parse(part.tags).includes(edit.from!)) updateEpisode(db, part.id, { tags: replace(part.tags) })
        changed++
      }
    }
    if (edit.field === 'tags') {
      if (target) db.prepare("INSERT OR IGNORE INTO tags(name,kind,source,created_at) VALUES (?,'video','user',?)").run(target,Date.now())
      if (edit.from && !db.prepare(`SELECT 1 FROM video v WHERE EXISTS(SELECT 1 FROM json_each(v.tags) t WHERE t.value=?) OR EXISTS(SELECT 1 FROM json_each(v.hanime_tags) t WHERE t.value=?) OR EXISTS(SELECT 1 FROM episode e,json_each(e.tags) t WHERE e.resource_id=v.id AND t.value=?) LIMIT 1`).get(edit.from,edit.from,edit.from)) db.prepare("DELETE FROM tags WHERE kind='video' AND name=?").run(edit.from)
    }
    return changed
  })
}
