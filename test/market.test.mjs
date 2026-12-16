import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import semver from 'semver'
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

test('The package and Discover agree on the supported DSH clients', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const range = manifest.engines.dsh
  assert.equal(range, manifest.peerDependencies['@deepseek-ai/dsh-tools'])
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.2']) {
    assert.ok(semver.satisfies(version, range, { includePrerelease: true }), version)
  }
  assert.ok(!semver.satisfies('0.3.0-alpha.1', range, { includePrerelease: true }))
  const { plugins } = JSON.parse(readFileSync(new URL('../index.json', import.meta.url)))
  const { versions } = plugins.find((p) => p.name === manifest.name)
  // A new source version is tested before release:prepare adds it to the index.
  if (versions[0].version === manifest.version) assert.equal(versions[0].engines.dsh, range)
  else assert.ok(semver.gt(manifest.version, versions[0].version))
})

test('npm publishes the DSH bundle and client under the same package name as Discover', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const { plugins } = JSON.parse(readFileSync(new URL('../index.json', import.meta.url)))
  assert.equal(manifest.name, plugins[0].name)
  assert.equal(manifest.repository.url, 'git+' + plugins[0].repository.url + '.git')
  assert.equal(manifest.publishConfig.registry, 'https://registry.npmjs.org/')
  assert.equal(manifest.publishConfig.access, 'public')
  for (const path of [manifest.main, manifest.exports['./client'], manifest.dsh.bundle.patch]) {
    const file = path.replace(/^\.\//, '')
    assert.ok(manifest.files.some(dir => file === dir || file.startsWith(dir + '/')), path)
  }
})
