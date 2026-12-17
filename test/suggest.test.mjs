import { test } from 'node:test'
import assert from 'node:assert/strict'
import { site, html, fixture, setup, bookPreview, bookCards, suggested } from './fixtures.mjs'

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

test('automatic pagination verifies the final counter or disabled next and does not guess from a missing link', async (t) => {
  const f = fixture(t)
  f.pages.set(
    site,
    bookCards +
      '<ul class="pager"><li class="current">Page 1 of 2</li><li class="next"><a href="/p2">more</a></li></ul>',
  )
  const p = await f.invoke('preview', { ...bookPreview, entry_urls: [site] })
  const config = p.suggestion.candidate_config
  const pagination = config.sources[0].list.pagination
  assert.ok(pagination.end_selector)
  assert.equal(pagination.end_counter_selector, '.pager .current')
  await f.save(p, config)
  const cards = bookCards.replaceAll('data-id="', 'data-id="p2')
  for (const [footer, status] of [
    ['<li class="current">Page 2 of 2</li>', 'completed'],
    ['<li class="next disabled"><a href="#">Next</a></li>', 'completed'],
    ['<li class="current">Page 2 of 3</li>', 'partial'],
    ['<li class="current">Page 2 of 2</li><li class="next"><a href="/p3">Next</a></li>', 'partial'],
    ['', 'partial'],
  ]) {
    f.pages.set(site + 'p2', cards + '<ul class="pager">' + footer + '</ul>')
    const run = await f.execute(p)
    assert.equal(run.status, status, footer)
    assert.equal(run.stop_reasons.includes('unknown_end'), status === 'partial')
  }
})

test('Chinese lists distinguish category and title links, date metadata, separators and unrelated navigation', async (t) => {
  const f = fixture(t)
  const entry = (k) =>
    `<li><div class="dd_lm"><a href="/category">栏目</a></div><div class="dd_bt"><a href="/t${k}">新闻${k}</a></div><div class="dd_time">12-16 11:20</div></li>`
  const news =
    '<div class="content_list"><ul>' +
    entry(1) +
    '<li class="nocontent"></li>' +
    entry(2) +
    '</ul></div>'
  const policy =
    '<ul id="policies">' +
    [1, 2]
      .map((i) => `<li><h4><a href="/t${i}">新闻${i}</a><span class="date">2026-12-15</span></h4></li>`)
      .join('') +
    '</ul>'
  for (const [i, list] of [news, policy].entries()) {
    f.pages.set(site, '<ul><li>首页</li><li>登录</li></ul>' + list)
    const p = await f.invoke('preview', {
      name: 'news' + i,
      entry_urls: [site],
      field_intents: ['标题', '链接', '日期'],
    })
    const v = await f.invoke('revise', suggested(p))
    assert.ok(v.publishable)
    assert.equal(v.rows.length, 2)
    assert.equal(v.rows[0].fields.title.value, '新闻1')
    assert.equal(v.rows[1].fields.url.value, site + 't2')
    assert.equal(v.rows[0].fields.date.value, i ? '2026-12-15' : '12-16 11:20')
  }
})
