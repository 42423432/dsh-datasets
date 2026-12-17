// Prepare a DSH Git release locally. Only the final, explicit Git push publishes it.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { marketInstallTarget, parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const encode = (value) => JSON.stringify(value, null, 2) + '\n'
const index = json('index.json')
const plugin = index.plugins.find((p) => p.name === 'dsh-datasets')
const url = plugin.repository.url
const source = git(
  'rev-parse',
  '--verify',
  '--end-of-options',
  (process.argv[2] ?? 'HEAD') + '^{commit}',
)
const manifest = JSON.parse(git('show', source + ':package.json'))
const { name, version } = manifest
const parent = plugin.versions[0]?.source.commit
const branch = 'refs/heads/dsh-releases'
const current = git('for-each-ref', '--format=%(objectname)', branch)
if (name !== plugin.name || plugin.versions.some((v) => v.version === version))
  throw new Error('Expected a new dsh-datasets version. Published versions cannot be replaced.')
if (current && current !== parent)
  throw new Error('Local dsh-releases and index.json disagree. Check both before releasing.')
if (parent) git('cat-file', '-e', parent + '^{commit}')

const toolsRange = manifest.peerDependencies['@deepseek-ai/dsh-tools']
const dshRange = manifest.engines?.dsh ?? toolsRange
if (!dshRange || dshRange !== toolsRange)
  throw new Error('Keep engines.dsh and the dsh-tools peer range in sync before releasing.')

const entry = {
  version,
  publishTimestamp: Number(git('show', '-s', '--format=%ct', source)),
  source: { type: 'git', url, commit: source },
  engines: { dsh: dshRange },
}
plugin.versions.unshift(entry)
const validate = () =>
  parseMarketIndex(index, 'git+' + url + '.git').plugins.find((p) => p.name === name)
if (validate().versions[0].version !== version)
  throw new Error('The release must be newer than every listed version.')

const temp = mkdtempSync(join(tmpdir(), 'dsh-release-'))
try {
  // Build only from the committed source tree.
  const cwd = join(temp, 'source')
  mkdirSync(cwd)
  const archive = execFileSync('git', ['archive', '--format=tar', source], {
    maxBuffer: 32 * 1024 * 1024,
  })
  execFileSync('tar', ['-xf', '-', '-C', cwd], { input: archive })
  const npm = (...args) =>
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: 'inherit' })
  npm('ci', '--ignore-scripts', '--no-audit', '--no-fund')
  // GitHub installs use the committed files directly, without running a build.
  const committed = join(temp, 'committed-dist')
  renameSync(join(cwd, 'dist'), committed)
  npm('test')
  execFileSync('git', ['diff', '--no-index', '--exit-code', '--stat', committed, join(cwd, 'dist')], {
    stdio: 'inherit',
  })
  npm('pack', '--ignore-scripts', '--pack-destination', temp)
  execFileSync('tar', ['-xzf', join(temp, name + '-' + version + '.tgz'), '-C', temp])
  const pkg = join(temp, 'package')
  const meta = json(join(pkg, 'package.json'))
  // The Git tree is already compiled. pnpm must not run prepack or install build tooling.
  delete meta.devDependencies
  delete meta.scripts
  writeFileSync(join(pkg, 'package.json'), encode(meta))
  for (const path of [
    meta.main,
    meta.dsh.bundle.patch,
    ...(meta.dsh.client ? [meta.exports['./client']] : []),
  ]) {
    const file = resolve(pkg, path)
    if (!statSync(file).isFile()) throw new Error('Missing release file: ' + path)
  }

  const gitDir = git('rev-parse', '--absolute-git-dir')
  const stage = (...args) =>
    execFileSync('git', ['--git-dir', gitDir, '--work-tree', pkg, ...args], {
      cwd: pkg,
      encoding: 'utf8',
      env: { ...process.env, GIT_INDEX_FILE: join(temp, 'index') },
    }).trim()
  stage('add', '-f', '--', '.')
  const tree = stage('write-tree')
  const commit = git(
    'commit-tree',
    tree,
    ...(parent ? ['-p', parent] : []),
    '-m',
    name + ' ' + version + ' from ' + source,
  )
  entry.source.commit = commit
  const listing = validate()
  git('update-ref', branch, commit, current || '0'.repeat(40))
  writeFileSync('index.json', encode(index))
  console.log('DSH install target:', marketInstallTarget(name, listing.versions[0]).spec)
  console.log('Review index.json and commit it. Push main and dsh-releases together.')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
