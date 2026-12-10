/**
 * Lightweight ISO/IEC 18004 QR Code SVG generator (Byte mode, EC Level L, Versions 1–8, up to 192 UTF-8 bytes).
 * Zero external dependencies; selects optimal mask (0–7) for reliable phone camera scanning.
 */

import { tr } from '../i18n/index.ts'

interface VersionSpec {
  version: number
  totalCodewords: number
  ecCodewordsPerBlock: number
  numBlocks: number
  alignmentCenters: readonly number[]
  versionBits?: number
}

const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 7, numBlocks: 1, alignmentCenters: [] },
  { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 10, numBlocks: 1, alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 15, numBlocks: 1, alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 20, numBlocks: 1, alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 26, numBlocks: 1, alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 18, numBlocks: 2, alignmentCenters: [6, 34] },
  { version: 7, totalCodewords: 196, ecCodewordsPerBlock: 20, numBlocks: 2, alignmentCenters: [6, 22, 38], versionBits: 0x07c94 },
  { version: 8, totalCodewords: 242, ecCodewordsPerBlock: 24, numBlocks: 2, alignmentCenters: [6, 24, 42], versionBits: 0x085bc }
]

function gfMul(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

function reedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root)
      if (j + 1 < degree) result[j] ^= result[j + 1]
    }
    root = gfMul(root, 0x02)
  }
  return result
}

function reedSolomonRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length)
  for (const b of data) {
    const factor = b ^ result[0]
    result.copyWithin(0, 1)
    result[divisor.length - 1] = 0
    divisor.forEach((v, i) => {
      result[i] ^= gfMul(v, factor)
    })
  }
  return result
}

function getBit(val: number, idx: number): boolean {
  return ((val >>> idx) & 1) !== 0
}

function encodeCodewords(payload: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataCodewords = spec.totalCodewords - spec.ecCodewordsPerBlock * spec.numBlocks
  const dataCapacityBits = dataCodewords * 8
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }

  // Byte mode indicator (0100) + 8-bit length (for V1–V9)
  pushBits(0b0100, 4)
  pushBits(payload.length, 8)
  for (const byte of payload) pushBits(byte, 8)

  // Terminator (up to 4 zero bits) + byte alignment + pad bytes 0xEC / 0x11
  const terminator = Math.min(4, dataCapacityBits - bits.length)
  pushBits(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)
  for (let padIdx = 0; bits.length < dataCapacityBits; padIdx++) {
    pushBits(padIdx % 2 === 0 ? 0xec : 0x11, 8)
  }

  const rawData = new Uint8Array(dataCodewords)
  for (let i = 0; i < bits.length; i++) {
    rawData[i >>> 3] |= bits[i] << (7 - (i & 7))
  }

  const blockDataLen = Math.floor(dataCodewords / spec.numBlocks)
  const divisor = reedSolomonDivisor(spec.ecCodewordsPerBlock)
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []

  let offset = 0
  for (let b = 0; b < spec.numBlocks; b++) {
    const block = rawData.slice(offset, offset + blockDataLen)
    offset += blockDataLen
    dataBlocks.push(block)
    ecBlocks.push(reedSolomonRemainder(block, divisor))
  }

  const interleaved = new Uint8Array(spec.totalCodewords)
  let pos = 0
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < spec.numBlocks; b++) interleaved[pos++] = dataBlocks[b][i]
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) interleaved[pos++] = ecBlocks[b][i]
  }
  return interleaved
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0
    case 1: return y % 2 === 0
    case 2: return x % 3 === 0
    case 3: return (x + y) % 3 === 0
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  }
}

function computePenalty(modules: boolean[][]): number {
  const size = modules.length
  let penalty = 0
  // Adjacent runs in rows & cols
  for (let y = 0; y < size; y++) {
    let runColor = modules[y][0]
    let runLen = 1
    for (let x = 1; x < size; x++) {
      if (modules[y][x] === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = modules[y][x]
        runLen = 1
      }
    }
  }
  for (let x = 0; x < size; x++) {
    let runColor = modules[0][x]
    let runLen = 1
    for (let y = 1; y < size; y++) {
      if (modules[y][x] === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = modules[y][x]
        runLen = 1
      }
    }
  }
  // 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y][x]
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
        penalty += 3
      }
    }
  }
  return penalty
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = VERSION_SPECS.find((s) => {
    const dataBytes = s.totalCodewords - s.ecCodewordsPerBlock * s.numBlocks - 2
    return bytes.length <= dataBytes
  })
  if (!spec) {
    throw new Error(tr('二维码内容超出长度上限'))
  }

  const size = spec.version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false))

  const setFunc = (x: number, y: number, dark: boolean) => {
    modules[y][x] = dark
    isFunc[y][x] = true
  }

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Finder patterns + separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const xx = cx + dx
        const yy = cy + dy
        if (xx < 0 || xx >= size || yy < 0 || yy >= size) continue
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFunc(xx, yy, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)

  // Alignment patterns
  const centers = spec.alignmentCenters
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue
      }
      const cx = centers[i]
      const cy = centers[j]
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
        }
      }
    }
  }

  // Version 7+ blocks
  if (spec.versionBits !== undefined) {
    for (let i = 0; i < 18; i++) {
      const bit = getBit(spec.versionBits, i)
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  const drawFormatBits = (mask: number) => {
    // EC Level L = 01
    const data = (0b01 << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412

    for (let i = 0; i <= 5; i++) setFunc(8, i, getBit(bits, i))
    setFunc(8, 7, getBit(bits, 6))
    setFunc(8, 8, getBit(bits, 7))
    setFunc(7, 8, getBit(bits, 8))
    for (let i = 9; i < 15; i++) setFunc(14 - i, 8, getBit(bits, i))

    for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, getBit(bits, i))
    for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, getBit(bits, i))
    setFunc(8, size - 8, true)
  }

  // Reserve format module areas before zigzag placement
  drawFormatBits(0)

  // Zigzag codeword placement
  const codewords = encodeCodewords(bytes, spec)
  let bitIdx = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunc[y][x] && bitIdx < codewords.length * 8) {
          modules[y][x] = getBit(codewords[bitIdx >>> 3], 7 - (bitIdx & 7))
          bitIdx++
        }
      }
    }
  }

  // Pick lowest-penalty mask
  let bestMask = 0
  let bestPenalty = Infinity
  for (let m = 0; m < 8; m++) {
    const trial = modules.map((row, y) =>
      row.map((val, x) => (isFunc[y][x] ? val : val !== maskBit(m, x, y)))
    )
    // Stamp format bits for mask m onto trial
    const saved = modules.map((r) => [...r])
    drawFormatBits(m)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunc[y][x]) trial[y][x] = modules[y][x]
      }
    }
    for (let y = 0; y < size; y++) modules[y] = saved[y]

    const p = computePenalty(trial)
    if (p < bestPenalty) {
      bestPenalty = p
      bestMask = m
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunc[y][x] && maskBit(bestMask, x, y)) {
        modules[y][x] = !modules[y][x]
      }
    }
  }
  drawFormatBits(bestMask)
  return modules
}

export function renderQrCodeSvg(text: string, margin = 3, ariaLabel = tr('扫码二维码')): string {
  const matrix = encodeQrMatrix(text)
  const size = matrix.length
  const total = size + margin * 2
  const parts: string[] = []
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (matrix[y][x]) {
        parts.push(`M${x + margin},${y + margin}h1v1h-1z`)
      }
    }
  }
  const safeLabel = ariaLabel.replace(/"/g, '&quot;')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="${safeLabel}"><rect width="100%" height="100%" fill="#ffffff"/><path d="${parts.join('')}" fill="#111318"/></svg>`
}
