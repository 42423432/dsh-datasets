import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, lstatSync, realpathSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { check, Problem, id, type Config, type Row, type Snap, type Value, type Cell } from './rules.js'

export type Example = {
  snapshot_id: string
  locator?: string
  field?: string
  expected?: Value
  count?: number
}
export type Draft = {
  replay?: import('./replay.js').Replay
  intents?: string[]
  previewRender?: import('./rules.js').Render
  previewRenders?: Record<string, import('./rules.js').Render>
  sourceIssues?: Record<string, string>
  inferred?: boolean
  suggestion?: import('./suggest.js').Suggestion
  id: string
  dataset_id: string
  base_version_id: string | null
  revision: number
  config?: Config
  samples: string[]
  examples: Example[]
  publishable: boolean
  repair_id?: string
}
export type Dataset = {
  id: string
  name: string
  sources: { source_id: string; entry_url: string }[]
  active_version_id: string | null
}
export type Version = {
  id: string
  config: Config
  examples: Example[]
  parent: string | null
  replay?: import('./replay.js').Replay
  samples?: { source_id: string; role: Snap['role']; snapshot_id: string }[]
}
export type Job = {
  source_id: string
  url: string
  role: 'detail' | 'list'
  state: 'todo' | 'done' | 'failed'
  attempts: number
  frames: string[]
  issue?: string
  actions: number
  retryAt?: number
}
export type Coverage = {
  source_id: string
  complete: boolean
  issues: string[]
  detail_failures: number
}
export type RecordRow = {
  last_seen_scope?: string
  source_id: string
  record_key: Value[]
  fields: Record<string, Cell>
  status: string
}
export type Change = {
  source_id: string
  record_key: Value[]
  kind: string
  field_id?: string
  before?: Cell
  after?: Cell
}
export type Run = {
  id: string
  dataset_id: string
  version_id: string
  status: string
  created_at: string
  updated_at: string
  jobs: Job[]
  budget: number
  detailBudget?: number
  retries?: number
  coverage: Coverage[]
  records: RecordRow[]
  changes: Change[]
  repairs: string[]
  generation: number
  lease: number
  seq?: number
  error?: string
  conflicts: Row[]
  pause?: boolean
}
export type Repair = {
  affected_fields?: Record<string, string[]>
  id: string
  run_id: string
  source_id: string
  version_id: string
  samples: string[]
  reason: string
  attempts: number
  history: unknown[]
  published?: string
}
export type Evidence = {
  id: string
  snapshot_id: string
  field_id: string
  locator: string
  cell: Cell
  version_id: string
  run_id: string
  url: string
}
export type Collections = {
  dataset: Dataset
  draft: Draft
  version: Version
  snapshot: Snap
  run: Run
  repair: Repair
  evidence: Evidence
  request: { run_id: string; digest: string; result?: unknown }
}
type Kind = keyof Collections

// Store immutable snapshots separately. Mutable documents are replaced only inside short write transactions.
export class Store {
  db: DatabaseSync
  dir: string
  constructor(root: string) {
    check(isAbsolute(root), 'A local workspace is required', 'NO_WORKSPACE')
    this.dir = join(realpathSync(root), '.dsh-datasets')
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    check(lstatSync(this.dir).isDirectory(), 'Invalid data directory', 'NO_WORKSPACE')
    const file = join(this.dir, 'store.sqlite')
    check(
      !lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink(),
      'Invalid database path',
      'NO_WORKSPACE',
    )
    this.db = new DatabaseSync(file)
    this.db.exec(`PRAGMA busy_timeout=4000;
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS items(kind TEXT, id TEXT, dataset TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(kind,id));
  CREATE INDEX IF NOT EXISTS by_dataset ON items(kind,dataset);
  CREATE UNIQUE INDEX IF NOT EXISTS dataset_name ON items(json_extract(data,'$.name')) WHERE kind='dataset';
  CREATE UNIQUE INDEX IF NOT EXISTS one_active ON items(dataset) WHERE kind='run' AND json_extract(data,'$.status') IN ('queued','running','paused');
  CREATE TABLE IF NOT EXISTS claims(resource TEXT PRIMARY KEY, owner TEXT, expires INTEGER);
  PRAGMA user_version=1;`)
  }
  tx<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  put<K extends Kind>(kind: K, key: string, dataset: string, doc: Collections[K]) {
    this.db
      .prepare(
        'INSERT INTO items VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data',
      )
      .run(kind, key, dataset, JSON.stringify(doc))
  }
  find<K extends Kind>(kind: K, key: string, dataset?: string): Collections[K] | undefined {
    const row = this.db.prepare('SELECT data,dataset FROM items WHERE kind=? AND id=?').get(kind, key)
    if (row && (!dataset || row.dataset === dataset)) return JSON.parse(String(row.data))
  }
  get<K extends Kind>(kind: K, key: string, dataset?: string): Collections[K] {
    const v = this.find(kind, key, dataset)
    if (!v) throw new Problem('NOT_FOUND', kind + ' not found: ' + key)
    return v
  }
  all<K extends Kind>(kind: K, dataset?: string): Collections[K][] {
    const rows = dataset
      ? this.db
          .prepare('SELECT data FROM items WHERE kind=? AND dataset=? ORDER BY rowid DESC')
          .all(kind, dataset)
      : this.db.prepare('SELECT data FROM items WHERE kind=? ORDER BY rowid DESC').all(kind)
    return rows.map((row) => JSON.parse(String(row.data)))
  }
  latestAttempt(dataset: string) {
    const row = this.db
      .prepare("SELECT data FROM items WHERE kind='run' AND dataset=? ORDER BY rowid DESC LIMIT 1")
      .get(dataset)
    return row ? (JSON.parse(String(row.data)) as Run) : undefined
  }
  latest(dataset: string) {
    const row = this.db
      .prepare(
        "SELECT data FROM items WHERE kind='run' AND dataset=? AND json_extract(data,'$.seq') IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      )
      .get(dataset)
    return row ? (JSON.parse(String(row.data)) as Run) : undefined
  }
  saveRun(run: Run) {
    run.updated_at = new Date().toISOString()
    this.put('run', run.id, run.dataset_id, run)
  }
  evidence(run: Run, row: Row, snap: Snap, version: string) {
    for (const [field_id, cell] of Object.entries(row.cells)) {
      if (cell.quality === 'pending') continue
      cell.evidence_id = id()
      this.put('evidence', cell.evidence_id, run.dataset_id, {
        id: cell.evidence_id,
        snapshot_id: snap.id,
        field_id,
        locator: row.locator,
        cell,
        version_id: version,
        run_id: run.id,
        url: snap.url,
      })
    }
  }
}
