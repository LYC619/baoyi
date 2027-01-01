import path from 'node:path'
import { protectSetting, revealSetting } from './setting-keys.ts'
import { cloneDefaultPrivacyRules, sanitizePrivacyRules } from '../privacy/policy.ts'
import type { AppModuleKey, AppSettings } from '../../../src/types/index.ts'
import { listScanUnits, removeScanUnitsUnder } from './scan-units.ts'
import type { SqlDb } from './schema.ts'
import { transaction } from '../../workspace/validation.ts'

export const ALL_APP_MODULES: readonly AppModuleKey[] = ['project', 'software', 'game', 'video', 'image', 'document'] as const

export function sanitizeEnabledModules(raw: unknown): AppModuleKey[] {
  if (!Array.isArray(raw)) return [...ALL_APP_MODULES]
  const allowed = new Set<string>(ALL_APP_MODULES)
  const seen = new Set<AppModuleKey>()
  for (const item of raw) {
    if (typeof item === 'string' && allowed.has(item)) seen.add(item as AppModuleKey)
  }
  if (seen.size === 0) return [...ALL_APP_MODULES]
  return ALL_APP_MODULES.filter((m) => seen.has(m))
}

export function getEnabledModules(d: SqlDb): AppModuleKey[] {
  try {
    const row = d.prepare("SELECT value FROM settings WHERE key = 'enabled_modules'").get() as { value: string } | undefined
    if (!row?.value) return [...ALL_APP_MODULES]
    return sanitizeEnabledModules(JSON.parse(row.value))
  } catch {
    return [...ALL_APP_MODULES]
  }
}

const ALLOWED_VIDEO_ISSUE_KEYS = new Set(['poster', 'files', 'metadata:description', 'metadata:poster', 'download', '*'])
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const proto = Object.getPrototypeOf(val)
  return proto === Object.prototype || proto === null
}

function sanitizeVideoIgnoredIssues(raw: unknown): Record<string, string[]> {
  if (!isPlainRecord(raw)) return {}
  const out: Record<string, string[]> = Object.create(null)
  let count = 0
  for (const [id, list] of Object.entries(raw)) {
    if (count >= 5000) break
    if (!id || !id.trim() || id.length > 128 || id.includes('\0') || FORBIDDEN_OBJECT_KEYS.has(id) || !Array.isArray(list)) continue
    const clean = [
      ...new Set(
        list
          .slice(0, 32)
          .filter((v): v is string => typeof v === 'string' && ALLOWED_VIDEO_ISSUE_KEYS.has(v))
      )
    ]
    if (clean.length) {
      out[id] = clean
      count++
    }
  }
  return { ...out }
}

type Row = Record<string, any>

export const DEFAULT_SETTINGS: AppSettings = {
  music_download_root: '',
  video_player_path: '',
  video_updates_weekly: false,
  video_updates_last_checked: 0,
  ai: {
    api_url: 'https://api.deepseek.com/v1',
    api_key: '',
    model: 'deepseek-chat',
    enabled: true
  },
  ai_profiles: [],
  ai_profile_id: '',
  search: {
    provider: 'model_builtin',
    api_key: '',
    endpoint: '',
    enabled: false
  },
  // 默认关，因为它要用户自己去 TMDB 注册一个 key。域名留空表示用官方地址，
  // 具体的默认域名写在 kinds/video/tmdb.ts 里 —— 那是它自己的事
  tmdb: {
    api_key: '',
    api_domain: '',
    image_domain: '',
    enabled: false
  },
  software_scan_dirs: [],
  game_scan_dirs: [],
  video_scan_dirs: [],
  video_import_agent: false,
  game_organize_root: '',
  video_organize_root: '',
  video_download_root: '',
  video_download_quality: '',
  video_download_strict_quality: false,
  video_download_register: true,
  video_download_concurrency: 2,
  video_download_connections: 4,
  ffmpeg_path: '',
  yt_dlp_path: '',
  organize_root: '',
  save_backup_root: '',
  save_backup_keep: 10,
  // 空串 = 直连。只有走 Chromium 网络栈的请求受它管，见 AppSettings.proxy 的注释
  proxy: '',
  video_online_proxy: 'system://',
  image_proxy: '',
  image_builtin_hosts: true,
  // Hanime 内置 Hosts 默认开：国内系统 DNS 对这几个域名常被污染，不开就基本连不上
  hanime_builtin_hosts: true,
  hanime_hosts_active_ip: '',
  builtin_cloudflare_ips: [],
  builtin_custom_ips: '',
  jm_api_hosts: [],
  builtin_pool_updated_at: 0,
  // 默认不藏。默认藏的话，装完看不见自己刮进来的东西，会当成刮削坏了
  hide_hentai: false,
  privacy_rules: cloneDefaultPrivacyRules(),
  video_ignored_issues: {},
  video_ignore_local_missing_desc: true,
  image_library_root: '',
  image_photo_root: '',
  image_misc_root: '',
  image_comic_root: '',
  image_filter_noisy_tags: false,
  theme: 'dark',
  language: 'system',
  view_mode: 'grid',
  video_card_size: 150,
  group_by_category: false,
  software_group_by: 'none',
  unused_days: 60,
  title_lang: 'zh',
  onboarded: false,
  enabled_modules: [...ALL_APP_MODULES]
}

/* ------------------------------- 设置 ------------------------------- */

export function getSettings(d: SqlDb): AppSettings {
  const rows = d.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string
    value: string
  }>
  const stored: Row = {}
  for (const r of rows) {
    // 下划线开头的是内部记账（_schema），不属于用户设置，不该透给渲染进程
    if (r.key === '_video_preview_player' && !stored.video_player_path) { try { stored.video_player_path = JSON.parse(r.value) } catch { /* ignore */ } continue }
    if (r.key.startsWith('_')) continue
    let value
    try { value = JSON.parse(r.value) } catch { value = r.value }
    stored[r.key] = revealSetting(d, r.key, value)
  }
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    software_group_by:
      stored.software_group_by === 'category' || stored.software_group_by === 'tag' || stored.software_group_by === 'none'
        ? stored.software_group_by
        : stored.group_by_category
          ? 'category'
          : 'none',
    image_proxy: typeof stored.image_proxy === 'string' ? stored.image_proxy : (typeof stored.proxy === 'string' ? stored.proxy : ''),
    image_builtin_hosts: stored.image_builtin_hosts !== false,
    image_library_root: typeof stored.image_library_root === 'string' ? stored.image_library_root : '',
    image_photo_root: typeof stored.image_photo_root === 'string' ? stored.image_photo_root : '',
    image_misc_root: typeof stored.image_misc_root === 'string' ? stored.image_misc_root : '',
    image_comic_root: typeof stored.image_comic_root === 'string' ? stored.image_comic_root : '',
    game_organize_root: typeof stored.game_organize_root === 'string' ? stored.game_organize_root : '',
    image_filter_noisy_tags: stored.image_filter_noisy_tags === true,
    video_ignore_local_missing_desc: stored.video_ignore_local_missing_desc !== false,
    video_ignored_issues: sanitizeVideoIgnoredIssues(stored.video_ignored_issues),
    privacy_rules: sanitizePrivacyRules(stored.privacy_rules),
    enabled_modules: sanitizeEnabledModules(stored.enabled_modules),
    theme: stored.theme === 'light' || stored.theme === 'dark' || stored.theme === 'ink-light' || stored.theme === 'ink-dark' ? stored.theme : 'dark',
    builtin_cloudflare_ips: Array.isArray(stored.builtin_cloudflare_ips) ? stored.builtin_cloudflare_ips.filter((v: unknown) => typeof v === 'string') : [],
    builtin_custom_ips: typeof stored.builtin_custom_ips === 'string' ? stored.builtin_custom_ips : '',
    jm_api_hosts: Array.isArray(stored.jm_api_hosts) ? stored.jm_api_hosts.filter((v: unknown) => typeof v === 'string') : [],
    builtin_pool_updated_at: Number.isSafeInteger(stored.builtin_pool_updated_at) && stored.builtin_pool_updated_at > 0 ? stored.builtin_pool_updated_at : 0,
    ai: { ...DEFAULT_SETTINGS.ai, ...(stored.ai ?? {}) },
    search: { ...DEFAULT_SETTINGS.search, ...(stored.search ?? {}) },
    // 逐个嵌套对象都要单独铺一层默认值：老库里存的 tmdb 只有三个键时，
    // 展开 stored 会让新加的那个键变成 undefined 而不是取默认
    tmdb: { ...DEFAULT_SETTINGS.tmdb, ...(stored.tmdb ?? {}) }
  }
}

export function patchSettings(d: SqlDb, patch: Partial<AppSettings>): AppSettings {
  for (const key of Object.keys(patch)) {
    if (key !== 'scan_dirs' && !Object.hasOwn(DEFAULT_SETTINGS, key)) throw new Error('未知设置项：' + key)
  }
  if(patch.music_download_root!==undefined&&(typeof patch.music_download_root!=='string'||patch.music_download_root!==''&&!path.isAbsolute(patch.music_download_root)))throw new Error('音乐保存目录必须是绝对路径')
  for (const key of ['image_library_root', 'image_photo_root', 'image_misc_root', 'image_comic_root', 'game_organize_root'] as const) {
    const rawVal = patch[key]
    if (rawVal !== undefined) {
      const label = key === 'game_organize_root' ? '游戏整理目标目录' : '图库根目录'
      if (typeof rawVal !== 'string' || rawVal.length > 4096) throw new Error(`${label}必须是本地绝对路径`)
      const val = rawVal.trim()
      if (val !== '') {
        if (
          !path.isAbsolute(val) ||
          !/^[a-zA-Z]:[\\/]/.test(val) ||
          val.startsWith('\\\\') ||
          val.split(/[\\/]/).includes('..')
        ) {
          throw new Error(`${label}必须是本地绝对路径`)
        }
        const resolved = path.resolve(val)
        if (resolved === path.parse(resolved).root) {
          throw new Error(`不能直接将磁盘根目录设为${label}，请选择子文件夹`)
        }
        patch = { ...patch, [key]: resolved }
      } else {
        patch = { ...patch, [key]: '' }
      }
    }
  }
  if (patch.theme !== undefined && !['dark', 'light', 'ink-light', 'ink-dark'].includes(patch.theme)) {
    throw new Error('不支持的主题名称')
  }
  if (patch.video_ignore_local_missing_desc !== undefined && typeof patch.video_ignore_local_missing_desc !== 'boolean') {
    throw new Error('本地视频缺简介忽略设置必须为开关值')
  }
  if (patch.image_filter_noisy_tags !== undefined && typeof patch.image_filter_noisy_tags !== 'boolean') {
    throw new Error('标签过滤设置必须为开关值')
  }
  if (patch.video_ignored_issues !== undefined) {
    if (!isPlainRecord(patch.video_ignored_issues)) {
      throw new Error('忽略问题记录格式无效')
    }
    patch = { ...patch, video_ignored_issues: sanitizeVideoIgnoredIssues(patch.video_ignored_issues) }
  }
  if (patch.privacy_rules !== undefined) {
    if (!isPlainRecord(patch.privacy_rules)) {
      throw new Error('隐私隐藏规则格式无效')
    }
    patch = { ...patch, privacy_rules: sanitizePrivacyRules(patch.privacy_rules) }
  }
  if (patch.enabled_modules !== undefined) {
    if (!Array.isArray(patch.enabled_modules)) {
      throw new Error('启用模块列表格式无效')
    }
    const allowed = new Set<string>(ALL_APP_MODULES)
    const valid = ALL_APP_MODULES.filter((m) => patch.enabled_modules!.includes(m) && allowed.has(m))
    if (valid.length === 0) {
      throw new Error('至少需要保留一个已启用的模块')
    }
    patch = { ...patch, enabled_modules: valid }
  }
  if(patch.video_player_path!==undefined&&(typeof patch.video_player_path!=='string'||(patch.video_player_path!==''&&(!path.isAbsolute(patch.video_player_path)||patch.video_player_path.startsWith('\\\\')||/^\\\\[?.]\\/.test(patch.video_player_path)||!/\.exe$/i.test(patch.video_player_path)))))throw new Error('视频播放器路径必须是本地 .exe 程序路径')
  if(patch.ffmpeg_path!==undefined&&(typeof patch.ffmpeg_path!=='string'||(patch.ffmpeg_path!==''&&(!path.isAbsolute(patch.ffmpeg_path)||patch.ffmpeg_path.startsWith('\\\\')||/^\\\\[?.]\\/.test(patch.ffmpeg_path)||!/^ffmpeg(?:\.exe)?$/i.test(path.basename(patch.ffmpeg_path))))))throw new Error('FFmpeg 路径必须是本地 ffmpeg 可执行文件')
  if(patch.yt_dlp_path!==undefined&&(typeof patch.yt_dlp_path!=='string'||(patch.yt_dlp_path!==''&&(!path.isAbsolute(patch.yt_dlp_path)||patch.yt_dlp_path.startsWith('\\\\')||/^\\\\[?.]\\/.test(patch.yt_dlp_path)||!/^yt-dlp(?:\.exe)?$/i.test(path.basename(patch.yt_dlp_path))))))throw new Error('yt-dlp 路径必须是本地 yt-dlp 可执行文件')
  if(patch.video_updates_weekly!==undefined&&typeof patch.video_updates_weekly!=='boolean')throw new Error('每周检查设置必须为开关值')
  if(patch.video_updates_last_checked!==undefined&&(!Number.isSafeInteger(patch.video_updates_last_checked)||patch.video_updates_last_checked<0))throw new Error('检查时间无效')
  for(const [key,max] of [['video_download_concurrency',4],['video_download_connections',8]] as const){
    const value=patch[key]
    if(value!==undefined && (!Number.isInteger(value) || value<1 || value>max))throw new Error('视频下载并发设置必须是 1–'+max+' 的整数')
  }

  const current = getSettings(d)
  const nextEnabled = patch.enabled_modules !== undefined ? sanitizeEnabledModules(patch.enabled_modules) : sanitizeEnabledModules(current.enabled_modules)
  const nextPrivacy = patch.privacy_rules !== undefined ? sanitizePrivacyRules(patch.privacy_rules) : sanitizePrivacyRules(current.privacy_rules)
  // 严禁在用户关闭模块时自动改写或取消已保存的隐私隐藏规则；若组合会导致隐私模式下无可见库，直接拒绝并说明原因
  const hiddenSet = new Set<string>(nextPrivacy.hidden_modules)
  const visibleUnderPrivacy = nextEnabled.filter((m) => !hiddenSet.has(m))
  if (visibleUnderPrivacy.length === 0) {
    if (patch.enabled_modules !== undefined && patch.privacy_rules === undefined) {
      throw new Error('不能关闭这个模块：其余已启用模块均已设为隐私隐藏，请先在「隐私内容显示」中调整后再关闭，或至少保留一个非隐藏模块')
    }
    throw new Error('不能将全部已启用模块都设为隐私隐藏，请至少保留一个在隐私模式下可见的模块')
  }
  const next: AppSettings = {
    ...current,
    ...patch,
    enabled_modules: nextEnabled,
    privacy_rules: nextPrivacy,
    ai: { ...current.ai, ...(patch.ai ?? {}) },
    search: { ...current.search, ...(patch.search ?? {}) },
    tmdb: { ...current.tmdb, ...(patch.tmdb ?? {}) }
  }
  const stmt = d.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  )
  transaction(d, () => {
    for (const [k, v] of Object.entries(next)) {
      // 跳过已废弃的键：迁移已经把 scan_dirs 改名成 software_scan_dirs，
      // 不能每次保存设置都把旧键再写回去
      if (k === 'scan_dirs') continue
      if (k in patch) stmt.run(k, JSON.stringify(protectSetting(d, k, v)))
    }
  })


  // 目录被移出扫描列表后，它名下的待识别单元也就没意义了（仅软件模块有 scan_units）
  if (patch.software_scan_dirs) {
    const kept = new Set(next.software_scan_dirs)
    const stale = new Set(listScanUnits(d).map((u) => u.root).filter((r) => !kept.has(r)))
    for (const root of stale) removeScanUnitsUnder(d, root)
  }
  return next
}
