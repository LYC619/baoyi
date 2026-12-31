import type {
  SubscriptionPreviewResult,
  SubscriptionPreviewSite,
  VideoSourceContentRating,
  VideoSourceSummary
} from '../../../../src/types/video-source.ts'
import { isPrivateOrLoopbackHost } from '../../../services/network/url-policy.ts'
import {
  convertHghubxPackage,
  decodeHghubxShareCode,
  isHghubxPackageObject,
  isHghubxShareCode,
  parseHghubxPackagesFromObject,
  unwrapHghubxDeepLink
} from './adapters/hghubx.ts'
import { buildMacCmsManifest, normalizeMacCmsApiUrl, probeMacCmsEndpoint, type MacCmsFetcher } from './adapters/maccms.ts'
import { parseTvBoxSubscriptionJson, tryDecodeSubscriptionPayload } from './adapters/tvbox.ts'
import type { VideoSourceRegistry } from './registry.ts'
import { inspectJsPluginCode } from './runtime/quickjs-sandbox.ts'

export type SmartImportDetectedKind =
  | 'hghubx-plugin'
  | 'tvbox-subscription'
  | 'maccms'
  | 'js-plugin'

export interface SmartImportResult {
  detectedKind: SmartImportDetectedKind
  imported: VideoSourceSummary[]
  rejected: Array<{ name: string; reason: string }>
  preview?: SubscriptionPreviewResult
}

export interface SmartImportDeps {
  registry: VideoSourceRegistry
  isHentaiHidden: () => boolean
  fetcher: MacCmsFetcher
}

export interface SmartImportInput {
  input: string
  name?: string
  contentRating?: VideoSourceContentRating
  /** 为 true 时，识别到多站订阅先返回候选列表供界面检查可用性勾选，不直接全量入库 */
  previewSubscription?: boolean
}

export function buildSubscriptionPreview(
  rawText: string,
  deps: Pick<SmartImportDeps, 'registry' | 'isHentaiHidden'>,
  contentRating?: VideoSourceContentRating
): SubscriptionPreviewResult {
  const parsed = parseTvBoxSubscriptionJson(rawText, contentRating)
  const installedIds = new Set(deps.registry.list(true).map((s) => s.id))
  const items: SubscriptionPreviewSite[] = []
  const rejected = [...parsed.rejected]
  for (const entry of parsed.accepted) {
    if (deps.isHentaiHidden() && entry.manifest.contentRating === 'adult') {
      rejected.push({ name: entry.manifest.name, reason: '已按隐私设置跳过成人分级站点' })
      continue
    }
    const origin = (() => {
      try {
        return new URL(entry.config.apiUrl).origin
      } catch {
        return entry.manifest.homeUrl || ''
      }
    })()
    items.push({
      id: entry.manifest.id,
      key: entry.manifest.id,
      name: entry.manifest.name,
      apiUrl: entry.config.apiUrl,
      origin,
      contentRating: entry.manifest.contentRating,
      installed: installedIds.has(entry.manifest.id)
    })
  }
  return {
    totalCount: parsed.accepted.length + parsed.rejected.length,
    items,
    rejected
  }
}

async function fetchRemoteText(url: string, fetcher: MacCmsFetcher): Promise<string> {
  const parsed = new URL(url)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('仅支持不含账号密码的 HTTP(S) 链接')
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('已拦截指向本机或内网的导入地址')
  }
  const res = await fetcher(parsed.href, {
    headers: { Accept: 'application/json, text/plain, application/javascript, */*' }
  })
  if (!res.ok) {
    throw new Error(`拉取远端资源失败（HTTP ${res.status}），请确认链接有效或检查网络代理`)
  }
  const text = await res.text()
  if (!text.trim()) throw new Error('远端地址返回内容为空')
  return text
}

function importSubscriptionText(
  rawText: string,
  deps: SmartImportDeps,
  contentRating?: VideoSourceContentRating,
  previewOnly?: boolean
): SmartImportResult {
  if (previewOnly) {
    const preview = buildSubscriptionPreview(rawText, deps, contentRating)
    return {
      detectedKind: 'tvbox-subscription',
      imported: [],
      rejected: preview.rejected,
      preview
    }
  }
  const parsed = parseTvBoxSubscriptionJson(rawText, contentRating)
  const imported: VideoSourceSummary[] = []
  const rejected = [...parsed.rejected]
  for (const item of parsed.accepted) {
    if (deps.isHentaiHidden() && item.manifest.contentRating === 'adult') {
      rejected.push({ name: item.manifest.name, reason: '已按隐私设置跳过成人分级站点' })
      continue
    }
    imported.push(
      deps.registry.savePlugin({
        manifest: item.manifest,
        codeOrConfig: JSON.stringify(item.config)
      })
    )
  }
  return { detectedKind: 'tvbox-subscription', imported, rejected }
}

function importHghubxPackages(
  packages: ReturnType<typeof parseHghubxPackagesFromObject>,
  deps: SmartImportDeps,
  contentRating?: VideoSourceContentRating
): SmartImportResult {
  const imported: VideoSourceSummary[] = []
  const rejected: Array<{ name: string; reason: string }> = []
  for (const pkg of packages) {
    const converted = convertHghubxPackage(pkg, contentRating)
    if (deps.isHentaiHidden() && converted.manifest.contentRating === 'adult') {
      rejected.push({ name: converted.manifest.name, reason: '已按隐私设置跳过成人分级插件' })
      continue
    }
    imported.push(
      deps.registry.savePlugin({
        manifest: converted.manifest,
        codeOrConfig: converted.code
      })
    )
  }
  if (!imported.length && rejected.length) {
    throw new Error('当前隐私设置已隐藏成人内容，无法启用该插件')
  }
  return { detectedKind: 'hghubx-plugin', imported, rejected }
}

/**
 * 统一智能导入：自动识别并分流 HGhubX 深链/口令/JSON 插件包、TVBox/MoonTV/Base58 订阅、
 * 单站 MacCMS v10 接口及单文件 JS 插件。
 */
export async function executeSmartImport(
  rawInput: SmartImportInput,
  deps: SmartImportDeps
): Promise<SmartImportResult> {
  const trimmed = String(rawInput.input ?? '').replace(/^﻿/, '').trim()
  if (!trimmed) {
    throw new Error('请粘贴链接、分享口令、JSON 订阅或 JS 插件内容')
  }

  // 1. HGhubX 深链：hghubx://import?url=...
  const deepLinkUrl = unwrapHghubxDeepLink(trimmed)
  if (deepLinkUrl) {
    const remoteText = await fetchRemoteText(deepLinkUrl, deps.fetcher)
    return executeSmartImport(
      {
        input: remoteText,
        name: rawInput.name,
        contentRating: rawInput.contentRating,
        previewSubscription: rawInput.previewSubscription
      },
      deps
    )
  }

  // 2. HGhubX 分享口令：hghubx-src:// 或 hghubx-bundle://
  if (isHghubxShareCode(trimmed)) {
    const pkgs = decodeHghubxShareCode(trimmed)
    return importHghubxPackages(pkgs, deps, rawInput.contentRating)
  }

  // 3. 单行 HTTP(S) 链接：拉取并按内容自动识别（HGhubX 包 / 订阅 / 单站 MacCMS / 远程 JS 插件）
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    const safeUrl = normalizeMacCmsApiUrl(trimmed)
    const remoteText = (await fetchRemoteText(safeUrl, deps.fetcher)).replace(/^﻿/, '').trim()

    // 3a. 远端返回 HGhubX 分享口令
    if (isHghubxShareCode(remoteText)) {
      return importHghubxPackages(decodeHghubxShareCode(remoteText), deps, rawInput.contentRating)
    }

    // 3b. 远端返回 JSON（可能是 HGhubX 插件包、多站订阅或单站 MacCMS）
    if (remoteText.startsWith('{')) {
      let jsonObj: unknown = null
      try {
        jsonObj = JSON.parse(remoteText.replace(/^\s*\/\/.*$/gm, ''))
      } catch {
        jsonObj = null
      }
      if (jsonObj && typeof jsonObj === 'object' && !Array.isArray(jsonObj)) {
        const rec = jsonObj as Record<string, unknown>
        if (isHghubxPackageObject(rec) || (Array.isArray(rec.sources) && rec.sources.some(isHghubxPackageObject))) {
          return importHghubxPackages(parseHghubxPackagesFromObject(rec), deps, rawInput.contentRating)
        }
        if (tryDecodeSubscriptionPayload(remoteText)) {
          return importSubscriptionText(remoteText, deps, rawInput.contentRating, rawInput.previewSubscription)
        }
        if (Array.isArray(rec.list) || Array.isArray(rec.class)) {
          const probe = await probeMacCmsEndpoint(safeUrl, deps.fetcher)
          if (probe.kind === 'subscription') {
            return importSubscriptionText(probe.rawText, deps, rawInput.contentRating, rawInput.previewSubscription)
          }
          const manifest = buildMacCmsManifest({
            kind: 'maccms',
            name: rawInput.name || new URL(safeUrl).hostname,
            apiUrl: safeUrl,
            contentRating: rawInput.contentRating ?? 'general',
            categories: probe.categories
          })
          if (deps.isHentaiHidden() && manifest.contentRating === 'adult') {
            throw new Error('当前隐私设置已隐藏成人内容，无法添加该视频源')
          }
          const saved = deps.registry.savePlugin({
            manifest,
            codeOrConfig: JSON.stringify({ apiUrl: safeUrl })
          })
          return { detectedKind: 'maccms', imported: [saved], rejected: [] }
        }
      }
    }

    // 3c. 远端返回 Base64 / Base58 订阅（例如 pz.v88.qzz.io?format=2）
    if (tryDecodeSubscriptionPayload(remoteText)) {
      return importSubscriptionText(remoteText, deps, rawInput.contentRating, rawInput.previewSubscription)
    }

    // 3d. 若地址像 MacCMS 接口（带 /provide/vod 或 ?ac=），再按 ac=list 严格探测一次
    if (/\/provide\/vod/i.test(safeUrl) || /[?&]ac=/i.test(safeUrl)) {
      const probe = await probeMacCmsEndpoint(safeUrl, deps.fetcher)
      if (probe.kind === 'subscription') {
        return importSubscriptionText(probe.rawText, deps, rawInput.contentRating, rawInput.previewSubscription)
      }
      const manifest = buildMacCmsManifest({
        kind: 'maccms',
        name: rawInput.name || new URL(safeUrl).hostname,
        apiUrl: safeUrl,
        contentRating: rawInput.contentRating ?? 'general',
        categories: probe.categories
      })
      if (deps.isHentaiHidden() && manifest.contentRating === 'adult') {
        throw new Error('当前隐私设置已隐藏成人内容，无法添加该视频源')
      }
      const saved = deps.registry.savePlugin({
        manifest,
        codeOrConfig: JSON.stringify({ apiUrl: safeUrl })
      })
      return { detectedKind: 'maccms', imported: [saved], rejected: [] }
    }

    // 3e. 远端返回单文件 JS 插件（排除 HTML 网页）
    if (!/^<!doctype|^<html/i.test(remoteText) && /\b(?:defineSource|module\.exports)\b/.test(remoteText)) {
      const manifest = await inspectJsPluginCode(remoteText)
      if (deps.isHentaiHidden() && manifest.contentRating === 'adult') {
        throw new Error('当前隐私设置已隐藏成人内容，无法启用该视频源')
      }
      const saved = deps.registry.savePlugin({ manifest, codeOrConfig: remoteText })
      return { detectedKind: 'js-plugin', imported: [saved], rejected: [] }
    }

    if (/^<!doctype|^<html/i.test(remoteText)) {
      throw new Error('该链接返回的是普通网页 HTML，不是支持的视频源插件包、订阅清单或 MacCMS JSON 接口')
    }
    throw new Error('未能识别该链接返回的视频源格式（支持 HGhubX 插件包、TVBox/MoonTV 订阅、MacCMS v10 接口及单文件 JS 插件）')
  }

  // 4. 粘贴的 JSON 内容（HGhubX 插件包 / 多源包 / 订阅）
  if (trimmed.startsWith('{')) {
    let jsonObj: unknown
    try {
      jsonObj = JSON.parse(trimmed.replace(/^\s*\/\/.*$/gm, ''))
    } catch {
      throw new Error('粘贴的 JSON 内容格式无效，请检查是否复制完整')
    }
    if (isHghubxPackageObject(jsonObj) || (jsonObj && typeof jsonObj === 'object' && Array.isArray((jsonObj as any).sources) && (jsonObj as any).sources.some(isHghubxPackageObject))) {
      return importHghubxPackages(parseHghubxPackagesFromObject(jsonObj), deps, rawInput.contentRating)
    }
    if (tryDecodeSubscriptionPayload(trimmed)) {
      return importSubscriptionText(trimmed, deps, rawInput.contentRating, rawInput.previewSubscription)
    }
    throw new Error('JSON 内容既不是 HGhubX 插件包（缺少 manifest 与 code），也不包含 TVBox/MoonTV 订阅的 sites 或 api_site 字段')
  }

  // 5. 粘贴的 Base64 / Base58 订阅文本
  if (tryDecodeSubscriptionPayload(trimmed)) {
    return importSubscriptionText(trimmed, deps, rawInput.contentRating, rawInput.previewSubscription)
  }

  // 6. 粘贴的单文件 JS 插件代码
  const manifest = await inspectJsPluginCode(trimmed)
  if (deps.isHentaiHidden() && manifest.contentRating === 'adult') {
    throw new Error('当前隐私设置已隐藏成人内容，无法启用该视频源')
  }
  const saved = deps.registry.savePlugin({ manifest, codeOrConfig: trimmed })
  return { detectedKind: 'js-plugin', imported: [saved], rejected: [] }
}
