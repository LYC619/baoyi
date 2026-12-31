import { MessageChannel, parentPort, receiveMessageOnPort } from 'node:worker_threads'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { parse as parseHtml } from 'node-html-parser'
import { getQuickJS, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime } from 'quickjs-emscripten'

interface RpcResponseMsg {
  type: 'rpc-res'
  rpcId: number
  ok: boolean
  value?: unknown
  error?: string
  code?: string
}

export interface WorkerHostInfo {
  sourceId: string
  name: string
  version: string
  baseUrl: string
  origins: string[]
  mediaOrigins: string[]
  publishOrigins: string[]
  networkMode: 'http' | 'browser'
  pluginFormat?: 'baoyi' | 'hghubx-v1'
  limits: {
    maxHtmlBytes: number
    maxResponseBytes: number
    timeoutMs: number
  }
}

interface CallTaskMsg {
  type: 'inspect' | 'call'
  taskId: number
  code: string
  method?: string
  params?: unknown
  ctx?: { baseUrl?: string }
  hostInfo?: WorkerHostInfo
  timeoutMs: number
  memoryLimitBytes?: number
  stackLimitBytes?: number
}

type ParentMsg = RpcResponseMsg | CallTaskMsg

const port = parentPort
if (!port) {
  throw new Error('quickjs-worker must run inside a worker_threads Worker')
}

const DEFAULT_MEMORY_LIMIT = 32 * 1024 * 1024 // 32 MiB
const DEFAULT_STACK_LIMIT = 512 * 1024 // 512 KiB
const MAX_HTML_NODES = 5000
const MAX_PLUGIN_CODE_BYTES = 2 * 1024 * 1024 // 2 MiB (matches HGhubX v1 MAX_CODE_BYTES)
const MAX_CRYPTO_OUTPUT_BYTES = 8 * 1024 * 1024
const MAX_EPHEMERAL_ECDH_KEYS = 16

interface PendingRpc {
  resolve: (val: unknown) => void
  reject: (err: Error) => void
}

let rpcSeq = 0
const pendingRpcs = new Map<number, PendingRpc>()

function requestParentRpc(op: string, payload: unknown): Promise<unknown> {
  const rpcId = ++rpcSeq
  return new Promise((resolve, reject) => {
    pendingRpcs.set(rpcId, { resolve, reject })
    port!.postMessage({ type: 'rpc-req', rpcId, op, payload })
  })
}

function requestParentRpcSync(op: string, payload: unknown, deadline: number): unknown {
  const remaining = Math.max(1, deadline - Date.now())
  if (Date.now() > deadline) {
    throw new Error('插件执行超时，已强制中断')
  }
  const { port1, port2 } = new MessageChannel()
  const lockBuffer = new SharedArrayBuffer(4)
  const lock = new Int32Array(lockBuffer)
  try {
    port!.postMessage({ type: 'rpc-sync-req', op, payload, replyPort: port2, lockBuffer }, [port2])
    const waitResult = Atomics.wait(lock, 0, 0, remaining)
    if (waitResult === 'timed-out') {
      throw new Error('插件宿主调用超时，已强制中断')
    }
    const received = receiveMessageOnPort(port1)
    if (!received || !received.message) {
      throw new Error('宿主调用未返回结果')
    }
    const msg = received.message as { ok: boolean; value?: unknown; error?: string }
    if (!msg.ok) {
      throw new Error(msg.error || '宿主调用失败')
    }
    return msg.value
  } finally {
    port1.close()
  }
}

function safeDispose(vm: QuickJSContext, handle: QuickJSHandle): void {
  if (handle === vm.undefined || handle === vm.null || handle === vm.true || handle === vm.false) return
  if (handle.alive) handle.dispose()
}

function toQuickJsValue(vm: QuickJSContext, value: unknown): QuickJSHandle {
  if (value === undefined) return vm.undefined
  if (value === null) return vm.null
  if (typeof value === 'boolean') return value ? vm.true : vm.false
  if (typeof value === 'number') return vm.newNumber(Number.isFinite(value) ? value : 0)
  if (typeof value === 'string') return vm.newString(value)
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const arr = vm.newArray()
    for (let i = 0; i < value.length; i++) {
      const n = vm.newNumber(value[i])
      vm.setProp(arr, i, n)
      safeDispose(vm, n)
    }
    const maker = vm.getProp(vm.global, '__baoyiMakeU8')
    if (vm.typeof(maker) === 'function') {
      const res = vm.callFunction(maker, vm.undefined, arr)
      safeDispose(vm, maker)
      safeDispose(vm, arr)
      if (!res.error) return res.value
      safeDispose(vm, res.error)
      return vm.undefined
    }
    safeDispose(vm, maker)
    return arr
  }
  if (Array.isArray(value)) {
    const arr = vm.newArray()
    for (let i = 0; i < value.length; i++) {
      const el = toQuickJsValue(vm, value[i])
      vm.setProp(arr, i, el)
      safeDispose(vm, el)
    }
    return arr
  }
  if (typeof value === 'object') {
    const obj = vm.newObject()
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      const prop = toQuickJsValue(vm, v)
      vm.setProp(obj, k, prop)
      safeDispose(vm, prop)
    }
    return obj
  }
  return vm.undefined
}

function drainJobs(rt: QuickJSRuntime): void {
  let guard = 0
  while (guard < 5000) {
    const res = rt.executePendingJobs(64)
    if (res.error) {
      res.error.dispose()
      break
    }
    if (res.value === 0) break
    guard++
  }
}

function decodeBase64Flexible(raw: string): Buffer {
  const clean = String(raw ?? '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  const pad = (4 - (clean.length % 4)) % 4
  return Buffer.from(clean + '='.repeat(pad), 'base64')
}

function toB64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function decodeBuf(data: string, enc: string = 'utf8'): Buffer {
  if (enc === 'hex') return Buffer.from(data, 'hex')
  if (enc === 'base64' || enc === 'b64') return decodeBase64Flexible(data)
  return Buffer.from(data, 'utf8')
}

function encodeBuf(buf: Buffer, enc: string = 'utf8'): string {
  if (enc === 'hex') return buf.toString('hex')
  if (enc === 'base64' || enc === 'b64') return buf.toString('base64')
  return buf.toString('utf8')
}

function extractBytesArg(raw: unknown): Buffer {
  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) return Buffer.from(raw)
  if (raw instanceof ArrayBuffer) return Buffer.from(raw)
  if (Array.isArray(raw)) return Buffer.from(raw.map((n) => Number(n) & 0xff))
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    const keys = Object.keys(o)
      .filter((k) => /^\d+$/.test(k))
      .map(Number)
      .sort((a, b) => a - b)
    if (keys.length) {
      return Buffer.from(keys.map((k) => Number(o[String(k)]) & 0xff))
    }
  }
  return Buffer.alloc(0)
}

function decodeInputField(obj: Record<string, unknown>, prefix: string, required = true): Buffer {
  if (typeof obj[`${prefix}B64`] === 'string') return decodeBase64Flexible(obj[`${prefix}B64`] as string)
  if (typeof obj[`${prefix}B64Url`] === 'string') return decodeBase64Flexible(obj[`${prefix}B64Url`] as string)
  if (typeof obj[`${prefix}Hex`] === 'string') return Buffer.from(obj[`${prefix}Hex`] as string, 'hex')
  if (typeof obj[`${prefix}Utf8`] === 'string') return Buffer.from(obj[`${prefix}Utf8`] as string, 'utf8')
  if (required) throw new Error(`缺少加密参数 ${prefix}`)
  return Buffer.alloc(0)
}

function resolveAesBits(keyBuf: Buffer, explicitBits?: unknown): 128 | 192 | 256 {
  const actual = keyBuf.length * 8
  if (actual !== 128 && actual !== 192 && actual !== 256) {
    throw new Error('AES 密钥长度必须为 16、24 或 32 字节')
  }
  if (explicitBits !== undefined && Number(explicitBits) !== actual) {
    throw new Error('AES 密钥长度与 bits 参数不匹配')
  }
  return actual as 128 | 192 | 256
}

const ALLOWED_CIPHERS = new Set([
  'aes-128-cbc',
  'aes-192-cbc',
  'aes-256-cbc',
  'aes-128-ecb',
  'aes-192-ecb',
  'aes-256-ecb',
  'aes-128-ctr',
  'aes-192-ctr',
  'aes-256-ctr',
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm'
])

function injectHostApi(
  vm: QuickJSContext,
  rt: QuickJSRuntime,
  task: CallTaskMsg,
  deadline: number,
  onAsyncSettled: () => void,
  disposedRef: { disposed: boolean }
): QuickJSHandle {
  const hostObj = vm.newObject()
  const isHghubx = task.hostInfo?.pluginFormat === 'hghubx-v1'
  const info: WorkerHostInfo = task.hostInfo ?? {
    sourceId: 'plugin',
    name: 'plugin',
    version: '1.0.0',
    baseUrl: task.ctx?.baseUrl ?? '',
    origins: [],
    mediaOrigins: [],
    publishOrigins: [],
    networkMode: 'http',
    limits: {
      maxHtmlBytes: 2 * 1024 * 1024,
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: task.timeoutMs
    }
  }

  // host.info & host.auth & host.baseUrl
  const infoHandle = toQuickJsValue(vm, {
    sourceId: info.sourceId,
    name: info.name,
    version: info.version,
    baseUrl: info.baseUrl,
    origins: info.origins,
    mediaOrigins: info.mediaOrigins,
    publishOrigins: info.publishOrigins,
    networkMode: info.networkMode,
    limits: info.limits
  })
  vm.setProp(hostObj, 'info', infoHandle)
  infoHandle.dispose()

  const baseUrlHandle = vm.newString(info.baseUrl)
  vm.setProp(hostObj, 'baseUrl', baseUrlHandle)
  baseUrlHandle.dispose()

  const authHandle = toQuickJsValue(vm, { token: null })
  vm.setProp(hostObj, 'auth', authHandle)
  authHandle.dispose()

  const bindSyncRpc = (name: string, op: string) => {
    const fn = vm.newFunction(name, (...argHandles) => {
      const args = argHandles.map((h) => vm.dump(h))
      if (task.type === 'inspect') {
        throw new Error('插件加载阶段禁止发起网络或存储调用')
      }
      const res = requestParentRpcSync(op, args.length === 1 ? args[0] : args, deadline)
      return toQuickJsValue(vm, res)
    })
    vm.setProp(hostObj, name, fn)
    fn.dispose()
  }

  const bindAsyncRpc = (name: string, op: string) => {
    const fn = vm.newFunction(name, (...argHandles) => {
      const args = argHandles.map((h) => vm.dump(h))
      const deferred = vm.newPromise()
      requestParentRpc(op, args.length === 1 ? args[0] : args)
        .then((res) => {
          if (disposedRef.disposed) return
          const handle = toQuickJsValue(vm, res)
          deferred.resolve(handle)
          safeDispose(vm, handle)
          drainJobs(rt)
          onAsyncSettled()
        })
        .catch((err: unknown) => {
          if (disposedRef.disposed) return
          const msg = err instanceof Error ? err.message : String(err)
          const errHandle = vm.newError(msg)
          deferred.reject(errHandle)
          errHandle.dispose()
          drainJobs(rt)
          onAsyncSettled()
        })
      return deferred.handle
    })
    vm.setProp(hostObj, name, fn)
    fn.dispose()
  }

  // Network RPCs:
  // - host.fetch & host.browserFetch are synchronous (HGhubX v1 contract; also works with `await host.fetch(...)` in BaoYi plugins!)
  // - host.fetchAsync is genuinely concurrent async Promise
  bindSyncRpc('fetch', 'fetch')
  bindSyncRpc('browserFetch', 'browserFetch')
  bindAsyncRpc('fetchAsync', 'fetch')

  // Pure HTML CSS selector helper (node-html-parser)
  let lastHtmlStr = ''
  let lastHtmlDoc: ReturnType<typeof parseHtml> | null = null
  const htmlQueryFn = vm.newFunction('htmlQuery', (htmlH, selH) => {
    const html = String(vm.dump(htmlH) ?? '')
    const selector = String(vm.dump(selH) ?? '').trim()
    if (!html || !selector) return toQuickJsValue(vm, [])
    if (html !== lastHtmlStr || !lastHtmlDoc) {
      lastHtmlStr = html
      lastHtmlDoc = parseHtml(html)
    }
    const nodes = lastHtmlDoc.querySelectorAll(selector).slice(0, MAX_HTML_NODES)
    const mapped = nodes.map((node) => ({
      text: node.text.trim(),
      html: node.innerHTML,
      attrs: node.attributes
    }))
    return toQuickJsValue(vm, mapped)
  })
  vm.setProp(hostObj, 'htmlQuery', htmlQueryFn)
  htmlQueryFn.dispose()

  // Crypto helpers (Node node:crypto / node:zlib, full HGhubX v1 + BaoYi parity)
  const cryptoObj = vm.newObject()
  const ecdhKeys = new Map<number, crypto.ECDH>()
  let ecdhSeq = 1
  const addCryptoFn = (name: string, impl: (...args: unknown[]) => unknown) => {
    const fn = vm.newFunction(name, (...handles) => {
      const args = handles.map((h) => vm.dump(h))
      return toQuickJsValue(vm, impl(...args))
    })
    vm.setProp(cryptoObj, name, fn)
    fn.dispose()
  }

  const hashHex = (alg: string, input: unknown): string => {
    const safeAlg = ['md5', 'sha1', 'sha256', 'sha384', 'sha512'].includes(alg.toLowerCase())
      ? alg.toLowerCase()
      : 'sha256'
    const buf =
      input && typeof input === 'object'
        ? decodeInputField(input as Record<string, unknown>, 'data', true)
        : Buffer.from(String(input ?? ''), 'utf8')
    return crypto.createHash(safeAlg).update(buf).digest('hex')
  }

  addCryptoFn('md5', (input) => hashHex('md5', input))
  addCryptoFn('md5Hex', (input) => hashHex('md5', input))
  addCryptoFn('sha1Hex', (input) => hashHex('sha1', input))
  addCryptoFn('sha256', (input) => hashHex('sha256', input))
  addCryptoFn('sha256Hex', (input) => hashHex('sha256', input))
  addCryptoFn('sha384Hex', (input) => hashHex('sha384', input))
  addCryptoFn('sha512Hex', (input) => hashHex('sha512', input))
  addCryptoFn('hashHex', (alg, input) => hashHex(String(alg ?? 'sha256'), input))
  addCryptoFn('hash', (input) => {
    const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    const alg = String(o.alg ?? 'sha256').toLowerCase()
    if (!['md5', 'sha1', 'sha256', 'sha384', 'sha512'].includes(alg)) throw new Error('不支持的摘要算法')
    const buf = decodeInputField(o, 'data', true)
    const digest = crypto.createHash(alg).update(buf).digest()
    return { hex: digest.toString('hex'), b64: digest.toString('base64'), b64url: toB64Url(digest) }
  })

  addCryptoFn('randomBytes', (len) => {
    const n = Math.min(256, Math.max(1, Math.round(Number(len) || 16)))
    const buf = crypto.randomBytes(n)
    return { b64: buf.toString('base64'), b64url: toB64Url(buf), hex: buf.toString('hex') }
  })

  // Text & binary encoding helpers
  addCryptoFn('base64Encode', (input) => {
    const buf = Buffer.from(String(input ?? ''), 'utf8')
    if (isHghubx) return { b64: buf.toString('base64'), b64url: toB64Url(buf) }
    return buf.toString('base64')
  })
  addCryptoFn('base64Decode', (input) => decodeBase64Flexible(String(input ?? '')).toString('utf8'))
  addCryptoFn('base64DecodeBytes', (input) => new Uint8Array(decodeBase64Flexible(String(input ?? ''))))
  addCryptoFn('base64EncodeBytes', (bytes) => {
    const buf = extractBytesArg(bytes)
    return { b64: buf.toString('base64'), b64url: toB64Url(buf) }
  })
  addCryptoFn('hexEncode', (input) => Buffer.from(String(input ?? ''), 'utf8').toString('hex'))
  addCryptoFn('hexDecode', (input) => Buffer.from(String(input ?? ''), 'hex').toString('utf8'))
  addCryptoFn('hexDecodeBytes', (hex) => new Uint8Array(Buffer.from(String(hex ?? '').replace(/\s+/g, ''), 'hex')))
  addCryptoFn('hexEncodeBytes', (bytes) => extractBytesArg(bytes).toString('hex'))
  addCryptoFn('utf8ToBytes', (text) => new Uint8Array(Buffer.from(String(text ?? ''), 'utf8')))
  addCryptoFn('bytesToUtf8', (bytes) => extractBytesArg(bytes).toString('utf8'))
  addCryptoFn('base64ToHex', (b64) => decodeBase64Flexible(String(b64 ?? '')).toString('hex'))
  addCryptoFn('hexToBase64', (hex) => {
    const buf = Buffer.from(String(hex ?? '').replace(/\s+/g, ''), 'hex')
    return { b64: buf.toString('base64'), b64url: toB64Url(buf) }
  })
  addCryptoFn('utf8ToHex', (text) => Buffer.from(String(text ?? ''), 'utf8').toString('hex'))
  addCryptoFn('hexToUtf8', (hex) => Buffer.from(String(hex ?? '').replace(/\s+/g, ''), 'hex').toString('utf8'))

  // Ephemeral ECDH P-256 + HKDF-SHA256 (exact HGhubX v1 parity)
  addCryptoFn('ecdhP256Create', () => {
    if (ecdhKeys.size >= MAX_EPHEMERAL_ECDH_KEYS) {
      throw new Error('临时密钥对数量超出单次调用上限')
    }
    const ecdh = crypto.createECDH('prime256v1')
    ecdh.generateKeys()
    const pub = ecdh.getPublicKey()
    const handle = ecdhSeq++
    ecdhKeys.set(handle, ecdh)
    return { handle, publicKeyB64Url: toB64Url(pub), publicKeyB64: pub.toString('base64') }
  })
  addCryptoFn('ecdhP256Derive', (handleRaw, peerPubRaw, saltRaw, infosRaw) => {
    const handle = Number(handleRaw)
    const ecdh = ecdhKeys.get(handle)
    if (!ecdh) throw new Error('插件运行异常，请重试')
    ecdhKeys.delete(handle)
    const infos = Array.isArray(infosRaw) ? infosRaw.map(String) : []
    if (!infos.length || infos.length > 8) throw new Error('ECDH 派生 info 数量无效')
    const peerBuf = decodeBase64Flexible(String(peerPubRaw ?? ''))
    const saltBuf = decodeBase64Flexible(String(saltRaw ?? ''))
    const shared = ecdh.computeSecret(peerBuf)
    return infos.map((infoStr) => {
      const okm = Buffer.from(crypto.hkdfSync('sha256', shared, saltBuf, Buffer.from(infoStr, 'utf8'), 32))
      return okm.toString('base64')
    })
  })

  // HMAC helpers (support both HGhubX object form and BaoYi positional form)
  const runHmac = (alg: string, input: Record<string, unknown>) => {
    const key = decodeInputField(input, 'key', true)
    const data = decodeInputField(input, 'data', true)
    const digest = crypto.createHmac(alg, key).update(data).digest()
    return { b64: digest.toString('base64'), b64url: toB64Url(digest), hex: digest.toString('hex') }
  }
  addCryptoFn('hmac', (input) => {
    const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    const alg = String(o.alg ?? 'sha256').toLowerCase()
    if (!['md5', 'sha1', 'sha256', 'sha384', 'sha512'].includes(alg)) throw new Error('不支持的 HMAC 算法')
    return runHmac(alg, o)
  })
  addCryptoFn('hmacSha256', (first, second) => {
    if (first && typeof first === 'object') {
      const r = runHmac('sha256', first as Record<string, unknown>)
      return { b64: r.b64, hex: r.hex }
    }
    return crypto.createHmac('sha256', String(first ?? '')).update(String(second ?? ''), 'utf8').digest('hex')
  })
  addCryptoFn('hmacMd5', (input) => {
    const r = runHmac('md5', (input && typeof input === 'object' ? input : {}) as Record<string, unknown>)
    return { b64: r.b64, hex: r.hex }
  })
  addCryptoFn('hmacSha1', (input) => {
    const r = runHmac('sha1', (input && typeof input === 'object' ? input : {}) as Record<string, unknown>)
    return { b64: r.b64, hex: r.hex }
  })
  addCryptoFn('hmacSha512', (input) => {
    const r = runHmac('sha512', (input && typeof input === 'object' ? input : {}) as Record<string, unknown>)
    return { b64: r.b64, hex: r.hex }
  })

  // KDF: PBKDF2 & HKDF
  addCryptoFn('pbkdf2', (first, salt, iterations, keylen, digest) => {
    if (first && typeof first === 'object') {
      const o = first as Record<string, unknown>
      const pw = decodeInputField(o, 'password', true)
      const sl = decodeInputField(o, 'salt', true)
      const iter = Math.min(Math.max(1, Number(o.iterations) || 1000), 250_000)
      const len = Math.min(Math.max(1, Number(o.keyLen ?? o.len) || 32), 256)
      const alg = ['sha1', 'sha256', 'sha384', 'sha512'].includes(String(o.alg)) ? String(o.alg) : 'sha256'
      const out = crypto.pbkdf2Sync(pw, sl, iter, len, alg)
      return { b64: out.toString('base64'), b64url: toB64Url(out), hex: out.toString('hex') }
    }
    const iter = Math.min(Math.max(1, Number(iterations) || 1000), 250_000)
    const len = Math.min(Math.max(1, Number(keylen) || 32), 256)
    const alg = ['sha256', 'sha512', 'sha1'].includes(String(digest)) ? String(digest) : 'sha256'
    return crypto.pbkdf2Sync(String(first ?? ''), String(salt ?? ''), iter, len, alg).toString('hex')
  })
  addCryptoFn('hkdf', (input) => {
    const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    const alg = ['sha256', 'sha384', 'sha512'].includes(String(o.alg)) ? String(o.alg) : 'sha256'
    const ikm =
      o.ikmB64 || o.ikmB64Url || o.ikmHex || o.ikmUtf8
        ? decodeInputField(o, 'ikm', true)
        : decodeInputField(o, 'key', true)
    const salt = decodeInputField(o, 'salt', false)
    const infoBuf = decodeInputField(o, 'info', false)
    const len = Math.min(Math.max(1, Number(o.len ?? o.keyLen) || 32), 1024)
    const out = Buffer.from(crypto.hkdfSync(alg, ikm, salt, infoBuf, len))
    return { b64: out.toString('base64'), b64url: toB64Url(out), hex: out.toString('hex') }
  })

  // HGhubX AES-GCM / CBC / ECB / CTR
  const runAesGcmEncrypt = (o: Record<string, unknown>, force256: boolean) => {
    const key = decodeInputField(o, 'key', true)
    const bits = resolveAesBits(key, force256 ? 256 : o.bits)
    const nonce =
      o.nonceB64 || o.nonceB64Url || o.nonceHex || o.nonceUtf8
        ? decodeInputField(o, 'nonce', true)
        : decodeInputField(o, 'iv', true)
    if (nonce.length !== 12) throw new Error('AES-GCM nonce 长度必须为 12 字节')
    const plaintext = decodeInputField(o, 'plaintext', false)
    const aad = decodeInputField(o, 'aad', false)
    const cipher = crypto.createCipheriv(`aes-${bits}-gcm`, key, nonce) as crypto.CipherGCM
    if (aad.length) cipher.setAAD(aad)
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
    return {
      ciphertextB64: ct.toString('base64'),
      ciphertextB64Url: toB64Url(ct),
      ciphertextHex: ct.toString('hex')
    }
  }
  const runAesGcmDecrypt = (o: Record<string, unknown>, force256: boolean) => {
    const key = decodeInputField(o, 'key', true)
    const bits = resolveAesBits(key, force256 ? 256 : o.bits)
    const nonce =
      o.nonceB64 || o.nonceB64Url || o.nonceHex || o.nonceUtf8
        ? decodeInputField(o, 'nonce', true)
        : decodeInputField(o, 'iv', true)
    if (nonce.length !== 12) throw new Error('AES-GCM nonce 长度必须为 12 字节')
    const rawCt = decodeInputField(o, 'ciphertext', true)
    const aad = decodeInputField(o, 'aad', false)
    let ct: Buffer
    let tag: Buffer
    if (o.tagB64 || o.tagB64Url || o.tagHex) {
      tag = decodeInputField(o, 'tag', true)
      ct = rawCt
    } else {
      if (rawCt.length < 16) throw new Error('AES-GCM 密文长度不足')
      ct = rawCt.subarray(0, rawCt.length - 16)
      tag = rawCt.subarray(rawCt.length - 16)
    }
    const decipher = crypto.createDecipheriv(`aes-${bits}-gcm`, key, nonce) as crypto.DecipherGCM
    if (aad.length) decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    const pt = Buffer.concat([decipher.update(ct), decipher.final()])
    return {
      plaintextB64: pt.toString('base64'),
      plaintextHex: pt.toString('hex'),
      plaintextUtf8: pt.toString('utf8')
    }
  }

  addCryptoFn('aes256GcmEncrypt', (opts) => {
    const r = runAesGcmEncrypt((opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>, true)
    return { ciphertextB64: r.ciphertextB64, ciphertextB64Url: r.ciphertextB64Url }
  })
  addCryptoFn('aes256GcmDecrypt', (opts) => {
    const r = runAesGcmDecrypt((opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>, true)
    return { plaintextB64: r.plaintextB64, plaintextUtf8: r.plaintextUtf8 }
  })
  addCryptoFn('aesGcmEncrypt', (opts) =>
    runAesGcmEncrypt((opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>, false)
  )
  addCryptoFn('aesGcmDecrypt', (opts) =>
    runAesGcmDecrypt((opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>, false)
  )

  const runBlockEncrypt = (mode: 'cbc' | 'ecb' | 'ctr', opts: unknown) => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const key = decodeInputField(o, 'key', true)
    const bits = resolveAesBits(key, o.bits)
    let iv: Buffer | null = null
    if (mode === 'cbc') {
      iv = decodeInputField(o, 'iv', true)
    } else if (mode === 'ctr') {
      iv =
        o.counterB64 || o.counterB64Url || o.counterHex || o.counterUtf8
          ? decodeInputField(o, 'counter', true)
          : o.nonceB64 || o.nonceB64Url || o.nonceHex || o.nonceUtf8
            ? decodeInputField(o, 'nonce', true)
            : decodeInputField(o, 'iv', true)
    }
    const pt = decodeInputField(o, 'plaintext', false)
    const cipher = crypto.createCipheriv(`aes-${bits}-${mode}`, key, iv)
    if (mode !== 'ctr' && (o.noPadding === true || o.padding === 'none')) {
      cipher.setAutoPadding(false)
    }
    const ct = Buffer.concat([cipher.update(pt), cipher.final()])
    return {
      ciphertextB64: ct.toString('base64'),
      ciphertextB64Url: toB64Url(ct),
      ciphertextHex: ct.toString('hex')
    }
  }
  const runBlockDecrypt = (mode: 'cbc' | 'ecb' | 'ctr', opts: unknown) => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const key = decodeInputField(o, 'key', true)
    const bits = resolveAesBits(key, o.bits)
    let iv: Buffer | null = null
    if (mode === 'cbc') {
      iv = decodeInputField(o, 'iv', true)
    } else if (mode === 'ctr') {
      iv =
        o.counterB64 || o.counterB64Url || o.counterHex || o.counterUtf8
          ? decodeInputField(o, 'counter', true)
          : o.nonceB64 || o.nonceB64Url || o.nonceHex || o.nonceUtf8
            ? decodeInputField(o, 'nonce', true)
            : decodeInputField(o, 'iv', true)
    }
    const ct = decodeInputField(o, 'ciphertext', true)
    const decipher = crypto.createDecipheriv(`aes-${bits}-${mode}`, key, iv)
    if (mode !== 'ctr' && (o.noPadding === true || o.padding === 'none')) {
      decipher.setAutoPadding(false)
    }
    const pt = Buffer.concat([decipher.update(ct), decipher.final()])
    return {
      plaintextB64: pt.toString('base64'),
      plaintextHex: pt.toString('hex'),
      plaintextUtf8: pt.toString('utf8')
    }
  }

  addCryptoFn('aesCbcEncrypt', (opts) => runBlockEncrypt('cbc', opts))
  addCryptoFn('aesCbcDecrypt', (opts) => runBlockDecrypt('cbc', opts))
  addCryptoFn('aesEcbEncrypt', (opts) => runBlockEncrypt('ecb', opts))
  addCryptoFn('aesEcbDecrypt', (opts) => runBlockDecrypt('ecb', opts))
  addCryptoFn('aesCtrEncrypt', (opts) => runBlockEncrypt('ctr', opts))
  addCryptoFn('aesCtrDecrypt', (opts) => runBlockDecrypt('ctr', opts))

  // BaoYi legacy AES helpers
  addCryptoFn('aesDecrypt', (opts) => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const alg = String(o.algorithm ?? 'aes-128-cbc').toLowerCase()
    if (!ALLOWED_CIPHERS.has(alg)) throw new Error('不支持的解密算法')
    const key = decodeBuf(String(o.key ?? ''), String(o.keyEncoding ?? 'utf8'))
    const iv = alg.endsWith('-ecb') ? null : decodeBuf(String(o.iv ?? ''), String(o.ivEncoding ?? o.keyEncoding ?? 'utf8'))
    const data = decodeBuf(String(o.data ?? ''), String(o.inputEncoding ?? 'base64'))
    const decipher = crypto.createDecipheriv(alg, key, iv)
    if (alg.endsWith('-gcm') && o.authTag) {
      ;(decipher as crypto.DecipherGCM).setAuthTag(decodeBuf(String(o.authTag), String(o.inputEncoding ?? 'base64')))
    }
    const out = Buffer.concat([decipher.update(data), decipher.final()])
    return encodeBuf(out, String(o.outputEncoding ?? 'utf8'))
  })
  addCryptoFn('aesEncrypt', (opts) => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const alg = String(o.algorithm ?? 'aes-128-cbc').toLowerCase()
    if (!ALLOWED_CIPHERS.has(alg)) throw new Error('不支持的加密算法')
    const key = decodeBuf(String(o.key ?? ''), String(o.keyEncoding ?? 'utf8'))
    const iv = alg.endsWith('-ecb') ? null : decodeBuf(String(o.iv ?? ''), String(o.ivEncoding ?? o.keyEncoding ?? 'utf8'))
    const data = decodeBuf(String(o.data ?? ''), String(o.inputEncoding ?? 'utf8'))
    const cipher = crypto.createCipheriv(alg, key, iv)
    const out = Buffer.concat([cipher.update(data), cipher.final()])
    return encodeBuf(out, String(o.outputEncoding ?? 'base64'))
  })

  // Compression / decompression helpers (both HGhubX object form and BaoYi string form)
  const runCompress = (fn: (buf: Buffer, opts?: zlib.ZlibOptions) => Buffer, input: unknown) => {
    let data: Buffer
    let level = 6
    if (input && typeof input === 'object') {
      const o = input as Record<string, unknown>
      data = decodeInputField(o, 'data', true)
      if (o.level !== undefined) level = Math.min(9, Math.max(0, Math.round(Number(o.level) || 6)))
    } else {
      data = Buffer.from(String(input ?? ''), 'utf8')
    }
    const out = fn(data, { level })
    return { b64: out.toString('base64'), b64url: toB64Url(out), hex: out.toString('hex') }
  }
  const runDecompress = (fn: (buf: Buffer, opts?: zlib.ZlibOptions) => Buffer, input: unknown, allowLegacyString: boolean) => {
    if (typeof input === 'string' && allowLegacyString) {
      const raw = decodeBase64Flexible(input)
      const out = fn(raw, { maxOutputLength: MAX_CRYPTO_OUTPUT_BYTES })
      return isHghubx ? { b64: out.toString('base64'), text: out.toString('utf8') } : out.toString('utf8')
    }
    const o = (input && typeof input === 'object' ? input : { dataB64: String(input ?? '') }) as Record<string, unknown>
    const raw = decodeInputField(o, 'data', true)
    const maxBytes = Math.min(MAX_CRYPTO_OUTPUT_BYTES, Math.max(1, Number(o.maxBytes) || MAX_CRYPTO_OUTPUT_BYTES))
    const out = fn(raw, { maxOutputLength: maxBytes })
    return { b64: out.toString('base64'), text: out.toString('utf8') }
  }

  addCryptoFn('gzipCompress', (input) => runCompress(zlib.gzipSync, input))
  addCryptoFn('gzip', (input) => runCompress(zlib.gzipSync, input))
  addCryptoFn('gzipDecompress', (input) => runDecompress(zlib.gunzipSync, input, false))
  addCryptoFn('gunzip', (input) => runDecompress(zlib.gunzipSync, input, true))
  addCryptoFn('zlibDeflate', (input) => runCompress(zlib.deflateSync, input))
  addCryptoFn('zlibInflate', (input) => runDecompress(zlib.inflateSync, input, false))
  addCryptoFn('inflate', (input) => runDecompress(zlib.inflateSync, input, true))
  addCryptoFn('deflateRaw', (input) => runCompress(zlib.deflateRawSync, input))
  addCryptoFn('inflateRaw', (input) => runDecompress(zlib.inflateRawSync, input, false))

  vm.setProp(hostObj, 'crypto', cryptoObj)
  cryptoObj.dispose()

  // Storage RPCs (synchronous; passing null/undefined to set() deletes key per HGhubX contract!)
  const storageObj = vm.newObject()
  const storageGetFn = vm.newFunction('get', (keyH) => {
    if (task.type === 'inspect') throw new Error('插件加载阶段禁止发起网络或存储调用')
    const key = String(vm.dump(keyH) ?? '').trim()
    const res = requestParentRpcSync('storage.get', [key], deadline)
    return toQuickJsValue(vm, res)
  })
  vm.setProp(storageObj, 'get', storageGetFn)
  storageGetFn.dispose()

  const storageSetFn = vm.newFunction('set', (keyH, valH) => {
    if (task.type === 'inspect') throw new Error('插件加载阶段禁止发起网络或存储调用')
    const key = String(vm.dump(keyH) ?? '').trim()
    const val = vm.dump(valH)
    if (val === null || val === undefined) {
      requestParentRpcSync('storage.delete', [key], deadline)
    } else {
      requestParentRpcSync('storage.set', [key, String(val)], deadline)
    }
    return vm.undefined
  })
  vm.setProp(storageObj, 'set', storageSetFn)
  storageSetFn.dispose()

  const storageDelFn = vm.newFunction('delete', (keyH) => {
    if (task.type === 'inspect') throw new Error('插件加载阶段禁止发起网络或存储调用')
    const key = String(vm.dump(keyH) ?? '').trim()
    requestParentRpcSync('storage.delete', [key], deadline)
    return vm.undefined
  })
  vm.setProp(storageObj, 'delete', storageDelFn)
  storageDelFn.dispose()

  vm.setProp(hostObj, 'storage', storageObj)
  storageObj.dispose()

  // Bounded log helper
  const logFn = vm.newFunction('log', () => vm.undefined)
  vm.setProp(hostObj, 'log', logFn)
  logFn.dispose()

  vm.setProp(vm.global, 'host', hostObj)
  return hostObj
}

function formatQuickJsError(vm: QuickJSContext, errHandle: QuickJSHandle): string {
  const dumped = vm.dump(errHandle)
  const raw =
    dumped && typeof dumped === 'object' && 'message' in dumped
      ? String((dumped as { message?: unknown }).message || '插件执行异常')
      : String(dumped || '插件执行异常')
  if (/unexpected token|expecting ['"`]|syntax\s*error/i.test(raw)) {
    return '插件脚本语法有误，请确认粘贴的是完整的 JS 插件代码（若是订阅或插件包链接请使用「智能导入」）'
  }
  if (/out of memory|memory limit/i.test(raw)) {
    return '插件内存占用超出沙箱上限（32 MB），已中止执行'
  }
  if (/interrupted/i.test(raw)) {
    return '插件执行超时，已强制中断'
  }
  return raw
}

async function runTask(task: CallTaskMsg): Promise<unknown> {
  if (Buffer.byteLength(task.code, 'utf8') > MAX_PLUGIN_CODE_BYTES) {
    throw new Error('插件脚本体积超过 2 MB 上限')
  }
  const QuickJS = await getQuickJS()
  const rt = QuickJS.newRuntime()
  rt.setMemoryLimit(task.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT)
  rt.setMaxStackSize(task.stackLimitBytes ?? DEFAULT_STACK_LIMIT)
  const deadline = Date.now() + Math.max(500, task.timeoutMs)
  rt.setInterruptHandler(() => Date.now() > deadline)

  const vm = rt.newContext()
  const disposedRef = { disposed: false }

  let notifySettled: (() => void) | null = null
  const onAsyncSettled = () => {
    notifySettled?.()
  }

  let hostHandle: QuickJSHandle | null = null
  try {
    // Minimal CommonJS + defineSource + Uint8Array helper shim (no require, no Node globals)
    const bootstrap = `
      var module = { exports: {} };
      var exports = module.exports;
      var __BAOYI_DEFINED__ = null;
      function defineSource(def) { __BAOYI_DEFINED__ = def; return def; }
      globalThis.defineSource = defineSource;
      globalThis.__baoyiMakeU8 = function(arr) { return new Uint8Array(arr); };
    `
    const bootRes = vm.evalCode(bootstrap, 'baoyi-bootstrap.js')
    if (bootRes.error) {
      const msg = formatQuickJsError(vm, bootRes.error)
      bootRes.error.dispose()
      throw new Error(msg)
    }
    bootRes.value.dispose()

    hostHandle = injectHostApi(vm, rt, task, deadline, onAsyncSettled, disposedRef)

    // Evaluate user plugin code
    const evalRes = vm.evalCode(task.code, 'plugin.js')
    if (evalRes.error) {
      const msg = formatQuickJsError(vm, evalRes.error)
      evalRes.error.dispose()
      throw new Error(msg)
    }
    evalRes.value.dispose()
    drainJobs(rt)

    const resolveExportCode = `
      (function () {
        var mod = __BAOYI_DEFINED__ || (module && module.exports && (typeof module.exports === 'function' || Object.keys(module.exports).length) ? module.exports : null) || globalThis.__BAOYI_SOURCE__;
        if (mod && mod.default) mod = mod.default;
        if (!mod || typeof mod !== 'object') throw new Error('插件未通过 defineSource 或 module.exports 导出视频源对象');
        return mod;
      })()
    `
    const modRes = vm.evalCode(resolveExportCode, 'resolve-export.js')
    if (modRes.error) {
      const msg = formatQuickJsError(vm, modRes.error)
      modRes.error.dispose()
      throw new Error(msg)
    }
    const modHandle = modRes.value

    if (task.type === 'inspect') {
      const manifestHandle = vm.getProp(modHandle, 'manifest')
      const manifest = vm.dump(manifestHandle)
      manifestHandle.dispose()
      modHandle.dispose()
      return manifest
    }

    const method = String(task.method ?? '')
    const fnHandle = vm.getProp(modHandle, method)
    if (vm.typeof(fnHandle) !== 'function') {
      fnHandle.dispose()
      modHandle.dispose()
      throw new Error(`插件未实现 ${method} 方法`)
    }

    // HGhubX calls fn.call(source, input, host); host also exposes baseUrl for BaoYi defineSource plugins
    const paramsHandle = toQuickJsValue(vm, task.params ?? {})
    const callRes = vm.callFunction(fnHandle, modHandle, paramsHandle, hostHandle)
    safeDispose(vm, paramsHandle)
    safeDispose(vm, fnHandle)
    safeDispose(vm, modHandle)

    if (callRes.error) {
      const msg = formatQuickJsError(vm, callRes.error)
      callRes.error.dispose()
      throw new Error(msg)
    }

    const retHandle = callRes.value
    const state = vm.getPromiseState(retHandle)
    if (!state || (state as { notAPromise?: boolean }).notAPromise || (state as { type?: string }).type === 'not-a-promise') {
      const dumped = vm.dump(retHandle)
      safeDispose(vm, retHandle)
      return dumped
    }
    if (state.type === 'fulfilled') {
      const dumped = vm.dump(state.value)
      if (state.value !== retHandle) safeDispose(vm, state.value)
      safeDispose(vm, retHandle)
      return dumped
    }
    if (state.type === 'rejected') {
      const msg = formatQuickJsError(vm, state.error)
      if (state.error !== retHandle) safeDispose(vm, state.error)
      safeDispose(vm, retHandle)
      throw new Error(msg)
    }

    // state.type === 'pending': wait for QuickJS Promise to settle while obeying deadline
    const resultPromise = vm.resolvePromise(retHandle)
    retHandle.dispose()
    drainJobs(rt)

    const settled = await new Promise<Awaited<typeof resultPromise>>((resolve, reject) => {
      let done = false
      const timer = setInterval(() => {
        if (done) return
        if (Date.now() > deadline) {
          done = true
          clearInterval(timer)
          reject(new Error('插件执行超时，已强制中断'))
          return
        }
        drainJobs(rt)
      }, 25)

      notifySettled = () => {
        if (!done) drainJobs(rt)
      }

      resultPromise.then(
        (res) => {
          if (done) return
          done = true
          clearInterval(timer)
          resolve(res)
        },
        (err) => {
          if (done) return
          done = true
          clearInterval(timer)
          reject(err)
        }
      )
    })

    if (settled.error) {
      const msg = formatQuickJsError(vm, settled.error)
      settled.error.dispose()
      throw new Error(msg)
    }
    const out = vm.dump(settled.value)
    settled.value.dispose()
    return out
  } finally {
    disposedRef.disposed = true
    notifySettled = null
    hostHandle?.dispose()
    vm.dispose()
    rt.dispose()
  }
}

port.on('message', (msg: ParentMsg) => {
  if (msg.type === 'rpc-res') {
    const pending = pendingRpcs.get(msg.rpcId)
    if (!pending) return
    pendingRpcs.delete(msg.rpcId)
    if (msg.ok) pending.resolve(msg.value)
    else pending.reject(new Error(msg.error || '宿主调用失败'))
    return
  }

  if (msg.type === 'inspect' || msg.type === 'call') {
    runTask(msg)
      .then((result) => {
        port.postMessage({ type: 'task-res', taskId: msg.taskId, ok: true, result })
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        port.postMessage({ type: 'task-res', taskId: msg.taskId, ok: false, error: message })
      })
  }
})
