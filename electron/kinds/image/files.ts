import fs from 'node:fs/promises'
import path from 'node:path'
import type { SqlDb } from '../../services/storage/schema.ts'
import { IMAGE_EXTENSIONS } from './scanner.ts'
import { MAX_IMAGE_BYTES, readArchiveEntry } from './archive.ts'

export function imageMime(data: Uint8Array): string {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (b.length < 12) throw new Error('图片数据不完整')
  if (b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    if (b.length < 24 || b.readUInt32BE(16) * b.readUInt32BE(20) > 100000000) throw new Error('图片像素数过大')
    return 'image/png'
  }
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg'
  if (b.toString('ascii',0,3) === 'GIF') return 'image/gif'
  if (b.toString('ascii',0,2) === 'BM') return 'image/bmp'
  if (b.toString('ascii',0,4) === 'RIFF' && b.toString('ascii',8,12) === 'WEBP') return 'image/webp'
  if (b.toString('ascii',4,8) === 'ftyp' && /avif|avis/.test(b.toString('ascii',8,24))) return 'image/avif'
  throw new Error('不是受支持的图片数据')
}
/** Shared authorization for reads and completion of asynchronous thumbnail work. */
export function imagePageSource(db: SqlDb, id: string, includeMissing = false) {
  const row = db.prepare(`SELECT p.file,p.entry,r.path FROM image_pages p JOIN resource r ON r.id=p.resource_id JOIN image_meta m ON m.resource_id=r.id
    WHERE p.id=? AND ${includeMissing ? '1=1' : 'p.missing=0'} AND (m.group_id IS NULL OR NOT EXISTS(SELECT 1 FROM image_groups g WHERE g.id=m.group_id AND g.hidden=1))`).get(id) as { file: string; entry: string; path: string } | undefined
  if (!row) throw new Error('页面不可用')
  return row
}
/** Shared authorization + realpath boundary verification for image pages. */
export async function resolveImagePageFile(
  db: SqlDb,
  id: string,
  includeMissing = false
): Promise<{ file: string; entry: string; size: number; mtimeMs: number; ctimeMs: number }> {
  const row = imagePageSource(db, id, includeMissing)
  let file: string
  let root: string
  try {
    file = await fs.realpath(row.file)
    root = await fs.realpath(row.path)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error('图片文件不存在或已移动，请重新定位或扫描')
    if (code === 'EACCES' || code === 'EPERM') throw new Error('无权读取该图片文件，请检查目录权限')
    throw cause
  }
  const relative = path.relative(root, file)
  if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('图片已移到导入目录外，请重新定位')
  const ext = path.extname(row.entry || file).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(ext)) throw new Error('不支持的图片格式')
  const stat = await fs.stat(file)
  if (!stat.isFile()) throw new Error('目标不是可读图片文件')
  if (!row.entry && stat.size > MAX_IMAGE_BYTES) throw new Error('图片超过 64 MB')
  return { file, entry: row.entry, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
}
/** Lightweight stat-only authorization for disk thumbnail cache lookup (zero full-file reads or ZIP extraction). */
export async function imagePageStat(db: SqlDb, id: string): Promise<{ file: string; entry: string; size: number; mtimeMs: number; ctimeMs: number }> {
  return resolveImagePageFile(db, id, false)
}
/** Identity-based protocol: the renderer never supplies filesystem paths. */
export async function readImagePage(db: SqlDb, id: string, includeMissing = false): Promise<{ data: Buffer; mime: string }> {
  const resolved = await resolveImagePageFile(db, id, includeMissing)
  const data = resolved.entry ? await readArchiveEntry(resolved.file, resolved.entry) : await fs.readFile(resolved.file)
  const mime = imageMime(data)
  // Some providers save WebP payloads under JPG names; serve the verified raster MIME.
  return { data, mime }
}
