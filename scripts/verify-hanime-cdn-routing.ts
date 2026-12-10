import assert from 'node:assert/strict'
import net from 'node:net'
import { createCipheriv, createHash } from 'node:crypto'
import {
  buildBuiltinHostResolverRules,
  buildHanimeHostResolverRules,
  getHanimeHostsStatus,
  HANIME_BACKUP_MEDIA_CDN_HOST,
  HANIME_CLOUDFLARE_IPS,
  HANIME_MEDIA_CDN_HOST,
  isHanimeHost,
  isHanimeMediaCdnHost,
  isPicaHost,
  PICA_HOSTS,
  toHanimeMediaCdnUrl
} from '../electron/services/hanime/hanime-network-rules.ts'
import { resetDirectMediaRoute, streamHanimeMediaDirect } from '../electron/services/hanime/hanime-direct.ts'
import {
  isHealthyCloudflareCustomerProbe,
  isPublicIpv4,
  mergeCloudflarePool,
  parseCustomIps,
  parseHttpProbeHead,
  refreshCloudflareEdgePool,
  JM_DOMAIN_SECRET,
  refreshJmDomainPool
} from '../electron/services/network/builtin-pool-updater.ts'

// The watch page is reachable while an older HLS CDN has poisoned system DNS.
// Keep the original URL/Host/SNI, resolve its stable provider alias dynamically.
const cdn = 'abre-videos.youjizz.com'
const alias = 'abre-videos.youjizz.com.lds.rncdn7.com'
const status = getHanimeHostsStatus({ startupIp: '172.67.75.184' })
assert.ok(status.resolverRules.split(', ').includes(`MAP ${cdn} ${alias}`), 'built-in routing must cover the HLS CDN, not just the watch page')
assert.ok(status.hosts.includes(cdn), 'settings must show the media domain actually covered')
assert.match(status.resolverRules, /MAP hanime1\.me 172\.67\.75\.184/)

// Retired degraded IP 104.25.254.167 in existing user DBs must auto-heal to HANIME_CLOUDFLARE_IPS[0].
const healed = getHanimeHostsStatus({ startupIp: '104.25.254.167' })
assert.equal(healed.startupIp, HANIME_CLOUDFLARE_IPS[0], 'retired degraded IP must fall back to primary Cloudflare IP')
assert.match(healed.resolverRules, new RegExp(`MAP hanime1\\.me ${HANIME_CLOUDFLARE_IPS[0].replace(/\./g, '\\.')}`))

assert.equal(isHanimeHost(cdn), false, 'media CDN must not become an allowed watch/verification host')
assert.equal(getHanimeHostsStatus({ enabled: false }).resolverRules, '', 'disabling built-in hosts disables CDN mapping too')
assert.equal(buildHanimeHostResolverRules([], '192.0.2.1'), '', 'explicit empty scope must stay empty')
assert.equal(buildHanimeHostResolverRules(['hanime1.me'], '192.0.2.1'), 'MAP hanime1.me 192.0.2.1', 'explicit site-only scope stays unchanged')
assert.ok(!status.resolverRules.includes('MAP *'), 'no wildcard remapping')

// Upstream backup media CDN host rules (vdownload.hembed.com <-> 1497203185.rsc.cdn77.org).
assert.equal(isHanimeMediaCdnHost(HANIME_MEDIA_CDN_HOST), true)
assert.equal(isHanimeMediaCdnHost(HANIME_BACKUP_MEDIA_CDN_HOST), true)
assert.equal(isHanimeHost(HANIME_BACKUP_MEDIA_CDN_HOST), false, 'backup media CDN must not become an allowed watch host')
assert.equal(
  toHanimeMediaCdnUrl('https://vdownload.hembed.com/408317-sc-720p.mp4?secure=abc,123'),
  'https://1497203185.rsc.cdn77.org/408317-sc-720p.mp4?secure=abc,123'
)
assert.equal(
  toHanimeMediaCdnUrl('https://example.com/408317.mp4'),
  'https://example.com/408317.mp4',
  'unrelated hosts must not be rewritten'
)

const builtinRules = buildBuiltinHostResolverRules('172.64.229.154')
assert.doesNotMatch(buildBuiltinHostResolverRules(undefined, true, false), /picacomic/)
assert.doesNotMatch(buildBuiltinHostResolverRules(undefined, false, true), /hanime/)
assert.equal(buildBuiltinHostResolverRules(undefined, false, false), '')
const cipher = createCipheriv('aes-256-ecb', Buffer.from(createHash('md5').update(JM_DOMAIN_SECRET).digest('hex')), null)
const emptyList = Buffer.concat([cipher.update(JSON.stringify({ Server: [] })), cipher.final()]).toString('base64')
await assert.rejects(refreshJmDomainPool({ urls: ['fixture'], fetchImpl: async () => new Response(emptyList) }), /域名/)
for (const picaHost of PICA_HOSTS) {
  assert.ok(builtinRules.split(', ').includes(`MAP ${picaHost} 172.64.229.154`), `built-in startup rules must cover ${picaHost}`)
  assert.equal(isPicaHost(picaHost), true)
  assert.equal(isHanimeHost(picaHost), false, 'Pica hosts must not become allowed Hanime watch hosts')
}
assert.equal(isPicaHost('sub.picacomic.com'), true)
assert.equal(isPicaHost('evil-picacomic.com'), false)
assert.equal(isPicaHost('api.themoviedb.org'), false)

// Direct media fallback must reject untrusted hosts and rotate across resetting TCP nodes.
await assert.rejects(streamHanimeMediaDirect('https://hanime1.me/watch?v=1'), /仅支持受信任/)
await assert.rejects(streamHanimeMediaDirect('http://vdownload.hembed.com/v.mp4'), /仅支持受信任/)
resetDirectMediaRoute()
let socketConnections = 0
const rstServer = net.createServer((socket) => { socketConnections += 1; socket.destroy() })
await new Promise<void>((resolve) => rstServer.listen(0, '127.0.0.1', resolve))
const rstPort = (rstServer.address() as net.AddressInfo).port
const resolvedHosts: string[] = []
try {
  await assert.rejects(
    streamHanimeMediaDirect('https://vdownload.hembed.com/408317-sc-720p.mp4?secure=x', undefined, {
      port: rstPort,
      connectTimeoutMs: 500,
      resolveIps: async (host) => { resolvedHosts.push(host); return ['127.0.0.1'] }
    }),
    /ECONNRESET|socket hang up|disconnected|连接/i
  )
  assert.deepEqual(resolvedHosts, [HANIME_MEDIA_CDN_HOST, HANIME_BACKUP_MEDIA_CDN_HOST])
  assert.equal(socketConnections, 2, 'must try backup CDN SNI first, then fall back to primary CDN SNI')
} finally {
  rstServer.close()
  resetDirectMediaRoute()
}

// Dynamic Cloudflare customer-edge probe & custom IP pool merging.
assert.equal(isPublicIpv4('172.67.75.184'), true)
assert.equal(isPublicIpv4('127.0.0.1'), false)
assert.equal(isPublicIpv4('192.168.1.10'), false)
assert.equal(isPublicIpv4('100.64.0.1'), false)
assert.deepEqual(parseCustomIps(' 104.18.21.135, 172.67.75.184；104.18.21.135 '), ['104.18.21.135', '172.67.75.184'])
assert.throws(() => parseCustomIps('192.168.1.1'), /公网 IPv4/)

// Customer-tier Anycast IP returns 400 + cf-ray, whereas Enterprise-restricted 1034 returns 403 Forbidden.
const goodHead = parseHttpProbeHead('HTTP/1.1 400 Bad Request\r\nDate: Sat, 28 Nov 2026 07:00:00 GMT\r\nCF-Ray: 8e1234567890-HKG\r\n\r\n')
assert.equal(isHealthyCloudflareCustomerProbe(goodHead), true)
const enterpriseBlockedHead = parseHttpProbeHead('HTTP/1.1 403 Forbidden\r\nCF-Ray: 8e1234567890-HKG\r\n\r\nerror code: 1034')
assert.equal(isHealthyCloudflareCustomerProbe(enterpriseBlockedHead), false)
const nonCfHead = parseHttpProbeHead('HTTP/1.1 200 OK\r\nServer: nginx\r\n\r\n')
assert.equal(isHealthyCloudflareCustomerProbe(nonCfHead), false)

const refreshedPool = await refreshCloudflareEdgePool({
  customRaw: '104.18.21.135',
  fetchImpl: async () => new Response(JSON.stringify({ Answer: [{ type: 1, data: '172.67.200.10' }, { type: 1, data: '104.16.0.1' }] }), { status: 200 }),
  probeImpl: async (ip) => ({
    ok: ip === '172.67.200.10' || ip === '104.18.21.135',
    ip,
    latencyMs: ip === '172.67.200.10' ? 120 : 260,
    statusCode: 400
  })
})
assert.deepEqual(refreshedPool.ips, ['172.67.200.10', '104.18.21.135'])
assert.equal(refreshedPool.fastestIp, '172.67.200.10')
const dynamicStatus = getHanimeHostsStatus({ pool: mergeCloudflarePool('104.18.21.135', refreshedPool.ips) })
assert.equal(dynamicStatus.ips[0], '104.18.21.135')
assert.equal(dynamicStatus.startupIp, '104.18.21.135')

console.log('PASS Hanime CDN routing, backup media CDN, retired IP auto-healing, dynamic pool probe, site scope, and Pica coverage')
