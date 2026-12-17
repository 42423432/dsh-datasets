import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../dist/store.js'
import { site, html, fixture, setup } from './fixtures.mjs'

test('fresh preview can check the next page without learning rules from it', async (t) => {
  const f = fixture(t)
  const first =
    '<main><article data-id="A"><b class="price">2</b></article><article data-id="B"><b class="price">3</b></article></main>'
  const next = '<a rel="next" href="/page2">Next</a>'
  f.pages.set(site, first + next)
  f.pages.set(
    site + 'page2',
    '<main><article data-id="C"><b class="cost">10</b></article></main><a rel="next" href="/page3">Next</a>',
  )
  const preview = await f.invoke('preview', {
    name: 'cross-page',
    entry_urls: [site],
    field_intents: ['编号', '价格'],
    sample_next: true,
  })
  assert.deepEqual(f.urls, [site, site + 'page2'])
  assert.equal(preview.suggestion.sampled_rows, 2)
  const args = { draft_id: preview.draft_id, expected_revision: preview.revision }
  const result = await f.invoke('revise', { ...args, use_suggestion: true })
  assert.equal(result.publishable, false)
  assert.equal(result.sample_checks[1].invalid_rows, 1)
  assert.deepEqual(result.quality.fields.price, { verified: 2, missing: 1 })
  const config = preview.suggestion.candidate_config
  config.sources[0].mapping.price.selector = '.price,.cost'
  const corrected = await f.invoke('revise', {
    ...args,
    expected_revision: result.revision,
    candidate_config: config,
  })
  assert.equal(corrected.publishable, true)
  assert.equal(corrected.replay.status, 'no_history')
  assert.equal(f.urls.length, 2)
})

test('opt-in sampling never follows foreign URLs or a self-loop', async (t) => {
  const f = fixture(t)
  for (const [url, issue] of [
    ['https://other.example.com/', 'blocked_next'],
    [site, 'pagination_cycle'],
  ]) {
    f.pages.set(
      site,
      '<article data-id="A"></article><article data-id="B"></article><a rel="next" href="' +
        url +
        '">Next</a>',
    )
    const preview = await f.invoke('preview', {
      name: issue,
      entry_urls: [site],
      field_intents: ['编号'],
      sample_next: true,
    })
    assert.ok(preview.diagnostics.includes(issue))
    const report = await f.invoke('revise', {
      draft_id: preview.draft_id,
      expected_revision: preview.revision,
      use_suggestion: true,
    })
    assert.equal(report.publishable, false)
  }
  assert.deepEqual(f.urls, [site, site])
})

test('repair cannot silently break an unlabelled historical page, even with confirmation', async (t) => {
  const { p, config, ...f } = await setup(t)
  await f.save(p, config)
  const baseline = await f.execute(p)
  f.pages.set(site, html().replace('class="start"', 'class="schedule"'))
  const broken = await f.execute(p)
  const n = f.urls.length
  const d = await f.invoke('preview', {
    dataset_id: p.dataset_id,
    repair_id: broken.repair_suggested[0],
  })
  config.sources[0].mapping.date.selector = '.schedule'
  const bad = await f.invoke('revise', {
    draft_id: d.draft_id,
    expected_revision: d.revision,
    candidate_config: config,
    examples: [{ snapshot_id: d.frame_ids[0], field: 'date', expected: '2026-12-15' }],
  })
  assert.equal(bad.validation_summary.passed, 1)
  assert.equal(bad.replay.status, 'blocked')
  assert.equal(bad.replay.samples[0].run_id, baseline.run_id)
  assert.equal(bad.replay.findings[0].before.value, '2026-12-15')
  assert.equal(bad.replay.counts.quality_changed, 1)
  assert.equal(bad.publishable, false)
  const args = { draft_id: d.draft_id, base_version_id: d.base_version_id, confirm_repair: true }
  await assert.rejects(f.invoke('publish', { ...args, expected_revision: bad.revision }), /validation/)
  config.sources[0].mapping.date.selector = '.schedule,.start'
  const good = await f.invoke('revise', {
    draft_id: d.draft_id,
    expected_revision: bad.revision,
    candidate_config: config,
  })
  assert.equal(good.replay.status, 'passed')
  assert.equal(good.replay.compared_cells, 2)
  const saved = await f.invoke('publish', { ...args, expected_revision: good.revision })
  const report = await f.read(p, 'replay', { version_id: saved.version_id })
  assert.deepEqual(report.items[0], good.replay)
  assert.equal((await f.read(p, 'runs')).total, 2)
  assert.equal(f.urls.length, n)
  assert.equal((await f.execute(p)).counts.changes, 0)
})

test('manual corrections show old and new values from the same snapshot and are queryable', async (t) => {
  const { p, config, ...f } = await setup(t)
  await f.save(p, config)
  const d = await f.invoke('preview', { dataset_id: p.dataset_id })
  config.sources[0].mapping.date.selector = '.post'
  const v = await f.invoke('revise', {
    draft_id: d.draft_id,
    expected_revision: d.revision,
    candidate_config: config,
  })
  assert.equal(v.replay.status, 'review')
  assert.equal(v.replay.samples[0].snapshot_id, p.frame_ids[0])
  assert.equal(v.replay.counts.value_changed, 1)
  assert.equal(v.replay.findings[0].before.value, '2026-12-15')
  assert.equal(v.replay.findings[0].after.value, '2026-12-01')
  assert.equal(v.publishable, true)
  assert.deepEqual((await f.read(p, 'replay', { draft_id: d.draft_id })).items[0], v.replay)
  const other = await f.start('different')
  await assert.rejects(f.read(other.p, 'replay', { draft_id: d.draft_id }), { code: 'NOT_FOUND' })
  await f.invoke('preview', { draft_id: d.draft_id, source_id: p.sources[0].source_id })
  await assert.rejects(f.read(p, 'replay', { draft_id: d.draft_id }), { code: 'NOT_FOUND' })
})

test('historical replay checks first and last pages, including a field missing only on the last page', async (t) => {
  const f = fixture(t)
  const link = (n) => '<a href="/page' + n + '" rel="next">more</a>'
  f.pages.set(site, html(undefined, 'A', link(2)))
  f.pages.set(site + 'page2', html(undefined, 'B', link(3)))
  f.pages.set(
    site + 'page3',
    html(undefined, 'C', '<i class="end"></i>').replace('class="start"', 'class="old"'),
  )
  const { p, config } = await f.start()
  config.sources[0].list.pagination = {
    mode: 'next',
    next_selector: 'a[rel=next]',
    end_selector: '.end',
  }
  config.sources[0].mapping.date.selector = '.start,.old'
  await f.save(p, config)
  const first = await f.execute(p)
  assert.equal(first.status, 'completed')
  const d = await f.invoke('preview', { dataset_id: p.dataset_id })
  config.sources[0].mapping.date.selector = '.start'
  const v = await f.invoke('revise', {
    draft_id: d.draft_id,
    expected_revision: d.revision,
    candidate_config: config,
  })
  assert.equal(v.replay.status, 'review')
  assert.equal(v.replay.samples.length, 2)
  assert.equal(v.replay.counts.quality_changed, 1)
  assert.equal(v.replay.findings[0].snapshot_id, v.replay.samples[1].snapshot_id)
  assert.equal(v.replay.compared_rows, 2)
})

test('replay compares detail snapshots separately and checks the archive', async (t) => {
  const f = fixture(t)
  f.pages.set(site, '<main><article data-id="1"><a href="/detail">more</a></article></main>')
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
  await f.save(linked, config)
  await f.execute(p)
  const d = await f.invoke('preview', { dataset_id: p.dataset_id })
  const updated = await f.invoke('preview', {
    draft_id: d.draft_id,
    link_id: d.samples[0].candidate_links[0].id,
  })
  src.mapping.date.selector = '.post'
  await f.save(updated, config)
  const {
    items: [report],
  } = await f.read(p, 'replay')
  assert.equal(report.status, 'review')
  assert.deepEqual(
    report.samples.map((r) => r.role),
    ['list', 'detail'],
  )
  assert.equal(report.compared_cells, 2)
  assert.equal(report.counts.value_changed, 1)
  assert.equal(report.findings[0].snapshot_id, report.samples[1].snapshot_id)
  await f.execute(p)
  const out = await f.invoke('export', { dataset_id: p.dataset_id, format: 'sqlite' })
  const db = new DatabaseSync(join(f.dir, out.path))
  try {
    for (const ref of report.samples)
      assert.ok(db.prepare("SELECT id FROM history WHERE kind='snapshot' AND id=?").get(ref.snapshot_id))
  } finally {
    db.close()
  }
})

test('legacy versions with no reference snapshots report no history and never auto-approve repairs', async (t) => {
  const { p, config, ...f } = await setup(t)
  const { version_id } = await f.save(p, config)
  const db = new Store(f.dir)
  try {
    const old = db.get('version', version_id, p.dataset_id)
    delete old.samples
    delete old.replay
    db.put('version', version_id, p.dataset_id, old)
  } finally {
    db.db.close()
  }
  f.pages.set(site, html().replace('class="start"', 'class="schedule"'))
  const broken = await f.execute(p)
  const d = await f.invoke('preview', {
    dataset_id: p.dataset_id,
    repair_id: broken.repair_suggested[0],
  })
  const result = await f.invoke('revise', {
    draft_id: d.draft_id,
    expected_revision: d.revision,
    use_suggestion: true,
    examples: [{ snapshot_id: d.frame_ids[0], field: 'date', expected: '2026-12-15' }],
  })
  assert.equal(result.publishable, false)
  assert.equal(result.replay.status, 'blocked')
  assert.deepEqual(result.replay.unchecked_sources, [p.sources[0].source_id])
  assert.equal(result.replay.samples.length, 0)
})

test('a loop from the second page back to the first cannot pass preview', async (t) => {
  const f = fixture(t)
  const cards = '<article data-id="A"></article><article data-id="B"></article>'
  f.pages.set(site, cards + '<a rel="next" href="/page2">Next</a>')
  f.pages.set(site + 'page2', cards + '<a rel="next" href="/">Next</a>')
  const p = await f.invoke('preview', {
    name: 'loop',
    entry_urls: [site],
    field_intents: ['编号'],
    sample_next: true,
  })
  const v = await f.invoke('revise', {
    draft_id: p.draft_id,
    expected_revision: p.revision,
    use_suggestion: true,
  })
  assert.equal(v.publishable, false)
  assert.match(v.missing_fields.join(' '), /pagination_cycle/)
  assert.equal(f.urls.length, 2)
})
