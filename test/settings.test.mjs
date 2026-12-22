import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config } from '../dist/index.js'
import { preferences } from '../dist/settings.js'
import { fetcher } from '../dist/capture.js'
import { id, Problem } from '../dist/rules.js'
import { site, html, fixture, bookPreview, bookCards } from './fixtures.mjs'

test('DSH 0.3 registers the six real tool definitions, rejects nonlocal sessions', async (t) => {
  const { dir } = fixture(t)
  const tools = {}
  apply({
    on() {},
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

test('DSH config validates whole numbers and registered tools follow live preference changes', async (t) => {
  const f = fixture(t)
  for (const input of [
    { maxPages: 501 },
    { batchSize: 1.1 },
    { retries: -1 },
    { readLimit: 0 },
    { browserTimeoutSeconds: 46 },
  ])
    assert.throws(() => Config(input))
  assert.deepEqual(preferences(Config({})), {
    maxPages: 50,
    maxDetailPages: 0,
    batchSize: 8,
    retries: 2,
    readLimit: 15,
    browserTimeoutSeconds: 30,
  })
  await f.start('one')
  await f.start('two')
  const config = Config({ readLimit: 1 })
  const tools = {}
  apply(
    {
      on() {},
      workingDirectory: { ensure: () => f.dir, host: () => undefined },
      tools: {
        register(tool) {
          tools[tool.name] = tool
        },
      },
    },
    config,
  )
  const read = async (args = {}) =>
    (await tools.dataset_read.execute({ view: 'datasets', ...args }, { agent: { session: {} } })).items
  assert.equal((await read()).length, 1)
  assert.equal((await read({ limit: 2 })).length, 2)
  config.readLimit = Config({ readLimit: 2 }).readLimit
  assert.equal((await read()).length, 2)
})

test('new runs honor profile defaults, retries keep their request identity, and resume keeps the original page budget', async (t) => {
  const f = fixture(t)
  const next = '<a rel="next" href="/second">next</a>'
  f.pages.set(site, html(undefined, 'A', next))
  f.pages.set(site + 'second', html(undefined, 'B', '<a rel="next" href="/third">next</a>'))
  const { p, config } = await f.start()
  config.sources[0].list.pagination = { mode: 'next', next_selector: 'a[rel=next]' }
  await f.save(p, config)
  const first = preferences(Config({ maxPages: 2, batchSize: 1, retries: 0 }))
  const later = preferences(Config({ maxPages: 4, batchSize: 4, retries: 3 }))
  const args = { dataset_id: p.dataset_id, request_id: 'initial' }
  const start = await f.invoke('run', args, first)
  assert.equal(start.status, 'paused')
  assert.equal(start.counts.requests, 1)
  assert.deepEqual(await f.invoke('run', args, later), JSON.parse(JSON.stringify(start)))
  await assert.rejects(f.invoke('run', { ...args, max_pages: 4 }, later), { code: 'REQUEST_CONFLICT' })
  const done = await f.invoke(
    'run',
    { mode: 'resume', run_id: start.run_id, request_id: 'resume' },
    later,
  )
  assert.equal(done.max_pages, 2)
  assert.equal(done.retries, 0)
  assert.equal(done.counts.records, 2)
  assert.ok(done.stop_reasons.includes('page_budget'))
  const explicit = await f.invoke(
    'run',
    { ...args, request_id: 'explicit', max_pages: 2, batch_size: 2 },
    first,
  )
  assert.equal(explicit.counts.requests, 2)
  assert.equal(explicit.status, 'partial')
  const one = await f.invoke('run', { ...args, request_id: 'one', max_pages: 1 }, later)
  assert.equal(one.counts.requests, 1)
  assert.equal(one.max_pages, 1)
})

test('zero retries makes transient failures terminal on the first attempt', async (t) => {
  const f = fixture(t)
  const { p, config } = await f.start()
  await f.save(p, config)
  f.pages.set(site, new Problem('HTTP_503', 'unavailable'))
  const result = await f.invoke(
    'run',
    { dataset_id: p.dataset_id, request_id: id() },
    preferences(Config({ retries: 0 })),
  )
  assert.equal(result.counts.requests, 1)
  assert.equal(result.counts.failed, 1)
  assert.equal(result.can_resume, false)
  assert.ok(result.stop_reasons.includes('HTTP_503'))
})

test('browser preview uses seconds from settings, respects explicit milliseconds and freezes them in the suggested rule', async (t) => {
  const f = fixture(t)
  f.pages.set(site, bookCards)
  const settings = preferences(Config({ browserTimeoutSeconds: 12 }))
  const p = await f.invoke(
    'preview',
    { ...bookPreview, entry_urls: [site], render: { mode: 'browser' } },
    settings,
  )
  assert.equal(p.suggestion.candidate_config.sources[0].render.timeout_ms, 12000)
  const offline = await f.invoke('preview', { draft_id: p.draft_id, field_intents: ['编号'] })
  assert.equal(offline.suggestion.candidate_config.sources[0].render.timeout_ms, 12000)
  const explicit = await f.invoke(
    'preview',
    { draft_id: p.draft_id, render: { mode: 'browser', timeout_ms: 2500 } },
    settings,
  )
  assert.equal(explicit.suggestion.candidate_config.sources[0].render.timeout_ms, 2500)
})

test('shared page limit fetches details before more lists, and separate limits survive a pause', async (t) => {
  const f = fixture(t)
  const listing = (key, next = '') =>
    `<main><article data-id="${key}"><a href="/${key}">detail</a></article>${next}</main>`
  f.pages.set(site, listing('A', '<a rel="next" href="/second">Next</a>'))
  f.pages.set(site + 'second', listing('B', '<span class="end"></span>'))
  f.pages.set(site + 'A', html())
  f.pages.set(site + 'B', html())
  const { p, config } = await f.start()
  const detail = await f.invoke('preview', {
    draft_id: p.draft_id,
    link_id: p.samples[0].candidate_links.find((l) => l.url === site + 'A').id,
  })
  const invalid = await f.invoke('revise', {
    draft_id: p.draft_id,
    expected_revision: detail.revision,
    candidate_config: config,
  })
  assert.equal(invalid.publishable, false)
  assert.equal(invalid.sample_checks[1].issue, 'missing_detail_config')
  const src = config.sources[0]
  src.list.pagination = { mode: 'next', next_selector: 'a[rel=next]', end_selector: '.end' }
  src.detail = { container_selector: 'main' }
  src.list.detail_link = { selector: 'a' }
  src.mapping.date.page = 'detail'
  await f.save({ ...detail, revision: invalid.revision }, config)
  const shared = await f.execute(p, { max_pages: 2 })
  assert.deepEqual(f.urls.slice(-2), [site, site + 'A'])
  assert.equal(shared.counts.records, 1)
  assert.equal((await f.read(p)).items[0].fields.date.quality, 'verified')
  const separate = await f.invoke(
    'run',
    { dataset_id: p.dataset_id, request_id: id(), batch_size: 1, max_pages: 2 },
    preferences(Config({ maxDetailPages: 2 })),
  )
  const resumed = await f.execute(p, { mode: 'resume', run_id: separate.run_id })
  assert.equal(resumed.max_detail_pages, 2)
  assert.equal(resumed.status, 'completed')
  assert.equal(resumed.counts.requests, 4)
  const small = await f.execute(p, { max_pages: 2, max_detail_pages: 1 })
  assert.equal(small.counts.skipped, 1)
  assert.ok(small.stop_reasons.includes('detail_page_budget'))
})
