import type { SqlDb } from '../../../services/storage/schema.ts'
import type { VideoSourceRegistry } from './registry.ts'
import type { VideoSourceEpisode } from '../../../../src/types/video-source.ts'
import { getVideo, getEpisode, updateVideo } from '../db.ts'
import { getVideoWorkLibrary, reconcileVideoDirectoryMissing } from '../library.ts'
import { bindVideoSource, registerVideoContent } from '../registration.ts'
import { fillEpisodeDetails } from '../episode-details.ts'
import { resolveRemoteIdentityForWork } from '../remote-path.ts'

type Identity = { sourceId: string; remoteId: string }
export function episodeOrigin(db: SqlDb, id: string, episodeId: string) {
  const work = resolveRemoteIdentityForWork(db, id)
  const ref = db
    .prepare(
      `SELECT provider,external_id FROM video_sources WHERE resource_id=? AND episode_id=?
    AND scope='episode' ORDER BY confirmed DESC,provider=? DESC LIMIT 1`
    )
    .get(id, episodeId, work?.sourceId || '') as
    | { provider: string; external_id: string }
    | undefined
  const sourceId = ref?.provider || work?.sourceId
  if (!sourceId) throw new Error('请先关联来源，再刷新资料')
  const remoteId =
    sourceId === 'hanime' && ref
      ? ref.external_id
      : work?.sourceId === sourceId
        ? work.remoteId
        : ''
  if (!remoteId) throw new Error('找不到这一集对应的作品，请核对来源')
  return { sourceId, remoteId, episodeCode: ref?.external_id }
}

export async function refreshSourceDetail(
  db: SqlDb,
  registry: Pick<VideoSourceRegistry, 'detail'>,
  id: string,
  episodeId = '',
  attach?: Identity
) {
  const identity = attach || episodeOrigin(db, id, episodeId)
  const { sourceId, remoteId } = identity
  const detail = await registry.detail(sourceId, remoteId)
  const item = getVideo(db, id)
  if (!item || (episodeId && getEpisode(db, episodeId)?.resource_id !== id))
    throw new Error('作品已变化，请重新打开详情')
  if (attach) {
    if (
      resolveRemoteIdentityForWork(db, id) ||
      db.prepare('SELECT 1 FROM video_sources WHERE resource_id=?').get(id)
    )
      throw new Error('作品已有来源，请重新打开详情')
    if (
      db
        .prepare(
          `SELECT 1 FROM video_sources WHERE provider=? COLLATE NOCASE AND external_id=? COLLATE NOCASE AND (scope='work' OR provider='hanime')
      UNION ALL SELECT 1 FROM video_meta WHERE remote_source_id=? COLLATE NOCASE AND remote_id=? COLLATE NOCASE`
        )
        .get(sourceId, remoteId, sourceId, remoteId)
    )
      throw new Error('此来源已关联其他作品，请先核对片名')
  } else if (JSON.stringify(episodeOrigin(db, id, episodeId)) !== JSON.stringify(identity))
    throw new Error('来源已变化，请重新打开详情')
  const library = getVideoWorkLibrary(db, id)
  const episodes: VideoSourceEpisode[] = detail.episodes.length
    ? detail.episodes
    : [{ id: remoteId, episode: 1, title: detail.title, pageUrl: detail.pageUrl }]
  const edited = new Set(item.user_edited)
  const warnings: string[] = []
  db.exec('SAVEPOINT video_source_detail')
  try {
    const work = {
      provider: sourceId,
      externalId: remoteId,
      scope: 'work' as const,
      pageUrl: detail.pageUrl || '',
      evidence: 'confirmed' as const
    }
    bindVideoSource(db, id, work)
    const epSource = (ep: VideoSourceEpisode) => ({
      ...work,
      scope: 'episode' as const,
      externalId: ep.id,
      pageUrl: ep.pageUrl || work.pageUrl
    })
    if (attach && !library.contents.length && library.assets.some((a) => a.role === 'video')) {
      if (episodes.length > 1) throw new Error('本地文件没有集号，请先整理集数再关联这部剧集')
      registerVideoContent(db, {
        resourceId: id,
        title: item.name_zh || item.file_name,
        items: [
          {
            title: episodes[0].title,
            order: 1,
            sources: [epSource(episodes[0])],
            files: library.assets
              .filter((a) => a.role === 'video')
              .map((a) => ({ path: a.path, size: a.file_size }))
          }
        ]
      })
    }
    for (const local of library.contents) {
      if (episodeId && local.id !== episodeId) continue
      const ref = local.sources.find((s) => s.provider === sourceId && s.scope === 'episode')
      const matches = episodes.filter((ep) =>
        ref
          ? ep.id === ref.externalId
          : (library.contents.length === 1 && episodes.length === 1) ||
            ((ep.season ?? 0) === local.season && ep.episode === local.episode)
      )
      const ep = matches.length === 1 ? matches[0] : undefined
      if (episodeId && !ep?.description) warnings.push('当前来源未提供单集简介')
      if (!ep) continue
      bindVideoSource(db, id, epSource(ep), local.id)
      fillEpisodeDetails(db, local.id, {
        ...ep,
        sourceUrl: ep.pageUrl || detail.pageUrl,
        posterSource: ep.coverUrl,
        thumbnailSource: ep.thumbnailUrl,
        airDate: ep.releaseDate
      })
    }
    if (!episodeId)
      updateVideo(
        db,
        id,
        {
          description: (!edited.has('description') && detail.description) || undefined,
          name_en: (!edited.has('name_en') && detail.originalTitle) || undefined,
          year: (!edited.has('year') && detail.year) || undefined,
          rating: (!edited.has('rating') && detail.rating) || undefined,
          tags:
            !edited.has('tags') && detail.tags.length
              ? [...new Set([...item.tags, ...detail.tags])]
              : undefined,
          remote_cover_url: detail.coverUrl || undefined,
          poster_source: (!item.poster_path && detail.coverUrl) || undefined,
          hanime_id: sourceId === 'hanime' ? remoteId : undefined
        },
        false
      )
    reconcileVideoDirectoryMissing(db, id)
    db.exec('RELEASE video_source_detail')
    return {
      item: getVideo(db, id),
      episode: episodeId ? getEpisode(db, episodeId) : null,
      warnings
    }
  } catch (error) {
    db.exec('ROLLBACK TO video_source_detail')
    db.exec('RELEASE video_source_detail')
    throw error
  }
}
