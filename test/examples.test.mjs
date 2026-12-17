import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { configSpec, validate } from '../dist/rules.js'

for (const file of ['node.json', 'quotes.json']) {
  test(`Example ${file} matches its preview and passes rule validation`, () => {
    const { preview, candidate_config } = JSON.parse(
      readFileSync(new URL('../examples/' + file, import.meta.url), 'utf8'),
    )
    const [source] = candidate_config.sources
    assert.deepEqual(preview.entry_urls, [source.entry_url])
    assert.equal(source.source_id, '<source_id>')
    assert.deepEqual(source.render, preview.render)
    source.source_id = 'example'
    validate(configSpec.parse(candidate_config))
  })
}
