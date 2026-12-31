import { createCanvas, loadImage } from '@napi-rs/canvas'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { atomicWrite } from '../../kinds/video/bundle.ts'

const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024
const MAX_IMAGE_EDGE = 8192
const MAX_IMAGE_PIXELS = 25_000_000

export async function verifyDecodableImageBuffer(
  bytes: Buffer,
  minEdge = 1
): Promise<{ ok: boolean; width: number; height: number; message: string }> {
  if (!bytes || bytes.length === 0) return { ok: false, width: 0, height: 0, message: '图片文件为空' }
  if (bytes.length > MAX_IMAGE_FILE_BYTES) {
    return { ok: false, width: 0, height: 0, message: '图片文件超过 20 MB，已中止解码' }
  }
  try {
    const decoded = await loadImage(bytes)
    if (!decoded.width || !decoded.height || decoded.width < minEdge || decoded.height < minEdge) {
      return { ok: false, width: decoded.width || 0, height: decoded.height || 0, message: '封面无法解码或尺寸过小' }
    }
    if (decoded.width > MAX_IMAGE_EDGE || decoded.height > MAX_IMAGE_EDGE || decoded.width * decoded.height > MAX_IMAGE_PIXELS) {
      return { ok: false, width: decoded.width, height: decoded.height, message: '图片分辨率过大，无法作为封面处理' }
    }
    return { ok: true, width: decoded.width, height: decoded.height, message: '' }
  } catch {
    return { ok: false, width: 0, height: 0, message: '图片内容损坏或未正确解密，无法解码' }
  }
}

export async function verifyDecodableImageFile(
  file: string,
  minEdge = 1
): Promise<{ ok: boolean; width: number; height: number; message: string }> {
  if (!file || !fs.existsSync(file)) return { ok: false, width: 0, height: 0, message: '图片文件不存在' }
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size === 0) return { ok: false, width: 0, height: 0, message: '图片文件为空' }
    if (stat.size > MAX_IMAGE_FILE_BYTES) return { ok: false, width: 0, height: 0, message: '图片文件超过 20 MB，已中止解码' }
    const bytes = await fs.promises.readFile(file)
    return await verifyDecodableImageBuffer(bytes, minEdge)
  } catch {
    return { ok: false, width: 0, height: 0, message: '读取图片文件失败' }
  }
}

export async function decodePosterToPngBuffer(bytes: Buffer, minEdge = 64): Promise<{ png: Buffer; width: number; height: number }> {
  if (!bytes || bytes.length === 0) throw new Error('图片文件为空')
  if (bytes.length > MAX_IMAGE_FILE_BYTES) throw new Error('图片文件超过 20 MB，已中止解码')
  const decoded = await loadImage(bytes)
  if (decoded.width < minEdge || decoded.height < minEdge) throw new Error('封面无法解码或尺寸过小')
  if (decoded.width > MAX_IMAGE_EDGE || decoded.height > MAX_IMAGE_EDGE || decoded.width * decoded.height > MAX_IMAGE_PIXELS) {
    throw new Error('图片分辨率过大，无法作为封面处理')
  }
  const canvas = createCanvas(decoded.width, decoded.height)
  canvas.getContext('2d').drawImage(decoded, 0, 0)
  return { png: canvas.toBuffer('image/png'), width: decoded.width, height: decoded.height }
}

export async function writePosterBuffer(bytes: Buffer, directory: string, fallbackDirectory: string): Promise<string> {
  const { png } = await decodePosterToPngBuffer(bytes, 64)
  const artworkDir = directory && fs.existsSync(directory) ? path.join(directory, '.baoyi', 'artwork') : fallbackDirectory
  fs.mkdirSync(artworkDir, { recursive: true })
  const file = path.join(artworkDir, createHash('sha256').update(bytes).digest('hex').slice(0, 24) + '.png')
  if (!fs.existsSync(file)) atomicWrite(file, png)
  return file
}
