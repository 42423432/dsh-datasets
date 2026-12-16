import { load } from 'cheerio'
import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'

export const id = () => randomUUID()
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export class Problem extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message)
  }
}
export function check(condition: unknown, message: string, code = 'INVALID_RULE'): asserts condition {
  if (!condition) throw new Problem(code, message)
}
const selector = z.string().trim().min(1).max(300)
const name = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
  .refine((k) => !(k in Object.prototype))
const link = z.object({ selector, attr: z.string().default('href') }).strict()
export const renderSpec = z
  .object({
    mode: z.enum(['browser', 'static']).default('static'),
    ready_selector: selector.optional(),
    expand_selector: selector.optional(),
    advance: z.enum(['none', 'scroll', 'click_more']).default('none'),
    more_selector: selector.optional(),
    end_selector: selector.optional(),
    max_actions: z.int().min(1).max(100).default(60),
    max_steps: z.int().min(1).max(30).default(10),
    timeout_ms: z.int().min(100).max(45000).default(30000),
  })
  .strict()
export type Render = z.infer<typeof renderSpec>
const mapping = z.record(
  name,
  z
    .object({
      page: z.enum(['list', 'detail']).default('list'),
      selector,
      attr: z.string().min(1).optional(),
      read: z.literal('text').optional(),
      empty_selector: selector.optional(),
    })
    .strict()
    .refine((f) => !!f.attr !== !!f.read, 'Choose read:text or attr'),
)
const source = z
  .object({
    source_id: z.string(),
    entry_url: z.url(),
    key_fields: z.array(name).min(1),
    list: z
      .object({
        container_selector: selector,
        row_selector: selector,
        empty_selector: selector.optional(),
        pagination: z
          .object({
            mode: z.enum(['single', 'next', 'interaction']),
            next_selector: selector.optional(),
            end_selector: selector.optional(),
            end_counter_selector: selector.optional(),
          })
          .strict(),
        detail_link: link.optional(),
      })
      .strict(),
    detail: z
      .object({ container_selector: selector, render: renderSpec.optional() })
      .strict()
      .optional(),
    render: renderSpec.optional(),
    mapping,
    variants: z
      .array(z.object({ when: selector, mapping }).strict())
      .max(5)
      .optional(),
  })
  .strict()
export const configSpec = z
  .object({
    schema_version: z.literal(1),
    fields: z
      .array(
        z
          .object({
            id: name,
            label: z.string(),
            type: z.enum(['string', 'date', 'number', 'url']),
            required: z.boolean().default(true),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    sources: z.array(source).min(1).max(20),
  })
  .strict()
export type Config = z.infer<typeof configSpec>
export type Source = Config['sources'][number]
export type Field = Config['fields'][number]
export type Value = string | number | null
export type Cell = {
  value: Value
  quality: string
  evidence_id?: string
  raw?: string
  selector?: string
  excerpt?: string
  observed_at?: string
}
export type Row = {
  key: string | null
  cells: Record<string, Cell>
  detail?: string
  locator: string
  snapshot_id: string
  source_id: string
}
export type Snap = {
  id: string
  url: string
  html: string
  at: string
  source_id: string
  role: 'list' | 'detail'
  step: number
  action: string
}
export type PageResult = { rows: Row[]; next?: string; issue?: string; end: boolean }
export function urlOf(raw: string, base?: string) {
  const u = new URL(raw, base)
  check(
    ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password,
    'HTTP(S) only',
    'BLOCKED_URL',
  )
  if (base) check(u.origin === new URL(base).origin, 'Outside source origin', 'BLOCKED_URL')
  u.hash = ''
  return u.href
}
export function validate(config: Config) {
  const fields = config.fields.map((f) => f.id)
  check(new Set(fields).size === fields.length, 'Duplicate field')
  check(
    new Set(config.sources.map((s) => s.source_id)).size === config.sources.length,
    'Duplicate source',
  )
  for (const src of config.sources) {
    urlOf(src.entry_url)
    const p = src.list.pagination
    check(p.mode !== 'next' || p.next_selector, 'Missing next_selector')
    check(
      (p.mode === 'interaction') === (src.render?.mode === 'browser' && src.render.advance !== 'none'),
      'Check interaction pagination',
    )
    if (src.render?.advance === 'click_more') check(src.render.more_selector, 'Missing more_selector')
    check(new Set(src.key_fields).size === src.key_fields.length, 'Duplicate key field')
    for (const map of [
      src.mapping,
      ...(src.variants ?? []).map((v) => ({ ...src.mapping, ...v.mapping })),
    ]) {
      check(
        src.key_fields.every((k) => map[k]?.page === 'list'),
        'Identity must be available in list',
      )
      check(
        fields.every((k) => map[k]) && Object.keys(map).every((k) => fields.includes(k)),
        'Map each field exactly once',
      )
      if (Object.values(map).some((m) => m.page === 'detail'))
        check(src.detail && src.list.detail_link, 'Missing detail configuration')
    }
  }
}
export function normalize(raw: string, field: Field, base: string): Value {
  const v = raw.replace(/\s+/g, ' ').trim()
  if (!v) throw Error('empty')
  if (field.type === 'url') return urlOf(v, base)
  if (field.type === 'number') {
    const n = Number(v)
    if (!Number.isFinite(n)) throw Error('invalid number')
    return n
  }
  if (field.type === 'date') {
    // A date column represents the calendar day printed by the source, even across UTC boundaries.
    const iso =
      /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(
        v,
      )
    if (
      !iso ||
      !Number.isFinite(Date.parse(v)) ||
      new Date(iso[1]).toISOString().slice(0, 10) !== iso[1]
    )
      throw Error('invalid date')
    return iso[1]
  }
  return v
}
export function pageCounter(value: string) {
  const match = /^(?:page\s*|第\s*)?(\d+)\s*(?:of|\/|页\s*共)\s*(\d+)\s*页?$/i.exec(value.trim())
  if (!match) return
  const current = Number(match[1]),
    total = Number(match[2])
  if (current > 0 && current <= total && Number.isSafeInteger(total)) return { current, total }
}
export function extract(snap: Snap, src: Source, fields: Field[]): PageResult {
  const $ = load(snap.html)
  const list = snap.role === 'list'
  const bad = (issue: string): PageResult => ({ rows: [], issue, end: false })
  const container = list ? src.list.container_selector : src.detail?.container_selector
  if (!container) return bad('missing_detail_config')
  const root = $(container)
  if (root.length !== 1) return bad('container_mismatch')
  const nodes = list ? root.find(src.list.row_selector) : root
  const empty = list && src.list.empty_selector && $(src.list.empty_selector).length > 0
  if (empty && nodes.length) return bad('contradictory_empty')
  if (!nodes.length && !empty) return bad('unexpected_empty')
  const variants = src.variants?.filter((v) => $(v.when).length) ?? []
  if (src.variants?.length && variants.length !== 1) return bad('layout_ambiguous')
  const map = { ...src.mapping, ...variants[0]?.mapping }
  const rows: Row[] = []
  nodes.each((i, el) => {
    const row = $(el)
    const cells: Record<string, Cell> = {}
    for (const f of fields) {
      const m = map[f.id]
      if (m.page !== snap.role) continue
      const hit = m.selector === ':self' ? row : row.find(m.selector)
      const explicitEmpty = m.empty_selector && row.find(m.empty_selector).length === 1
      const cell: Cell = { value: null, quality: 'missing', selector: m.selector, observed_at: snap.at }
      cells[f.id] = cell
      if (hit.length > 1 || (hit.length && explicitEmpty)) {
        cell.quality = 'ambiguous'
        continue
      }
      if (!hit.length && explicitEmpty) {
        cell.quality = 'verified'
        cell.excerpt = row.find(m.empty_selector!).first().toString().slice(0, 350)
        continue
      }
      if (!hit.length) continue
      cell.raw = m.attr ? hit.attr(m.attr) : hit.text()
      cell.excerpt = hit.toString().slice(0, 350)
      if (!cell.raw?.trim()) continue
      try {
        cell.value = normalize(cell.raw, f, snap.url)
        cell.quality = 'verified'
      } catch {
        cell.quality = 'invalid'
      }
    }
    const key =
      list && src.key_fields.every((k) => cells[k]?.value != null)
        ? JSON.stringify(src.key_fields.map((k) => cells[k].value))
        : null
    const result: Row = {
      key,
      cells,
      locator: String(i),
      snapshot_id: snap.id,
      source_id: src.source_id,
    }
    const detail = src.list.detail_link
    if (list && detail && Object.values(map).some((m) => m.page === 'detail')) {
      const links = row.find(detail.selector)
      const href = links.length === 1 && links.attr(detail.attr)
      if (href)
        try {
          result.detail = urlOf(href, snap.url)
        } catch {
          /* report missing detail below */
        }
      for (const f of fields)
        if (!cells[f.id])
          cells[f.id] = { value: null, quality: result.detail ? 'pending' : 'missing_link' }
    }
    rows.push(result)
  })
  const result: PageResult = { rows, end: true }
  if (!list) return result
  if (rows.some((row) => !row.key)) result.issue = 'missing_key'
  const p = src.list.pagination
  if (p.mode === 'next') {
    const next = $(p.next_selector!)
    const counter = p.end_counter_selector ? $(p.end_counter_selector) : undefined
    const count = counter?.length === 1 ? pageCounter(counter.text()) : undefined
    const disabled = !!(p.end_selector && $(p.end_selector).length)
    const end = !!empty || (count ? count.current === count.total : disabled)
    result.end = end
    if (next.length === 1 && next.attr('href') && !end && !disabled) {
      try {
        result.next = urlOf(next.attr('href')!, snap.url)
      } catch {
        result.issue = 'blocked_next'
      }
    } else if (next.length || !end) result.issue = 'unknown_end'
  }
  return result
}
export function summarize(s: Snap) {
  const $ = load(s.html)
  $('script,style,noscript,iframe,svg,template').remove()
  const content = $(
    'main, [role=main], table, section:has(article), article, .content, .results',
  ).first()
  const body = content.length ? content : $('body')
  const links = Array.from(
    new Set(
      [...body.find('a[href]').toArray(), ...$('a[href]').toArray()].flatMap((a) => {
        try {
          return [urlOf($(a).attr('href')!, s.url)]
        } catch {
          return []
        }
      }),
    ),
  ).slice(0, 25)
  const dom = body.toString().replace(/\s+/g, ' ')
  return {
    snapshot_id: s.id,
    source_id: s.source_id,
    role: s.role,
    url: s.url,
    step: s.step,
    dom_sample: dom.length <= 5000 ? dom : dom.slice(0, 4000) + ' … ' + dom.slice(-1000),
    pagination: $('[rel=next], .pager, .pagination').first().toString().slice(0, 500),
    candidate_links: links.map((url, i) => ({ id: s.id + ':' + i, url })),
  }
}
