export interface VideoRemovalRequest {
  resourceIds: string[]
  episodeId?: string
  entries?: Array<{ resourceId: string; episodeId?: string }>
  action: 'remove' | 'detach' | 'release-local' | 'files-only'
  deleteLocal: boolean
}
export interface VideoRemovalPreview {
  fingerprint: string; request: VideoRemovalRequest; titles: string[]; episodeCount: number
  files: Array<{ path: string; size: number; present: boolean; shared: boolean; preserveReason?:string }>
  cleanupDirectories?:string[]
}
export interface VideoBulkPatch { category?: string; collection?: string; addTags?: string[]; removeTags?: string[] }
