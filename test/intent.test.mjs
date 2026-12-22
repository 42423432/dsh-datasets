import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ToolRegistryUnavailableError } from '@deepseek-ai/dsh-tools'
import { apply, Config } from '../dist/index.js'
import { datasetIntent } from '../dist/intent.js'
import { fixture } from './fixtures.mjs'

test('ordinary requests select a dataset workflow without naming a plugin or tool', () => {
  const cases = {
    preview: [
      '帮我把 https://books.toscrape.com/ 上的书名、价格和详情链接整理成表',
      '把这个网站各页的岗位、公司和薪资汇总一下',
      '抓取公告列表，先给我三条样本',
      '这个网页所有详情链接都给我',
      '帮我爬 https://example.org/ 里的价格',
      '把 https://example.org/ 前三页的书名和价格拿下来',
      'Collect titles and prices across all pages of this website',
      'Turn https://example.org/list into a spreadsheet',
      '把网页上的商品批量导出成 CSV',
    ],
    track: ['每周跟踪这个网页的价格变化', 'Monitor stock on https://example.org'],
    refresh: ['更新“图书目录”的前两页，列出价格变化的书', 'refresh the inventory dataset'],
    changes: [
      '看看上次采集结果有哪些新增',
      '上次抓的那些书哪些降价了？',
      'What changed in the books dataset?',
    ],
    read: ['列出已有数据集', '查看上次采集的原文证据'],
    export: ['把上次采集结果导出为 CSV', 'Export the catalog dataset to SQLite'],
    tasks: ['暂停这个采集任务', 'Resume the previous crawl'],
  }
  for (const [intent, inputs] of Object.entries(cases))
    for (const input of inputs) assert.equal(datasetIntent(input), intent, input)
})

test('search, single-page questions, code, local files and explicit opt-outs stay quiet', () => {
  for (const text of [
    '帮我搜一下今天的新闻',
    '总结 https://example.org/scrape/products?all=true',
    '这个网页的标题和作者是什么？',
    '查一下这个商品今天的价格',
    '这个网页上的商品名称和价格是什么？',
    '这个网站每天几点更新公告？',
    '抓取这个网页' + ' '.repeat(8200) + '不要执行',
    '查找公开的机器学习数据集',
    'Find public datasets about cars',
    '有哪些公开数据集可用',
    '把本地的商品价格表导出 CSV',
    '帮我写一个抓取网页的 Python 脚本',
    '先不要采集这个网页，只说思路',
    '不需要调用插件，给我网页抓取方案',
    'How to scrape this catalog?',
    'Do not scrape this website',
    'Summarize this page',
    '导出 CSV',
    '> 抓取页面上所有的商品',
    '```text\n提取这个网页所有的商品价格\n```',
  ])
    assert.equal(datasetIntent(text), undefined, text)
})

const user = (text) =>
  createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  })

function harness(t) {
  const { dir } = fixture(t)
  const config = Config({})
  const tools = new Map()
  let handler
  const agent = { session: {} }
  apply(
    {
      on(event, fn) {
        assert.equal(event, 'agent/pre-step')
        handler = fn
      },
      workingDirectory: { ensure: () => dir, host: (session) => session.remote },
      tools: {
        register: (tool) => tools.set(tool.name, tool),
        get(name, caller) {
          if (caller.unavailable) throw new ToolRegistryUnavailableError()
          if (caller.hidden) return
          if (caller.shadow) return { name }
          return caller.wrap ? { origin: tools.get(name) } : tools.get(name)
        },
      },
    },
    config,
  )
  const send = (decision, caller = agent, signal = new AbortController().signal) =>
    handler({ agent: caller, signal }, async () => decision)
  return { dir, config, agent, tools, send }
}

test('the pre-step hook adds a single static hint, without starting collection or copying untrusted text', async (t) => {
  const { send, dir, agent } = harness(t)
  const decision = {
    kind: 'enter',
    messages: [user('把 https://example.org/?private=secret 的标题和价格整理成表')],
    startsRequestSeries: true,
  }
  const result = await send(decision)
  assert.equal(result.startsRequestSeries, true)
  assert.equal(decision.messages.length, 1)
  assert.equal(result.messages.length, 2)
  const hint = result.messages[1]
  assert.equal(hint.source.kind, 'dsh-datasets')
  assert.match(hint.content[0].text, /dataset_preview/)
  assert.doesNotMatch(JSON.stringify(hint), /secret|example.org/)
  assert.equal(await send(result), result)
  assert.equal((await send(decision, { ...agent, wrap: true })).messages.length, 2)
  assert.deepEqual(readdirSync(dir), [])
})

test('respect hidden tools, non-user inputs, cancellations, remote workspaces and live opt-out', async (t) => {
  const { send, config, agent } = harness(t)
  const input = user('把这个网页的商品整理成表')
  const decision = { kind: 'enter', messages: [input] }
  for (const a of [
    { hidden: true },
    { shadow: true },
    { unavailable: true },
    { session: { remote: true } },
  ])
    assert.equal(await send(decision, { ...agent, ...a }), decision)
  for (const d of [
    { kind: 'reject' },
    { kind: 'enter', messages: [] },
    { kind: 'enter', messages: [{ ...input, source: { kind: 'tool' } }] },
    { kind: 'enter', messages: [input, user('算了，先不做')] },
  ])
    assert.equal(await send(d), d)
  assert.equal(await send(decision, agent, AbortSignal.abort()), decision)
  config.autoDetect = Config({ autoDetect: false }).autoDetect
  assert.equal(await send(decision), decision)
  config.autoDetect = Config({}).autoDetect
  assert.equal((await send(decision)).messages.length, 2)
})

test('short follow-ups require recent successful use in the same agent and expire on the next request', async (t) => {
  const { send, tools, agent } = harness(t)
  const follow = { kind: 'enter', messages: [user('导出 CSV')] }
  const read = (view) => tools.get('dataset_read').execute({ view }, { agent })
  assert.equal((await read('records')).code, 'NOT_FOUND')
  assert.equal(await send(follow), follow)
  assert.equal((await read('datasets')).total, 0)
  assert.equal(await send(follow, { session: {} }), follow)
  await send({ kind: 'enter', messages: [] })
  assert.match((await send(follow)).messages.at(-1).content[0].text, /dataset_read.*export/)
  assert.equal(await send(follow), follow)
  await read('datasets')
  const unrelated = { kind: 'enter', messages: [user('更新 README 文件')] }
  assert.equal(await send(unrelated), unrelated)
  assert.equal(await send(follow), follow)
})
