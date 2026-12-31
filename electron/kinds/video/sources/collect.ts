import type { SqlDb } from '../../../services/storage/schema.ts'
import type { VideoItem } from '../../../../src/types/video.ts'
import type { VideoSourceCollectInput, VideoSourceDetail } from '../../../../src/types/video-source.ts'
import { upsertRemoteVideo } from '../db.ts'
import { stripSourceErrorPrefix } from './contract.ts'
import type { VideoSourceRegistry } from './registry.ts'

export interface CollectOutcome {
  resourceId: string
  created: boolean
  storageState: VideoItem['storage_state']
  item: VideoItem
  detailEnriched?: boolean
  detailWarning?: string
}

/**
 * 将在线视频加入影视库为同体双态 remote 记录（支持直接指定分类、分组与标签）。
 * 幂等去重：同源同 ID 不会创建重复卡片，始终保留同一个 resource.id。
 */
export function collectOnlineVideo(db: SqlDb, input: VideoSourceCollectInput): CollectOutcome {
  const res = upsertRemoteVideo(db, {
    sourceId: input.sourceId,
    remoteId: input.itemId,
    title: input.title,
    originalTitle: input.originalTitle,
    description: input.description,
    originalDescription: input.originalDescription,
    coverUrl: input.coverUrl,
    thumbnailUrl: input.thumbnailUrl,
    playUrl: input.playUrl,
    pageUrl: input.pageUrl,
    studio: input.studio,
    hanimeTags: input.hanimeTags,
    category: input.category,
    collectionName: input.collectionName,
    tags: input.tags,
    year: input.year,
    rating: input.rating,
    durationSec: input.durationSec,
    releaseDate: input.releaseDate,
    publishedAt: input.publishedAt,
    videoType: input.videoType,
    notes: input.notes,
    episodes: (input.episodes ?? []).map((ep) => ({
      remoteId: ep.id,
      season: ep.season,
      episode: ep.episode,
      title: ep.title,
      originalTitle: ep.originalTitle,
      displayLabel: ep.displayLabel,
      description: ep.description,
      originalDescription: ep.originalDescription,
      studio: ep.studio,
      tags: ep.tags,
      pageUrl: ep.pageUrl,
      coverUrl: ep.coverUrl,
      thumbnailUrl: ep.thumbnailUrl,
      durationSec: ep.durationSec,
      releaseDate: ep.releaseDate,
      publishedAt: ep.publishedAt
    }))
  })
  return { resourceId: res.id, created: res.created, storageState: res.item.storage_state ?? 'remote', item: res.item }
}

function mergeDetailIntoCollectInput(input: VideoSourceCollectInput, detail: VideoSourceDetail): VideoSourceCollectInput {
  const mergedTags = [...new Set([...(detail.tags ?? []), ...(input.tags ?? [])])].slice(0, 50)
  const mergedHanimeTags = [...new Set([...(detail.hanimeTags ?? (input.sourceId === 'hanime' ? detail.tags ?? [] : [])), ...(input.hanimeTags ?? [])])].slice(0, 120)
  const episodes = detail.episodes?.length ? detail.episodes : input.episodes
  return {
    ...input,
    title: detail.title || input.title,
    originalTitle: detail.originalTitle || input.originalTitle,
    description: detail.description || input.description,
    originalDescription: detail.originalDescription || input.originalDescription || (input.sourceId === 'hanime' ? detail.description : undefined),
    coverUrl: detail.coverUrl || input.coverUrl,
    thumbnailUrl: detail.thumbnailUrl || input.thumbnailUrl,
    pageUrl: detail.pageUrl || input.pageUrl,
    studio: detail.studio || detail.artist || input.studio,
    hanimeTags: mergedHanimeTags.length ? mergedHanimeTags : undefined,
    tags: mergedTags,
    year: detail.year || input.year,
    rating: detail.rating || input.rating,
    durationSec: detail.durationSec || input.durationSec,
    releaseDate: detail.releaseDate || input.releaseDate,
    publishedAt: detail.publishedAt || input.publishedAt,
    videoType: detail.videoType || (episodes && episodes.length > 1 ? 'series' : input.videoType),
    episodes
  }
}

function needsDetailEnrichment(input: VideoSourceCollectInput): boolean {
  if (input.skipDetailFetch) return false
  const sid = String(input.sourceId ?? '').trim().toLowerCase()
  if (!sid || sid.startsWith('catalogue:')) return false
  if (sid === 'hanime') {
    const hasRich = Boolean(
      (input.originalDescription || input.description) &&
      input.hanimeTags?.length &&
      input.episodes?.length
    )
    return !hasRich
  }
  return !input.description || !input.episodes?.length
}

/**
 * 加入影视库前自动调用 source.detail(itemId) 补齐完整元数据（简介、厂牌、全量标签、分集占位、封面等）。
 * 详情拉取失败时如实降级落库并返回 detailWarning，绝不静默吞错。
 */
export async function collectOnlineVideoWithDetail(
  db: SqlDb,
  registry: Pick<VideoSourceRegistry, 'detail'> | null | undefined,
  input: VideoSourceCollectInput
): Promise<CollectOutcome> {
  let enrichedInput = input
  let detailEnriched = false
  let detailWarning: string | undefined

  if (registry && needsDetailEnrichment(input)) {
    try {
      const detail = await registry.detail(input.sourceId, input.itemId)
      enrichedInput = mergeDetailIntoCollectInput(input, detail)
      detailEnriched = true
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err ?? '')
      detailWarning = stripSourceErrorPrefix(raw) || '未能拉取完整详情，已按列表信息入库'
    }
  }

  const outcome = collectOnlineVideo(db, enrichedInput)
  return {
    ...outcome,
    detailEnriched,
    ...(detailWarning ? { detailWarning } : {})
  }
}

/**
 * 批量收藏在线视频入库（共享所选分类、分组与标签），单条失败不中断其余条目并如实汇总。
 */
export function collectOnlineVideosBatch(
  db: SqlDb,
  items: VideoSourceCollectInput[],
  shared?: { category?: string; collectionName?: string; tags?: string[] }
): {
  collected: Array<{ sourceId: string; itemId: string; resourceId: string; created: boolean; storageState: VideoItem['storage_state'] }>
  failed: Array<{ sourceId: string; itemId: string; title: string; error: string }>
} {
  if (!Array.isArray(items) || !items.length || items.length > 200) {
    throw new Error('请选择 1 到 200 部作品进行批量收藏')
  }
  const collected: Array<{ sourceId: string; itemId: string; resourceId: string; created: boolean; storageState: VideoItem['storage_state'] }> = []
  const failed: Array<{ sourceId: string; itemId: string; title: string; error: string }> = []
  for (const item of items) {
    try {
      const mergedTags = [...new Set([...(item.tags ?? []), ...(shared?.tags ?? [])])]
      const outcome = collectOnlineVideo(db, {
        ...item,
        category: shared?.category || item.category,
        collectionName: shared?.collectionName !== undefined ? shared.collectionName : item.collectionName,
        tags: mergedTags
      })
      collected.push({
        sourceId: item.sourceId,
        itemId: item.itemId,
        resourceId: outcome.resourceId,
        created: outcome.created,
        storageState: outcome.storageState
      })
    } catch (err) {
      failed.push({
        sourceId: item.sourceId,
        itemId: item.itemId,
        title: item.title || item.itemId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
  return { collected, failed }
}

/**
 * 批量收藏在线视频并逐条补抓完整详情（单条详情失败如实降级并汇总 warnings，不中断其余条目）。
 */
export async function collectOnlineVideosBatchWithDetail(
  db: SqlDb,
  registry: Pick<VideoSourceRegistry, 'detail'> | null | undefined,
  items: VideoSourceCollectInput[],
  shared?: { category?: string; collectionName?: string; tags?: string[] }
): Promise<{
  collected: Array<{ sourceId: string; itemId: string; resourceId: string; created: boolean; storageState: VideoItem['storage_state']; detailWarning?: string }>
  failed: Array<{ sourceId: string; itemId: string; title: string; error: string }>
  warnings: string[]
}> {
  if (!Array.isArray(items) || !items.length || items.length > 200) {
    throw new Error('请选择 1 到 200 部作品进行批量收藏')
  }
  const collected: Array<{ sourceId: string; itemId: string; resourceId: string; created: boolean; storageState: VideoItem['storage_state']; detailWarning?: string }> = []
  const failed: Array<{ sourceId: string; itemId: string; title: string; error: string }> = []
  const warnings: string[] = []
  for (const item of items) {
    try {
      const mergedTags = [...new Set([...(item.tags ?? []), ...(shared?.tags ?? [])])]
      const outcome = await collectOnlineVideoWithDetail(db, registry, {
        ...item,
        category: shared?.category || item.category,
        collectionName: shared?.collectionName !== undefined ? shared.collectionName : item.collectionName,
        tags: mergedTags
      })
      if (outcome.detailWarning) {
        warnings.push(`${item.title || item.itemId}：${outcome.detailWarning}`)
      }
      collected.push({
        sourceId: item.sourceId,
        itemId: item.itemId,
        resourceId: outcome.resourceId,
        created: outcome.created,
        storageState: outcome.storageState,
        ...(outcome.detailWarning ? { detailWarning: outcome.detailWarning } : {})
      })
    } catch (err) {
      failed.push({
        sourceId: item.sourceId,
        itemId: item.itemId,
        title: item.title || item.itemId,
        error: stripSourceErrorPrefix(err instanceof Error ? err.message : String(err))
      })
    }
  }
  return { collected, failed, warnings }
}
