import type { SqlDb } from './schema.ts'
import { transaction } from '../../workspace/validation.ts'

/** The database module binds Electron's system vault after app readiness. */
interface KeyVault {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(bytes: Buffer): string
  getSelectedStorageBackend?(): string
}
const vaults = new WeakMap<SqlDb, KeyVault>()
export function bindKeyVault(db: SqlDb, vault: KeyVault) { vaults.set(db, vault) }
function vault(db: SqlDb) {
  const value = vaults.get(db)
  if (!value?.isEncryptionAvailable() || (process.platform === 'linux' && value.getSelectedStorageBackend?.() === 'basic_text')) {
    throw new Error('系统加密服务不可用，请解锁系统密钥库后重试')
  }
  return value
}

type Encrypted = { safeStorageV1: string }
type Secret = string | Encrypted
function mapKeys(key: string, value: any, transform: (secret: Secret) => Secret) {
  const config = (item: { api_key?: Secret }) => item?.api_key ? { ...item, api_key: transform(item.api_key) } : item
  if (key === 'ai_profiles') return value.map(config)
  return key === 'ai' || key === 'tmdb' || key === 'search' ? config(value) : value
}
function encrypt(db: SqlDb, plain: string): Encrypted {
  return { safeStorageV1: vault(db).encryptString(plain).toString('base64') }
}
export function protectSetting(db: SqlDb, key: string, value: unknown) {
  return mapKeys(key, value, plain => {
    if (typeof plain !== 'string') throw new Error('API Key 格式无效')
    return encrypt(db, plain)
  })
}
let undecryptableSecretCount = 0

export function consumeUndecryptableSecretWarning(): number {
  const n = undecryptableSecretCount
  undecryptableSecretCount = 0
  return n
}

export function revealSetting(db: SqlDb, key: string, value: unknown) {
  return mapKeys(key, value, secret => {
    if (typeof secret === 'string') return secret
    const keyVault = vaults.get(db)
    if (!keyVault?.isEncryptionAvailable() || (process.platform === 'linux' && keyVault.getSelectedStorageBackend?.() === 'basic_text')) {
      throw new Error('系统加密服务不可用，请解锁系统密钥库后重试')
    }
    try {
      return keyVault.decryptString(Buffer.from(secret.safeStorageV1, 'base64'))
    } catch {
      // 跨设备迁移/绑定资料库时，旧设备 DPAPI 加密的 API Key 在本机无法解密；降级为空串，避免阻断启动。
      undecryptableSecretCount++
      console.warn(`[抱一] 设置项 ${key} 中的加密凭据无法在本机解密（可能来自其他设备），已临时置空，请在设置中重新填写`)
      return ''
    }
  })
}
/** Schema 32: all existing keys move together or the old settings stay intact. */
export function migrateSettingKeys(db: SqlDb) {
  const rows = db.prepare("SELECT key,value FROM settings WHERE key IN ('ai','ai_profiles','search','tmdb')").all() as {key:string;value:string}[]
  const write = db.prepare('UPDATE settings SET value=? WHERE key=?')
  transaction(db, () => {
    for (const row of rows) {
      const updated = mapKeys(row.key, JSON.parse(row.value), plain => typeof plain === 'string' ? encrypt(db, plain) : plain)
      write.run(JSON.stringify(updated), row.key)
    }
  })
}
