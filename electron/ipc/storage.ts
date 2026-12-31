import Database from 'better-sqlite3'
import fs from 'node:fs/promises'
import path from 'node:path'
import { app, dialog, session, shell, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import { clearBrowserCacheSessions, collectModuleFolders, readModuleFoldersUsage, readStorageUsage } from '../services/storage/storage-usage.ts'
import { ONLINE_SOURCE_PARTITION, ONLINE_BROWSER_PARTITION } from '../services/network/online-network-rules.ts'
import { getDb, isExplicitUserData, resolveActiveVault, resolveSaveBackupRoot, vaultDir } from '../services/storage/database.ts'
import { isPortable } from '../services/storage/portable.ts'
import { createLibrarySnapshot, readSnapshotInventory } from '../services/storage/library-snapshots.ts'
import { SCHEMA_KEY, SCHEMA_VERSION } from '../services/storage/schema.ts'
import { assertLibraryIdle } from './library-backup.ts'
import { assertProjectRunsStopped } from '../kinds/project/activity.ts'
import {
  applyPathRemap,
  bindExistingVault,
  migrateVaultToDirectory,
  previewPathRemap,
  pruneUpgradeSnapshots,
  readBootstrapConfig,
  resetVaultToDefault
} from '../services/storage/vault.ts'
import { tr } from '../services/system/language.ts'
import { optNumber, reqString } from './validate.ts'
import type { BrowserCacheClearResult, ModuleFolderUsage, StorageDashboard, StorageUsage, VaultInfo, VaultSwitchResult } from '../../src/types/storage.ts'

function verifySqliteDatabase(file: string): void {
  const probe = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const checks = probe.prepare('PRAGMA quick_check').all() as Record<string, unknown>[]
    if (checks.length !== 1 || Object.values(checks[0])[0] !== 'ok') {
      throw new Error('数据库完整性校验失败')
    }
    const hasSettings = probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()
    if (!hasSettings) throw new Error('所选目录中的 baoyi.db 不是有效的抱一资料库')
    const schemaRow = probe.prepare('SELECT value FROM settings WHERE key = ?').get(SCHEMA_KEY) as { value?: string } | undefined
    if (schemaRow?.value !== undefined) {
      const schemaVer = Number(schemaRow.value)
      if (!Number.isSafeInteger(schemaVer) || schemaVer < 0) {
        throw new Error('所选资料库的版本标记异常，无法绑定')
      }
      if (schemaVer > SCHEMA_VERSION) {
        throw new Error(`所选资料库结构版本（${schemaVer}）高于当前程序支持的版本（${SCHEMA_VERSION}），请先升级抱一后再绑定`)
      }
    }
  } finally {
    probe.close()
  }
}

export function registerStorageIpc(getWindow: () => BrowserWindow | null, ipc: Pick<IpcMain, 'handle'>): void {
  let reading: Promise<StorageUsage> | null = null
  let clearing: Promise<BrowserCacheClearResult> | null = null
  let moduleUsagePromise: Promise<ModuleFolderUsage[]> | null = null
  let vaultBusy = false

  const guard = (event: IpcMainInvokeEvent) => {
    const window = getWindow()
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('只允许主窗口管理数据占用')
  }

  const withVaultExclusive = async <T>(action: () => Promise<T> | T): Promise<T> => {
    if (vaultBusy) throw new Error('正在执行资料库迁移、绑定或路径替换，请等待当前操作完成')
    assertProjectRunsStopped()
    assertLibraryIdle()
    vaultBusy = true
    try { return await action() } finally { vaultBusy = false }
  }

  const read = () => reading ||= readStorageUsage(app.getPath('userData')).finally(() => { reading = null })

  const getVaultInfo = (): VaultInfo => {
    const cacheDir = path.resolve(app.getPath('userData'))
    const active = resolveActiveVault()
    const explicit = isExplicitUserData()
    const portable = isPortable()
    const inv = readSnapshotInventory(active.vaultDir)
    const upgradeSnapshotCount = inv.snapshots.filter(s => s.reason === 'upgrade').length
    const manualSnapshotCount = inv.snapshots.filter(s => s.reason === 'manual').length
    let pendingVaultDir: string | undefined
    if (!explicit && !portable) {
      const boot = readBootstrapConfig(cacheDir)
      const nextTarget = boot?.vaultPath ? path.resolve(boot.vaultPath) : cacheDir
      if (nextTarget.toLowerCase() !== active.vaultDir.toLowerCase()) pendingVaultDir = nextTarget
    }
    return {
      vaultDir: active.vaultDir,
      cacheDir,
      isCustomVault: active.isCustomVault,
      isPortable: portable,
      isExplicitUserData: explicit,
      sameDirectory: active.vaultDir.toLowerCase() === cacheDir.toLowerCase(),
      maxUpgradeSnapshots: active.maxUpgradeSnapshots,
      snapshotTotal: inv.total,
      upgradeSnapshotCount,
      manualSnapshotCount,
      ...(pendingVaultDir ? { pendingVaultDir } : {}),
      ...(active.offlineVaultPath ? { offlineVaultDir: active.offlineVaultPath } : {})
    }
  }

  ipc.handle('data:storage-usage', event => { guard(event); return read() })
  ipc.handle('data:clear-browser-cache', event => {
    guard(event)
    return clearing ||= (async () => {
      const before = await read()
      const warnings = await clearBrowserCacheSessions([
        { name: '应用窗口', session: session.defaultSession },
        ...[ONLINE_SOURCE_PARTITION, ONLINE_BROWSER_PARTITION, 'persist:hanime', 'persist:hanime-network'].map(partition => ({ name: partition.replace('persist:', ''), session: session.fromPartition(partition) }))
      ])
      // Do not return a coalesced measurement started before cache clearing.
      if (reading) await reading
      const usage = await readStorageUsage(app.getPath('userData'))
      const cacheBytes = (value: StorageUsage) => value.items.find(item => item.category === 'browser-cache')?.bytes || 0
      return { reclaimedBytes: Math.max(0, cacheBytes(before) - cacheBytes(usage)), warnings, usage }
    })().finally(() => { clearing = null })
  })

  ipc.handle('data:vault-info', event => {
    guard(event)
    return getVaultInfo()
  })

  ipc.handle('data:vault-open', async event => {
    guard(event)
    const err = await shell.openPath(vaultDir())
    if (err) throw new Error('无法打开资料库目录：' + err)
    return true
  })

  ipc.handle('data:vault-migrate', async (event): Promise<VaultSwitchResult> => {
    guard(event)
    return withVaultExclusive(async () => {
      const info = getVaultInfo()
      if (info.isPortable) throw new Error('绿色版模式下数据固定在程序同级 data/ 目录，无需迁移资料库')
      if (info.isExplicitUserData) throw new Error('当前通过自定义数据目录参数启动，已锁定数据路径，不支持切换资料库')
      const picked = await dialog.showOpenDialog(getWindow()!, {
        title: tr('选择新的资料库目标文件夹（建议非系统盘，如 E:\\抱一资料库）'),
        properties: ['openDirectory', 'createDirectory']
      })
      if (picked.canceled || !picked.filePaths[0]) {
        return { switched: false, canceled: true, vaultDir: info.vaultDir, copiedFiles: 0, warnings: [], requiresRestart: false }
      }
      assertProjectRunsStopped()
      assertLibraryIdle()
      const res = migrateVaultToDirectory(getDb(), info.vaultDir, picked.filePaths[0], info.cacheDir, verifySqliteDatabase, file => new Database(file))
      return { switched: true, vaultDir: res.vaultDir, copiedFiles: res.copiedFiles, warnings: res.warnings, requiresRestart: true }
    })
  })

  ipc.handle('data:vault-bind', async (event): Promise<VaultSwitchResult> => {
    guard(event)
    return withVaultExclusive(async () => {
      const info = getVaultInfo()
      if (info.isPortable) throw new Error('绿色版模式下数据固定在程序同级 data/ 目录，无法绑定外部资料库')
      if (info.isExplicitUserData) throw new Error('当前通过自定义数据目录参数启动，已锁定数据路径，无法绑定外部资料库')
      const picked = await dialog.showOpenDialog(getWindow()!, {
        title: tr('选择已有的抱一资料库文件夹（含 baoyi.db）或空文件夹'),
        properties: ['openDirectory', 'createDirectory']
      })
      if (picked.canceled || !picked.filePaths[0]) {
        return { switched: false, canceled: true, vaultDir: info.vaultDir, copiedFiles: 0, warnings: [], requiresRestart: false }
      }
      assertProjectRunsStopped()
      assertLibraryIdle()
      const res = bindExistingVault(picked.filePaths[0], info.vaultDir, info.cacheDir, verifySqliteDatabase)
      return { switched: true, vaultDir: res.vaultDir, copiedFiles: 0, warnings: [], requiresRestart: true }
    })
  })

  ipc.handle('data:vault-reset-default', event => {
    guard(event)
    return withVaultExclusive(() => {
      const info = getVaultInfo()
      if (info.isPortable) throw new Error('绿色版模式下数据固定在程序同级 data/ 目录，无需恢复默认路径')
      if (info.isExplicitUserData) throw new Error('当前通过自定义数据目录参数启动，无法切换资料库路径')
      const target = resetVaultToDefault(info.cacheDir)
      return { switched: true, vaultDir: target, copiedFiles: 0, warnings: [], requiresRestart: true } satisfies VaultSwitchResult
    })
  })

  ipc.handle('data:storage-dashboard', async (event): Promise<StorageDashboard> => {
    guard(event)
    const info = getVaultInfo()
    const cache = await read()
    const vault = info.sameDirectory ? cache : await readStorageUsage(info.vaultDir)
    return {
      cache,
      vault,
      sameDirectory: info.sameDirectory,
      snapshotTotal: info.snapshotTotal,
      upgradeSnapshotCount: info.upgradeSnapshotCount,
      manualSnapshotCount: info.manualSnapshotCount,
      measuredAt: Date.now()
    }
  })

  ipc.handle('data:module-folders', event => {
    guard(event)
    return collectModuleFolders(getDb(), resolveSaveBackupRoot(), vaultDir())
  })

  ipc.handle('data:module-folders-usage', async event => {
    guard(event)
    return moduleUsagePromise ||= readModuleFoldersUsage(getDb(), resolveSaveBackupRoot(), vaultDir()).finally(() => { moduleUsagePromise = null })
  })

  ipc.handle('data:open-folder', async (event, folderPath: unknown) => {
    guard(event)
    const requested = path.resolve(reqString(folderPath, 'folderPath', { max: 4096 }))
    const allowed = collectModuleFolders(getDb(), resolveSaveBackupRoot(), vaultDir()).some(
      spec => spec.path.toLowerCase() === requested.toLowerCase()
    )
    if (!allowed) throw new Error('只能打开当前已绑定的模块文件夹')
    let st: Awaited<ReturnType<typeof fs.lstat>>
    try {
      st = await fs.lstat(requested)
    } catch {
      throw new Error('该目录当前不存在或所在磁盘已离线，请检查磁盘连接或点击「重映射」修正路径')
    }
    if (st.isSymbolicLink()) throw new Error('暂不支持打开符号链接目录，请检查该路径')
    if (!st.isDirectory()) throw new Error('该路径当前不是文件夹，无法直接打开')
    const err = await shell.openPath(requested)
    if (err) throw new Error('无法打开文件夹：' + err)
    return true
  })

  ipc.handle('data:prune-snapshots', (event, keepCount?: unknown) => {
    guard(event)
    const keep = optNumber(keepCount, 'keepCount', { min: 1, max: 100, integer: true }) ?? getVaultInfo().maxUpgradeSnapshots
    return pruneUpgradeSnapshots(vaultDir(), keep)
  })

  ipc.handle('data:remap-paths-preview', (event, oldPrefix: unknown, newPrefix: unknown) => {
    guard(event)
    return previewPathRemap(getDb(), reqString(oldPrefix, 'oldPrefix', { max: 1024 }), reqString(newPrefix, 'newPrefix', { max: 1024 }))
  })

  ipc.handle('data:remap-paths-apply', (event, oldPrefix: unknown, newPrefix: unknown) => {
    guard(event)
    return withVaultExclusive(() => {
      const from = reqString(oldPrefix, 'oldPrefix', { max: 1024 })
      const to = reqString(newPrefix, 'newPrefix', { max: 1024 })
      // 路径批量重映射前自动生成保护快照，避免输入误判后无法回退
      createLibrarySnapshot(getDb(), {
        directory: vaultDir(),
        version: app.getVersion(),
        targetSchema: SCHEMA_VERSION,
        reason: 'manual',
        open: (file, readonly) => new Database(file, { readonly, fileMustExist: readonly })
      })
      return applyPathRemap(getDb(), from, to)
    })
  })
}
