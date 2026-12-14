import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { call } from '../dist/index.js'

async function setup(t, field = 'price') {
  const dir = mkdtempSync(join(tmpdir(), 'acceptance-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  let items = [
    ['A', -10],
    ['B', -2],
    ['C', 12],
  ]
  const set = (next) => {
    items = next
  }
  const fetch = async (target) => ({
    actions: 0,
    frames: [
      {
        ...target,
        id: randomUUID(),
        html:
          '<main>' +
          items.map(([key, n]) => `<article data-id="${key}"><b>${n}</b></article>`).join('') +
          '</main>',
        at: new Date().toISOString(),
        action: 'fetch',
        step: 0,
      },
    ],
  })
  const invoke = (tool, input) => call(dir, fetch, 'dataset_' + tool, input)
  const p = await invoke('preview', { name: 'products', entry_urls: ['https://example.org/'] })
  const config = {
    schema_version: 1,
    fields: [
      { id: 'code', label: 'ID', type: 'string' },
      { id: field, label: 'Number', type: 'number' },
    ],
    sources: [
      {
        ...p.sources[0],
        key_fields: ['code'],
        list: { container_selector: 'main', row_selector: 'article', pagination: { mode: 'single' } },
        mapping: {
          code: { selector: ':self', attr: 'data-id' },
          [field]: { selector: 'b', read: 'text' },
        },
      },
    ],
  }
  const revise = (revision, examples = []) =>
    invoke('revise', {
      draft_id: p.draft_id,
      expected_revision: revision,
      candidate_config: config,
      examples,
    })
  const start = async () => {
    const v = await revise(p.revision)
    assert.equal(v.publishable, true)
    await invoke('publish', {
      draft_id: p.draft_id,
      expected_revision: v.revision,
      base_version_id: null,
    })
  }
  const run = () => invoke('run', { dataset_id: p.dataset_id, request_id: randomUUID() })
  const read = (args = {}) => invoke('read', { dataset_id: p.dataset_id, view: 'records', ...args })
  const csv = async () =>
    readFileSync(
      join(dir, (await invoke('export', { dataset_id: p.dataset_id, format: 'csv' })).path),
      'utf8',
    )
  return { set, p, revise, start, run, read, csv }
}
test('numeric ascending order handles negative values', async (t) => {
  const f = await setup(t)
  await f.start()
  await f.run()
  const r = await f.read({ sort: 'price' })
  assert.deepEqual(
    r.items.map((i) => i.fields.price.value),
    [-10, -2, 12],
  )
})
test('revising a typo in an unpublished example unblocks validation', async (t) => {
  const f = await setup(t)
  const ex = { snapshot_id: f.p.frame_ids[0], field: 'price', locator: '0', expected: 100 }
  const failed = await f.revise(f.p.revision, [ex])
  assert.equal(failed.publishable, false)
  const corrected = await f.revise(failed.revision, [{ ...ex, expected: -10 }])
  assert.deepEqual(corrected.failed_cases, [])
  assert.equal(corrected.publishable, true)
})
test('CSV column names are unique when the source contains a status field', async (t) => {
  const f = await setup(t, 'status')
  await f.start()
  await f.run()
  const cols = (await f.csv()).trim().split('\r\n')[0].split(',')
  assert.equal(new Set(cols).size, cols.length)
})
test('a record cursor remains on the original run after refresh', async (t) => {
  const f = await setup(t)
  await f.start()
  const first = await f.run()
  const page1 = await f.read({ limit: 1 })
  f.set([
    ['A', 1],
    ['B', 2],
    ['C', 3],
  ])
  await f.run()
  const page2 = await f.read({ cursor: page1.next_cursor, limit: 1 })
  assert.equal(page2.as_of_run_id, first.run_id)
  assert.equal(page2.items[0].fields.price.value, -2)
})
test('moving rows, removing, reappearing, adding and changing values are distinguished', async (t) => {
  const f = await setup(t)
  await f.start()
  await f.run()
  f.set([
    ['C', 12],
    ['A', -10],
    ['B', -2],
  ])
  assert.equal((await f.run()).counts.changes, 0)
  f.set([
    ['C', 13],
    ['A', -10],
    ['D', 4],
  ])
  await f.run()
  assert.deepEqual((await f.read({ view: 'changes' })).items.map((i) => i.kind).sort(), [
    'first_seen',
    'not_seen',
    'source_changed',
  ])
  f.set([
    ['C', 13],
    ['A', -10],
    ['D', 4],
    ['B', -2],
  ])
  await f.run()
  assert.deepEqual(
    (await f.read({ view: 'changes' })).items.map((i) => i.kind),
    ['reappeared'],
  )
})

test('decimal ordering is numeric in both directions', async (t) => {
  const f = await setup(t)
  await f.start()
  f.set([
    ['A', 1.12],
    ['B', 1.2],
    ['C', -0.5],
  ])
  await f.run()
  for (const descending of [true, false]) {
    const r = await f.read({ sort: 'price', descending })
    const values = r.items.map((i) => i.fields.price.value)
    assert.deepEqual(values, descending ? [1.2, 1.12, -0.5] : [-0.5, 1.12, 1.2])
  }
})
test('field names cannot shadow generated CSV evidence columns', async (t) => {
  const f = await setup(t, 'code_url')
  await f.start()
  await f.run()
  const cols = (await f.csv()).trim().split('\r\n')[0].split(',')
  assert.ok(cols.includes('"field.code_url"'))
  assert.ok(cols.includes('"code_url"'))
  assert.equal(new Set(cols).size, cols.length)
})
test('correcting one field retains the independent count and other row constraints', async (t) => {
  const f = await setup(t)
  const ex = { snapshot_id: f.p.frame_ids[0], field: 'price', locator: '0', expected: 100, count: 4 }
  const other = { snapshot_id: ex.snapshot_id, field: 'price', locator: '1', expected: -2 }
  const failed = await f.revise(f.p.revision, [ex, other])
  const partial = await f.revise(failed.revision, [
    { snapshot_id: ex.snapshot_id, field: 'price', expected: -10 },
  ])
  assert.equal(partial.publishable, false)
  assert.equal(partial.failed_cases[0].count, 4)
  assert.equal(partial.validation_summary.total, 2)
  const ok = await f.revise(partial.revision, [{ ...ex, expected: -10, count: 3 }])
  assert.equal(ok.publishable, true)
  assert.equal(ok.validation_summary.passed, 2)
})
