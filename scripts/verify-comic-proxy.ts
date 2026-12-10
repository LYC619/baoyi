import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import {comicProxyMap,curlProxy} from '../electron/kinds/image/comic-proxy.ts'
import {JM_API_HOSTS} from '../electron/kinds/image/comic-source-rules.ts'
import {decryptJmDomainPayload, isSafeJmApiHost, JM_DOMAIN_SECRET, mergeJmApiHosts} from '../electron/services/network/builtin-pool-updater.ts'

test('系统代理按各来源域名解析，内置配置独立应用，自定义 SOCKS5 使用远端 DNS',async()=>{
  const firstHost = JM_API_HOSTS[0]
  const settings:unknown[]=[],urls:string[]=[]
  const network={setProxy:async(c:unknown)=>{settings.push(c)},resolveProxy:async(url:string)=>{urls.push(url);return url.includes(firstHost)?'PROXY 127.0.0.1:7890':'SOCKS5 127.0.0.1:1080'}}
  const system=await comicProxyMap({mode:'system'},'',network);assert.deepEqual(settings,[{mode:'system'}]);assert.equal(Object.keys(system).length,10);assert.equal(system[firstHost],'http://127.0.0.1:7890');assert.equal(urls.length,10)
  await comicProxyMap({mode:'builtin'},'127.0.0.1:7890',network);assert.deepEqual(settings[1],{proxyRules:'http://127.0.0.1:7890'})
  const custom=await comicProxyMap({mode:'custom',url:'socks5://127.0.0.1:7890'},'',network,['www.cdnfresh2026.cc']);assert.equal(custom['www.cdnfresh2026.cc'],'socks5h://127.0.0.1:7890');assert.equal(custom[firstHost],'socks5h://127.0.0.1:7890');assert.equal(settings.length,2)
  assert.equal(curlProxy('DIRECT'),'');assert.throws(()=>curlProxy('SOCKS 127.0.0.1:1080'),/不支持/)
})

test('禁漫加密域名池可正确解密并严格过滤非法主机名', () => {
  const keyHex = createHash('md5').update(JM_DOMAIN_SECRET).digest('hex')
  const cipher = createCipheriv('aes-256-ecb', Buffer.from(keyHex, 'utf8'), null)
  const plain = JSON.stringify({
    Server: ['www.cdnalpha.cc', '127.0.0.1', 'bad.local', 'www.cdnbeta.net', 'https://evil.com/path']
  })
  const encrypted = '\uFEFF  ' + Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]).toString('base64')
  const hosts = decryptJmDomainPayload(encrypted)
  assert.deepEqual(hosts, ['www.cdnalpha.cc', 'www.cdnbeta.net'])
  assert.equal(isSafeJmApiHost('www.cdnalpha.cc'), true)
  assert.equal(isSafeJmApiHost('192.168.1.1'), false)
  assert.equal(isSafeJmApiHost('intranet.local'), false)
  const merged = mergeJmApiHosts(['www.cdnalpha.cc'], JM_API_HOSTS)
  assert.equal(merged[0], 'www.cdnalpha.cc')
  assert.ok(merged.includes(JM_API_HOSTS[0]))
})
