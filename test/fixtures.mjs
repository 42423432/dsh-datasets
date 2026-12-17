import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { call } from '../dist/index.js'
import { id, Problem } from '../dist/rules.js'

export const site = 'https://events.example.org/'
export const html = (date = '2026-12-15', code = 'A', extra = '') =>
  `<main><article data-id="${code}"><time class="post">2026-12-01</time><time class="start">${date}</time></article>${extra}</main>`

export function fixture(t) {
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
  const invoke = (name, args, settings) => call(dir, fetch, 'dataset_' + name, args, undefined, settings)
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

export function snap(t, body, step = 0) {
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

export async function setup(t) {
  const f = fixture(t)
  return { ...f, ...(await f.start()) }
}

export const catalog = 'https://catalog.example.net/'
export const bookPreview = {
  name: 'two catalogs',
  entry_urls: [site, catalog],
  field_intents: ['编号', '书名', '价格'],
}
export const bookCards = Array.from(
  { length: 10 },
  (_, i) => `<article data-id="${i}"><h2>Book ${i}</h2><span class="price">$5</span></article>`,
).join('')

export const suggested = (p) => ({ draft_id: p.draft_id, expected_revision: p.revision, use_suggestion: true })
