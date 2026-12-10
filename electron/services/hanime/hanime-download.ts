import { getDb } from '../storage/database.ts'
import { createVideoMediaTransfer } from '../../kinds/video/download/media.ts'
import { getSettings } from '../storage/settings-store.ts'
import { hanimeMediaFetch, recoverHanimeConnections } from '../network/proxy.ts'
import { locateFfmpeg } from '../../kinds/video/download/ffmpeg.ts'

/** Shared by legacy and persistent downloads: one global video/connection budget. */
export const transferHanimeMedia = createVideoMediaTransfer({
  settings: () => getSettings(getDb()),
  ffmpeg: () => locateFfmpeg(getSettings(getDb()).ffmpeg_path, getSettings(getDb()).software_scan_dirs),
  recoverNetwork: closeSockets => recoverHanimeConnections(closeSockets),
  fetch: hanimeMediaFetch
})
