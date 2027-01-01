import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SqlDb } from '../storage/schema.ts'
import { assertNoSymlinkAncestors } from '../system/safe-dir.ts'
import type {
  ToolPluginCategory,
  ToolPluginIcon,
  ToolPluginManifest,
  ToolPluginParamDef
} from '../../../src/types/tool-plugin.ts'
import { BUILTIN_TOOL_PLUGINS, SAMPLE_DIY_PLUGIN_MANIFEST } from './builtin.ts'

const DISABLED_PLUGINS_SETTING_KEY = 'disabled_tool_plugins'
const VALID_CATEGORIES = new Set<ToolPluginCategory>(['media', 'audio', 'subtitle', 'video', 'general'])
const VALID_ICONS = new Set<ToolPluginIcon>(['music', 'minimize', 'captions', 'scissors', 'film', 'wrench', 'sparkles'])
const VALID_PARAM_TYPES = new Set(['select', 'number', 'text', 'boolean', 'file'])
const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,62}$/i
const SAFE_PARAM_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/
const ANY_PLACEHOLDER_RE = /\{([^{}]+)\}/g

const SAFE_POSITIVE_TIME_RE = /^(?:\d+(?:\.\d+)?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/
const SAFE_SIGNED_TIME_RE = /^-?(?:\d+(?:\.\d+)?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/
const SAFE_MAP_RE = /^(?:-?\d+(?::[vVasdt](?::\d+)?)?\??|\[[A-Za-z0-9_]+\])$/
const SAFE_NEG_NUM_RE = /^-\d+(?:\.\d+)?$/

/** 外置插件允许的 0 参数 FFmpeg 开关选项 */
const ALLOWED_FLAG_OPTIONS = new Set([
  '-vn',
  '-an',
  '-sn',
  '-dn',
  '-shortest',
  '-accurate_seek',
  '-copyts',
  '-start_at_zero',
  '-ignore_unknown',
  '-fix_sub_duration'
])

/** 外置插件允许的时间选项 */
const ALLOWED_TIME_OPTIONS = new Set(['-ss', '-t', '-to', '-sseof', '-itsoffset'])

/** 外置插件允许的滤镜选项（值须通过滤镜沙箱校验） */
const ALLOWED_FILTER_OPTIONS = new Set(['-vf', '-af', '-filter:v', '-filter:a', '-filter_complex'])

/** 外置插件允许的编解码与画质参数选项（1 参数） */
const ALLOWED_VALUE_OPTIONS = new Set([
  '-c',
  '-c:v',
  '-c:a',
  '-c:s',
  '-vcodec',
  '-acodec',
  '-scodec',
  '-b',
  '-b:v',
  '-b:a',
  '-crf',
  '-qp',
  '-q:v',
  '-q:a',
  '-qscale:v',
  '-qscale:a',
  '-preset',
  '-tune',
  '-profile:v',
  '-profile:a',
  '-level',
  '-pix_fmt',
  '-r',
  '-fps_mode',
  '-vsync',
  '-s',
  '-aspect',
  '-g',
  '-keyint_min',
  '-bf',
  '-refs',
  '-ar',
  '-ac',
  '-sample_fmt',
  '-vframes',
  '-frames:v',
  '-aframes',
  '-frames:a',
  '-frames',
  '-loop',
  '-movflags',
  '-tag:v',
  '-tag:a',
  '-disposition',
  '-avoid_negative_ts',
  '-max_muxing_queue_size',
  '-threads',
  '-color_primaries',
  '-color_trc',
  '-colorspace',
  '-color_range',
  '-compression_level',
  '-quality',
  '-speed',
  '-cpu-used',
  '-deadline',
  '-row-mt',
  '-tile-columns'
])

/** 禁止出现在滤镜表达式或参数值中的网络协议与危险输入协议 */
const PROTOCOL_RE =
  /(?:https?|rtmp|rtmps|rtsp|rtsps|rtp|udp|tcp|tls|srt|ftp|ftps|sftp|smb|gopher|mms|mmsh|mmst|hls|concat|pipe|file|subfile|crypto|data|fd|async|cache|md5|tee):/i

/**
 * 外置插件允许的 FFmpeg 纯变换滤镜白名单（零磁盘读写、零网络、零外部库/脚本加载）。
 * 任何未在此名单中的滤镜（如 lut1d / lut3d / movie / amovie / subtitles / ass / drawtext / sendcmd 等）默认拒绝。
 */
const ALLOWED_EXTERNAL_FILTERS = new Set([
  // 视频几何与像素格式
  'scale',
  'scale2ref',
  'crop',
  'pad',
  'setsar',
  'setdar',
  'transpose',
  'hflip',
  'vflip',
  'rotate',
  'tile',
  'format',
  // 时序与帧率
  'fps',
  'setpts',
  'trim',
  'null',
  'fifo',
  'copy',
  'tpad',
  'loop',
  'reverse',
  'framestep',
  // 色彩、模糊、去交错、画中画与 GIF 调色板
  'eq',
  'hue',
  'colorbalance',
  'colorchannelmixer',
  'colortemperature',
  'exposure',
  'negate',
  'fade',
  'vignette',
  'gblur',
  'boxblur',
  'avgblur',
  'unsharp',
  'hqdn3d',
  'deband',
  'yadif',
  'bwdif',
  'palettegen',
  'paletteuse',
  'split',
  'asplit',
  'overlay',
  'concat',
  'hstack',
  'vstack',
  'xstack',
  'blend',
  'chromakey',
  'colorkey',
  'color',
  'drawbox',
  'nullsrc',
  'nullsink',
  'anullsrc',
  'anullsink',
  // 音频纯 DSP 变换
  'volume',
  'atempo',
  'aresample',
  'aformat',
  'afade',
  'atrim',
  'asetpts',
  'anull',
  'afifo',
  'aecho',
  'acompressor',
  'alimiter',
  'loudnorm',
  'dynaudnorm',
  'highpass',
  'lowpass',
  'bandpass',
  'equalizer',
  'bass',
  'treble',
  'pan',
  'channelmap',
  'channelsplit',
  'amerge',
  'amix',
  'adelay',
  'apad',
  'areverse',
  'silenceremove'
])

const SAFE_FILTER_NAME_RE = /^([a-z][a-z0-9_]{0,31})(?:@[a-zA-Z0-9_]{1,24})?$/
const SAFE_FILTER_ARGS_CHARS_RE = /^[a-zA-Z0-9_:=+\-*/.,()\[\]%@#|\s]*$/

function isPathLikeValue(val: string): boolean {
  return /[A-Za-z]:[\\/]/.test(val) || /[\\/]{2}/.test(val) || /\.\.[\\/]/.test(val) || val.includes('\\')
}

/** 按 FFmpeg 滤镜图语法拆分逗号节点（仅放行表达式内的 `\,` 转义） */
function splitFilterChainNodes(chain: string): string[] {
  const nodes: string[] = []
  let current = ''
  for (let i = 0; i < chain.length; i++) {
    const ch = chain[i]
    if (ch === '\\') {
      if (i + 1 < chain.length && chain[i + 1] === ',') {
        current += '\\,'
        i++
        continue
      }
      throw new Error(`滤镜参数包含不受支持的转义字符，已拦截：${chain}`)
    }
    if (ch === ',') {
      nodes.push(current)
      current = ''
      continue
    }
    current += ch
  }
  nodes.push(current)
  return nodes
}

function assertSafeFilterExpr(expr: string, phase: 'manifest' | 'expanded'): void {
  if (/[\r\n\0]/.test(expr)) {
    throw new Error('滤镜参数包含不支持的控制字符，已拦截')
  }
  if (/['"]/.test(expr)) {
    throw new Error(`滤镜参数不支持引号语法，已拦截：${expr}`)
  }
  if (PROTOCOL_RE.test(expr) || /[A-Za-z]:[\\/]/.test(expr) || /[\\/]{2}/.test(expr) || /\.\.[\\/]/.test(expr)) {
    throw new Error(`滤镜参数包含受限路径或网络协议，已拦截：${expr}`)
  }

  const chains = expr.split(';')
  if (!chains.length || chains.length > 16) {
    throw new Error(`滤镜链数量无效或超出上限，已拦截：${expr}`)
  }

  let totalNodes = 0
  for (const rawChain of chains) {
    const chain = rawChain.trim()
    if (!chain) throw new Error(`滤镜链包含空节点，已拦截：${expr}`)
    const nodes = splitFilterChainNodes(chain)
    for (const rawNode of nodes) {
      totalNodes++
      if (totalNodes > 32) throw new Error(`滤镜节点数量超出上限，已拦截：${expr}`)
      let body = rawNode.trim()
      // 剥离合法的输入/输出连接标签，例如 [0:v]、[a][b]
      body = body.replace(/^(?:\[[a-zA-Z0-9_:]+\]\s*)+/, '').replace(/(?:\s*\[[a-zA-Z0-9_:]+\])+$/, '').trim()
      if (!body) throw new Error(`滤镜节点为空，已拦截：${expr}`)

      const eqIdx = body.indexOf('=')
      const rawName = (eqIdx >= 0 ? body.slice(0, eqIdx) : body).trim()
      const rawFilterArgs = eqIdx >= 0 ? body.slice(eqIdx + 1) : ''

      const nameMatch = SAFE_FILTER_NAME_RE.exec(rawName)
      if (!nameMatch || !ALLOWED_EXTERNAL_FILTERS.has(nameMatch[1])) {
        throw new Error(`滤镜「${rawName || body}」不在外置插件安全白名单内，已拦截`)
      }

      if (rawFilterArgs) {
        const argsForCharCheck =
          phase === 'manifest'
            ? rawFilterArgs.replace(/\{param\.[a-zA-Z0-9_]+\}/g, '0').replace(/\\,/g, ',')
            : rawFilterArgs.replace(/\\,/g, ',')
        if (!SAFE_FILTER_ARGS_CHARS_RE.test(argsForCharCheck)) {
          throw new Error(`滤镜「${nameMatch[1]}」参数包含不受支持的字符，已拦截：${rawFilterArgs}`)
        }
      }
    }
  }
}

function assertSafeNonFilePlaceholders(
  raw: string,
  paramMap: ReadonlyMap<string, ToolPluginParamDef>,
  contextLabel: string
): void {
  for (const m of raw.matchAll(ANY_PLACEHOLDER_RE)) {
    const token = m[1]
    if (token === 'input' || token === 'output') {
      throw new Error(`参数「${contextLabel}」中不能嵌套 {${token}} 占位符`)
    }
    if (!token.startsWith('param.')) {
      throw new Error(`参数「${contextLabel}」包含未识别占位符：{${token}}`)
    }
    const key = token.slice(6)
    const def = paramMap.get(key)
    if (!def) {
      throw new Error(`插件模板引用了未定义参数：${key}`)
    }
    if (def.type === 'file') {
      throw new Error(`文件类型参数「${key}」只能作为独立 -i 输入使用，不能拼入 ${contextLabel}`)
    }
  }
}

export interface ValidateExternalArgsOptions {
  phase: 'manifest' | 'expanded'
  params: readonly ToolPluginParamDef[]
  allowedInputs?: ReadonlySet<string>
  expectedOutput?: string
}

/**
 * 按 FFmpeg 选项语法严格解析并校验外置插件参数数组。
 * 同时用于清单校验阶段（manifest）与参数展开后的执行前校验阶段（expanded），
 * 确保外置插件只能读取已核验的本地输入、只能写入唯一受控输出、不能发起网络请求或越界读写文件。
 */
export function validateExternalFfmpegArgs(rawArgs: readonly string[], options: ValidateExternalArgsOptions): string[] {
  const { phase, params, allowedInputs, expectedOutput } = options
  if (!Array.isArray(rawArgs) || rawArgs.length === 0 || rawArgs.length > 64) {
    throw new Error('外置插件必须声明 1–64 项安全的 args 参数模板')
  }

  const paramMap = new Map(params.map((p) => [p.key, p]))
  const out: string[] = []
  let hasPrimaryInput = false
  let outputCount = 0

  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i]
    if (typeof token !== 'string' || !token.trim() || /[\r\n\0]/.test(token)) {
      throw new Error(`插件参数第 ${i + 1} 项包含无效或受限字符`)
    }

    // 非选项（位置参数）：仅允许位于末尾的唯一受控输出
    if (!token.startsWith('-')) {
      if (i !== rawArgs.length - 1 || outputCount > 0) {
        throw new Error(`外置插件只允许在参数末尾声明唯一的受控输出，已拦截额外输出：${token}`)
      }
      if (phase === 'manifest') {
        if (token !== '{output}') {
          throw new Error(`外置插件只允许在参数末尾使用 {output} 占位符作为输出，已拦截：${token}`)
        }
      } else {
        if (!expectedOutput || token !== expectedOutput) {
          throw new Error('外置插件实际输出路径与受控输出不一致，已拦截')
        }
      }
      outputCount++
      out.push(token)
      continue
    }

    const opt = token.toLowerCase()
    if (ALLOWED_FLAG_OPTIONS.has(opt)) {
      out.push(token)
      continue
    }

    const takesValue =
      opt === '-i' ||
      opt === '-map' ||
      opt === '-metadata' ||
      ALLOWED_TIME_OPTIONS.has(opt) ||
      ALLOWED_FILTER_OPTIONS.has(opt) ||
      ALLOWED_VALUE_OPTIONS.has(opt)

    if (!takesValue) {
      throw new Error(`插件参数模板包含不受支持或受限的选项，已拦截：${token}`)
    }

    if (i + 1 >= rawArgs.length) {
      throw new Error(`插件选项「${token}」缺少参数值`)
    }
    const val = rawArgs[++i]
    if (typeof val !== 'string' || !val.trim() || /[\r\n\0]/.test(val)) {
      throw new Error(`插件选项「${token}」的参数值无效`)
    }

    if (opt === '-i') {
      if (phase === 'manifest') {
        if (val === '{input}') {
          hasPrimaryInput = true
        } else {
          const m = /^\{param\.([a-zA-Z0-9_]+)\}$/.exec(val)
          const def = m ? paramMap.get(m[1]) : undefined
          if (!def || def.type !== 'file') {
            throw new Error(`选项 -i 仅允许使用 {input} 或已声明的文件选择参数，已拦截：${val}`)
          }
        }
      } else {
        if (PROTOCOL_RE.test(val) || !allowedInputs?.has(val)) {
          throw new Error(`输入路径未通过本地文件核验，已拦截：${val}`)
        }
        hasPrimaryInput = true
      }
      out.push(token, val)
      continue
    }

    if (phase === 'manifest') {
      assertSafeNonFilePlaceholders(val, paramMap, token)
    }

    if (ALLOWED_TIME_OPTIONS.has(opt)) {
      if (phase === 'expanded') {
        const allowNeg = opt === '-sseof' || opt === '-itsoffset'
        const re = allowNeg ? SAFE_SIGNED_TIME_RE : SAFE_POSITIVE_TIME_RE
        if (!re.test(val)) {
          throw new Error(`时间选项「${token}」的参数值无效：${val}`)
        }
      } else if (PROTOCOL_RE.test(val) || isPathLikeValue(val)) {
        throw new Error(`时间选项「${token}」包含受限内容：${val}`)
      }
      out.push(token, val)
      continue
    }

    if (ALLOWED_FILTER_OPTIONS.has(opt)) {
      assertSafeFilterExpr(val, phase)
      out.push(token, val)
      continue
    }

    if (opt === '-map') {
      if (phase === 'expanded' && !SAFE_MAP_RE.test(val)) {
        throw new Error(`流映射选项 -map 参数无效：${val}`)
      }
      if (PROTOCOL_RE.test(val) || isPathLikeValue(val)) {
        throw new Error(`流映射选项 -map 包含受限内容：${val}`)
      }
      out.push(token, val)
      continue
    }

    if (opt === '-metadata') {
      if (val.startsWith('-') || PROTOCOL_RE.test(val)) {
        throw new Error(`元数据选项 -metadata 参数值受限：${val}`)
      }
      out.push(token, val)
      continue
    }

    // 其余已白名单的编解码/画质选项
    if (val.startsWith('-') && !SAFE_NEG_NUM_RE.test(val)) {
      throw new Error(`选项「${token}」的参数值不能以短横线开头，已拦截：${val}`)
    }
    if (PROTOCOL_RE.test(val) || /[a-z][a-z0-9+.-]*:\/\//i.test(val) || isPathLikeValue(val)) {
      throw new Error(`选项「${token}」的参数值包含受限协议或路径，已拦截：${val}`)
    }
    out.push(token, val)
  }

  if (!hasPrimaryInput || outputCount !== 1) {
    throw new Error('外置插件 args 中必须通过 -i {input} 声明主输入，并在末尾声明唯一的 {output} 输出')
  }

  return out
}

export function pluginsDirectory(vaultDir: string): string {
  return path.join(path.resolve(vaultDir), 'plugins')
}

export function getDisabledPluginIds(db: SqlDb): string[] {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(DISABLED_PLUGINS_SETTING_KEY) as { value: string } | undefined
    if (!row) return []
    const parsed = JSON.parse(row.value)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : []
  } catch {
    return []
  }
}

export function setPluginEnabled(db: SqlDb, id: string, enabled: boolean): string[] {
  const cleanId = String(id || '').trim()
  if (!cleanId) throw new Error('插件编号无效')
  const current = new Set(getDisabledPluginIds(db))
  if (enabled) current.delete(cleanId)
  else current.add(cleanId)
  const next = [...current].sort()
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
    DISABLED_PLUGINS_SETTING_KEY,
    JSON.stringify(next)
  )
  return next
}

function cleanString(value: unknown, field: string, maxLen: number, allowEmpty = false): string {
  if (typeof value !== 'string') throw new Error(`插件字段「${field}」必须是文本`)
  if (value.includes('\0')) throw new Error(`插件字段「${field}」包含不支持的控制字符`)
  const out = value.trim()
  if (!allowEmpty && !out) throw new Error(`插件字段「${field}」不能为空`)
  if (out.length > maxLen) throw new Error(`插件字段「${field}」超出长度限制（${maxLen}）`)
  return out
}

function validateParam(raw: unknown, index: number): ToolPluginParamDef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`插件参数定义第 ${index + 1} 项格式不正确`)
  }
  const r = raw as Record<string, unknown>
  const key = cleanString(r.key, `params[${index}].key`, 32)
  if (!SAFE_PARAM_KEY_RE.test(key)) throw new Error(`插件参数键「${key}」只支持字母、数字与下划线`)
  const label = cleanString(r.label, `params[${index}].label`, 80)
  const type = cleanString(r.type, `params[${index}].type`, 16)
  if (!VALID_PARAM_TYPES.has(type)) throw new Error(`插件参数「${label}」类型不支持：${type}`)

  const def: ToolPluginParamDef = {
    key,
    label,
    type: type as ToolPluginParamDef['type'],
    default:
      type === 'boolean'
        ? Boolean(r.default)
        : type === 'number'
          ? Number.isFinite(Number(r.default))
            ? Number(r.default)
            : 0
          : String(r.default ?? '')
  }

  if (typeof r.description === 'string' && r.description.trim()) {
    def.description = cleanString(r.description, `params[${index}].description`, 240)
  }
  if (typeof r.placeholder === 'string' && r.placeholder.trim()) {
    def.placeholder = cleanString(r.placeholder, `params[${index}].placeholder`, 120)
  }
  if (r.required === true) def.required = true

  if (type === 'number') {
    if (r.min !== undefined && Number.isFinite(Number(r.min))) def.min = Number(r.min)
    if (r.max !== undefined && Number.isFinite(Number(r.max))) def.max = Number(r.max)
    if (r.step !== undefined && Number.isFinite(Number(r.step)) && Number(r.step) > 0) def.step = Number(r.step)
  }
  if (type === 'file' && Array.isArray(r.accept)) {
    def.accept = r.accept
      .filter((v): v is string => typeof v === 'string' && /^\.[a-z0-9]{1,12}$/i.test(v.trim()))
      .map((v) => v.trim().toLowerCase())
  }
  if (type === 'select') {
    if (!Array.isArray(r.options) || r.options.length === 0 || r.options.length > 40) {
      throw new Error(`下拉参数「${label}」至少需要提供 1 个选项`)
    }
    def.options = r.options.map((opt, idx) => {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
        throw new Error(`下拉参数「${label}」第 ${idx + 1} 个选项格式不正确`)
      }
      const o = opt as Record<string, unknown>
      return {
        value: cleanString(o.value, `options[${idx}].value`, 64),
        label: cleanString(o.label, `options[${idx}].label`, 80)
      }
    })
  }
  if (r.showWhen && typeof r.showWhen === 'object' && !Array.isArray(r.showWhen)) {
    const sw = r.showWhen as Record<string, unknown>
    if (typeof sw.key === 'string' && SAFE_PARAM_KEY_RE.test(sw.key) && (typeof sw.equals === 'string' || typeof sw.equals === 'boolean')) {
      def.showWhen = { key: sw.key, equals: sw.equals }
    }
  }
  return def
}

/** 严格校验外置声明式插件清单（plugin.json），拒绝任意命令注入、网络绕过或覆盖内置插件 */
export function validateExternalManifest(raw: unknown, manifestPath?: string): Omit<ToolPluginManifest, 'enabled'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('插件清单格式不正确，需为 JSON 对象')
  }
  const r = raw as Record<string, unknown>
  const id = cleanString(r.id, 'id', 64)
  if (!SAFE_PLUGIN_ID_RE.test(id)) {
    throw new Error('插件编号只能包含英文字母、数字、点、短横线或下划线（2–63 字符）')
  }
  if (id.toLowerCase().startsWith('builtin.')) {
    throw new Error('外置插件不能使用 builtin. 开头，请改用自定义前缀（如 diy.xxx）')
  }

  const name = cleanString(r.name, 'name', 80)
  const description = cleanString(r.description, 'description', 300)
  const version = cleanString(r.version ?? '1.0.0', 'version', 32)
  const author = cleanString(r.author ?? '本地自定义', 'author', 64)
  const rawCat = String(r.category || 'general').trim() as ToolPluginCategory
  const category: ToolPluginCategory = VALID_CATEGORIES.has(rawCat) ? rawCat : 'general'
  const rawIcon = String(r.icon || 'wrench').trim() as ToolPluginIcon
  const icon: ToolPluginIcon = VALID_ICONS.has(rawIcon) ? rawIcon : 'wrench'
  const runner = cleanString(r.runner, 'runner', 24)
  if (runner !== 'ffmpeg') {
    throw new Error(`暂不支持该插件执行引擎「${runner}」，当前仅支持 ffmpeg`)
  }

  if (!r.input || typeof r.input !== 'object' || Array.isArray(r.input)) {
    throw new Error('插件缺少 input 输入配置')
  }
  const inp = r.input as Record<string, unknown>
  const accept = Array.isArray(inp.accept)
    ? inp.accept
        .filter((v): v is string => typeof v === 'string' && /^\.[a-z0-9]{1,12}$/i.test(v.trim()))
        .map((v) => v.trim().toLowerCase())
    : []
  if (!accept.length) throw new Error('插件 input.accept 至少需要指定一个扩展名（如 .mp4）')
  const kinds = Array.isArray(inp.kinds)
    ? inp.kinds.filter((k): k is 'video' | 'audio' | 'image' | 'document' =>
        ['video', 'audio', 'image', 'document'].includes(String(k))
      )
    : undefined

  if (!r.output || typeof r.output !== 'object' || Array.isArray(r.output)) {
    throw new Error('插件缺少 output 输出配置')
  }
  const out = r.output as Record<string, unknown>
  const template = cleanString(out.template, 'output.template', 160)
  if (/[\\/:*?"<>|]/.test(template) || template.includes('..')) {
    throw new Error('插件 output.template 只能定义输出文件名模板，不能包含路径分隔符或特殊字符')
  }

  const rawParams = Array.isArray(r.params) ? r.params : []
  if (rawParams.length > 20) throw new Error('单个插件最多支持 20 个参数')
  const params = rawParams.map((p, idx) => validateParam(p, idx))

  if (!Array.isArray(r.args) || r.args.length === 0 || r.args.length > 64) {
    throw new Error('外置插件必须声明 1–64 项安全的 args 参数模板')
  }
  const cleanedArgs = r.args.map((item, idx) => cleanString(item, `args[${idx}]`, 512))
  const args = validateExternalFfmpegArgs(cleanedArgs, { phase: 'manifest', params })

  return {
    id,
    name,
    description,
    version,
    author,
    category,
    icon,
    runner: 'ffmpeg',
    origin: 'external',
    ...(manifestPath ? { manifestPath } : {}),
    input: {
      label: cleanString(inp.label ?? '选择输入文件', 'input.label', 80),
      accept,
      ...(kinds?.length ? { kinds } : {})
    },
    output: {
      template,
      ...(typeof out.description === 'string' && out.description.trim()
        ? { description: cleanString(out.description, 'output.description', 200) }
        : {})
    },
    params,
    args
  }
}

function isStrictSubpath(parentReal: string, childReal: string): boolean {
  const rel = path.relative(parentReal, childReal)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * 受保护地将外置插件清单写入 `<vault>/plugins/<folderName>/plugin.json`：
 * 拒绝插件根目录、目标子目录及目标文件存在任何符号链接或 Windows 目录联接，
 * 并在写入前核对 realpath 严格位于插件根目录内。
 */
function writeExternalPluginManifestSafely(
  vaultDir: string,
  folderName: string,
  manifestObj: unknown,
  overwrite: boolean
): { targetFile: string; created: boolean } {
  const rootDir = pluginsDirectory(vaultDir)
  assertNoSymlinkAncestors(rootDir, '插件目录', { expect: 'dir', allowNonExistent: true })
  fs.mkdirSync(rootDir, { recursive: true })
  const realRoot = fs.realpathSync(rootDir)

  const targetDir = path.join(rootDir, folderName)
  assertNoSymlinkAncestors(targetDir, '插件目标目录', { expect: 'dir', allowNonExistent: true })
  fs.mkdirSync(targetDir, { recursive: true })
  const realTargetDir = fs.realpathSync(targetDir)
  if (!isStrictSubpath(realRoot, realTargetDir)) {
    throw new Error('插件目标目录超出资料库插件目录范围，已拒绝写入')
  }

  const targetFile = path.join(realTargetDir, 'plugin.json')
  let existed = false
  try {
    const st = fs.lstatSync(targetFile)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('插件清单目标位置包含符号链接或无效文件，已拒绝写入')
    }
    existed = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  if (existed && !overwrite) {
    return { targetFile, created: false }
  }

  const payload = JSON.stringify(manifestObj, null, 2) + '\n'
  if (!overwrite) {
    const fd = fs.openSync(targetFile, 'wx')
    try {
      fs.writeFileSync(fd, payload, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    return { targetFile, created: true }
  }

  const tmpFile = path.join(realTargetDir, `.plugin-${randomUUID().slice(0, 8)}.tmp`)
  let fd = fs.openSync(tmpFile, 'wx')
  try {
    fs.writeFileSync(fd, payload, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = -1
    // 替换前再次确认目标文件未被替换成符号链接
    try {
      const st = fs.lstatSync(targetFile)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('插件清单目标位置包含符号链接或无效文件，已拒绝写入')
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    fs.renameSync(tmpFile, targetFile)
  } catch (cause) {
    if (fd >= 0) try { fs.closeSync(fd) } catch { /* best-effort */ }
    try { fs.rmSync(tmpFile, { force: true }) } catch { /* best-effort */ }
    throw cause
  }
  return { targetFile, created: !existed }
}

export function loadExternalPlugins(vaultDir: string): Omit<ToolPluginManifest, 'enabled'>[] {
  const dir = pluginsDirectory(vaultDir)
  if (!fs.existsSync(dir)) return []
  try {
    assertNoSymlinkAncestors(dir, '插件目录', { expect: 'dir', allowNonExistent: false })
  } catch {
    return []
  }
  const realRoot = fs.realpathSync(dir)
  const found: Omit<ToolPluginManifest, 'enabled'>[] = []
  const seen = new Set<string>(BUILTIN_TOOL_PLUGINS.map((p) => p.id.toLowerCase()))

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    let manifestFile = ''
    if (entry.isDirectory()) {
      const subDir = path.join(dir, entry.name)
      try {
        const subStat = fs.lstatSync(subDir)
        if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue
        if (!isStrictSubpath(realRoot, fs.realpathSync(subDir))) continue
      } catch {
        continue
      }
      const candidate = path.join(subDir, 'plugin.json')
      if (fs.existsSync(candidate)) manifestFile = candidate
    } else if (entry.isFile() && /\.json$/i.test(entry.name)) {
      manifestFile = path.join(dir, entry.name)
    }
    if (!manifestFile) continue
    try {
      const stat = fs.lstatSync(manifestFile)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) continue
      if (!isStrictSubpath(realRoot, fs.realpathSync(manifestFile))) continue
      const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
      const valid = validateExternalManifest(parsed, manifestFile)
      const key = valid.id.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      found.push(valid)
    } catch {
      // 单个损坏的外置清单不影响其他插件正常加载
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

export function listAllToolPlugins(db: SqlDb, vaultDir: string): ToolPluginManifest[] {
  const disabled = new Set(getDisabledPluginIds(db))
  const external = loadExternalPlugins(vaultDir)
  return [...BUILTIN_TOOL_PLUGINS, ...external].map((p) => ({
    ...p,
    enabled: !disabled.has(p.id)
  }))
}

export function importExternalPluginFromFile(db: SqlDb, vaultDir: string, sourceFile: string): ToolPluginManifest {
  const resolved = assertNoSymlinkAncestors(String(sourceFile || '').trim(), '插件清单文件', {
    expect: 'file',
    allowNonExistent: false
  })
  const stat = fs.lstatSync(resolved)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('请选择实际的插件 .json 文件')
  if (stat.size === 0 || stat.size > 256 * 1024) throw new Error('插件文件大小超出限制（最大 256 KB）')

  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'))
  } catch {
    throw new Error('插件文件不是有效的 JSON 格式，请检查语法')
  }
  const validated = validateExternalManifest(parsed)
  const folderName = validated.id.replace(/[^a-z0-9._-]/gi, '-')
  const { targetFile } = writeExternalPluginManifestSafely(vaultDir, folderName, parsed, true)
  setPluginEnabled(db, validated.id, true)
  return { ...validated, manifestPath: targetFile, enabled: true }
}

export function createSampleExternalPlugin(db: SqlDb, vaultDir: string): { plugin: ToolPluginManifest; created: boolean } {
  const { targetFile, created } = writeExternalPluginManifestSafely(
    vaultDir,
    'diy-video-to-gif',
    SAMPLE_DIY_PLUGIN_MANIFEST,
    false
  )
  setPluginEnabled(db, SAMPLE_DIY_PLUGIN_MANIFEST.id, true)
  const validated = validateExternalManifest(JSON.parse(fs.readFileSync(targetFile, 'utf8')), targetFile)
  return { plugin: { ...validated, enabled: true }, created }
}

export function removeExternalPlugin(db: SqlDb, vaultDir: string, id: string): void {
  const cleanId = String(id || '').trim()
  if (!cleanId) throw new Error('插件编号无效')
  if (cleanId.startsWith('builtin.')) throw new Error('内置插件不能删除，可直接关闭停用')
  const external = loadExternalPlugins(vaultDir)
  const target = external.find((p) => p.id === cleanId)
  if (!target?.manifestPath) throw new Error('未找到对应的外置插件')

  const rootDir = pluginsDirectory(vaultDir)
  assertNoSymlinkAncestors(rootDir, '插件目录', { expect: 'dir', allowNonExistent: false })
  const realRoot = fs.realpathSync(rootDir)
  const fileResolved = assertNoSymlinkAncestors(target.manifestPath, '插件清单文件', {
    expect: 'file',
    allowNonExistent: false
  })
  const realFile = fs.realpathSync(fileResolved)
  if (!isStrictSubpath(realRoot, realFile)) {
    throw new Error('插件路径超出插件目录范围，已取消删除')
  }
  const parentDir = path.dirname(realFile)
  if (parentDir.toLowerCase() === realRoot.toLowerCase()) {
    fs.rmSync(realFile, { force: true })
  } else {
    fs.rmSync(parentDir, { recursive: true, force: true })
  }
  setPluginEnabled(db, cleanId, true) // 顺手清理禁用记录
}
