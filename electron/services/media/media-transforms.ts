import crypto from 'node:crypto'
import zlib from 'node:zlib'

export type ImageDecryptRule =
  | { mode: 'aes-128-cbc' | 'aes-256-cbc'; key: string; iv?: string; keyEncoding?: 'utf8' | 'hex' | 'base64' }
  | { mode: 'aes-128-ecb' | 'aes-256-ecb'; key: string; keyEncoding?: 'utf8' | 'hex' | 'base64' }
  | { mode: 'xor'; key: string | number[]; keyEncoding?: 'utf8' | 'hex' | 'base64'; offset?: number; limit?: number }
  | { mode: 'prefix-strip'; bytes: number }
  | { mode: 'magic-scan'; maxOffset?: number }

export type HlsUnwrapRule =
  | { mode: 'png-chunk'; chunk?: string; encoding?: 'flag-zlib' | 'raw' | 'zlib' }
  | { mode: 'prefix-strip'; bytes: number }
  | { mode: 'ts-sync'; maxOffset?: number; fmp4Fallback?: boolean }

function decodeKeyBytes(raw: string, encoding?: 'utf8' | 'hex' | 'base64', expectedLen?: number): Buffer {
  if (encoding === 'hex') return Buffer.from(raw, 'hex')
  if (encoding === 'base64') return Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (encoding === 'utf8') return Buffer.from(raw, 'utf8')
  const utf8 = Buffer.from(raw, 'utf8')
  if (!expectedLen || utf8.length === expectedLen) return utf8
  const b64 = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (b64.length === expectedLen) return b64
  return utf8
}

const IMAGE_MAGICS: ReadonlyArray<{ bytes: number[]; offset?: number }> = [
  { bytes: [0xff, 0xd8, 0xff] }, // JPEG
  { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }, // PNG
  { bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF
  { bytes: [0x52, 0x49, 0x46, 0x46] }, // RIFF (WEBP checked below)
  { bytes: [0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66], offset: 4 } // AVIF (ftypavif at +4)
]

function matchesAt(buf: Buffer, pos: number, sig: number[]): boolean {
  if (pos < 0 || pos + sig.length > buf.length) return false
  for (let i = 0; i < sig.length; i++) {
    if (buf[pos + i] !== sig[i]) return false
  }
  return true
}

export function scanImageMagic(buf: Buffer, maxOffset = 4096): Buffer {
  const limit = Math.min(buf.length, Math.max(0, maxOffset))
  for (let i = 0; i < limit; i++) {
    for (const m of IMAGE_MAGICS) {
      const checkPos = i + (m.offset ?? 0)
      if (!matchesAt(buf, checkPos, m.bytes)) continue
      // Verify WEBP marker when RIFF matched
      if (m.bytes[0] === 0x52 && !matchesAt(buf, i + 8, [0x57, 0x45, 0x42, 0x50])) continue
      return i === 0 ? buf : buf.subarray(i)
    }
  }
  return buf
}

export function applyImageDecrypt(buf: Buffer, rule?: ImageDecryptRule): Buffer {
  if (!rule || buf.length === 0) return buf
  switch (rule.mode) {
    case 'prefix-strip': {
      const n = Math.max(0, Math.floor(rule.bytes))
      return n > 0 && n < buf.length ? buf.subarray(n) : buf
    }
    case 'magic-scan':
      return scanImageMagic(buf, rule.maxOffset ?? 4096)
    case 'xor': {
      const keyBuf = Array.isArray(rule.key)
        ? Buffer.from(rule.key)
        : decodeKeyBytes(rule.key, rule.keyEncoding ?? 'utf8')
      if (!keyBuf.length) return buf
      const start = Math.max(0, Math.min(buf.length, Math.floor(rule.offset ?? 0)))
      const end = rule.limit !== undefined ? Math.min(buf.length, start + Math.max(0, Math.floor(rule.limit))) : buf.length
      const out = Buffer.from(buf)
      for (let i = start; i < end; i++) {
        out[i] = buf[i] ^ keyBuf[(i - start) % keyBuf.length]
      }
      return out
    }
    case 'aes-128-cbc':
    case 'aes-256-cbc': {
      const keyLen = rule.mode === 'aes-128-cbc' ? 16 : 32
      const key = decodeKeyBytes(rule.key, rule.keyEncoding, keyLen)
      if (key.length !== keyLen) throw new Error('封面解密密钥长度不匹配')
      const iv = rule.iv ? decodeKeyBytes(rule.iv, rule.keyEncoding, 16) : Buffer.alloc(16, 0)
      if (iv.length !== 16) throw new Error('封面解密初始向量长度不匹配')
      const decipher = crypto.createDecipheriv(rule.mode, key, iv)
      return Buffer.concat([decipher.update(buf), decipher.final()])
    }
    case 'aes-128-ecb':
    case 'aes-256-ecb': {
      const keyLen = rule.mode === 'aes-128-ecb' ? 16 : 32
      const key = decodeKeyBytes(rule.key, rule.keyEncoding, keyLen)
      if (key.length !== keyLen) throw new Error('封面解密密钥长度不匹配')
      const decipher = crypto.createDecipheriv(rule.mode, key, null)
      return Buffer.concat([decipher.update(buf), decipher.final()])
    }
  }
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/**
 * 解包伪装为 PNG 的 HLS 清单或分片：
 * - 若声明了自定义辅助 chunk 名（HGhubX `hlsUnwrap.kind = "png-chunk"`），提取该 chunk 并按 encoding 解码；
 * - 否则跳过所有标准 PNG 块直到 IEND 之后返回真实载荷。
 */
function unwrapPngChunk(buf: Buffer, chunkName?: string, encoding?: 'flag-zlib' | 'raw' | 'zlib'): Buffer {
  if (!matchesAt(buf, 0, PNG_SIG)) return buf
  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const next = dataEnd + 4
    if (next > buf.length) break
    if (chunkName && type === chunkName) {
      const payload = buf.subarray(dataStart, dataEnd)
      if (encoding === 'zlib') {
        return zlib.inflateSync(payload, { maxOutputLength: 32 * 1024 * 1024 })
      }
      if (encoding === 'flag-zlib') {
        if (!payload.length) return payload
        return payload[0] === 1
          ? zlib.inflateSync(payload.subarray(1), { maxOutputLength: 32 * 1024 * 1024 })
          : payload.subarray(1)
      }
      return payload
    }
    offset = next
    if (type === 'IEND' && !chunkName) {
      return offset < buf.length ? buf.subarray(offset) : buf
    }
  }
  return buf
}

/**
 * 按 MPEG-TS 0x47 188 字节节拍扫描分片起点（至少连续 3 个同步字节对齐），
 * 标准 TS 或 fMP4 分片直接透传。
 */
function unwrapTsSync(buf: Buffer, maxOffset = 4096, fmp4Fallback = true): Buffer {
  // 已对齐的 MPEG-TS 直接返回
  if (buf.length >= 376 && buf[0] === 0x47 && buf[188] === 0x47) return buf
  // fMP4 魔数直接透传
  if (fmp4Fallback && buf.length >= 8) {
    const box = buf.subarray(4, 8).toString('ascii')
    if (box === 'ftyp' || box === 'styp' || box === 'moof') return buf
  }
  const limit = Math.min(buf.length - 376, Math.max(0, maxOffset))
  for (let i = 0; i <= limit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
      return buf.subarray(i)
    }
  }
  if (fmp4Fallback) {
    const fmp4Limit = Math.min(buf.length - 8, Math.max(0, maxOffset))
    for (let i = 0; i <= fmp4Limit; i++) {
      const box = buf.subarray(i + 4, i + 8).toString('ascii')
      if (box === 'ftyp' || box === 'styp' || box === 'moof') return buf.subarray(i)
    }
  }
  return buf
}

export function applyHlsUnwrap(buf: Buffer, rule?: HlsUnwrapRule): Buffer {
  if (!rule || buf.length === 0) return buf
  switch (rule.mode) {
    case 'png-chunk':
      return unwrapPngChunk(buf, rule.chunk, rule.encoding)
    case 'prefix-strip': {
      const n = Math.max(0, Math.floor(rule.bytes))
      return n > 0 && n < buf.length ? buf.subarray(n) : buf
    }
    case 'ts-sync':
      return unwrapTsSync(buf, rule.maxOffset ?? 4096, rule.fmp4Fallback !== false)
  }
}
