import { lookup } from 'node:dns/promises'
import ip from 'ipaddr.js'
import { existsSync } from 'node:fs'
import { chromium, type Page, type Route } from 'playwright-core'
import { check, id, Problem, urlOf, hash, type Snap, type Render, type Source } from './rules.js'
export interface Web {
  fetch(
    request: { url: string },
    signal?: AbortSignal,
  ): Promise<{
    url: string
    statusCode: number
    truncated: boolean
    body: { kind: string; content: string }
  }>
}
export type Capture = { frames: Snap[]; issue?: string; actions: number }
export type Target = {
  url: string
  source_id: string
  role: Snap['role']
  render?: Render
  list?: Source['list']
}
export type FetchPage = (
  target: Target,
  signal?: AbortSignal,
  checkpoint?: (s: Snap, actions: number) => void,
) => Promise<Capture>

export async function publicUrl(raw: string) {
  const url = new URL(urlOf(raw))
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true })
  check(
    addresses.length && addresses.every((a) => ip.process(a.address).range() === 'unicast'),
    'Only public network destinations are allowed',
    'BLOCKED_URL',
  )
}
function snapshot(t: Target, url: string, html: string, step: number, action: string): Snap {
  return {
    id: id(),
    url,
    source_id: t.source_id,
    role: t.role,
    html,
    step,
    action,
    at: new Date().toISOString(),
  }
}
export function fetcher(web: Web): FetchPage {
  return async (t, signal, checkpoint) => {
    signal?.throwIfAborted()
    await publicUrl(t.url)
    if (t.render?.mode === 'browser') return browser(t, t.render, signal, checkpoint)
    const p = await web.fetch({ url: t.url }, signal)
    signal?.throwIfAborted()
    const url = urlOf(p.url, t.url)
    if (p.statusCode < 200 || p.statusCode >= 300)
      throw new Problem('HTTP_' + p.statusCode, 'HTTP ' + p.statusCode)
    check(!p.truncated && p.statusCode !== 206, 'Incomplete HTML', 'TRUNCATED')
    check(p.body.kind === 'html', 'HTML provider required', 'UNSUPPORTED_CONTENT')
    return { frames: [snapshot(t, url, p.body.content, 0, 'fetch')], actions: 0 }
  }
}

// Use the same Node dispatcher as DSH, including its proxy settings. Do not forward
// browser cookies or ambient authorization to subresources.
async function serveResource(route: Route, origin: string, signal: AbortSignal) {
  const request = route.request()
  if (
    request.method() !== 'GET' ||
    !['document', 'stylesheet', 'script', 'xhr', 'fetch'].includes(request.resourceType())
  ) {
    return route.abort()
  }
  let url = urlOf(request.url(), origin)
  for (let hop = 0; hop <= 5; hop++) {
    await publicUrl(url)
    const res = await fetch(url, {
      signal,
      redirect: 'manual',
      headers: { accept: request.headers().accept || '*/*' },
    })
    const location = res.headers.get('location')
    if (location && [301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel()
      url = urlOf(location, url)
      continue
    }
    const chunks: Buffer[] = []
    let size = 0
    if (res.body) {
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > 5000000) {
          await reader.cancel()
          throw new Problem('RENDER_TOO_LARGE', 'Resource exceeds 5 MB')
        }
        chunks.push(Buffer.from(value))
      }
    }
    const headers: Record<string, string> = {}
    for (const key of [
      'content-type',
      'content-security-policy',
      'x-content-type-options',
      'referrer-policy',
    ]) {
      const value = res.headers.get(key)
      if (value) headers[key] = value
    }
    return route.fulfill({ status: res.status, headers, body: Buffer.concat(chunks) })
  }
  throw new Problem('RENDER_FAILED', 'Too many redirects')
}

async function browser(
  t: Target,
  r: Render,
  signal?: AbortSignal,
  checkpoint?: (s: Snap, actions: number) => void,
): Promise<Capture> {
  const exe = [
    process.env.DSH_DATASETS_CHROMIUM,
    chromium.executablePath(),
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find((p) => p && existsSync(p))
  check(exe, 'Set DSH_DATASETS_CHROMIUM to a Chromium executable', 'RENDER_UNAVAILABLE')
  const instance = await chromium
    .launch({ executablePath: exe, headless: true, timeout: r.timeout_ms })
    .catch((e) => {
      throw new Problem('RENDER_UNAVAILABLE', e.message)
    })
  const requests = new AbortController()
  const close = () => {
    requests.abort()
    void instance.close().catch(() => {})
  }
  const timer = setTimeout(close, r.timeout_ms)
  signal?.addEventListener('abort', close, { once: true })
  try {
    signal?.throwIfAborted()
    const page = await instance.newPage({ serviceWorkers: 'block', acceptDownloads: false })
    let navigationError: unknown
    await page.context().route('**/*', async (route) => {
      try {
        await serveResource(route, t.url, requests.signal)
      } catch (e) {
        if (route.request().isNavigationRequest() && route.request().frame() === page.mainFrame())
          navigationError = e
        await route.abort().catch(() => {})
      }
    })
    await page.context().routeWebSocket('**/*', (socket) => socket.close())
    const result = await renderPage(page, t, r, signal, checkpoint)
    if (navigationError && !result.frames.length) throw navigationError
    return result
  } finally {
    requests.abort()
    clearTimeout(timer)
    signal?.removeEventListener('abort', close)
    await instance.close()
  }
}

export async function renderPage(
  page: Page,
  t: Target,
  r: Render,
  signal?: AbortSignal,
  checkpoint?: (s: Snap, actions: number) => void,
): Promise<Capture> {
  const frames: Snap[] = []
  let actions = 0
  try {
    page.setDefaultTimeout(Math.min(5000, r.timeout_ms))
    const response = await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: r.timeout_ms })
    check(
      response && response.ok(),
      'Browser HTTP failure',
      response ? 'HTTP_' + response.status() : 'RENDER_FAILED',
    )
    check(response.status() !== 206, 'Incomplete HTML', 'TRUNCATED')
    await page
      .locator(r.ready_selector ?? t.list?.container_selector ?? 'body')
      .first()
      .waitFor({ state: 'attached' })
    if (t.list) {
      const container = page.locator(t.list.container_selector)
      let ready = container.locator(t.list.row_selector)
      if (t.list.empty_selector) ready = ready.or(page.locator(t.list.empty_selector))
      await ready.first().waitFor({ state: 'attached' })
    }
    let previous = '',
      stalled = 0
    for (let step = 0; step <= r.max_steps; step++) {
      signal?.throwIfAborted()
      if (r.expand_selector) {
        const buttons = t.list
          ? page
              .locator(t.list.container_selector)
              .locator(t.list.row_selector)
              .locator(r.expand_selector)
          : page.locator(r.expand_selector)
        while (await buttons.count()) {
          if (actions >= r.max_actions) return { frames, actions, issue: 'action_limit' }
          const button = buttons.first()
          check(
            await button.evaluate(
              (el) =>
                el.matches('button:not([type=submit]),[role=button],summary') &&
                !el.closest('form,a[href]'),
            ),
            'Only non-form controls may expand content',
          )
          const count = await buttons.count()
          await button.click()
          actions++
          if ((await buttons.count()) >= count)
            await page.waitForFunction(
              ({ selector, count }) => document.querySelectorAll(selector).length < count,
              { selector: r.expand_selector, count },
              { timeout: 1500 },
            )
        }
      }
      const html = await page.content()
      check(html.length <= 2_000_000, 'DOM too large', 'RENDER_TOO_LARGE')
      const frame = snapshot(t, urlOf(page.url(), t.url), html, step, step ? r.advance : 'render')
      frames.push(frame)
      checkpoint?.(frame, actions)
      if (
        r.advance === 'none' ||
        (r.end_selector && (await page.locator(r.end_selector).first().isVisible()))
      )
        return { frames, actions }
      const rows = page.locator(t.list?.row_selector ?? 'body')
      const content = await rows.evaluateAll((nodes) => nodes.map((n) => n.outerHTML))
      const fingerprint = hash(content)
      stalled = fingerprint === previous ? stalled + 1 : 0
      previous = fingerprint
      if (stalled >= 2 || step === r.max_steps || actions >= r.max_actions)
        return { frames, actions, issue: stalled >= 2 ? 'stalled' : 'action_limit' }
      if (r.advance === 'scroll')
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
      else {
        check(r.more_selector, 'Missing more_selector')
        const button = page.locator(r.more_selector)
        if ((await button.count()) !== 1 || !(await button.isVisible()))
          return { frames, actions, issue: 'unknown_end' }
        check(
          await button.evaluate(
            (el) => el.matches('button:not([type=submit]),[role=button]') && !el.closest('form,a[href]'),
          ),
          'Only non-form buttons can load more',
        )
        await button.click()
      }
      actions++
      await page
        .waitForFunction(
          ({ selector, old }) =>
            JSON.stringify([...document.querySelectorAll(selector)].map((n) => n.outerHTML)) !== old,
          { selector: t.list?.row_selector ?? 'body', old: JSON.stringify(content) },
          { timeout: 1800 },
        )
        .catch(() => {})
    }
    return { frames, actions, issue: 'step_limit' }
  } catch (e) {
    signal?.throwIfAborted()
    if (e instanceof Problem) throw e
    return { frames, actions, issue: 'render_interrupted' }
  }
}
