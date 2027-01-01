export type ToolPluginCategory = 'media' | 'audio' | 'subtitle' | 'video' | 'general'
export type ToolPluginIcon = 'music' | 'minimize' | 'captions' | 'scissors' | 'film' | 'wrench' | 'sparkles'
export type ToolPluginRunner = 'ffmpeg'
export type ToolPluginOrigin = 'builtin' | 'external'

export interface ToolPluginParamOption {
  value: string
  label: string
}

export interface ToolPluginParamDef {
  key: string
  label: string
  description?: string
  type: 'select' | 'number' | 'text' | 'boolean' | 'file'
  default: string | number | boolean
  required?: boolean
  placeholder?: string
  min?: number
  max?: number
  step?: number
  accept?: string[]
  options?: ToolPluginParamOption[]
  showWhen?: {
    key: string
    equals: string | boolean
  }
}

export interface ToolPluginManifest {
  id: string
  name: string
  description: string
  version: string
  author: string
  category: ToolPluginCategory
  icon: ToolPluginIcon
  runner: ToolPluginRunner
  origin: ToolPluginOrigin
  enabled: boolean
  manifestPath?: string
  input: {
    label: string
    accept: string[]
    kinds?: Array<'video' | 'audio' | 'image' | 'document'>
  }
  output: {
    template: string
    description?: string
  }
  params: ToolPluginParamDef[]
  /** 仅外置声明式插件携带；内置插件由内置安全构建器按参数组装 */
  args?: string[]
}

export interface ToolPluginEnvironment {
  ffmpegReady: boolean
  ffmpegPath: string
  pluginsDir: string
}

export interface ToolPluginListResult {
  plugins: ToolPluginManifest[]
  env: ToolPluginEnvironment
}

export type ToolPluginJobStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface ToolPluginJob {
  id: string
  pluginId: string
  pluginName: string
  inputPath: string
  outputPath: string
  status: ToolPluginJobStatus
  progress: number
  speed: string
  elapsedMs: number
  inputSize: number
  outputSize: number
  error?: string
  createdAt: number
  finishedAt?: number
  outputRemoved?: boolean
}

export interface ToolPluginRunRequest {
  pluginId: string
  inputPath: string
  outputDir?: string
  params: Record<string, string | number | boolean>
}

export interface ToolPluginRunResult {
  job: ToolPluginJob
}

export interface ToolPluginsApi {
  list: () => Promise<ToolPluginListResult>
  toggle: (id: string, enabled: boolean) => Promise<ToolPluginListResult>
  importPlugin: (filePath?: string) => Promise<{ imported: ToolPluginManifest | null; list: ToolPluginListResult }>
  createSample: () => Promise<{ plugin: ToolPluginManifest; created: boolean; list: ToolPluginListResult }>
  remove: (id: string) => Promise<ToolPluginListResult>
  openDir: () => Promise<boolean>
  pickFile: (options?: { title?: string; accept?: string[]; directory?: boolean }) => Promise<string | null>
  run: (request: ToolPluginRunRequest) => Promise<ToolPluginRunResult>
  cancel: (jobId: string) => Promise<{ cancelled: boolean }>
  jobs: () => Promise<ToolPluginJob[]>
  undoOutput: (jobId: string) => Promise<{ removed: boolean; job: ToolPluginJob }>
  openOutput: (jobId: string, mode: 'reveal' | 'open') => Promise<boolean>
  onProgress: (handler: (job: ToolPluginJob) => void) => () => void
}
