import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Problem } from '../dist/rules.js'
import { Store } from '../dist/store.js'
import { site, html, fixture, setup } from './fixtures.mjs'

test('correction on frozen sample, unseen page, cross-session evidence and export', async (t) => {
  const { p, config, ...f } = await setup(t)
  const ex = { snapshot_id: p.samples[0].snapshot_id, field: 'date', expected: '2026-12-15' }
  config.sources[0].mapping.date.selector = 'time.post'
  const bad = await f.invoke('revise', {
    candidate_config: config,
    draft_id: p.draft_id,
    expected_revision: p.revision,
    examples: [ex],
  })
  assert.equal(bad.failed_cases.length, 1)
  config.sources[0].mapping.date.selector = 'time.start'
  await f.save({ ...p, revision: bad.revision }, config)
  const r = await f.execute(p)
  assert.equal(r.status, 'completed')
  f.pages.set(site, html('2026-12-18'))
  await f.execute(p)
  const [event] = (await f.read(p, 'changes')).items
  assert.equal(event.kind, 'source_changed')
  assert.equal(event.after.value, '2026-12-18')
  const ev = await f.read(p, 'evidence', { evidence_id: event.before.evidence_id })
  assert.match(ev.items[0].cell.excerpt, /2026-12-15/)
  for (const format of ['csv', 'sqlite']) {
    const out = await f.invoke('export', { format, dataset_id: p.dataset_id, as_of_run_id: r.run_id })
    const path = join(f.dir, out.path)
    if (format === 'csv') assert.match(readFileSync(path, 'utf8'), /2026-12-15/)
    else {
      const db = new DatabaseSync(path)
      assert.match(db.prepare('SELECT fields_json FROM records').get().fields_json, /2026-12-15/)
      assert.equal(db.prepare("SELECT count(*) n FROM history WHERE kind='run'").get().n, 1)
      db.close()
    }
  }
})

test('separate rule corrections from business changes and preserve stale draft protection', async (t) => {
  const { p, config, ...f } = await setup(t)
  config.sources[0].mapping.date.selector = '.post'
  await f.save(p, config)
  await f.execute(p)
  const [a, b] = await Promise.all([1, 2].map(() => f.invoke('preview', { dataset_id: p.dataset_id })))
  config.sources[0].mapping.date.selector = '.start'
  await f.save(a, config)
  await assert.rejects(f.save(b, config), { code: 'REVISION_CONFLICT' })
  f.pages.set(site, html('2026-12-18'))
  await f.execute(p)
  const changes = (await f.read(p, 'changes')).items
  assert.deepEqual(
    changes.map((c) => c.kind),
    ['rule_corrected', 'source_changed'],
  )
  assert.equal(changes[1].before.value, '2026-12-15')
  assert.equal((await f.execute(p)).counts.changes, 0)
})

test('shared detail, conflicting keys and preservation of previous evidence on 404', async (t) => {
  const f = fixture(t)
  const article = (k) => `<article data-id="${k}"><a href="/detail">more</a></article>`
  f.pages.set(site, '<main>' + article('A') + article('B') + '</main>')
  f.pages.set(site + 'detail', html())
  const { p, config } = await f.start()
  const src = config.sources[0]
  src.list.detail_link = { selector: 'a' }
  src.detail = { container_selector: 'main' }
  src.mapping.date.page = 'detail'
  const linked = await f.invoke('preview', {
    draft_id: p.draft_id,
    link_id: p.samples[0].candidate_links[0].id,
  })
  const view = await f.invoke('revise', {
    draft_id: p.draft_id,
    expected_revision: linked.revision,
    candidate_config: config,
  })
  assert.equal(view.rows[0].detail_snapshot_id, linked.frame_ids[1])
  assert.equal(view.rows[1].fields.date.value, '2026-12-15')
  await f.save({ ...linked, revision: view.revision }, config)
  const first = await f.execute(p)
  assert.equal(first.counts.processed, 2)
  assert.equal(first.counts.records, 2)
  f.pages.delete(site + 'detail')
  const second = await f.execute(p)
  assert.equal(second.status, 'partial')
  const cell = (await f.read(p)).items[0].fields.date
  assert.equal(cell.value, '2026-12-15')
  assert.equal(cell.quality, 'unverified')
})

test('independent sources, failures do not fabricate removals', async (t) => {
  const f = fixture(t)
  const second = 'https://second.example.org/'
  f.pages.set(second, html())
  const { p, config } = await f.start('both', [site, second])
  await f.save(p, config)
  assert.equal((await f.execute(p)).counts.records, 2)
  f.pages.set(site, new Problem('TRUNCATED', 'truncated'))
  f.pages.set(second, html('2026-12-20'))
  const result = await f.execute(p)
  assert.equal(result.status, 'partial')
  assert.equal(result.repair_suggested.length, 0)
  assert.deepEqual((await f.read(p, 'changes')).items.map((c) => c.kind).sort(), [
    'source_changed',
    'unverified',
  ])
  f.pages.delete(second)
  assert.equal((await f.execute(p)).status, 'failed')
  assert.equal((await f.read(p)).as_of_run_id, result.run_id)
})

test('layout repair replays prior example, requires explicit confirmation and yields no false change', async (t) => {
  const { p, config, ...f } = await setup(t)
  await f.save(p, config, [{ snapshot_id: p.frame_ids[0], field: 'date', expected: '2026-12-15' }])
  await f.execute(p)
  f.pages.set(site, html().replace('class="start"', 'class="schedule"'))
  const broken = await f.execute(p)
  assert.equal(broken.repair_suggested.length, 1)
  const draft = await f.invoke('preview', {
    dataset_id: p.dataset_id,
    repair_id: broken.repair_suggested[0],
  })
  config.sources[0].mapping.date.selector = '.start,.schedule'
  const result = await f.invoke('revise', {
    draft_id: draft.draft_id,
    expected_revision: draft.revision,
    candidate_config: config,
    examples: [{ snapshot_id: draft.frame_ids[0], field: 'date', expected: '2026-12-15' }],
  })
  const publish = {
    draft_id: draft.draft_id,
    expected_revision: result.revision,
    base_version_id: draft.base_version_id,
  }
  await assert.rejects(f.invoke('publish', publish), /confirm/)
  await f.invoke('publish', { ...publish, confirm_repair: true })
  assert.equal((await f.execute(p)).counts.changes, 0)
})

test('ambiguous matches reject publication, collisions preserve evidence, empty marker and missing container differ', async (t) => {
  const { p, config, ...f } = await setup(t)
  const date = config.sources[0].mapping.date
  date.selector = 'time'
  const invalid = await f.invoke('revise', {
    draft_id: p.draft_id,
    expected_revision: p.revision,
    candidate_config: config,
  })
  assert.equal(invalid.publishable, false)
  date.selector = '.start'
  await f.save({ ...p, revision: invalid.revision }, config)
  await f.execute(p)
  f.pages.set(site, html() + html('2026-12-18'))
  const failed = await f.execute(p)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.repair_suggested.length, 1)
  f.pages.set(site, html().replace('</main>', html('2026-12-18').replace(/<\/?main>/g, '') + '</main>'))
  assert.equal((await f.execute(p)).status, 'partial')
  assert.equal((await f.read(p, 'conflicts')).total, 2)
  f.pages.set(site, '<main><em class="empty"></em></main>')
  assert.equal((await f.execute(p)).status, 'completed')
  assert.equal((await f.read(p, 'changes')).items[0].kind, 'not_seen')
})

test('ISO dates keep the local calendar day and invalid dates trigger targeted repair', async (t) => {
  const f = fixture(t)
  f.pages.set(site, html('2026-12-15T00:00:00.000Z'))
  const { p, config } = await f.start()
  await f.save(p, config)
  await f.execute(p)
  f.pages.set(site, html('2026-12-15T00:05:00+08:00'))
  assert.equal((await f.execute(p)).counts.changes, 0)
  assert.equal((await f.read(p)).items[0].fields.date.value, '2026-12-15')
  f.pages.set(site, html('2026-02-30T00:00:00Z'))
  const broken = await f.execute(p)
  assert.equal(broken.status, 'partial')
  const draft = await f.invoke('preview', {
    dataset_id: p.dataset_id,
    repair_id: broken.repair_suggested[0],
  })
  assert.deepEqual(draft.affected_fields[draft.frame_ids[0]], ['date'])
  config.sources[0].mapping.date.selector = '.post'
  const check = await f.invoke('revise', {
    draft_id: draft.draft_id,
    expected_revision: draft.revision,
    candidate_config: config,
    examples: [{ snapshot_id: draft.frame_ids[0], field: 'code', expected: 'A' }],
  })
  assert.equal(check.publishable, false)
  assert.match(check.missing_fields.join(' '), /affected field: date/)
})

test('switching render mode replaces an empty shell without losing the original snapshot', async (t) => {
  const f = fixture(t)
  f.pages.set(site, '<main></main>')
  const { p, config } = await f.start()
  const render = { mode: 'browser', ready_selector: 'article' }
  f.pages.set(site, html())
  const fresh = await f.invoke('preview', { draft_id: p.draft_id, render })
  assert.equal(fresh.sample_count, 1)
  assert.notEqual(fresh.frame_ids[0], p.frame_ids[0])
  config.sources[0].render = render
  await f.save(fresh, config)
  assert.equal((await f.execute(p)).status, 'completed')
  const db = new Store(f.dir)
  try {
    assert.equal(db.get('snapshot', p.frame_ids[0]).html, '<main></main>')
  } finally {
    db.db.close()
  }
})

test('narrowing the list does not imply a disappearance even after repeated refresh', async (t) => {
  const f = fixture(t)
  f.pages.set(
    site,
    html(undefined, 'A', '<article data-id="B"><time class="start">2026-12-14</time></article>'),
  )
  const { p, config } = await f.start()
  await f.save(p, config)
  await f.execute(p)
  const draft = await f.invoke('preview', { dataset_id: p.dataset_id })
  config.sources[0].list.row_selector = 'article[data-id="A"]'
  await f.save(draft, config)
  for (let i = 0; i < 2; i++) {
    await f.execute(p)
    assert.equal((await f.read(p)).items.find((r) => r.record_key[0] === 'B').status, 'unverified')
  }
})

test('changing key type resets comparison and failed refresh is disclosed on reads', async (t) => {
  const f = fixture(t)
  f.pages.set(site, html(undefined, '42'))
  const { p, config } = await f.start()
  await f.save(p, config)
  await f.execute(p)
  const draft = await f.invoke('preview', { dataset_id: p.dataset_id })
  config.fields[0].type = 'number'
  await f.save(draft, config)
  const next = await f.execute(p)
  assert.deepEqual(
    (await f.read(p, 'changes')).items.map((c) => c.kind),
    ['not_comparable'],
  )
  f.pages.delete(site)
  const failed = await f.execute(p)
  const view = await f.read(p)
  assert.equal(view.as_of_run_id, next.run_id)
  assert.equal(view.latest_attempt.run_id, failed.run_id)
  assert.equal(view.latest_attempt.status, 'failed')
})
