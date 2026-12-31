import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { remuxToMp4 } from './ffmpeg.ts'
import type { SqlDb } from '../../../services/storage/schema.ts'
import type { VideoDownloadJob, VideoJobItem, VideoJobRetry } from '../../../../src/types/video-workflow.ts'
import type { VideoSourceBatchDownloadInput } from '../../../../src/types/video-source.ts'
import { sanitizeSniffHeaders } from '../../../services/network/web-media-sniffer.ts'
import { isPrivateOrLoopbackHost } from '../../../services/network/url-policy.ts'
import type { WebStreamDownloadInput } from '../../../../src/types/web-browser.ts'
import type { VideoSourceRegistry } from '../sources/registry.ts'
import { collectOnlineVideo } from '../sources/collect.ts'
import { getVideo, updateVideo } from '../db.ts'
import { reserveWorkDirectory, safeWorkFolderName, writeBundleFiles } from '../bundle.ts'
import { registerVideoContent } from '../registration.ts'
import { createVideoJobStore } from './jobs.ts'
import { safeDownloadError, type TransferOptions, type TransferResult } from './transfer.ts'
import type { HlsProgress } from './hls.ts'
import { HENTAI_CATEGORY, VIDEO_FALLBACK_CATEGORY } from '../taxonomy.ts'
import { isHanimeHost, isHanimeMediaCdnHost } from '../../../services/hanime/hanime-network-rules.ts'
import { verifyDecodableImageFile } from '../../../services/media/artwork-files.ts'

export interface UnifiedDownloadDeps {
  db: SqlDb
  registry: VideoSourceRegistry
  downloadsDirectory: () => string
  strictQuality?: () => boolean
  /** 普通 HTTP 直链下载 */
  transferDirect: (options: Omit<TransferOptions, 'fetch'>, sourceId: string) => Promise<TransferResult>
  /** Hanime 专属直连/CDN77 回退下载 */
  transferHanime: (options: Omit<TransferOptions, 'fetch'>) => Promise<TransferResult>
  /** HLS (.m3u8) 分片下载与封装 */
  transferHls: (options: {
    url: string
    destination: string
    headers: Record<string, string>
    sourceId: string
    signal: AbortSignal
    onProgress: (p: HlsProgress) => void
  }) => Promise<{ destination: string; warnings: string[] }>
  /** 可选 FFmpeg 定位函数，用于 B 站等音视频双轨 .m4s 流无损混流封装 */
  locateFfmpeg?: () => string
  savePoster?: (url: string, directory: string, signal?: AbortSignal, referer?: string, sourceId?: string) => Promise<string>
  onChange?: (job: VideoDownloadJob) => void
  onLibraryChange?: (resourceId: string) => void
  onRegistered?: (resourceId:string,file:string)=>void
}

interface UnifiedJobMeta {
  sourceId: string
  itemId: string
  collectionName?: string
  tags?: string[]
  episodeMap: Record<string, { episodeId: string; order: number; title: string; pageUrl?: string; coverUrl?: string; thumbnailUrl?: string }>
  directStream?: {
    url: string
    audioUrl?: string
    format: 'hls' | 'mp4' | 'dash'
    headers: Record<string, string>
    pageUrl?: string
    label?: string
  }
}

const filePresent = (file: string): boolean => {
  try {
    return !!file && fs.statSync(file).isFile() && fs.statSync(file).size > 0
  } catch {
    return false
  }
}

/**
 * 统一保存到本地工作流：合并所有 VideoSource（Hanime / JAVDB / VideoObject / JS 插件 / MacCMS / TVBox / crawler.v3）
 * 的单条与批量下载管道；下载保存到本地后原地升级已有 remote 记录（保持 resource.id 不变），并同步写入 baoyi.json。
 */
export function createUnifiedVideoDownloadWorkflow(deps: UnifiedDownloadDeps) {
  const store = createVideoJobStore(deps.db, (job) => job.id.startsWith('unified-'))
  store.interrupt()
  const jobs = new Map(store.list().map((j) => [j.id, j]))
  const metaMap = new Map<string, UnifiedJobMeta>()
  const queue: string[] = []
  const active = new Map<string, AbortController>()
  let pumping: Promise<void> | null = null

  const changed = (job: VideoDownloadJob) => {
    job.updatedAt = Date.now()
    store.save(job)
    try {
      deps.onChange?.(structuredClone(job))
    } catch {
      /* best-effort */
    }
  }

  function list(): VideoDownloadJob[] {
    return [...jobs.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((j) => structuredClone(j))
  }

  /**
   * 批量入队下载（支持直接指定目标分类、分组、标签与保存根目录）。
   * 若作品尚未入库，会先建一条同体双态 remote 记录锁定分类/分组/标签，保存到本地后原地升级为 partial/local。
   */
  async function enqueueBatch(input: VideoSourceBatchDownloadInput): Promise<{
    jobs: VideoDownloadJob[]
    failed: Array<{ sourceId: string; itemId: string; title: string; error: string }>
  }> {
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100) {
      throw new Error('请选择 1 到 100 部作品加入下载队列')
    }
    const createdJobs: VideoDownloadJob[] = []
    const failed: Array<{ sourceId: string; itemId: string; title: string; error: string }> = []
    const root = input.root && path.isAbsolute(input.root) ? path.resolve(input.root) : deps.downloadsDirectory()

    for (const entry of input.items) {
      try {
        const manifest = deps.registry.getManifest(entry.sourceId)
        let episodes: Array<{
          id: string
          episode: number
          title: string
          originalTitle?: string
          description?: string
          originalDescription?: string
          studio?: string
          tags?: string[]
          coverUrl?: string
          thumbnailUrl?: string
          durationSec?: number
          releaseDate?: number
          publishedAt?: number
          pageUrl?: string
        }> = []
        let description = entry.description || ''
        let originalDescription = ''
        let originalTitle = ''
        let coverUrl = entry.coverUrl || ''
        let thumbnailUrl = ''
        let pageUrl = entry.pageUrl || ''
        let studio = ''
        let hanimeTags: string[] = []
        let year = 0
        let rating = 0
        let durationSec = 0
        let releaseDate = 0
        let publishedAt = 0
        let tags = [...new Set([...(entry.tags ?? []), ...(input.tags ?? [])])]
        let title = entry.title || entry.itemId

        // 优先拉一次详情拿齐剧集清单与完整元数据（使收藏与下载资料完整度完全一致）
        try {
          const detail = await deps.registry.detail(entry.sourceId, entry.itemId)
          title = detail.title || title
          originalTitle = detail.originalTitle || ''
          description = detail.description || description
          originalDescription = detail.originalDescription || ''
          coverUrl = detail.coverUrl || coverUrl
          thumbnailUrl = detail.thumbnailUrl || ''
          pageUrl = detail.pageUrl || pageUrl
          studio = detail.studio || detail.artist || ''
          hanimeTags = detail.hanimeTags ?? (manifest.id === 'hanime' ? detail.tags ?? [] : [])
          year = detail.year || 0
          rating = detail.rating || 0
          durationSec = detail.durationSec || 0
          releaseDate = detail.releaseDate || 0
          publishedAt = detail.publishedAt || 0
          tags = [...new Set([...detail.tags, ...tags])]
          episodes = detail.episodes.map((ep, idx) => ({
            id: ep.id,
            episode: ep.episode || idx + 1,
            title: ep.title || `第 ${idx + 1} 集`,
            originalTitle: ep.originalTitle,
            description: ep.description,
            originalDescription: ep.originalDescription,
            studio: ep.studio || studio || undefined,
            tags: ep.tags,
            coverUrl: ep.coverUrl,
            thumbnailUrl: ep.thumbnailUrl,
            durationSec: ep.durationSec,
            releaseDate: ep.releaseDate,
            publishedAt: ep.publishedAt,
            pageUrl: ep.pageUrl
          }))
        } catch {
          episodes = (entry.episodeIds?.length ? entry.episodeIds : [entry.itemId]).map((epId, idx) => ({
            id: epId,
            episode: idx + 1,
            title: entry.episodeIds?.length ? `${title} · 第 ${idx + 1} 集` : title,
            pageUrl
          }))
        }

        if (!episodes.length) episodes = (entry.episodeIds?.length ? entry.episodeIds : [entry.itemId]).map((id, idx) => ({ id, episode: idx + 1, title, pageUrl }))
        const selectedEpisodes = entry.episodeIds?.length
          ? episodes.filter((e) => entry.episodeIds!.includes(e.id))
          : episodes
        if (!selectedEpisodes.length || (entry.episodeIds?.length && selectedEpisodes.length !== new Set(entry.episodeIds).size)) throw new Error('所选剧集已不在当前片单中，请刷新后重新选择')
        const targetEpisodes = selectedEpisodes

        // 先按同体双态登记（若已在库则复用同一个 resource.id 并合并分类/分组/标签）
        const category = manifest.contentRating === 'adult' && manifest.id === 'hanime'
          ? HENTAI_CATEGORY
          : input.category || '其他'
        const collected = collectOnlineVideo(deps.db, {
          sourceId: manifest.id,
          itemId: entry.itemId,
          title,
          originalTitle: originalTitle || undefined,
          description,
          originalDescription: originalDescription || undefined,
          coverUrl,
          thumbnailUrl: thumbnailUrl || undefined,
          pageUrl,
          playUrl: entry.playUrl,
          studio: studio || undefined,
          hanimeTags: hanimeTags.length ? hanimeTags : undefined,
          year: year || undefined,
          rating: rating || undefined,
          durationSec: durationSec || undefined,
          releaseDate: releaseDate || undefined,
          publishedAt: publishedAt || undefined,
          category,
          collectionName: input.collectionName,
          tags,
          videoType: episodes.length > 1 ? 'series' : 'movie',
          episodes: episodes.map((e) => ({
            id: e.id,
            episode: e.episode,
            title: e.title,
            originalTitle: e.originalTitle,
            description: e.description,
            originalDescription: e.originalDescription,
            studio: e.studio,
            tags: e.tags,
            coverUrl: e.coverUrl,
            thumbnailUrl: e.thumbnailUrl,
            durationSec: e.durationSec,
            releaseDate: e.releaseDate,
            publishedAt: e.publishedAt,
            pageUrl: e.pageUrl
          }))
        })
        deps.onLibraryChange?.(collected.resourceId)

        const existingDir = deps.db
          .prepare('SELECT directory_path, bundle_id, root FROM video_directories WHERE resource_id = ?')
          .get(collected.resourceId) as { directory_path: string; bundle_id: string; root: string } | undefined

        const jobId = 'unified-' + randomUUID()
        const episodeMap: UnifiedJobMeta['episodeMap'] = {}
        const jobItems: VideoJobItem[] = targetEpisodes.map((ep) => {
          episodeMap[ep.id] = { episodeId: ep.id, order: ep.episode, title: ep.title, pageUrl: ep.pageUrl, coverUrl: ep.coverUrl, thumbnailUrl: ep.thumbnailUrl }
          return {
            videoCode: ep.id,
            title: ep.title,
            order: ep.episode,
            path: '',
            sourceLabel: input.sourceLabel || '',
            transfer: 'pending',
            metadata: 'pending',
            registration: 'pending',
            receivedBytes: 0,
            totalBytes: 0,
            error: '',
            warnings: []
          }
        })

        const job: VideoDownloadJob = {
          id: jobId,
          resourceId: collected.resourceId,
          bundleId: existingDir?.bundle_id || '',
          title,
          category,
          videoCode: entry.itemId,
          root: existingDir?.root || root,
          directory: existingDir?.directory_path || '',
          sourceLabel: input.sourceLabel || '',
          strictQuality: deps.strictQuality?.() ?? false,
          register: true,
          status: 'queued',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          message: '已加入下载队列',
          description,
          posterUrl: coverUrl,
          posterPath: getVideo(deps.db, collected.resourceId)?.poster_path || '',
          sources: [
            {
              provider: manifest.id,
              externalId: entry.itemId,
              scope: 'work',
              pageUrl,
              evidence: 'confirmed'
            }
          ],
          warnings: [],
          items: jobItems
        }

        metaMap.set(jobId, {
          sourceId: manifest.id,
          itemId: entry.itemId,
          collectionName: input.collectionName,
          tags,
          episodeMap
        })
        jobs.set(jobId, job)
        changed(job)
        queue.push(jobId)
        createdJobs.push(structuredClone(job))
      } catch (err) {
        failed.push({
          sourceId: entry.sourceId,
          itemId: entry.itemId,
          title: entry.title || entry.itemId,
          error: safeDownloadError(err)
        })
      }
    }

    schedule()
    return { jobs: createdJobs, failed }
  }

  /**
   * 网页嗅探直链/HLS 下载并入库：跳过 VideoSource 适配器解析，直接以捕获的流地址与防盗链请求头走统一 FFmpeg/直链下载与入库流程。
   */
  async function enqueueDirectStream(input: WebStreamDownloadInput): Promise<VideoDownloadJob> {
    const rawUrl = String(input.url || '').trim()
    if (!/^https?:\/\//i.test(rawUrl)) throw new Error('媒体流地址无效，仅支持 HTTP(S) 链接')
    const parsed = new URL(rawUrl)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('媒体流地址无效，不支持含账号密码的链接')
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      throw new Error('已拦截指向本机或内网地址的媒体流下载请求')
    }
    const validateOptionalHttpUrl = (candidate: unknown): string => {
      const value = typeof candidate === 'string' ? candidate.trim() : ''
      if (!value || !/^https?:\/\//i.test(value)) return ''
      try {
        const u = new URL(value)
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || isPrivateOrLoopbackHost(u.hostname)) return ''
        return u.href
      } catch {
        return ''
      }
    }
    const safePageUrl = validateOptionalHttpUrl(input.pageUrl)
    const safeCoverUrl = validateOptionalHttpUrl(input.coverUrl)
    const safeAudioUrl = validateOptionalHttpUrl(input.audioUrl)
    const title = String(input.title || '').trim() || parsed.hostname
    const category = String(input.category || '').trim() || '其他'
    const tags = Array.isArray(input.tags) ? input.tags.map(t => String(t).trim()).filter(Boolean) : []
    const root = input.root && path.isAbsolute(input.root) ? path.resolve(input.root) : deps.downloadsDirectory()
    const itemId = 'sniff-' + randomUUID().slice(0, 12)
    const streamFormat: 'hls' | 'mp4' | 'dash' =
      input.streamType === 'hls' || /\.m3u8(?:\?|$)/i.test(rawUrl) ? 'hls'
      : input.streamType === 'dash' || /\.mpd(?:\?|$)/i.test(rawUrl) ? 'dash'
      : 'mp4'
    if (streamFormat === 'dash') {
      throw new Error('暂不支持直接下载 DASH（.mpd）分片流，请在页面切换到 m3u8 或 mp4 流后重试')
    }
    const headers = sanitizeSniffHeaders(input.headers)
    if (!headers.Referer && safePageUrl) {
      headers.Referer = safePageUrl
    }

    const collected = collectOnlineVideo(deps.db, {
      sourceId: 'web-sniff',
      itemId,
      title,
      coverUrl: safeCoverUrl,
      playUrl: rawUrl,
      pageUrl: safePageUrl,
      category,
      collectionName: input.collectionName,
      tags,
      videoType: 'movie',
      episodes: [{ id: itemId, episode: 1, title, pageUrl: safePageUrl }]
    })
    deps.onLibraryChange?.(collected.resourceId)

    const jobId = 'unified-' + randomUUID()
    const label = streamFormat === 'hls' ? 'HLS (m3u8)' : 'MP4'
    const job: VideoDownloadJob = {
      id: jobId,
      resourceId: collected.resourceId,
      bundleId: '',
      title,
      category,
      videoCode: itemId,
      root,
      directory: '',
      sourceLabel: label,
      strictQuality: false,
      register: true,
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      message: '已加入网页嗅探下载队列',
      description: '',
      posterUrl: safeCoverUrl,
      posterPath: getVideo(deps.db, collected.resourceId)?.poster_path || '',
      sources: [{ provider: 'web-sniff', externalId: itemId, scope: 'work', pageUrl: safePageUrl, evidence: 'confirmed' }],
      warnings: [],
      items: [{
        videoCode: itemId,
        title,
        order: 1,
        path: '',
        sourceLabel: label,
        transfer: 'pending',
        metadata: 'pending',
        registration: 'pending',
        receivedBytes: 0,
        totalBytes: 0,
        error: '',
        warnings: []
      }]
    }
    metaMap.set(jobId, {
      sourceId: 'web-sniff',
      itemId,
      collectionName: input.collectionName,
      tags,
      episodeMap: { [itemId]: { episodeId: itemId, order: 1, title, pageUrl: safePageUrl } },
      directStream: { url: rawUrl, ...(safeAudioUrl ? { audioUrl: safeAudioUrl } : {}), format: streamFormat, headers, pageUrl: safePageUrl, label }
    })
    jobs.set(jobId, job)
    changed(job)
    queue.push(jobId)
    schedule()
    return structuredClone(job)
  }

  async function runJob(job: VideoDownloadJob, signal: AbortSignal): Promise<void> {
    const meta = metaMap.get(job.id)
    const sourceId = meta?.sourceId || job.sources[0]?.provider || ''
    const itemId = meta?.itemId || job.videoCode
    job.status = 'running'
    job.message = '正在准备下载'
    changed(job)

    try {
      if (!job.directory) {
        const categoryPart = safeWorkFolderName((job.category || VIDEO_FALLBACK_CATEGORY).trim() || VIDEO_FALLBACK_CATEGORY)
        const resolvedGroup = (meta?.collectionName ?? (job.resourceId ? getVideo(deps.db, job.resourceId)?.collection_name : '') ?? '').trim()
        const groupPart = resolvedGroup ? safeWorkFolderName(resolvedGroup) : ''
        const targetParent = groupPart ? path.join(job.root, categoryPart, groupPart) : path.join(job.root, categoryPart)
        const reserved = reserveWorkDirectory(targetParent, job.title, job.videoCode)
        job.directory = reserved.directory
        job.bundleId = reserved.bundleId
        if (reserved.warning) job.warnings.push(reserved.warning)
      }
      fs.mkdirSync(job.directory, { recursive: true })

      const existingPosterValid =
        filePresent(job.posterPath) && (await verifyDecodableImageFile(job.posterPath)).ok
      if (!existingPosterValid) job.posterPath = ''
      const fallbackCoverUrl =
        job.posterUrl ||
        Object.values(meta?.episodeMap || {}).find((ep) => ep.coverUrl || ep.thumbnailUrl)?.coverUrl ||
        Object.values(meta?.episodeMap || {}).find((ep) => ep.thumbnailUrl)?.thumbnailUrl ||
        ''
      if (fallbackCoverUrl && !job.posterUrl) job.posterUrl = fallbackCoverUrl
      if (job.posterUrl && !job.posterPath && deps.savePoster) {
        try {
          job.posterPath = await deps.savePoster(job.posterUrl, job.directory, signal, job.sources[0]?.pageUrl, sourceId)
          if (job.resourceId && job.posterPath) {
            updateVideo(deps.db, job.resourceId, { poster_path: job.posterPath, poster_source: job.posterUrl })
          }
        } catch (err) {
          job.warnings.push('封面暂未缓存：' + safeDownloadError(err))
        }
      }

      for (const item of job.items) {
        signal.throwIfAborted()
        if (item.transfer === 'complete' && item.registration === 'complete') continue
        if (job.retryStage === 'registration' && item.transfer !== 'complete') continue
        item.error = ''
        const transfer = async () => {
          item.transfer = 'running'
          job.message = `正在解析并下载：${item.title}`
          changed(job)
          let targetUrl = ''
          let chosenFormat: 'hls' | 'mp4' | 'dash' | 'other' = 'mp4'
          let chosenExt = 'mp4'
          let chosenLabel = '默认画质'
          let chosenHeaders: Record<string, string> = {}
          let resolvedPageUrl: string | undefined

          if (meta?.directStream) {
            targetUrl = meta.directStream.url
            chosenFormat = meta.directStream.format
            chosenExt = chosenFormat === 'hls' || chosenFormat === 'dash' ? 'mp4' : 'mp4'
            chosenLabel = meta.directStream.label || '嗅探流'
            chosenHeaders = meta.directStream.headers
            resolvedPageUrl = meta.directStream.pageUrl
          } else {
            const play = await deps.registry.playback(sourceId, itemId, item.videoCode, signal)
            const preference = job.sourceLabel.trim().toLowerCase()
            const preferred = preference && play.qualities.find(q => q.label.trim().toLowerCase() === preference)
            if (preference && !preferred && job.strictQuality) throw new Error(`没有所选画质「${job.sourceLabel}」，请更换画质后下载`)
            const chosen = preferred || play.qualities[0] || {
                label: '默认画质',
                url: play.videoUrl,
                format: play.format,
                extension: 'mp4',
                headers: play.headers
              }
            if (preference && !preferred) {
              const warning = `${item.title}：没有「${job.sourceLabel}」，已改用「${chosen.label}」`
              if (!job.warnings.includes(warning)) job.warnings.push(warning)
            }
            const rawUrl = play.videoUrl
            // play.qualities 里的 url 若被代理改写过 baoyi://media-proxy，则回退使用 play.videoUrl 直链（下载层需要真实上游 URL）
            targetUrl = chosen.upstreamUrl || (/^https?:\/\//i.test(chosen.url) ? chosen.url : rawUrl)
            chosenFormat = chosen.format === 'hls' ? 'hls' : 'mp4'
            chosenExt = chosen.format === 'hls' ? 'mp4' : chosen.extension || 'mp4'
            chosenLabel = chosen.label
            chosenHeaders = chosen.headers ?? play.headers ?? {}
            resolvedPageUrl = play.pageUrl
          }

          const fileName = `${safeWorkFolderName(item.title)} [${safeWorkFolderName(item.videoCode).slice(-8)}].${chosenExt}`
          const destination = path.join(job.directory, fileName)
          item.sourceLabel = chosenLabel

          if (chosenFormat === 'dash' || /\.mpd(?:\?|$)/i.test(targetUrl)) {
            throw new Error('暂不支持直接下载 DASH（.mpd）分片流，请切换 m3u8 或 mp4 线路后重试')
          }
          if (chosenFormat === 'hls' || /\.m3u8(?:\?|$)/i.test(targetUrl)) {
            const hlsRes = await deps.transferHls({
              url: targetUrl,
              destination,
              headers: chosenHeaders,
              sourceId,
              signal,
              onProgress: (p) => {
                if (!p.checkingCache) {
                  item.receivedBytes = p.receivedBytes
                  item.totalBytes = p.totalBytes
                }
                item.transferMessage = p.message
                item.bytesPerSecond = p.bytesPerSecond
                changed(job)
              }
            })
            item.path = hlsRes.destination
            item.warnings.push(...hlsRes.warnings)
          } else if (meta?.directStream?.audioUrl) {
            const ffmpeg = deps.locateFfmpeg?.() || ''
            if (!ffmpeg) {
              throw new Error('双轨音视频混流需要 FFmpeg；请先在「设置 → 影视 → 下载与缓存」中配置 ffmpeg.exe')
            }
            const suffix = randomUUID().slice(0, 8)
            const videoTemp = `${destination}.${suffix}.v.m4s.part`
            const audioTemp = `${destination}.${suffix}.a.m4s.part`
            const muxTemp = `${destination}.${suffix}.mux.mp4.part`
            try {
              job.message = `正在下载视频轨：${item.title}`
              changed(job)
              const vRes = await deps.transferDirect({
                url: targetUrl,
                destination: videoTemp,
                referer: chosenHeaders.Referer || resolvedPageUrl || targetUrl,
                headers: chosenHeaders,
                signal,
                onProgress: (p) => {
                  item.receivedBytes = p.receivedBytes
                  item.totalBytes = p.totalBytes
                  item.bytesPerSecond = p.bytesPerSecond
                  changed(job)
                }
              }, sourceId)
              job.message = `正在下载音频轨：${item.title}`
              changed(job)
              await deps.transferDirect({
                url: meta.directStream.audioUrl,
                destination: audioTemp,
                referer: chosenHeaders.Referer || resolvedPageUrl || targetUrl,
                headers: chosenHeaders,
                allowAudioMime: true,
                signal,
                onProgress: () => {}
              }, sourceId)
              job.message = `正在混流封装 MP4：${item.title}`
              changed(job)
              await remuxToMp4(ffmpeg, [vRes.destination, audioTemp], muxTemp, signal)
              try {
                fs.linkSync(muxTemp, destination)
              } catch (err) {
                const code = (err as NodeJS.ErrnoException).code
                if (code === 'EEXIST') throw new Error('目标文件已存在，未覆盖：' + path.basename(destination))
                if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(code ?? '')) {
                  fs.copyFileSync(muxTemp, destination, fs.constants.COPYFILE_EXCL)
                } else {
                  throw err
                }
              }
              const finalSize = fs.statSync(destination).size
              item.path = destination
              item.receivedBytes = finalSize
              item.totalBytes = finalSize
            } finally {
              for (const tmp of [videoTemp, audioTemp, muxTemp]) {
                try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* best-effort */ }
              }
            }
          } else {
            const host = (() => { try { return new URL(targetUrl).hostname } catch { return '' } })()
            const useHanime = sourceId === 'hanime' || isHanimeHost(host) || isHanimeMediaCdnHost(host)
            const transferFn = useHanime
              ? deps.transferHanime
              : (opts: Omit<TransferOptions, 'fetch'>) => deps.transferDirect(opts, sourceId)
            const res = await transferFn({
              url: targetUrl,
              destination,
              referer: chosenHeaders.Referer || resolvedPageUrl || targetUrl,
              headers: chosenHeaders,
              signal,
              onProgress: (p) => {
                item.receivedBytes = p.receivedBytes
                item.totalBytes = p.totalBytes
                item.bytesPerSecond = p.bytesPerSecond
                changed(job)
              }
            })
            item.path = res.destination
            item.receivedBytes = res.receivedBytes
            item.totalBytes = res.totalBytes
            item.warnings.push(...res.warnings)
          }

          item.transfer = 'complete'
          item.metadata = 'complete'
          return resolvedPageUrl
        }
        try {
          const downloaded = item.transfer === 'complete' && filePresent(item.path)
          if (!downloaded && job.retryStage === 'registration') {
            item.transfer = 'failed'
            throw new Error('已下载的文件不在原位置，请检查保存目录后重试剩余视频')
          }
          const pageUrl = downloaded ? undefined : await transfer()
          item.registration = 'running'
          changed(job)

          // 原地登记：绑定同一个 resourceId，升级 storage_state (remote -> partial -> local)
          const existing = job.resourceId ? getVideo(deps.db, job.resourceId) : null
          const isSeries = (existing?.video_type === 'series') || job.items.length > 1
          const epSource = {
            provider: sourceId,
            externalId: item.videoCode,
            scope: 'episode' as const,
            pageUrl: meta?.episodeMap[item.videoCode]?.pageUrl || pageUrl || job.sources[0]?.pageUrl || '',
            evidence: 'confirmed' as const
          }

          const epMeta = meta?.episodeMap[item.videoCode]
          if (!job.posterPath && deps.savePoster && epMeta?.coverUrl) {
            try {
              job.posterUrl = job.posterUrl || epMeta.coverUrl
              job.posterPath = await deps.savePoster(epMeta.coverUrl, job.directory, signal, epMeta.pageUrl || job.sources[0]?.pageUrl, sourceId)
              if (job.resourceId && job.posterPath) {
                updateVideo(deps.db, job.resourceId, { poster_path: job.posterPath, poster_source: job.posterUrl })
              }
            } catch { /* best-effort */ }
          }
          let epPosterPath = ''
          let epThumbPath = ''
          if (deps.savePoster && epMeta?.coverUrl) {
            try {
              if (epMeta.coverUrl === job.posterUrl && job.posterPath && filePresent(job.posterPath)) {
                epPosterPath = job.posterPath
              } else {
                epPosterPath = await deps.savePoster(epMeta.coverUrl, job.directory, signal, epMeta.pageUrl || pageUrl, sourceId)
              }
            } catch { /* best-effort */ }
          }
          if (deps.savePoster && epMeta?.thumbnailUrl && epMeta.thumbnailUrl !== epMeta.coverUrl) {
            try {
              epThumbPath = await deps.savePoster(epMeta.thumbnailUrl, job.directory, signal, epMeta.pageUrl || pageUrl, sourceId)
            } catch { /* best-effort */ }
          }

          const regResult = registerVideoContent(deps.db, {
            resourceId: job.resourceId || undefined,
            videoType: isSeries ? 'series' : 'movie',
            bundleId: job.bundleId || undefined,
            directory: job.directory,
            root: job.root,
            title: job.title,
            description: job.description,
            category: job.category,
            tags: meta?.tags ?? existing?.tags ?? [],
            posterPath: job.posterPath,
            posterSource: job.posterUrl,
            sources: job.sources,
            metadataState: 'complete',
            items: [
              {
                title: item.title,
                order: item.order,
                number: item.order,
                season: 0,
                posterPath: epPosterPath || undefined,
                posterSource: epMeta?.coverUrl || undefined,
                thumbnailPath: epThumbPath || undefined,
                thumbnailSource: epMeta?.thumbnailUrl || undefined,
                sources: [epSource],
                files: [{ path: item.path, quality: item.sourceLabel, size: item.receivedBytes || fs.statSync(item.path).size }]
              }
            ]
          })
          job.resourceId = regResult.resourceId
          job.bundleId = regResult.bundleId
          if (meta?.collectionName) {
            updateVideo(deps.db, job.resourceId, { collection_name: meta.collectionName })
          }

          // 写入标准 baoyi.json 清单
          try {
            writeBundleFiles({
              videoType: isSeries ? 'series' : 'movie',
              directory: job.directory,
              bundleId: job.bundleId,
              title: job.title,
              description: job.description,
              category: job.category,
              tags: meta?.tags ?? existing?.tags ?? [],
              sources: job.sources,
              poster: { path: job.posterPath, source: job.posterUrl },
              files: job.items
                .filter((it) => it.transfer === 'complete' && filePresent(it.path))
                .map((it) => ({
                  path: it.path,
                  title: it.title,
                  order: it.order,
                  quality: it.sourceLabel,
                  size: it.receivedBytes,
                  sources: [{ provider: sourceId, externalId: it.videoCode, scope: 'episode', pageUrl: meta?.episodeMap[it.videoCode]?.pageUrl || job.sources[0]?.pageUrl || '', evidence: 'confirmed' }]
                }))
            })
          } catch (bundleErr) {
            item.warnings.push('清单待补：' + safeDownloadError(bundleErr))
          }

          item.registration = 'complete'
          deps.onLibraryChange?.(job.resourceId)
          deps.onRegistered?.(job.resourceId,item.path)
          changed(job)
        } catch (itemErr) {
          item.error = safeDownloadError(itemErr)
          if (item.transfer === 'running') item.transfer = 'failed'
          if (item.registration === 'running') item.registration = 'failed'
          changed(job)
          if (signal.aborted) throw itemErr
        }
      }

      const succeeded = job.items.filter((i) => i.registration === 'complete').length
      if (job.items.length > 0 && succeeded === job.items.length) {
        job.status = 'success'
        job.message = '已下载并入库'
      } else if (succeeded > 0) {
        job.status = 'partial'
        job.message = `已完成 ${succeeded}/${job.items.length} 项，其余可重试`
      } else {
        job.status = 'failed'
        job.message = job.items[0]?.error || '下载失败'
      }
    } catch (err) {
      job.status = signal.aborted ? 'cancelled' : 'failed'
      job.message = signal.aborted ? '已取消下载，已完成的文件保留' : safeDownloadError(err)
    }
    delete job.retryStage
    changed(job)
  }

  function retry(id: string, stage: VideoJobRetry): VideoDownloadJob {
    const job = jobs.get(id)
    if (!job || job.status === 'queued' || job.status === 'running') throw new Error('该任务不可重试或仍在处理中')
    if (stage === 'metadata') throw new Error('请在作品详情中刷新资料')
    const targets = job.items.filter(item => stage === 'registration'
      ? item.transfer === 'complete' && item.registration !== 'complete' : item.transfer !== 'complete')
    if (!targets.length) throw new Error('没有需要重试的内容，请刷新下载记录')
    if ([...jobs.values()].some(other => other.resourceId === job.resourceId && ['queued', 'running'].includes(other.status)
      && other.items.some(item => targets.some(target => item.videoCode === target.videoCode)))) throw new Error('这些内容已在其他下载任务中，请等待当前任务结束')
    const directory = deps.db.prepare('SELECT directory_path, root FROM video_directories WHERE resource_id = ?').get(job.resourceId) as {directory_path:string;root:string} | undefined
    if (directory && directory.directory_path !== job.directory) {
      const saved = store.list().find(value => value.id === id)
      if (saved?.directory !== directory.directory_path) throw new Error('作品目录已变化，请从作品详情重新下载')
      Object.assign(job, saved)
    }
    job.retryStage = stage
    job.status = 'queued'
    job.message = '已加入下载队列'
    changed(job)
    queue.push(id)
    schedule()
    return structuredClone(job)
  }

  function schedule(): void {
    if (pumping) return
    pumping = (async () => {
      try {
        while (queue.length > 0) {
          const id = queue.shift()!
          const job = jobs.get(id)
          if (!job || job.status !== 'queued') continue
          const controller = new AbortController()
          active.set(id, controller)
          try {
            await runJob(job, controller.signal)
          } finally {
            active.delete(id)
          }
        }
      } finally {
        pumping = null
        if (queue.length > 0) schedule()
      }
    })()
  }

  function cancel(id: string): boolean {
    const job = jobs.get(id)
    if (!job) return false
    const idx = queue.indexOf(id)
    if (idx >= 0) queue.splice(idx, 1)
    const ctrl = active.get(id)
    if (ctrl) {
      ctrl.abort()
      return true
    }
    if (job.status === 'queued') {
      job.status = 'cancelled'
      job.message = '已取消排队'
      changed(job)
      return true
    }
    return false
  }

  function dismiss(id: string): boolean {
    const job = jobs.get(id)
    if (!job || job.status === 'running' || job.status === 'queued') return false
    jobs.delete(id)
    metaMap.delete(id)
    store.remove(id)
    return true
  }

  async function stop(): Promise<void> {
    for (const id of [...queue]) cancel(id)
    for (const ctrl of active.values()) ctrl.abort()
    await pumping?.catch(() => { /* best-effort */ })
  }

  function clearHistory(): void {
    if (queue.length || active.size) throw new Error('请先结束下载任务')
    jobs.clear()
    metaMap.clear()
  }
  return { list, enqueueBatch, enqueueDirectStream, retry, cancel, dismiss, clearHistory, stop }
}
