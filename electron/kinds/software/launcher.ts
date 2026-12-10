import { getDb } from '../../services/storage/database'
import { shell } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { getSoftware, recordLaunch } from './db.ts'
import type { SoftwareItem } from '../../../src/types'
import { isMobilePackage } from '../../../src/utils/software-package'

/**
 * 把渲染进程传来的启动端路径核对回条目自己的 launchers 列表。
 * 渲染进程不可信 —— 只允许启动这个条目登记过的 exe，传别的一律退回默认启动端。
 */
function resolveTarget(item: SoftwareItem, launcherPath?: string): string {
  if (launcherPath) {
    const wanted = launcherPath.toLowerCase()
    const matched = item.launchers.find((l) => l.path.toLowerCase() === wanted)
    if (matched) return matched.path
  }
  return item.launchers.find((l) => l.is_default)?.path ?? item.exe_path
}

/**
 * 启动软件并记录使用。
 * 用 spawn 而不是 shell.openPath，是为了把工作目录设成 exe 所在目录 ——
 * 绿色软件普遍依赖同目录的配置和 dll，cwd 不对会直接启动失败。
 */
export async function launchSoftware(id: string, launcherPath?: string): Promise<boolean> {
  const item = getSoftware(getDb(), id)
  if (!item) return false

  const target = resolveTarget(item, launcherPath)
  if (!fs.existsSync(target)) return false

  // Windows 无法直接执行手机安装包，定位文件供传输或交给用户已有的安装工具。
  if (isMobilePackage(target)) {
    shell.showItemInFolder(target)
    return true
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(target, [], {
        detached: true,
        stdio: 'ignore',
        cwd: path.dirname(target),
        windowsHide: false
      })
      child.once('error', reject)
      child.once('spawn', () => { child.unref(); resolve() })
    })
  } catch {
    // 需要提权等场景交给系统打开；兜底也失败时不记录使用。
    const err = await shell.openPath(target)
    if (err) throw new Error('无法启动软件，请检查运行权限或尝试直接打开程序')
  }

  recordLaunch(getDb(), id)
  return true
}

export function revealInFolder(id: string, launcherPath?: string): void {
  const item = getSoftware(getDb(), id)
  if (!item) throw new Error('未找到该软件记录'); const target = resolveTarget(item, launcherPath); if (!target || !fs.existsSync(target)) throw new Error('未找到程序文件，可能已被移动或所在磁盘未连接'); shell.showItemInFolder(target)
}
