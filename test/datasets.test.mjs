import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { call, apply } from '../dist/index.js'
import { fetcher } from '../dist/capture.js'
import { id, Problem } from '../dist/rules.js'
import { Store } from '../dist/store.js'

const site = 'https://events.example.org/'
const html = (date = '2026-12-15', code = 'A', extra = '') =>
  `<main><article data-id="${code}"><time class="post">2026-12-01</time><time class="start">${date}</time></article>${extra}</main>`
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dataset-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pages = new Map([[site, html()]])
  const urls = []
  const fetch = async (target, signal, save) => {
    urls.push(target.url)
    const response = pages.get(target.url)
    if (typeof response === 'function') return response(target, signal, save)
    if (response instanceof Error) throw response
    if (!response) throw new Problem('HTTP_404', 'missing')
    return { actions: 0, frames: [snap(target, response)] }
  }
  const invoke = (name, args) => call(dir, fetch, 'dataset_' + name, args)
  async function start(name = 'demo', urls = [site]) {
    const p = await invoke('preview', { name, entry_urls: urls })
    const config = {
      schema_version: 1,
      fields: [
        { id: 'code', label: 'ID', type: 'string' },
        { id: 'date', label: 'Date', type: 'date' },
      ],
      sources: p.sources.map((s) => ({
        ...s,
        key_fields: ['code'],
        list: {
          container_selector: 'main',
          row_selector: 'article',
          empty_selector: 'em.empty',
          pagination: { mode: 'single' },
        },
        mapping: {
          code: { selector: ':self', attr: 'data-id' },
          date: { selector: 'time.start', read: 'text' },
        },
      })),
    }
    return { p, config }
  }
  async function save(p, config, examples = [], confirm_repair = false) {
    const v = await invoke('revise', {
      draft_id: p.draft_id,
      expected_revision: p.revision,
      candidate_config: config,
      examples,
    })
    assert.equal(v.publishable, true, JSON.stringify(v))
    return invoke('publish', {
      draft_id: p.draft_id,
      expected_revision: v.revision,
      base_version_id: p.base_version_id,
      confirm_repair,
    })
  }
  const execute = (p, args = {}) =>
    invoke('run', { dataset_id: p.dataset_id, request_id: id(), ...args })
  const read = (p, view = 'records', args = {}) =>
    invoke('read', { dataset_id: p.dataset_id, view, ...args })
  return { dir, invoke, pages, urls, start, save, execute, read }
}
function snap(t, body, step = 0) {
  return {
    id: id(),
    source_id: t.source_id,
    role: t.role,
    url: t.url,
    html: body,
    at: new Date().toISOString(),
    action: 'fetch',
    step,
  }
}
test('DSH 0.3 registers the six real tool definitions, rejects nonlocal sessions', async (t) => {
  const { dir } = fixture(t)
  const tools = {}
  apply({
    workingDirectory: { ensure: () => dir, host: () => undefined },
    tools: {
      register(tool) {
        tools[tool.name] = tool
      },
    },
  })
  assert.equal(Object.keys(tools).length, 6)
  const local = { agent: { session: {} } }
  assert.equal((await tools.dataset_read.execute({ view: 'datasets' }, local)).total, 0)
  assert.equal(
    (await tools.dataset_read.execute({ view: 'tasks' }, { ...local, host: {} })).code,
    'NO_WORKSPACE',
  )
  await assert.rejects(fetcher({})({ url: 'http://127.0.0.1/', source_id: 's', role: 'list' }), {
    code: 'BLOCKED_URL',
  })
})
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
async function setup(t) {
  const f = fixture(t)
  return { ...f, ...(await f.start()) }
}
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
test('pagination, retries, request idempotence, cancelled and resumed batches', async (t) => {
  const f = fixture(t)
  const next = '<a href="?page=2" rel="next">next</a>'
  const last = '<span class="end">end</span>'
  f.pages.set(site, html(undefined, 'A', next))
  f.pages.set(site + '?page=2', html(undefined, 'B', last))
  const { p, config } = await f.start()
  config.sources[0].list.pagination = {
    mode: 'next',
    next_selector: 'a[rel=next]',
    end_selector: '.end',
  }
  await f.save(p, config)
  const args = { batch_size: 1, request_id: 'run1' }
  const a = await f.execute(p, args)
  assert.equal(a.status, 'paused')
  assert.deepEqual(await f.execute(p, args), JSON.parse(JSON.stringify(a)))
  await assert.rejects(f.execute(p, { ...args, batch_size: 2 }), { code: 'REQUEST_CONFLICT' })
  await assert.rejects(f.execute(p), { code: 'RUN_BUSY' })
  const b = await f.execute(p, { mode: 'resume', run_id: a.run_id })
  assert.equal(b.counts.records, 2)
  assert.equal(b.status, 'completed')
  const first = await f.read(p, 'records', { limit: 1 })
  f.pages.set(site, html(undefined, 'B', next))
  f.pages.set(site + '?page=2', html(undefined, 'A', last))
  assert.equal((await f.execute(p)).counts.changes, 0)
  assert.deepEqual((await f.read(p, 'records', { cursor: first.next_cursor })).items[0].record_key, [
    'B',
  ])
  f.pages.set(site, html(undefined, 'A'))
  assert.equal((await f.execute(p)).status, 'partial')
  assert.equal((await f.read(p, 'changes')).items[0].kind, 'unverified')
  f.pages.set(site, html(undefined, 'A', last))
  await f.execute(p)
  assert.equal((await f.read(p, 'changes')).items[0].kind, 'not_seen')
  f.pages.set(site, html(undefined, 'A', next))
  const partial = await f.execute(p, { max_pages: 1 })
  assert.equal(partial.status, 'partial')
  const c = await f.execute(p, { batch_size: 1 })
  assert.equal((await f.execute(p, { mode: 'cancel', run_id: c.run_id })).status, 'cancelled')
  await assert.rejects(f.execute(p, { mode: 'resume', run_id: c.run_id }), { code: 'RUN_ENDED' })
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
test('same origin concurrency and lease expiry fencing', async (t) => {
  const f = fixture(t)
  const a = await f.start('a'),
    b = await f.start('b')
  await f.save(a.p, a.config)
  await f.save(b.p, b.config)
  let resolve
  const wait = new Promise((done) => {
    resolve = done
  })
  f.pages.set(site, async (target) => {
    await wait
    return { frames: [snap(target, html())], actions: 0 }
  })
  const first = f.execute(a.p)
  const queued = await f.execute(b.p)
  assert.equal(queued.status, 'queued')
  const tasks = await f.invoke('read', { view: 'tasks' })
  assert.equal(tasks.total, 2)
  const db = new Store(f.dir)
  const old = db.all('run', a.p.dataset_id)[0]
  old.lease = 0
  db.saveRun(old)
  db.db.exec('UPDATE claims SET expires=0')
  db.db.close()
  f.pages.set(site, html())
  const recovered = await f.execute(a.p, { mode: 'resume', run_id: old.id })
  assert.equal(recovered.status, 'completed')
  resolve()
  await assert.rejects(first, { code: 'LEASE_LOST' })
  assert.equal((await f.execute(b.p, { mode: 'resume', run_id: queued.run_id })).status, 'completed')
})

test('pause one task at a page boundary while another source continues', async (t) => {
  const f = fixture(t)
  const other = 'https://other.example.org/'
  f.pages.set(other, html())
  f.pages.set(site, html(undefined, 'A', '<a href="/later">next</a>'))
  const a = await f.start('first'),
    b = await f.start('second', [other])
  a.config.sources[0].list.pagination = { mode: 'next', next_selector: 'a', end_selector: 'footer' }
  await f.save(a.p, a.config)
  await f.save(b.p, b.config)
  let unblock
  const wait = new Promise((ok) => {
    unblock = ok
  })
  f.pages.set(site, async (target) => {
    await wait
    return { frames: [snap(target, html(undefined, 'A', '<a href="/later">next</a>'))], actions: 0 }
  })
  f.pages.set(site + 'later', html(undefined, 'B', '<footer>end</footer>'))
  const pending = f.execute(a.p)
  const task = (await f.invoke('read', { view: 'tasks', status: 'running' })).items[0]
  assert.equal((await f.execute(a.p, { mode: 'pause', run_id: task.run_id })).pause_requested, true)
  assert.equal((await f.execute(b.p)).status, 'completed')
  unblock()
  assert.equal((await pending).status, 'paused')
  const resumed = await f.execute(a.p, { mode: 'resume', run_id: task.run_id })
  assert.equal(resumed.counts.records, 2)
  assert.equal(resumed.status, 'completed')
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

test('reload interrupted render from checkpoint and detect changed input', async (t) => {
  const { p, config, ...f } = await setup(t)
  await f.save(p, config)
  for (const changed of [false, true]) {
    const abort = new AbortController()
    const fetch = async (target, signal, save) => {
      save(snap(target, html()), 1)
      abort.abort()
      signal.throwIfAborted()
    }
    const r = await call(
      f.dir,
      fetch,
      'dataset_run',
      { dataset_id: p.dataset_id, request_id: id() },
      abort.signal,
    )
    assert.equal(r.status, 'paused')
    f.pages.set(site, changed ? html('2026-12-21') : html())
    const res = await f.execute(p, { mode: 'resume', run_id: r.run_id })
    assert.equal(res.status, changed ? 'failed' : 'completed')
    if (changed) assert.ok(res.stop_reasons.includes('checkpoint_changed'))
  }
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
test('field intents discover cards, prefer full titles, follow next and reuse frozen samples', async (t) => {
  const f = fixture(t)
  const card = (n) =>
    `<article class="book"><h2><a href="/book/` +
    n +
    `" title="Book ` +
    n +
    `">Short…</a></h2><span class="price">£10</span></article>`
  f.pages.set(site, '<main>' + card(1) + card(2) + '</main><a rel="next" href="/p2">More</a>')
  f.pages.set(site + 'p2', card(3) + card(4))
  const p = await f.invoke('preview', {
    name: 'books',
    entry_urls: [site],
    field_intents: ['书名', '价格', '详情链接'],
  })
  const s = p.suggestion
  assert.equal(s.key_basis, 'url')
  assert.equal(s.candidate_config.sources[0].list.pagination.mode, 'next')
  const args = { draft_id: p.draft_id, expected_revision: p.revision, use_suggestion: true }
  const v = await f.invoke('revise', args)
  assert.equal(v.publishable, true)
  assert.equal(v.rows[0].fields.title.value, 'Book 1')
  assert.equal(v.quality.unique_keys, 2)
  assert.deepEqual(v.quality.fields.price, { verified: 2 })
  assert.equal(f.urls.length, 1)
  await assert.rejects(f.invoke('revise', args), { code: 'REVISION_CONFLICT' })
  await f.invoke('publish', {
    draft_id: p.draft_id,
    expected_revision: v.revision,
    base_version_id: null,
  })
  const result = await f.execute(p)
  assert.equal(result.counts.records, 4)
  assert.equal(result.status, 'partial')
  assert.ok(result.stop_reasons.includes('unknown_end'))
})
test('table headings, normalized dates and missing fields outside the first eight rows', async (t) => {
  const f = fixture(t)
  const rows = Array.from(
    { length: 12 },
    (_, i) =>
      '<tr><td>' +
      i +
      '</td><td>' +
      (i < 11 ? '<time datetime="2026-12-01T00:00:00Z">Dec 1</time>' : '') +
      '</td></tr>',
  ).join('')
  f.pages.set(
    site,
    '<table><thead><tr><th>编号</th><th>首发时间</th></tr></thead><tbody>' + rows + '</tbody></table>',
  )
  const p = await f.invoke('preview', {
    name: 'table',
    entry_urls: [site],
    field_intents: ['编号', '首发时间'],
  })
  assert.equal(p.suggestion.key_basis, 'id')
  const v = await f.invoke('revise', {
    draft_id: p.draft_id,
    expected_revision: p.revision,
    use_suggestion: true,
  })
  assert.equal(v.rows.length, 8)
  assert.equal(v.publishable, false)
  assert.equal(v.quality.sample_rows, 12)
  assert.deepEqual(v.quality.fields.field_2, { verified: 11, missing: 1 })
  assert.equal(v.rows[0].fields.field_2.value, '2026-12-01')
})
test('unknown fields, repeated values and ambiguous times do not produce a rule', async (t) => {
  const f = fixture(t)
  for (const [label, reason] of [
    ['价格', 'no_unique_key'],
    ['作者', 'unresolved_fields'],
    ['日期', 'unresolved_fields'],
  ]) {
    f.pages.set(
      site,
      '<article><span class="price">100</span><time class="a" datetime="2026-12-01">A</time><time class="b" datetime="2026-12-02">B</time></article>'.repeat(
        2,
      ),
    )
    const p = await f.invoke('preview', { name: label, entry_urls: [site], field_intents: [label] })
    assert.equal(p.suggestion.reason, reason)
    assert.equal(p.suggestion.candidate_config, undefined)
    await assert.rejects(
      f.invoke('revise', { draft_id: p.draft_id, expected_revision: p.revision, use_suggestion: true }),
      { code: 'NO_SUGGESTION' },
    )
  }
})
test('repair from a correction preserves the old layout and requires confirmation', async (t) => {
  const { p, config, ...f } = await setup(t)
  await f.save(p, config, [{ snapshot_id: p.frame_ids[0], field: 'date', expected: '2026-12-15' }])
  await f.execute(p)
  f.pages.set(site, html().replace('class="start"', 'class="schedule"'))
  const run = await f.execute(p)
  const d = await f.invoke('preview', { dataset_id: p.dataset_id, repair_id: run.repair_suggested[0] })
  const calls = f.urls.length
  const v = await f.invoke('revise', {
    draft_id: d.draft_id,
    expected_revision: d.revision,
    use_suggestion: true,
    examples: [{ snapshot_id: d.frame_ids[0], field: 'date', expected: '2026-12-15' }],
  })
  assert.equal(v.publishable, true)
  assert.equal(v.validation_summary.passed, 2)
  assert.equal(v.before[0].fields.date.quality, 'missing')
  assert.equal(v.rows[0].fields.date.value, '2026-12-15')
  assert.equal(f.urls.length, calls)
  const args = {
    draft_id: d.draft_id,
    expected_revision: v.revision,
    base_version_id: d.base_version_id,
  }
  await assert.rejects(f.invoke('publish', args), /confirm/)
  await f.invoke('publish', { ...args, confirm_repair: true })
  assert.equal((await f.execute(p)).counts.changes, 0)
})
test('duplicate evidence blocks a speculative repair', async (t) => {
  const { p, config, ...f } = await setup(t)
  await f.save(p, config)
  f.pages.set(site, html('2026-12-01').replace('class="start"', 'class="schedule"'))
  const run = await f.execute(p)
  const d = await f.invoke('preview', { dataset_id: p.dataset_id, repair_id: run.repair_suggested[0] })
  await assert.rejects(
    f.invoke('revise', {
      draft_id: d.draft_id,
      expected_revision: d.revision,
      use_suggestion: true,
      examples: [{ snapshot_id: d.frame_ids[0], field: 'date', expected: '2026-12-01' }],
    }),
    { code: 'REPAIR_UNCERTAIN' },
  )
})
test('a browser preview keeps its render settings when refining labels offline', async (t) => {
  const f = fixture(t)
  f.pages.set(site, '<main></main>')
  const p = await f.invoke('preview', {
    name: 'quotes',
    entry_urls: [site],
    field_intents: ['名言', '作者'],
  })
  assert.equal(p.suggestion.reason, 'no_repeated_rows')
  f.pages.set(
    site,
    ['first', 'second']
      .map(
        (s) =>
          '<div class="quote"><span class="text">' + s + '</span><small class="author">A</small></div>',
      )
      .join(''),
  )
  const next = await f.invoke('preview', {
    draft_id: p.draft_id,
    render: { mode: 'browser', ready_selector: '.quote' },
  })
  const updated = await f.invoke('preview', { draft_id: p.draft_id, field_intents: ['名言'] })
  assert.equal(f.urls.length, 2)
  assert.equal(updated.suggestion.candidate_config.sources[0].render.ready_selector, '.quote')
  assert.equal(updated.suggestion.candidate_config.fields.length, 1)
  assert.equal(updated.suggestion.key_basis, 'unique_sample')
  await assert.rejects(
    f.invoke('revise', { draft_id: p.draft_id, expected_revision: next.revision, use_suggestion: true }),
    { code: 'REVISION_CONFLICT' },
  )
  const v = await f.invoke('revise', {
    draft_id: p.draft_id,
    expected_revision: updated.revision,
    use_suggestion: true,
  })
  assert.equal(v.publishable, true)
  assert.deepEqual(v.quality.fields.quote, { verified: 2 })
})
test('foreign next links cannot pass validation in a generated rule', async (t) => {
  const f = fixture(t)
  f.pages.set(
    site,
    '<article data-id="A"></article><article data-id="B"></article><a href="https://other.example.com" rel="next">Next</a>',
  )
  const p = await f.invoke('preview', { name: 'blocked', entry_urls: [site], field_intents: ['编号'] })
  const v = await f.invoke('revise', {
    draft_id: p.draft_id,
    expected_revision: p.revision,
    use_suggestion: true,
  })
  assert.equal(v.publishable, false)
  assert.match(v.missing_fields.join(','), /blocked_next/)
  assert.equal(f.urls.length, 1)
})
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

const catalog = 'https://catalog.example.net/'
const bookPreview = {
  name: 'two catalogs',
  entry_urls: [site, catalog],
  field_intents: ['编号', '书名', '价格'],
}
const bookCards = Array.from(
  { length: 10 },
  (_, i) => `<article data-id="${i}"><h2>Book ${i}</h2><span class="price">$5</span></article>`,
).join('')
const bookTable = (price = '$6') =>
  '<table><thead><tr><th>编号</th><th>书名</th><th>价格</th></tr></thead><tbody>' +
  `<tr><td>0</td><td>Other book</td><td>${price}</td></tr>` +
  '<tr><td>1</td><td>Another book</td><td>$7</td></tr></tbody></table>'
const suggested = (p) => ({ draft_id: p.draft_id, expected_revision: p.revision, use_suggestion: true })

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
