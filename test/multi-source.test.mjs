import { test } from 'node:test'
import assert from 'node:assert/strict'
import { call } from '../dist/index.js'
import { Problem } from '../dist/rules.js'
import { site, fixture, snap, catalog, bookPreview, bookCards, suggested } from './fixtures.mjs'

const bookTable = (price = '$6') =>
  '<table><thead><tr><th>编号</th><th>书名</th><th>价格</th></tr></thead><tbody>' +
  `<tr><td>0</td><td>Other book</td><td>${price}</td></tr>` +
  '<tr><td>1</td><td>Another book</td><td>$7</td></tr></tbody></table>'

test('independent card and table rules preserve identical IDs and attribute updates to the right source', async (t) => {
  const f = fixture(t)
  f.pages.set(site, bookCards)
  f.pages.set(catalog, bookTable())
  const p = await f.invoke('preview', bookPreview)
  const [a, b] = p.sources.map((s) => s.source_id)
  const { by_source, candidate_config } = p.suggestion
  assert.deepEqual(
    by_source.map((s) => [s.source_id, s.key_basis, s.sampled_rows]),
    [
      [a, 'id', 10],
      [b, 'id', 2],
    ],
  )
  assert.equal(candidate_config.sources[0].mapping.id.attr, 'data-id')
  assert.equal(candidate_config.sources[1].mapping.id.selector, 'td:nth-child(1)')
  const v = await f.invoke('revise', suggested(p))
  assert.equal(v.publishable, true)
  assert.equal(v.quality.unique_keys, 12)
  assert.deepEqual(
    v.source_quality.map((s) => [s.source_id, s.unique_keys, s.fields.price.verified]),
    [
      [a, 10, 10],
      [b, 2, 2],
    ],
  )
  assert.deepEqual(
    v.sample_checks.map((s) => s.source_id),
    [a, b],
  )
  assert.equal(v.rows.length, 8)
  assert.equal(v.rows[1].source_id, b)
  assert.equal(v.rows[1].fields.title.value, 'Other book')
  await f.invoke('publish', {
    draft_id: p.draft_id,
    expected_revision: v.revision,
    base_version_id: null,
  })
  assert.equal((await f.execute(p)).counts.records, 12)
  assert.equal((await f.execute(p)).counts.changes, 0)
  f.pages.set(catalog, bookTable('$9'))
  assert.equal((await f.execute(p)).counts.changes, 1)
  const [changed] = (await f.read(p, 'changes')).items
  assert.equal(changed.source_id, b)
  assert.equal(changed.field_id, 'price')
  assert.deepEqual([changed.before.value, changed.after.value], ['$6', '$9'])
})

test('a failed source can be retried in a browser while other samples and render settings stay frozen', async (t) => {
  const f = fixture(t)
  f.pages.set(site, bookCards)
  f.pages.set(catalog, new Problem('HTTP_503', 'not for output'))
  const p = await f.invoke('preview', bookPreview)
  const source_id = p.sources[1].source_id
  const draft_id = p.draft_id
  assert.equal(p.suggestion.reason, 'incomplete_sources')
  assert.equal(p.suggestion.by_source[1].reason, 'missing_list_sample')
  assert.deepEqual(p.source_issues, [{ source_id, issue: 'HTTP_503' }])
  assert.equal(p.sample_count, 1)
  await assert.rejects(f.invoke('revise', suggested(p)), { code: 'NO_SUGGESTION' })
  assert.deepEqual((await f.invoke('preview', { draft_id })).source_issues, p.source_issues)
  f.pages.set(catalog, bookTable())
  const retry = await f.invoke('preview', {
    draft_id,
    source_id,
    render: { mode: 'browser', ready_selector: 'table' },
  })
  assert.deepEqual(retry.source_issues, [])
  assert.equal(retry.frame_ids[0], p.frame_ids[0])
  assert.equal(retry.sample_count, 2)
  const refined = await f.invoke('preview', { draft_id, field_intents: ['书名', '编号'] })
  const [first, second] = refined.suggestion.candidate_config.sources
  assert.equal(first.render, undefined)
  assert.equal(second.render.ready_selector, 'table')
  assert.deepEqual(f.urls, [site, catalog, catalog])
  await assert.rejects(f.invoke('revise', suggested(retry)), { code: 'REVISION_CONFLICT' })
  assert.ok((await f.invoke('revise', suggested(refined))).publishable)
})

test('failed refresh removes stale evidence and blocks publishing even with the previous config', async (t) => {
  const f = fixture(t)
  f.pages.set(site, bookCards)
  f.pages.set(catalog, bookTable())
  const p = await f.invoke('preview', bookPreview)
  const draft_id = p.draft_id
  const source_id = p.sources[1].source_id
  const v = await f.invoke('revise', suggested(p))
  assert.ok(v.publishable)
  f.pages.set(catalog, () => ({ frames: [], issue: 'render_interrupted', actions: 0 }))
  const failed = await f.invoke('preview', { draft_id, source_id })
  assert.deepEqual(failed.frame_ids, [p.frame_ids[0]])
  assert.equal(failed.suggestion.candidate_config, undefined)
  assert.deepEqual(failed.source_issues, [{ source_id, issue: 'render_interrupted' }])
  await assert.rejects(
    f.invoke('publish', { draft_id, expected_revision: v.revision, base_version_id: null }),
    { code: 'REVISION_CONFLICT' },
  )
  const verdict = await f.invoke('revise', {
    draft_id,
    expected_revision: failed.revision,
    candidate_config: p.suggestion.candidate_config,
  })
  assert.equal(verdict.publishable, false)
  assert.equal(verdict.source_quality[1].sample_rows, 0)
  assert.ok(verdict.missing_fields.includes('Missing source sample ' + source_id))
})

test('a type conflict or unresolved label on one site prevents a combined candidate', async (t) => {
  const f = fixture(t)
  f.pages.set(
    site,
    '<article data-id="A"><time datetime="2026-12-12">Sat</time></article><article data-id="B"><time datetime="2026-12-13">Sun</time></article>',
  )
  f.pages.set(
    catalog,
    '<table><thead><tr><th>编号</th><th>日期</th></tr></thead><tbody><tr><td>A</td><td>Friday</td></tr><tr><td>B</td><td>Saturday</td></tr></tbody></table>',
  )
  const p = await f.invoke('preview', { ...bookPreview, field_intents: ['编号', '日期'] })
  assert.equal(p.suggestion.reason, 'field_type_conflict')
  assert.deepEqual(p.suggestion.field_conflicts, [
    {
      field: 'date',
      types: p.sources.map(({ source_id }, i) => ({ source_id, type: i ? 'string' : 'date' })),
    },
  ])
  await assert.rejects(f.invoke('revise', suggested(p)), { code: 'NO_SUGGESTION' })
  f.pages.set(catalog, bookTable())
  const next = await f.invoke('preview', { draft_id: p.draft_id, source_id: p.sources[1].source_id })
  assert.equal(next.suggestion.reason, 'incomplete_sources')
  assert.deepEqual(next.suggestion.by_source[1].unmatched, ['日期'])
  assert.equal(next.suggestion.candidate_config, undefined)
})

test('cancellation of a multi-source preview does not save a partial draft', async (t) => {
  const f = fixture(t)
  const controller = new AbortController()
  const fetch = async (target) => {
    if (target.url === catalog) controller.abort()
    return { frames: [snap(target, bookCards)], actions: 0 }
  }
  await assert.rejects(call(f.dir, fetch, 'dataset_preview', bookPreview, controller.signal), {
    name: 'AbortError',
  })
  f.pages.set(site, bookCards)
  f.pages.set(catalog, bookTable())
  assert.equal((await f.invoke('preview', bookPreview)).sample_count, 2)
})
