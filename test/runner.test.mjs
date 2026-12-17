import { test } from 'node:test'
import assert from 'node:assert/strict'
import { call } from '../dist/index.js'
import { id } from '../dist/rules.js'
import { Store } from '../dist/store.js'
import { site, html, fixture, snap, setup } from './fixtures.mjs'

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
