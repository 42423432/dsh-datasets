import { extract, type Cell, type Config, type Row, type Snap, type Source } from './rules.js'
import type { Coverage, Draft, Job, Repair, Store, Version } from './store.js'
import { identity } from './compare.js'

type Sample = {
  source_id: string
  role: Snap['role']
  snapshot_id: string
  run_id?: string
}
type Finding = {
  kind: string
  snapshot_id: string
  source_id: string
  locator?: string
  field_id?: string
  before?: unknown
  after?: unknown
}
export type Replay = {
  base_version_id: string | null
  revision: number
  status: 'no_history' | 'passed' | 'review' | 'blocked'
  samples: Sample[]
  unchecked_sources: string[]
  compared_rows: number
  compared_cells: number
  differences: number
  counts: Record<string, number>
  findings: Finding[]
}

// Return only job metadata. Reading the full run would also deserialize every record.
export function selectHistory(
  db: Store,
  draft: Draft,
  base: Version,
  source: Source,
  repair?: Repair,
): Sample[] {
  const source_id = source.source_id
  const runs = db.db.prepare(
    "SELECT id,json_extract(data,'$.coverage') coverage,json_extract(data,'$.jobs') jobs FROM items WHERE dataset=? AND kind='run' AND json_extract(data,'$.version_id')=? AND json_extract(data,'$.seq') IS NOT NULL ORDER BY rowid DESC",
  )
  const chosen = new Map<string, Sample>()
  function include(ids: string[], role: Snap['role'], run_id?: string) {
    if (!ids.length) return
    for (const snapshot_id of [ids[0], ids[ids.length - 1]]) {
      chosen.set(snapshot_id, { source_id, role, snapshot_id, ...(run_id ? { run_id } : {}) })
    }
  }
  const roles = ['list', 'detail'] as const
  for (const item of runs.iterate(draft.dataset_id, base.id)) {
    if (item.id === repair?.run_id) continue
    const coverage = (JSON.parse(String(item.coverage)) as Coverage[]).find(
      (c) => c.source_id === source_id,
    )
    if (
      !coverage ||
      (!coverage.complete && !coverage.issues.includes('page_budget')) ||
      coverage.issues.some((issue) => issue !== 'page_budget' && issue !== 'detail_page_budget')
    )
      continue
    const jobs = (JSON.parse(String(item.jobs)) as Job[]).filter(
      (j) => j.source_id === source_id && j.state === 'done' && !j.issue,
    )
    for (const role of roles)
      include(
        jobs.filter((j) => j.role === role).flatMap((j) => j.frames),
        role,
        String(item.id),
      )
    if (chosen.size) break
  }
  // New versions retain preview references even when no run has completed yet.
  for (const role of roles) {
    if ([...chosen.values()].some((s) => s.role === role)) continue
    include(
      (base.samples ?? [])
        .filter((s) => s.source_id === source_id && s.role === role)
        .map((s) => s.snapshot_id),
      role,
    )
  }
  return [...chosen.values()]
}

function brief(cell?: Cell) {
  if (!cell) return null
  return {
    quality: cell.quality,
    value: typeof cell.value === 'string' ? cell.value.slice(0, 160) : cell.value,
  }
}
function compare(
  report: Replay,
  ref: Sample,
  snap: Snap | undefined,
  old: Config,
  prev: Source,
  next: Config,
  src: Source,
) {
  function diff(kind: string, extra: Partial<Finding> = {}) {
    report.differences++
    report.counts[kind] = (report.counts[kind] ?? 0) + 1
    if (report.findings.length < 12)
      report.findings.push({ kind, snapshot_id: ref.snapshot_id, source_id: ref.source_id, ...extra })
  }
  if (!snap || snap.source_id !== ref.source_id || snap.role !== ref.role) {
    diff('snapshot_unavailable')
    return
  }
  if (snap.role === 'detail' && (!src.detail || !prev.detail)) {
    diff('detail_scope_changed')
    return
  }
  const before = extract(snap, prev, old.fields)
  const after = extract(snap, src, next.fields)
  if (before.issue) {
    diff('baseline_unusable', { before: before.issue })
    return
  }
  if (after.issue) diff('page_issue', { after: after.issue })
  if (before.next !== after.next || before.end !== after.end) diff('pagination_changed')
  const list = snap.role === 'list'
  if (list && identity(prev, old) !== identity(src, next)) {
    diff('key_definition_changed')
    return
  }

  function keyed(rows: Row[], baseline: boolean) {
    const map = new Map<string, Row>()
    for (const row of rows) {
      const key = list ? row.key : 'detail'
      if (key === null || map.has(key)) {
        diff(baseline ? 'baseline_unusable' : key === null ? 'missing_key' : 'duplicate_key', {
          locator: row.locator,
        })
        continue
      }
      map.set(key, row)
    }
    return map
  }
  const current = keyed(after.rows, false)
  const previous = keyed(before.rows, true)
  for (const [key, row] of previous) {
    const match = current.get(key)
    const locator = row.locator
    if (!match) {
      diff('row_lost', { locator })
      continue
    }
    current.delete(key)
    report.compared_rows++
    if (row.detail !== match.detail) diff('detail_link_changed', { locator })
    for (const [field_id, cell] of Object.entries(row.cells)) {
      const proposed = match.cells[field_id]
      if (cell.quality === 'pending' && proposed?.quality === 'pending') continue
      report.compared_cells++
      if (cell.quality === proposed?.quality && cell.value === proposed.value) continue
      const kind = !proposed
        ? 'field_removed'
        : cell.quality !== proposed.quality
          ? 'quality_changed'
          : 'value_changed'
      diff(kind, { field_id, locator, before: brief(cell), after: brief(proposed) })
    }
  }
  for (const row of current.values()) diff('row_added', { locator: row.locator })
}

export function replayHistory(db: Store, draft: Draft, config: Config, repair?: Repair): Replay {
  const report: Replay = {
    base_version_id: draft.base_version_id,
    revision: draft.revision + 1,
    status: 'no_history',
    samples: [],
    unchecked_sources: [],
    compared_rows: 0,
    compared_cells: 0,
    differences: 0,
    counts: {},
    findings: [],
  }
  if (!draft.base_version_id) {
    report.unchecked_sources = config.sources.map((s) => s.source_id)
    return report
  }
  const base = db.get('version', draft.base_version_id, draft.dataset_id)
  for (const src of config.sources) {
    if (repair && repair.source_id !== src.source_id) continue
    const prev = base.config.sources.find((s) => s.source_id === src.source_id)!
    const refs = selectHistory(db, draft, base, prev, repair)
    const roles = new Set<Snap['role']>(['list'])
    if (
      Object.values(prev.mapping).some((m) => m.page === 'detail') ||
      prev.variants?.some((v) => Object.values(v.mapping).some((m) => m.page === 'detail'))
    )
      roles.add('detail')
    const start = report.compared_rows
    for (const ref of refs) {
      report.samples.push(ref)
      compare(
        report,
        ref,
        db.find('snapshot', ref.snapshot_id, draft.dataset_id),
        base.config,
        prev,
        config,
        src,
      )
      roles.delete(ref.role)
    }
    if (roles.size || start === report.compared_rows) report.unchecked_sources.push(src.source_id)
  }
  if (report.differences || report.unchecked_sources.length) {
    report.status = repair ? 'blocked' : report.samples.length ? 'review' : 'no_history'
  } else report.status = 'passed'
  return report
}
