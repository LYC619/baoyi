import type { KindSchema } from '../types.ts'
export const projectSchema: KindSchema = {
  tables: `CREATE TABLE IF NOT EXISTS project_meta (
    resource_id TEXT PRIMARY KEY REFERENCES resource(id) ON DELETE CASCADE,
    origin TEXT NOT NULL DEFAULT 'unknown', status TEXT NOT NULL DEFAULT 'active',
    group_name TEXT NOT NULL DEFAULT '', pinned INTEGER NOT NULL DEFAULT 0,
    version TEXT NOT NULL DEFAULT '', entries TEXT NOT NULL DEFAULT '[]',
    default_entry TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT ''
  );`
}
