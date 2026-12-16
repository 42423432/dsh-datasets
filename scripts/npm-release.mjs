// Pack the exact compiled Git release indexed by DSH. Publishing requires --publish.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'
import semver from 'semver'

const args = process.argv.slice(2)
const publish = args.length === 1 && args[0] === '--publish'
if (!publish && args.length) throw new Error('Usage: npm run release:npm [-- --publish]')
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const registry = 'https://registry.npmjs.org/'
const repo = 'https://github.com/42423432/dsh-datasets'
const { name, version } = json('package.json')
assert.equal(name, 'dsh-datasets')
assert.equal(semver.valid(version), version)
const entry = json('index.json').plugins.find((p) => p.name === name).versions[0]
assert.equal(entry.version, version, 'Run release:prepare before preparing the npm package')
assert.equal(entry.source.type, 'git')
assert.equal(entry.source.url, repo)
const commit = entry.source.commit
assert.match(commit, /^[a-f0-9]{40}$/)
const tag = semver.prerelease(version) ? 'next' : 'latest'
const dir = mkdtempSync(join(tmpdir(), 'dsh-npm-release-'))
try {
  const archive = execFileSync('git', ['archive', '--format=tar', commit], {
    maxBuffer: 32 * 1024 * 1024,
  })
  execFileSync('tar', ['-xf', '-', '-C', dir], { input: archive })
  const pkg = json(join(dir, 'package.json'))
  assert.equal(pkg.name, name)
  assert.equal(pkg.version, version)
  assert.equal(pkg.engines.dsh, entry.engines.dsh)
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], entry.engines.dsh)
  assert.equal(pkg.repository.url, 'git+' + repo + '.git')
  assert.equal(pkg.publishConfig.registry, registry)
  assert.equal(pkg.publishConfig.access, 'public')
  assert.equal(pkg.scripts, undefined)
  assert.equal(pkg.devDependencies, undefined)
  const npm = (...params) =>
    execFileSync(process.execPath, [process.env.npm_execpath, ...params], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['inherit', 'pipe', 'inherit'],
    })
  const [pack] = JSON.parse(
    npm('pack', '--ignore-scripts', '--json', '--pack-destination', process.cwd()),
  )
  const paths = new Set(pack.files.map((file) => file.path))
  for (const path of [pkg.main, pkg.dsh.bundle.patch, pkg.exports['./client'], 'README.md']) {
    assert.ok(paths.has(path.replace(/^\.\//, '')), 'Missing entry: ' + path)
  }
  const file = join(process.cwd(), pack.filename)
  console.log(pack.filename, tag, pack.integrity)
  if (publish) {
    const remote = execFileSync('git', ['ls-remote', repo + '.git', 'refs/heads/dsh-releases'], {
      encoding: 'utf8',
    })
    assert.equal(remote.split('\t')[0], commit, 'Push both Git branches before publishing to npm')
  }
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      'publish',
      file,
      '--ignore-scripts',
      '--access=public',
      '--registry=' + registry,
      '--tag=' + tag,
      ...(publish ? [] : ['--dry-run']),
    ],
    { cwd: dir, stdio: 'inherit' },
  )
  if (!publish) console.log('Dry run only. Nothing was published.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
