import { z } from 'zod'
import {
  check,
  id,
  configSpec,
  validate,
  extract,
  summarize,
  renderSpec,
  urlOf,
  type Snap,
  type Row,
  type Config,
} from './rules.js'
import type { Store, Draft, Dataset, Example } from './store.js'
import type { FetchPage } from './capture.js'
import { discover, proposeRepair, quality } from './suggest.js'

export const previewInput = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  entry_urls: z.array(z.url()).min(1).max(20).optional(),
  field_intents: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  dataset_id: z.string().optional(),
  draft_id: z.string().optional(),
  source_id: z.string().optional(),
  link_id: z.string().optional(),
  role: z.enum(['list', 'detail']).optional(),
  repair_id: z.string().optional(),
  render: renderSpec.optional(),
  from_version_id: z.string().optional(),
})
const exampleSpec = z
  .object({
    snapshot_id: z.string(),
    locator: z.string().optional(),
    field: z.string().optional(),
    expected: z.union([z.string(), z.number(), z.null()]).optional(),
    count: z.int().min(0).optional(),
  })
  .strict()
export const reviseInput = z.object({
  draft_id: z.string(),
  expected_revision: z.int(),
  candidate_config: configSpec.optional(),
  use_suggestion: z.boolean().optional(),
  examples: z.array(exampleSpec).default([]),
  repair_id: z.string().optional(),
})
export const publishInput = z.object({
  draft_id: z.string(),
  expected_revision: z.int(),
  base_version_id: z.string().nullable(),
  confirm_repair: z.boolean().optional(),
})

export async function preview(
  db: Store,
  input: z.infer<typeof previewInput>,
  fetch: FetchPage,
  signal?: AbortSignal,
) {
  const prior = input.draft_id ? db.get('draft', input.draft_id) : undefined
  const existing = prior?.dataset_id ?? input.dataset_id
  let ds: Dataset
  if (existing) ds = db.get('dataset', existing)
  else {
    check(input.name && input.entry_urls, 'Provide name and entry_urls or dataset_id')
    check(
      !db.all('dataset').some((d) => d.name === input.name),
      'Name exists. Use dataset_id.',
      'REVISION_CONFLICT',
    )
    ds = {
      id: id(),
      name: input.name,
      active_version_id: null,
      sources: input.entry_urls.map((url) => ({ source_id: id(), entry_url: urlOf(url) })),
    }
  }
  const active = ds.active_version_id ? db.get('version', ds.active_version_id, ds.id) : undefined
  const base = input.from_version_id ? db.get('version', input.from_version_id, ds.id) : active
  const draft: Draft = prior ?? {
    id: id(),
    dataset_id: ds.id,
    base_version_id: ds.active_version_id,
    revision: 0,
    config: base?.config,
    examples: active?.examples ?? [],
    samples: [],
    publishable: false,
    repair_id: input.repair_id,
  }
  const start = draft.revision
  if (input.field_intents) draft.intents = input.field_intents
  const snaps: Snap[] = []
  const diagnostics: string[] = []
  if (input.repair_id) {
    const r = db.get('repair', input.repair_id, ds.id)
    check(
      !r.published && r.version_id === ds.active_version_id && !prior,
      'Start repair on the current version only',
      'REVISION_CONFLICT',
    )
    draft.samples = [...r.samples]
  } else if (!prior || input.link_id || input.source_id || input.render) {
    check(
      !prior || !input.render || input.source_id || input.link_id || ds.sources.length === 1,
      'Specify source_id when switching render mode for multiple sources',
    )
    let link: string | undefined
    let sourceId = input.source_id
    if (input.link_id) {
      const snapshotId = input.link_id.split(':')[0]
      check(draft.samples.includes(snapshotId), 'Unknown preview link')
      const parent = db.get('snapshot', snapshotId, ds.id)
      sourceId = parent.source_id
      link = summarize(parent).candidate_links.find((l) => l.id === input.link_id)?.url
      check(link, 'Unknown preview link')
    }
    const targets = ds.sources.filter((s) => !sourceId || s.source_id === sourceId)
    check(targets.length, 'Unknown source')
    for (const target of targets) {
      const src = draft.config?.sources.find((s) => s.source_id === target.source_id)
      const role = input.role ?? (link ? 'detail' : 'list')
      const url = link ?? target.entry_url
      const samples = draft.samples
        .map((k) => snaps.find((s) => s.id === k) ?? db.get('snapshot', k, ds.id))
        .filter((s) => s.source_id === target.source_id)
      check(
        new Set([...samples.map((s) => s.url), url]).size <= 3,
        'Preview limit: three pages per source',
      )
      const render = input.render ?? (role === 'list' ? src?.render : src?.detail?.render)
      if (role === 'list' && !link && ds.sources.length === 1) draft.previewRender = render
      const result = await fetch(
        {
          url,
          role,
          source_id: target.source_id,
          render,
          list: role === 'list' ? src?.list : undefined,
        },
        signal,
      )
      if (result.issue) diagnostics.push(result.issue)
      check(result.frames.length, 'No usable sample', result.issue ?? 'WEB_UNAVAILABLE')
      // Replace a stale preview of this page only. Keep the snapshots for historical assertions.
      if (!draft.repair_id) {
        const replaced = new Set(
          samples.filter((s) => s.role === role && s.url === url).map((s) => s.id),
        )
        draft.samples = draft.samples.filter((k) => !replaced.has(k))
      }
      snaps.push(...result.frames)
      draft.samples.push(...result.frames.map((s) => s.id))
    }
  }
  const refresh = !!snaps.length || !!input.field_intents
  if (refresh) {
    draft.suggestion = undefined
    if (draft.intents?.length && !draft.config && !draft.repair_id) {
      const sample =
        snaps.find((s) => s.role === 'list') ??
        (!snaps.length && draft.samples.length ? db.get('snapshot', draft.samples[0], ds.id) : undefined)
      if (ds.sources.length !== 1 || !sample || sample.role !== 'list' || input.link_id)
        draft.suggestion = { reason: 'manual_mapping_required' }
      else
        try {
          draft.suggestion = discover(sample, ds.sources[0], draft.intents, draft.previewRender)
        } catch {
          draft.suggestion = { reason: 'unsupported_layout' }
        }
    }
  }
  db.tx(() => {
    if (!existing) {
      check(
        !db.all('dataset').some((d) => d.name === ds.name),
        'Name already exists',
        'REVISION_CONFLICT',
      )
      db.put('dataset', ds.id, ds.id, ds)
    }
    if (prior) check(db.get('draft', draft.id).revision === start, 'Draft changed', 'REVISION_CONFLICT')
    if (refresh) {
      draft.publishable = false
      draft.revision++
    }
    for (const snap of snaps) db.put('snapshot', snap.id, ds.id, snap)
    db.put('draft', draft.id, ds.id, draft)
  })
  const saved = draft.samples.map((k) => db.get('snapshot', k, ds.id))
  const repairRun = draft.repair_id && db.get('repair', draft.repair_id, ds.id).run_id
  const baseline = repairRun
    ? db
        .all('run', ds.id)
        .find(
          (r) =>
            r.seq &&
            r.id !== repairRun &&
            r.coverage.some(
              (c) => c.source_id === saved[0]?.source_id && c.complete && !c.issues.length,
            ),
        )
    : undefined
  const oldSamples = baseline?.jobs
    .filter((j) => j.source_id === saved[0]?.source_id && j.state === 'done' && j.frames.length)
    .slice(0, 2)
    .map((j) => summarize(db.get('snapshot', j.frames[0], ds.id)))
  return {
    dataset_id: ds.id,
    draft_id: draft.id,
    revision: draft.revision,
    base_version_id: draft.base_version_id,
    sources: ds.sources,
    field_intents: draft.intents,
    suggestion: draft.suggestion,
    config: draft.config,
    examples: draft.examples,
    samples: saved.slice(-Math.max(5, ds.sources.length)).map(summarize),
    previous_samples: oldSamples,
    affected_fields: draft.repair_id
      ? db.get('repair', draft.repair_id, ds.id).affected_fields
      : undefined,
    sample_count: saved.length,
    diagnostics,
    frame_ids: draft.samples,
  }
}

function revision(db: Store, key: string, expected: number) {
  const d = db.get('draft', key)
  check(d.revision === expected, 'Current draft revision: ' + d.revision, 'REVISION_CONFLICT')
  return d
}
function trial(config: Config, snap: Snap) {
  const src = config.sources.find((s) => s.source_id === snap.source_id)
  check(src, 'Unknown source')
  return extract(snap, src, config.fields)
}
function assertion(config: Config, snap: Snap, e: Example) {
  const { rows, issue } = trial(config, snap)
  if (issue && issue !== 'unknown_end') return false
  if (e.count !== undefined && e.count !== rows.length) return false
  if (!e.field) return e.count !== undefined
  const cell = rows.find((r) => r.locator === (e.locator ?? '0'))?.cells[e.field]
  return cell?.quality === 'verified' && cell.value === e.expected
}
function compact(rows: Row[], samples: Snap[]) {
  const details = new Map<string, Row>()
  for (const snap of samples) {
    if (snap.role !== 'detail') continue
    const row = rows.find((r) => r.snapshot_id === snap.id)
    if (row) details.set(JSON.stringify([snap.source_id, snap.url]), row)
  }
  return rows.slice(0, 8).map((r) => {
    const linked = details.get(JSON.stringify([r.source_id, r.detail]))
    return {
      snapshot_id: r.snapshot_id,
      detail_snapshot_id: linked?.snapshot_id,
      locator: r.locator,
      key: r.key,
      fields: { ...r.cells, ...linked?.cells },
    }
  })
}
export function revise(db: Store, input: z.infer<typeof reviseInput>) {
  const draft = revision(db, input.draft_id, input.expected_revision)
  const ds = db.get('dataset', draft.dataset_id)
  const samples = draft.samples.map((k) => db.get('snapshot', k, ds.id))
  const repair = draft.repair_id ? db.get('repair', draft.repair_id, ds.id) : undefined
  check(!!input.candidate_config !== !!input.use_suggestion, 'Choose candidate_config or use_suggestion')
  const config =
    input.candidate_config ??
    (repair
      ? proposeRepair(
          db.get('version', repair.version_id, ds.id).config,
          repair,
          samples,
          input.examples,
        )
      : draft.suggestion?.candidate_config)
  check(config, 'No candidate available. Supply candidate_config.', 'NO_SUGGESTION')
  validate(config)
  check(
    ds.sources.length === config.sources.length &&
      ds.sources.every((s) =>
        config.sources.some((c) => c.source_id === s.source_id && urlOf(c.entry_url) === s.entry_url),
      ),
    'Keep previewed source IDs and entry URLs',
  )
  if (input.repair_id) check(input.repair_id === draft.repair_id, 'Unknown repair')
  const problems: string[] = []
  const rows: Row[] = [],
    before: Row[] = []
  if (repair) {
    const current = db.get('version', repair.version_id, ds.id).config
    check(
      JSON.stringify(current.sources.filter((s) => s.source_id !== repair.source_id)) ===
        JSON.stringify(config.sources.filter((s) => s.source_id !== repair.source_id)),
      'Only repair the affected source',
    )
  }
  for (const snap of samples) {
    const parsed = trial(config, snap)
    if (parsed.issue) problems.push(snap.id + ': ' + parsed.issue)
    rows.push(...parsed.rows)
    if (draft.config)
      try {
        before.push(...trial(draft.config, snap).rows)
      } catch {
        /* incompatible old layout */
      }
  }
  for (const src of ds.sources) {
    if (!samples.some((s) => s.source_id === src.source_id) && !draft.repair_id)
      problems.push('Missing source sample ' + src.source_id)
  }
  const seen = new Map<string, Row>()
  const collisions: string[] = []
  const linkedSources = new Set(
    samples
      .filter(
        (s) =>
          s.role === 'detail' && rows.some((r) => r.source_id === s.source_id && r.detail === s.url),
      )
      .map((s) => s.source_id),
  )
  for (const row of rows) {
    const snap = samples.find((s) => s.id === row.snapshot_id)!
    if (snap.role === 'list' && row.key) {
      const key = JSON.stringify([snap.id, row.key])
      if (seen.has(key)) collisions.push(key)
      seen.set(key, row)
    }
    for (const f of config.fields) {
      const cell = row.cells[f.id]
      if (!cell) continue
      if (cell.quality === 'pending' && linkedSources.has(row.source_id)) continue
      if (cell.quality !== 'verified' && (f.required || cell.quality !== 'missing'))
        problems.push(row.locator + ': ' + f.id + ' ' + cell.quality)
    }
  }
  const binding = (e: Example) =>
    JSON.stringify([e.snapshot_id, e.field ?? null, e.field ? (e.locator ?? '0') : null])
  const inherited = draft.base_version_id ? db.get('version', draft.base_version_id, ds.id).examples : []
  const locked = new Set(inherited.map(binding))
  const replacements = new Map<string, Example>()
  for (const e of input.examples) {
    check(draft.samples.includes(e.snapshot_id), 'Use an inspected sample')
    const key = binding(e)
    check(!replacements.has(key), 'Specify one example per binding')
    check(!locked.has(key), 'Cannot overwrite a published example')
    replacements.set(key, e)
  }
  // Keep independent checks, including any row-count assertion on a corrected field.
  draft.examples = draft.examples.filter((old) => {
    const next = replacements.get(binding(old))
    if (!next) return true
    if (old.count !== undefined && next.count === undefined) next.count = old.count
    return false
  })
  draft.examples.push(...replacements.values())
  const failed = draft.examples.filter(
    (e) => !assertion(config, db.get('snapshot', e.snapshot_id, ds.id), e),
  )
  if (repair) {
    check(repair.attempts < 2, 'Automatic repair budget reached. Create a fresh manual draft.')
    const active = db.get('version', repair.version_id, ds.id).config
    const prev = active.sources.find((s) => s.source_id === repair.source_id)!
    const after = config.sources.find((s) => s.source_id === repair.source_id)!
    check(
      JSON.stringify(prev.key_fields) === JSON.stringify(after.key_fields) &&
        JSON.stringify(config.fields) === JSON.stringify(active.fields) &&
        JSON.stringify([prev.render, prev.list.pagination]) ===
          JSON.stringify([after.render, after.list.pagination]),
      'Change identity, scope or meaning through a manual draft',
    )
    const affected = repair.affected_fields ?? {}
    const fields = new Set(Object.values(affected).flat())
    for (const field of fields) {
      if (!draft.examples.some((e) => e.field === field && affected[e.snapshot_id]?.includes(field)))
        problems.push('Confirm an example for the affected field: ' + field)
    }
    if (!fields.size && !draft.examples.some((e) => repair.samples.includes(e.snapshot_id) && e.field))
      problems.push('Confirm an example from the changed layout')
  }
  const previous = draft.config
  if (input.candidate_config) draft.suggestion = undefined
  draft.revision++
  draft.config = config
  draft.publishable = !problems.length && !collisions.length && !failed.length
  if (repair) {
    repair.attempts++
    repair.history.push({ config, problems, failed, collisions })
    db.put('repair', repair.id, ds.id, repair)
  }
  db.put('draft', draft.id, ds.id, draft)
  return {
    draft_id: draft.id,
    revision: draft.revision,
    base_version_id: draft.base_version_id,
    publishable: draft.publishable,
    quality: quality(rows, samples, config),
    rows: compact(rows, samples),
    before: compact(before, samples),
    collisions,
    missing_fields: problems.slice(0, 25),
    failed_cases: failed,
    validation_summary: { total: draft.examples.length, passed: draft.examples.length - failed.length },
    rule_diff: repair ? { previous, current: config } : undefined,
  }
}

export function publish(db: Store, input: z.infer<typeof publishInput>) {
  const draft = revision(db, input.draft_id, input.expected_revision)
  const ds = db.get('dataset', draft.dataset_id)
  check(
    ds.active_version_id === input.base_version_id && draft.base_version_id === ds.active_version_id,
    'Active version changed',
    'REVISION_CONFLICT',
  )
  check(draft.publishable && draft.config, 'Revise and pass validation first')
  const version = id()
  if (draft.repair_id) {
    check(input.confirm_repair, 'Show the repair to the user before confirming')
    const r = db.get('repair', draft.repair_id, ds.id)
    r.published = version
    db.put('repair', r.id, ds.id, r)
  }
  db.put('version', version, ds.id, {
    id: version,
    parent: ds.active_version_id,
    config: draft.config,
    examples: draft.examples,
  })
  ds.active_version_id = version
  db.put('dataset', ds.id, ds.id, ds)
  return { dataset_id: ds.id, version_id: version }
}
