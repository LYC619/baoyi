export interface WebBrowserSource { id: string; name: string; url: string }
export interface WebBrowserSourceInput { id?: string; name?: string; url: string }

export type SniffedStreamType = 'hls' | 'dash' | 'mp4' | 'other'

export interface SniffedMediaStream {
  id: string
  url: string
  /** 双轨音画分离流（如 B 站 DASH）的配套音频轨地址，供主进程 FFmpeg 自动混流 */
  audioUrl?: string
  streamType: SniffedStreamType
  mimeType: string
  contentLength: number
  headers: Record<string, string>
  pageUrl: string
  pageTitle: string
  coverUrl: string
  host: string
  label: string
  detectedAt: number
}

export interface WebStreamDownloadInput {
  streamId?: string
  url: string
  audioUrl?: string
  title: string
  streamType?: SniffedStreamType
  headers?: Record<string, string>
  pageUrl?: string
  coverUrl?: string
  category?: string
  collectionName?: string
  tags?: string[]
  root?: string
}

/** 预留远期 AI 采样制源接口结构：复用已过盾/登录的内置浏览上下文采样 */
export interface WebPageSampleSnapshot {
  pageUrl: string
  pageTitle: string
  coverUrl: string
  streams: SniffedMediaStream[]
  capturedAt: number
  htmlSnippet?: string
  jsonEndpoints?: string[]
}

export interface WebBrowserApi {
  list(): Promise<WebBrowserSource[]>
  save(input: WebBrowserSourceInput): Promise<WebBrowserSource>
  remove(id: string): Promise<void>
  open(url: string): Promise<string>
  onEdit(callback: (url: string) => void): () => void
  streams(): Promise<SniffedMediaStream[]>
  clearStreams(): Promise<void>
  downloadStream(input: WebStreamDownloadInput): Promise<import('./video-workflow').VideoDownloadJob>
  samplePage(): Promise<WebPageSampleSnapshot | null>
  onStreamsChanged(callback: (streams: SniffedMediaStream[]) => void): () => void
  ytDlpStatus(): Promise<{ available: boolean; path: string; source: 'configured' | 'path' | 'none' }>
  pickYtDlp(): Promise<string | null>
  ytDlpDownload(input: { url: string; title?: string; category?: string; collectionName?: string; tags?: string[]; root?: string }): Promise<{ ok: boolean; filePath: string; title: string; message: string }>
  ytDlpCancel(): Promise<boolean>
}
