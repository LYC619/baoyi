import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { SqlDb } from '../services/storage/schema.ts'
import {
  getPrivacyPolicy,
  legacyPrivacyPolicy,
  resourcePrivacySql,
  type ActivePrivacyPolicy,
  type SqlPredicate
} from '../services/privacy/policy.ts'
import { getEnabledModules } from '../services/storage/settings-store.ts'
import { isWebProjectPath } from '../kinds/project/library.ts'
import type { AppModuleKey } from '../../src/types/index.ts'
import type {
  LinkOwner,
  ResourceLink,
  ResourceOption,
  DocumentProjectReference,
  ProjectRelationGraph,
  ProjectGraphNode,
  ProjectGraphLinkDetail,
  ReadingLocation
} from '../../src/types/workspace.ts'
import * as v from './validation.ts'
import { DocumentLibrary } from './documents.ts'

type Row = Record<string, any>

const parseLinkLocation = (r: Row): ReadingLocation | null => {
  if (r.live_page) {
    return {
      page: r.live_page,
      offset: r.live_offset,
      ...(r.live_anchor ? { anchor: JSON.parse(r.live_anchor) } : {})
    }
  }
  const raw = r.snap_location ?? r.location
  return raw ? JSON.parse(raw) : null
}

function isPolicyObject(value: unknown): value is ActivePrivacyPolicy {
  return Boolean(value && typeof value === 'object' && 'enabled' in value && 'rules' in value)
}

export class WorkspaceLinks {
  db: SqlDb
  policy: ActivePrivacyPolicy
  enabledModules: AppModuleKey[]

  constructor(
    db: SqlDb,
    policyOrHide?: boolean | ActivePrivacyPolicy,
    enabledModules?: readonly AppModuleKey[]
  ) {
    this.db = db
    if (isPolicyObject(policyOrHide)) {
      this.policy = policyOrHide
    } else if (typeof policyOrHide === 'boolean') {
      this.policy = policyOrHide ? getPrivacyPolicy(db, true) : legacyPrivacyPolicy(false)
    } else {
      this.policy = getPrivacyPolicy(db)
    }
    this.enabledModules = enabledModules ? [...enabledModules] : getEnabledModules(db)
  }

  private isKindVisible(kind: string): boolean {
    if (!this.enabledModules.includes(kind as AppModuleKey)) return false
    if (this.policy.enabled && (this.policy.rules.hidden_modules as readonly string[]).includes(kind)) {
      return false
    }
    return true
  }

  private resourceFilter(alias = 'r'): SqlPredicate {
    if (!this.enabledModules.length) return { sql: '0 = 1', params: [] }
    const privacy = resourcePrivacySql(this.policy, alias)
    const kindPlaceholders = this.enabledModules.map(() => '?').join(', ')
    return {
      sql: `NOT EXISTS (SELECT 1 FROM document_recycle x WHERE x.resource_id = ${alias}.id AND x.state != 'restored') AND ${alias}.kind IN (${kindPlaceholders}) AND ${privacy.sql}`,
      params: [...this.enabledModules, ...privacy.params]
    }
  }

  owner(owner: LinkOwner, id: string): string {
    v.text(id, '关联编号', 128)
    if (!this.isKindVisible('project')) throw new Error('项目模块当前已停用或隐藏')
    const row =
      owner === 'project'
        ? this.db.prepare("SELECT name_zh AS name FROM resource WHERE id=? AND kind='project'").get(id)
        : owner === 'event'
          ? this.db
              .prepare("SELECT e.title AS name FROM project_events e JOIN resource p ON p.id=e.resource_id AND p.kind='project' WHERE e.id=?")
              .get(id)
          : null
    if (!row) throw new Error('关联所属记录不存在')
    return (row as { name: string }).name
  }

  private visible(id: string): boolean {
    const filter = this.resourceFilter('r')
    return Boolean(
      this.db.prepare(`SELECT 1 FROM resource r WHERE r.id = ? AND ${filter.sql} LIMIT 1`).get(id, ...filter.params)
    )
  }

  resources(): ResourceOption[] {
    const filter = this.resourceFilter('r')
    return this.db
      .prepare(
        `SELECT r.id, COALESCE(NULLIF(r.name_zh,''), r.file_name) AS name, r.path, r.kind
         FROM resource r
         WHERE ${filter.sql}
         ORDER BY r.updated_at DESC
         LIMIT 10000`
      )
      .all(...filter.params) as ResourceOption[]
  }

  counts(): Record<string, number> {
    const counts: Record<string, number> = { software: 0, game: 0, video: 0, image: 0, document: 0, project: 0 }
    const filter = this.resourceFilter('r')
    for (const row of this.db
      .prepare(`SELECT r.kind, COUNT(*) AS count FROM resource r WHERE ${filter.sql} GROUP BY r.kind`)
      .all(...filter.params) as Row[]) {
      if (row.kind in counts) counts[row.kind] = row.count
    }
    return counts
  }

  add(owner: LinkOwner, ownerId: string, resourceId: string, annotationId = ''): ResourceLink {
    this.owner(owner, ownerId)
    if (owner === 'project' && ownerId === resourceId) throw new Error('不能关联项目自身')
    if (owner === 'event') {
      const ev = this.db.prepare('SELECT resource_id FROM project_events WHERE id=?').get(ownerId) as { resource_id: string } | undefined
      if (ev?.resource_id === resourceId) throw new Error('不能关联项目自身')
    }
    if (!this.visible(resourceId)) throw new Error('关联资源不存在或已隐藏')
    const resource = this.db.prepare('SELECT * FROM resource WHERE id=?').get(resourceId) as Row
    if (resource.kind === 'document') new DocumentLibrary(this.db).require(resourceId)
    const annotation = annotationId
      ? (this.db.prepare('SELECT * FROM document_annotations WHERE id=? AND resource_id=?').get(annotationId, resourceId) as Row | undefined)
      : undefined
    if (annotationId && !annotation) throw new Error('摘录不属于此资料')
    const key = resourceId + ':' + annotationId
    this.db
      .prepare(
        'INSERT OR IGNORE INTO resource_links(id,owner_type,owner_id,owner_resource_id,owner_event_id,target_key,resource_id,annotation_id,kind,name,path,quote,location,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        randomUUID(),
        owner,
        ownerId,
        owner === 'project' ? ownerId : null,
        owner === 'event' ? ownerId : null,
        key,
        resourceId,
        annotationId || null,
        resource.kind,
        resource.name_zh || resource.file_name,
        resource.path,
        annotation?.quote || '',
        annotation
          ? JSON.stringify({
              page: annotation.page,
              offset: annotation.scroll_offset,
              ...(annotation.anchor ? { anchor: JSON.parse(annotation.anchor) } : {})
            })
          : '',
        Date.now()
      )
    return this.list(owner, ownerId).find((x) => x.resourceId === resourceId && x.annotationId === (annotationId || null))!
  }

  list(owner: LinkOwner, ownerId: string): ResourceLink[] {
    this.owner(owner, ownerId)
    const docLib = new DocumentLibrary(this.db)
    return (
      this.db
        .prepare(
          `SELECT l.*, r.path AS live_path, r.name_zh AS live_name, a.quote AS live_quote, a.page AS live_page, a.scroll_offset AS live_offset, a.anchor AS live_anchor
           FROM resource_links l
           LEFT JOIN resource r ON r.id=l.resource_id
           LEFT JOIN document_annotations a ON a.id=l.annotation_id
           WHERE l.owner_type=? AND l.owner_id=?
           ORDER BY l.created_at DESC`
        )
        .all(owner, ownerId) as Row[]
    )
      .filter((r) => (r.resource_id ? this.visible(r.resource_id) : this.isKindVisible(r.kind)))
      .map((r) => {
        const liveDoc = r.kind === 'document' && r.resource_id ? docLib.get(r.resource_id) : null
        const file = r.kind === 'document' && r.resource_id ? liveDoc?.path || r.live_path || r.path : r.live_path || r.path
        const isWeb = r.kind === 'project' && isWebProjectPath(file)
        return {
          id: r.id,
          ownerType: owner,
          ownerId,
          resourceId: r.resource_id,
          annotationId: r.annotation_id,
          kind: r.kind,
          name: r.live_name || r.name,
          path: file,
          quote: r.live_quote ?? r.quote,
          location: parseLinkLocation(r),
          missing: !r.resource_id || (!isWeb && !existsSync(file)) || (r.kind === 'document' && !liveDoc)
        }
      })
  }

  remove(owner: LinkOwner, ownerId: string, id: string): void {
    this.owner(owner, ownerId)
    this.db.prepare('DELETE FROM resource_links WHERE id=? AND owner_type=? AND owner_id=?').run(id, owner, ownerId)
  }

  projectReferences(documentIds: string[]): DocumentProjectReference[] {
    const ids = [...new Set(v.strings(documentIds, 500))]
    if (!ids.length) return []
    if (!this.isKindVisible('project') || !this.isKindVisible('document')) return []
    const targets = ids.map(() => '?').join(',')
    const docFilter = this.resourceFilter('d')
    const projFilter = this.resourceFilter('p')
    const visibleDocument = `d.kind='document' AND d.id IN (${targets}) AND ${docFilter.sql}`
    const branchParams = [...ids, ...docFilter.params, ...projFilter.params]
    return this.db
      .prepare(
        `SELECT d.id AS documentId, l.annotation_id AS annotationId, l.id AS linkId,
           p.id AS projectId, p.name_zh AS projectName, l.owner_type AS ownerType, l.owner_id AS ownerId
         FROM resource_links l
         JOIN resource d ON d.id=l.resource_id
         JOIN resource p ON p.id=l.owner_resource_id AND p.kind='project'
         WHERE l.owner_type='project' AND ${visibleDocument} AND ${projFilter.sql}
         UNION ALL
         SELECT d.id, l.annotation_id, l.id, p.id, p.name_zh, l.owner_type, l.owner_id
         FROM resource_links l
         JOIN resource d ON d.id=l.resource_id
         JOIN project_events e ON e.id=l.owner_event_id
         JOIN resource p ON p.id=e.resource_id AND p.kind='project'
         WHERE l.owner_type='event' AND ${visibleDocument} AND ${projFilter.sql}`
      )
      .all(...branchParams, ...branchParams) as unknown as DocumentProjectReference[]
  }

  backlinks(resourceId: string): Array<{ ownerType: LinkOwner; ownerId: string; name: string; projectId?: string }> {
    if (!this.isKindVisible('project') || !this.visible(resourceId)) return []
    return (this.db.prepare('SELECT DISTINCT owner_type,owner_id FROM resource_links WHERE resource_id=?').all(resourceId) as Row[]).flatMap((r) => {
      try {
        return [
          {
            ownerType: r.owner_type,
            ownerId: r.owner_id,
            name: this.owner(r.owner_type, r.owner_id),
            ...(r.owner_type === 'event'
              ? { projectId: (this.db.prepare('SELECT resource_id FROM project_events WHERE id=?').get(r.owner_id) as Row).resource_id }
              : {})
          }
        ]
      } catch {
        return []
      }
    })
  }

  projectGraph(projectId: string): ProjectRelationGraph {
    v.text(projectId, '项目编号', 128)
    if (!this.isKindVisible('project')) throw new Error('项目模块当前已停用或隐藏')
    const centerRow = this.db
      .prepare(
        `SELECT r.id, COALESCE(NULLIF(r.name_zh,''), r.file_name) AS name, r.path,
           COALESCE(r.official_url,'') AS official_url, COALESCE(r.category,'') AS category
         FROM resource r
         WHERE r.id=? AND r.kind='project'`
      )
      .get(projectId) as Row | undefined
    if (!centerRow || !this.visible(projectId)) throw new Error('项目不存在')
    const centerWeb = isWebProjectPath(centerRow.path)
    const center = {
      id: centerRow.id as string,
      name: (centerRow.name || centerRow.id) as string,
      category: (centerRow.category || '') as string,
      path: centerWeb ? '' : (centerRow.path as string),
      repoUrl: (centerRow.official_url || (centerWeb ? centerRow.path : '')) as string,
      isWebOnly: centerWeb
    }
    const docLib = new DocumentLibrary(this.db)
    const grouped = new Map<string, ProjectGraphNode>()
    const pushLink = (node: Omit<ProjectGraphNode, 'linkCount' | 'links'>, detail: ProjectGraphLinkDetail) => {
      const existing = grouped.get(node.key)
      if (existing) {
        existing.links.push(detail)
        existing.linkCount = existing.links.length
      } else {
        grouped.set(node.key, { ...node, linkCount: 1, links: [detail] })
      }
    }

    const outgoingRows = this.db
      .prepare(
        `SELECT l.id AS link_id, l.owner_type, l.owner_id, l.resource_id, l.annotation_id, l.kind,
           l.name AS snap_name, l.path AS snap_path, l.quote AS snap_quote, l.location AS snap_location,
           r.path AS live_path, COALESCE(NULLIF(r.name_zh,''), r.file_name) AS live_name,
           COALESCE(r.official_url,'') AS live_url,
           COALESCE(r.category, '') AS live_category,
           e.title AS event_title,
           a.quote AS live_quote, a.page AS live_page, a.scroll_offset AS live_offset, a.anchor AS live_anchor
         FROM resource_links l
         LEFT JOIN resource r ON r.id=l.resource_id
         LEFT JOIN project_events e ON l.owner_type='event' AND e.id=l.owner_event_id
         LEFT JOIN document_annotations a ON a.id=l.annotation_id
         WHERE (l.owner_type='project' AND l.owner_id=?)
            OR (l.owner_type='event' AND l.owner_event_id IN (SELECT id FROM project_events WHERE resource_id=?))
         ORDER BY l.created_at DESC`
      )
      .all(projectId, projectId) as Row[]

    for (const r of outgoingRows) {
      if (r.resource_id === projectId) continue
      if (r.resource_id) {
        if (!this.visible(r.resource_id)) continue
      } else if (!this.isKindVisible(r.kind)) {
        continue
      }
      const liveDoc = r.kind === 'document' && r.resource_id ? docLib.get(r.resource_id) : null
      const file = (r.kind === 'document' && r.resource_id ? liveDoc?.path || r.live_path || r.snap_path : r.live_path || r.snap_path) || ''
      const isWeb = r.kind === 'project' && isWebProjectPath(file)
      const targetId = (r.resource_id || `missing:${r.link_id}`) as string
      pushLink(
        {
          key: `outgoing:${targetId}`,
          id: (r.resource_id || '') as string,
          kind: r.kind as string,
          name: (r.live_name || r.snap_name || '') as string,
          category: (liveDoc?.typeName || r.live_category || '') as string,
          path: isWeb ? '' : file,
          repoUrl: isWeb ? r.live_url || file : r.live_url || '',
          isWebOnly: isWeb,
          direction: 'outgoing',
          missing: !r.resource_id || (!isWeb && !existsSync(file)) || (r.kind === 'document' && !liveDoc)
        },
        {
          linkId: r.link_id,
          ownerType: r.owner_type,
          ownerId: r.owner_id,
          ownerName: r.owner_type === 'event' ? r.event_title || '项目日志' : center.name,
          annotationId: r.annotation_id || null,
          quote: r.live_quote ?? r.snap_quote ?? '',
          location: parseLinkLocation(r)
        }
      )
    }

    const incomingRows = this.db
      .prepare(
        `SELECT l.id AS link_id, l.owner_type, l.owner_id, l.annotation_id, l.quote AS snap_quote, l.location AS snap_location,
           p.id AS source_id, COALESCE(NULLIF(p.name_zh,''), p.file_name) AS source_name,
           p.path AS source_path, COALESCE(p.official_url,'') AS source_url,
           COALESCE(p.category,'') AS source_category,
           e.title AS event_title
         FROM resource_links l
         LEFT JOIN project_events e ON l.owner_type='event' AND e.id=l.owner_event_id
         JOIN resource p ON p.id = CASE WHEN l.owner_type='project' THEN l.owner_resource_id ELSE e.resource_id END AND p.kind='project'
         WHERE l.resource_id=? AND p.id!=?
         ORDER BY l.created_at DESC`
      )
      .all(projectId, projectId) as Row[]

    for (const r of incomingRows) {
      if (!this.visible(r.source_id)) continue
      const file = (r.source_path || '') as string
      const isWeb = isWebProjectPath(file)
      pushLink(
        {
          key: `incoming:${r.source_id}`,
          id: r.source_id,
          kind: 'project',
          name: r.source_name || r.source_id,
          category: r.source_category || '',
          path: isWeb ? '' : file,
          repoUrl: isWeb ? r.source_url || file : r.source_url || '',
          isWebOnly: isWeb,
          direction: 'incoming',
          missing: !isWeb && !existsSync(file)
        },
        {
          linkId: r.link_id,
          ownerType: r.owner_type,
          ownerId: r.owner_id,
          ownerName: r.owner_type === 'event' ? r.event_title || '项目日志' : r.source_name || r.source_id,
          annotationId: r.annotation_id || null,
          quote: r.snap_quote ?? '',
          location: parseLinkLocation(r)
        }
      )
    }

    const orderRank = (n: ProjectGraphNode) =>
      n.direction === 'outgoing' && n.kind === 'project'
        ? 0
        : n.direction === 'incoming'
          ? 1
          : n.kind === 'document'
            ? 2
            : 3
    const nodes = [...grouped.values()].sort((a, b) => orderRank(a) - orderRank(b) || b.linkCount - a.linkCount)
    const stats = {
      outgoingProjects: nodes.filter((n) => n.direction === 'outgoing' && n.kind === 'project').length,
      incomingProjects: nodes.filter((n) => n.direction === 'incoming').length,
      documents: nodes.filter((n) => n.direction === 'outgoing' && n.kind === 'document').length,
      otherResources: nodes.filter((n) => n.direction === 'outgoing' && n.kind !== 'project' && n.kind !== 'document').length,
      totalLinks: nodes.reduce((sum, n) => sum + n.linkCount, 0)
    }
    return { center, nodes, stats }
  }
}
