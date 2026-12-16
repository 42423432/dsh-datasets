import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseMarketIndex, marketInstallTarget } from '@deepseek-ai/dsh-plugin-market-index'

test('DSH Discover resolves unique Git versions in descending order from one install location', () => {
  const url = 'https://github.com/42423432/dsh-datasets'
  const raw = JSON.parse(readFileSync(new URL('../index.json', import.meta.url)))
  const index = parseMarketIndex(raw, 'git+' + url + '.git')
  const plugin = index.plugins.find((entry) => entry.name === 'dsh-datasets')
  assert.ok(plugin)
  assert.deepEqual(
    raw.plugins.find((p) => p.name === plugin.name).versions.map((v) => v.version),
    plugin.versions.map((v) => v.version),
  )
  const commits = new Set()
  for (const item of plugin.versions) {
    const { spec } = marketInstallTarget(plugin.name, item)
    assert.equal(spec, 'git+' + url + '.git#' + item.source.commit)
    assert.match(item.source.commit, /^[0-9a-f]{40}$/)
    assert.ok(item.engines.dsh)
    commits.add(item.source.commit)
  }
  assert.equal(commits.size, plugin.versions.length)
})
