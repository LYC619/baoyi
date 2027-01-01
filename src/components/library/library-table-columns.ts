import { tr } from '../../i18n/index.ts'
import type { BaseColumnDef } from '@/types/base'
import type { ProjectItem } from '@/types/project'
import type { SoftwareItem, GameItem, VideoItem, TitleLang } from '@/types'
import type { DocumentItem } from '@/types/workspace'
import type { ImageItem } from '@/types/image'
import { displayName, gameTitle } from '@/utils'

export function projectTableColumns(): BaseColumnDef<ProjectItem>[] {
  const stateLabel: Record<string, string> = {
    active: tr('使用中'),
    maintaining: tr('维护中'),
    paused: tr('已暂停'),
    archived: tr('已归档')
  }
  const sourceLabel: Record<string, string> = {
    self: tr('自己建立'),
    'third-party': tr('第三方'),
    mixed: tr('混合来源'),
    unknown: tr('未标记')
  }
  return [
    {
      key: 'name',
      label: tr('项目名称'),
      kind: 'title',
      sortable: true,
      minWidth: '180px',
      value: (r) => r.name,
      secondary: (r) => r.summary || (r.isWebOnly ? r.repoUrl : r.path),
      sortValue: (r) => r.name
    },
    {
      key: 'mode',
      label: tr('形态'),
      kind: 'badge',
      sortable: true,
      value: (r) => (r.isWebOnly ? tr('网页参考') : r.available ? tr('本地项目') : tr('位置失效')),
      tone: (r) => (r.isWebOnly ? 'accent' : r.available ? 'default' : 'warning'),
      sortValue: (r) => (r.isWebOnly ? 1 : r.available ? 0 : 2)
    },
    {
      key: 'category',
      label: tr('类型'),
      kind: 'badge',
      sortable: true,
      value: (r) => r.category
    },
    {
      key: 'state',
      label: tr('状态'),
      kind: 'badge',
      sortable: true,
      value: (r) => stateLabel[r.state] || r.state,
      tone: (r) => (r.state === 'active' ? 'success' : r.state === 'paused' ? 'warning' : 'muted')
    },
    {
      key: 'source',
      label: tr('来源'),
      kind: 'text',
      sortable: true,
      defaultHidden: true,
      value: (r) => sourceLabel[r.source] || r.source
    },
    {
      key: 'group',
      label: tr('分组'),
      kind: 'text',
      sortable: true,
      hideOnNarrow: true,
      value: (r) => r.group || '—'
    },
    {
      key: 'tags',
      label: tr('标签'),
      kind: 'tags',
      hideOnNarrow: true,
      value: (r) => r.tags
    },
    {
      key: 'location',
      label: tr('路径 / 网址'),
      kind: 'path',
      defaultHidden: true,
      value: (r) => (r.isWebOnly ? r.repoUrl : r.path)
    },
    {
      key: 'updatedAt',
      label: tr('最近更新'),
      kind: 'date',
      sortable: true,
      align: 'right',
      value: (r) => r.updatedAt,
      sortValue: (r) => r.updatedAt
    }
  ]
}

export function softwareTableColumns(titleLang: TitleLang, unavailableIds: Set<string>): BaseColumnDef<SoftwareItem>[] {
  return [
    {
      key: 'name',
      label: tr('软件名称'),
      kind: 'title',
      sortable: true,
      minWidth: '180px',
      value: (r) => displayName(r, titleLang),
      secondary: (r) => r.summary || r.version || r.exe_path,
      sortValue: (r) => displayName(r, titleLang)
    },
    {
      key: 'category',
      label: tr('分类'),
      kind: 'badge',
      sortable: true,
      value: (r) => r.category || tr('其他')
    },
    {
      key: 'portable',
      label: tr('形态'),
      kind: 'badge',
      sortable: true,
      value: (r) => (unavailableIds.has(r.id) ? tr('路径失效') : r.is_portable ? tr('绿色便携') : tr('已安装')),
      tone: (r) => (unavailableIds.has(r.id) ? 'warning' : r.is_portable ? 'success' : 'default')
    },
    {
      key: 'tags',
      label: tr('标签'),
      kind: 'tags',
      hideOnNarrow: true,
      value: (r) => r.tags
    },
    {
      key: 'use_count',
      label: tr('启动次数'),
      kind: 'text',
      sortable: true,
      align: 'right',
      value: (r) => (r.use_count ? String(r.use_count) : '0'),
      sortValue: (r) => r.use_count || 0
    },
    {
      key: 'last_used_at',
      label: tr('最近使用'),
      kind: 'date',
      sortable: true,
      align: 'right',
      value: (r) => Math.max(r.last_used_at || 0, r.external_active_at || 0),
      sortValue: (r) => Math.max(r.last_used_at || 0, r.external_active_at || 0)
    },
    {
      key: 'exe_path',
      label: tr('程序路径'),
      kind: 'path',
      defaultHidden: true,
      value: (r) => r.exe_path
    }
  ]
}

export function gameTableColumns(
  playLabel: Record<string, string>,
  saveLabel: Record<string, string>
): BaseColumnDef<GameItem>[] {
  const formatPlaytime = (sec: number) => {
    if (!sec || sec < 60) return '—'
    const h = sec / 3600
    return h >= 1 ? `${h.toFixed(1)} h` : `${Math.round(sec / 60)} min`
  }
  return [
    {
      key: 'name',
      label: tr('游戏名称'),
      kind: 'title',
      sortable: true,
      minWidth: '180px',
      value: (r) => gameTitle(r),
      secondary: (r) => r.summary || r.name_en || '',
      sortValue: (r) => gameTitle(r)
    },
    {
      key: 'category',
      label: tr('分类'),
      kind: 'badge',
      sortable: true,
      value: (r) => r.category || tr('其他')
    },
    {
      key: 'play_status',
      label: tr('游玩状态'),
      kind: 'badge',
      sortable: true,
      value: (r) => playLabel[r.play_status] || r.play_status,
      tone: (r) => (r.play_status === 'playing' ? 'accent' : r.play_status === 'completed' ? 'success' : 'default')
    },
    {
      key: 'rating',
      label: tr('评分'),
      kind: 'rating',
      sortable: true,
      align: 'right',
      value: (r) => r.rating || 0,
      sortValue: (r) => r.rating || 0
    },
    {
      key: 'playtime',
      label: tr('游玩时长'),
      kind: 'text',
      sortable: true,
      align: 'right',
      value: (r) => formatPlaytime(r.total_playtime_sec),
      sortValue: (r) => r.total_playtime_sec || 0
    },
    {
      key: 'save_status',
      label: tr('存档'),
      kind: 'badge',
      hideOnNarrow: true,
      value: (r) => (r.save_paths.length ? `${r.save_paths.length}` : saveLabel.none),
      tone: (r) => (r.save_paths.length ? 'success' : 'muted')
    },
    {
      key: 'tags',
      label: tr('标签'),
      kind: 'tags',
      hideOnNarrow: true,
      value: (r) => r.tags
    },
    {
      key: 'last_played_at',
      label: tr('最近游玩'),
      kind: 'date',
      sortable: true,
      align: 'right',
      defaultHidden: true,
      value: (r) => r.last_played_at || 0,
      sortValue: (r) => r.last_played_at || 0
    },
    {
      key: 'path',
      label: tr('游戏目录'),
      kind: 'path',
      defaultHidden: true,
      value: (r) => r.path
    }
  ]
}

export function documentTableColumns(): BaseColumnDef<DocumentItem>[] {
  const readLabel: Record<string, string> = {
    unread: tr('未读'),
    reading: tr('在读'),
    read: tr('已读')
  }
  return [
    {
      key: 'name',
      label: tr('资料名称'),
      kind: 'title',
      sortable: true,
      minWidth: '180px',
      value: (r) => r.name,
      secondary: (r) => [r.author, r.counterpart].filter(Boolean).join(' · ') || r.path,
      sortValue: (r) => r.name
    },
    {
      key: 'format',
      label: tr('格式'),
      kind: 'badge',
      sortable: true,
      value: (r) => (r.format || '').toUpperCase()
    },
    {
      key: 'typeName',
      label: tr('分类'),
      kind: 'badge',
      sortable: true,
      value: (r) => r.typeName || tr('未分类')
    },
    {
      key: 'readState',
      label: tr('状态'),
      kind: 'badge',
      sortable: true,
      value: (r) => (!r.available ? tr('文件缺失') : r.readable ? readLabel[r.readState] || r.readState : tr('档案')),
      tone: (r) => (!r.available ? 'warning' : r.readState === 'reading' ? 'accent' : r.readState === 'read' ? 'success' : 'default')
    },
    {
      key: 'tags',
      label: tr('标签'),
      kind: 'tags',
      hideOnNarrow: true,
      value: (r) => r.tags
    },
    {
      key: 'size',
      label: tr('大小'),
      kind: 'size',
      sortable: true,
      align: 'right',
      hideOnNarrow: true,
      value: (r) => r.size,
      sortValue: (r) => r.size || 0
    },
    {
      key: 'updatedAt',
      label: tr('更新时间'),
      kind: 'date',
      sortable: true,
      align: 'right',
      value: (r) => r.updatedAt,
      sortValue: (r) => r.updatedAt
    },
    {
      key: 'path',
      label: tr('文件路径'),
      kind: 'path',
      defaultHidden: true,
      value: (r) => r.path
    }
  ]
}

export function videoTableColumns(watchLabel: Record<string, string>): BaseColumnDef<VideoItem>[] {
  const storageLabel: Record<string, string> = {
    local: tr('本地'),
    partial: tr('部分本地'),
    remote: tr('在线')
  }
  return [
    {
      key: 'name',
      label: tr('作品标题'),
      kind: 'title',
      sortable: true,
      minWidth: '180px',
      value: (r) => r.name_zh || r.name_en || r.file_name,
      secondary: (r) => [r.year || '', r.collection_name || '', r.resolution || ''].filter(Boolean).join(' · '),
      sortValue: (r) => r.name_zh || r.name_en || r.file_name
    },
    {
      key: 'category',
      label: tr('分类'),
      kind: 'badge',
      sortable: true,
      value: (r) => r.category || tr('其他')
    },
    {
      key: 'watch_status',
      label: tr('观看状态'),
      kind: 'badge',
      sortable: true,
      value: (r) => watchLabel[r.watch_status] || r.watch_status,
      tone: (r) => (r.watch_status === 'watching' ? 'accent' : r.watch_status === 'watched' ? 'success' : 'default')
    },
    {
      key: 'storage_state',
      label: tr('保存状态'),
      kind: 'badge',
      sortable: true,
      hideOnNarrow: true,
      value: (r) => storageLabel[r.storage_state || 'local'] || tr('本地'),
      tone: (r) => (r.storage_state === 'remote' ? 'accent' : r.storage_state === 'partial' ? 'warning' : 'default')
    },
    {
      key: 'rating',
      label: tr('评分'),
      kind: 'rating',
      sortable: true,
      align: 'right',
      value: (r) => r.rating || r.douban_rating || 0,
      sortValue: (r) => r.rating || r.douban_rating || 0
    },
    {
      key: 'tags',
      label: tr('标签'),
      kind: 'tags',
      hideOnNarrow: true,
      value: (r) => r.tags
    },
    {
      key: 'updated_at',
      label: tr('更新时间'),
      kind: 'date',
      sortable: true,
      align: 'right',
      value: (r) => r.updated_at,
      sortValue: (r) => r.updated_at
    }
  ]
}

export function imageTableColumns(groupNames: Record<string, string>): BaseColumnDef<ImageItem>[] {
  const typeLabel: Record<string, string> = {
    photo: tr('照片'),
    misc: tr('杂图'),
    comic: tr('漫画')
  }
  const pubLabel: Record<string, string> = {
    ongoing: tr('连载中'),
    completed: tr('已完结'),
    unknown: '—'
  }
  return [
    {
      key: 'name',
      label: tr('作品名称'),
      kind: 'title',
      sortable: true,
      minWidth: '180px',
      value: (r) => r.name,
      secondary: (r) => r.authors?.join(' · ') || r.path,
      sortValue: (r) => r.name
    },
    {
      key: 'type',
      label: tr('类型'),
      kind: 'badge',
      sortable: true,
      value: (r) => typeLabel[r.type] || r.type
    },
    {
      key: 'group',
      label: tr('分类分组'),
      kind: 'text',
      sortable: true,
      value: (r) => (r.groupId ? groupNames[r.groupId] || tr('已分组') : tr('未分类'))
    },
    {
      key: 'pageCount',
      label: tr('页数'),
      kind: 'text',
      sortable: true,
      align: 'right',
      value: (r) => `${r.pageCount} P`,
      sortValue: (r) => r.pageCount || 0
    },
    {
      key: 'publication',
      label: tr('连载'),
      kind: 'badge',
      defaultHidden: true,
      value: (r) => (r.type === 'comic' ? pubLabel[r.publication] || '—' : '—')
    },
    {
      key: 'tags',
      label: tr('标签'),
      kind: 'tags',
      hideOnNarrow: true,
      value: (r) => r.tags
    },
    {
      key: 'updatedAt',
      label: tr('更新时间'),
      kind: 'date',
      sortable: true,
      align: 'right',
      value: (r) => r.updatedAt,
      sortValue: (r) => r.updatedAt
    }
  ]
}
