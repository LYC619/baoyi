/**
 * agent 的路径信任边界。
 *
 * 工具参数由模型生成，不可信 —— 所有落到文件系统上的路径都必须先过这里。
 * 单独成文件有两个原因：一是它不该依赖 electron / 数据库，二是它是唯一
 * 值得单独验证的安全逻辑（见 scripts/agent-selfcheck.ts）。
 */

import fs from 'node:fs'
import path from 'node:path'

const MAX_SYMLINK_DEPTH = 32

function resolveExistingAndLinks(resolved: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) return resolved
  const rest: string[] = []
  let cursor = resolved
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cursor), ...rest)
    } catch {
      // realpath 对悬空 junction / 符号链接会抛 ENOENT；先检查 cursor 本身是否为链接，
      // 若是则展开链接目标继续递归规范化，避免 允许目录\悬空链接\新文件 退回父目录后绕过白名单。
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) {
          const rawTarget = fs.readlinkSync(cursor).replace(/^\\\\\?\\(?![Uu][Nn][Cc]\\)/, '')
          const expanded = path.resolve(path.dirname(cursor), rawTarget)
          return resolveExistingAndLinks(path.join(expanded, ...rest), depth + 1)
        }
      } catch {
        /* cursor 确实不存在或无权读取，继续向上找最近一层已存在的父目录 */
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) return resolved
      rest.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

/** 归一化到可比较的形式：解析真实路径、去掉结尾分隔符、转小写 */
export function canonical(p: string): string {
  const resolved = path.resolve(p)
  const real = resolveExistingAndLinks(resolved)
  return real.replace(/[\\/]+$/, '').toLowerCase()
}

/**
 * target 是否落在 root 之内（root 自身算在内）。
 * 必须按分隔符边界比较，否则 C:\Tools 会把 C:\Tools2 也算进去。
 */
export function isInside(root: string, target: string): boolean {
  const r = canonical(root)
  const t = canonical(target)
  if (t === r) return true
  return t.startsWith(`${r}\\`) || t.startsWith(`${r}/`)
}

/**
 * 把模型给的路径解析成绝对路径，并确认它落在白名单内。
 * 越界时抛出的文字会原样回灌给模型，所以要写清楚边界在哪。
 */
export function resolveInside(roots: string[], raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('path 参数不能为空')
  }
  const target = path.resolve(raw.trim())
  if (!roots.some((root) => isInside(root, target))) {
    throw new Error(
      `路径越界：${target} 不在允许访问的目录内。你只能访问 ${roots.join('、')} 之下的路径。`
    )
  }
  return target
}
