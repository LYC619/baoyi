/**
 * 纯函数 URL 安全策略（零 Electron 依赖，可供纯 Node 沙箱 / CLI / 单测直接复用）。
 */
import { isIP } from 'node:net'

export function isOriginAllowed(rawUrl: string, allowedPatterns: readonly string[]): boolean {
  if (!allowedPatterns.length) return true
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  const origin = url.origin.toLowerCase()
  for (const pattern of allowedPatterns) {
    const p = String(pattern ?? '').trim().toLowerCase()
    if (!p) continue
    if (p === origin) return true
    if (p === 'https://*' && url.protocol === 'https:') return true
    if (p === 'http://*' && url.protocol === 'http:') return true
    const wildcard = /^(https?):\/\/\*\.([a-z0-9.-]+)(?::(\d+))?$/i.exec(p)
    if (wildcard) {
      const [, proto, suffix, port] = wildcard
      if (url.protocol === `${proto}:` && (!port || url.port === port) && (host === suffix || host.endsWith('.' + suffix))) {
        return true
      }
    }
  }
  return false
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function expandIpv6(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0]
  if (!withoutZone) return null
  // Handle IPv4-embedded suffix like ::ffff:127.0.0.1
  const lastColon = withoutZone.lastIndexOf(':')
  let normalized = withoutZone
  if (lastColon !== -1 && withoutZone.slice(lastColon + 1).includes('.')) {
    const v4Part = withoutZone.slice(lastColon + 1)
    const octets = v4Part.split('.').map(Number)
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    normalized = `${withoutZone.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = 8 - (left.length + right.length)
  if (halves.length === 1 && fill !== 0) return null
  if (halves.length === 2 && fill < 1) return null
  const groups = [...left, ...Array(fill).fill('0'), ...right]
  if (groups.length !== 8) return null
  const nums: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
    nums.push(parseInt(g, 16))
  }
  return nums
}

function isPrivateIpv6(raw: string): boolean {
  const groups = expandIpv6(raw)
  if (!groups) return true
  const isAllZero = groups.every((g) => g === 0)
  if (isAllZero) return true // :: unspecified
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
  if (isLoopback) return true // ::1
  // IPv4-mapped ::ffff:a.b.c.d or IPv4-compatible ::a.b.c.d
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)
  if (isV4Mapped) {
    const a = (groups[6] >> 8) & 0xff
    const b = groups[6] & 0xff
    const c = (groups[7] >> 8) & 0xff
    const d = groups[7] & 0xff
    return isPrivateIpv4Octets(a, b, c, d)
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const a = (groups[6] >> 8) & 0xff
    const b = groups[6] & 0xff
    const c = (groups[7] >> 8) & 0xff
    const d = groups[7] & 0xff
    return isPrivateIpv4Octets(a, b, c, d)
  }
  // ULA fc00::/7 (fc00..fdff)
  if ((groups[0] & 0xfe00) === 0xfc00) return true
  // Link-local fe80::/10 (fe80..febf)
  if ((groups[0] & 0xffc0) === 0xfe80) return true
  // Site-local deprecated fec0::/10
  if ((groups[0] & 0xffc0) === 0xfec0) return true
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true
  return false
}

export function isForbiddenMetadataOrUnspecifiedHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h) return true
  const ipKind = isIP(h.split('%')[0])
  if (ipKind === 4) {
    const [a, b] = h.split('.').map(Number)
    if (a === 0 || (a === 169 && b === 254) || a >= 224) return true
    return false
  }
  if (ipKind === 6 || h.includes(':')) {
    const groups = expandIpv6(h)
    if (!groups) return true
    if (groups.every((g) => g === 0)) return true // ::
    if ((groups[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((groups[0] & 0xff00) === 0xff00) return true // ff00::/8 multicast
    const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)
    if (isV4Mapped) {
      const a = (groups[6] >> 8) & 0xff
      const b = groups[6] & 0xff
      if (a === 0 || (a === 169 && b === 254) || a >= 224) return true
    }
    return false
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true
  return false
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (
    !h ||
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa')
  ) {
    return true
  }
  const ipKind = isIP(h.split('%')[0])
  if (ipKind === 4) {
    const [a, b, c, d] = h.split('.').map(Number)
    return isPrivateIpv4Octets(a, b, c, d)
  }
  if (ipKind === 6 || h.includes(':')) {
    return isPrivateIpv6(h)
  }
  // Catch integer/hex/octal IPv4 encodings like 2130706433 or 0x7f000001
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true
  if (/^(?:0[0-7]+|\d+)(?:\.(?:0[0-7]+|\d+)){1,3}$/.test(h)) return true
  return false
}
