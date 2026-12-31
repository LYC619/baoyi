export type StorageCategory = 'database' | 'snapshots' | 'browser-cache' | 'site-data' | 'assets' | 'derived-cache' | 'other'
export interface StorageUsageItem { category: StorageCategory; label: string; bytes: number; files: number }
export interface StorageUsage { directory: string; totalBytes: number; files: number; measuredAt: number; items: StorageUsageItem[]; warnings: string[] }
export interface BrowserCacheClearResult { reclaimedBytes: number; warnings: string[]; usage: StorageUsage }

export interface VaultInfo {
  vaultDir: string
  pendingVaultDir?: string
  offlineVaultDir?: string
  cacheDir: string
  isCustomVault: boolean
  isPortable: boolean
  isExplicitUserData?: boolean
  sameDirectory: boolean
  maxUpgradeSnapshots: number
  snapshotTotal: number
  upgradeSnapshotCount: number
  manualSnapshotCount: number
}

export interface VaultSwitchResult {
  switched: boolean
  canceled?: boolean
  vaultDir: string
  copiedFiles: number
  warnings: string[]
  requiresRestart: boolean
}

export interface SnapshotPruneResult {
  removed: number
  kept: number
  reclaimedBytes: number
  warnings: string[]
}

export interface PathRemapPreview {
  oldPrefix: string
  newPrefix: string
  totalMatches: number
  byTable: Array<{ label: string; count: number }>
  samples: Array<{ before: string; after: string }>
}

export interface PathRemapResult {
  updated: number
  warnings: string[]
}

export interface BoundModuleFolder {
  module: string
  label: string
  role: string
  path: string
  childCount?: number
}

export interface ModuleFolderUsage {
  module: string
  label: string
  role: string
  path: string
  exists: boolean
  files: number
  bytes: number
  truncated: boolean
  childCount?: number
}

export interface StorageDashboard {
  cache: StorageUsage
  vault: StorageUsage
  sameDirectory: boolean
  snapshotTotal: number
  upgradeSnapshotCount: number
  manualSnapshotCount: number
  measuredAt: number
}
