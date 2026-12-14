import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { renderPage } from '../dist/capture.js'
import { renderSpec } from '../dist/rules.js'

const executablePath = [
  process.env.DSH_DATASETS_CHROMIUM,
  chromium.executablePath(),
  '/usr/bin/chromium',
].find((p) => p && existsSync(p))
test(
  'Chromium renders delayed rows, expands a field, tracks virtual pages and action budget',
  { skip: !executablePath },
  async (t) => {
    const browser = await chromium.launch({ executablePath })
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `
 <main></main>
 <button id="more" onclick="showRow('B');this.remove();document.querySelector('footer').hidden=false">More</button>
 <footer hidden>Done</footer>
 <script>
 function showRow(key) {
  document.querySelector('main').innerHTML='<article>'+key+'<button class="open" onclick="this.replaceWith(document.createTextNode(42))">Open</button></article>'
 }
 setTimeout(()=>showRow('A'),100)
 </script>`,
      }),
    )
    const target = {
      url: 'https://example.org/',
      role: 'list',
      source_id: 'events',
      list: { container_selector: 'main', row_selector: 'article' },
    }
    const render = renderSpec.parse({
      mode: 'browser',
      expand_selector: '.open',
      advance: 'click_more',
      more_selector: '#more',
      end_selector: 'footer',
    })
    const result = await renderPage(page, target, render)
    assert.equal(result.issue, undefined)
    assert.equal(result.frames.length, 2)
    assert.match(result.frames[0].html, /A42/)
    assert.match(result.frames[1].html, /B42/)
    assert.equal(result.actions, 3)
    const partial = await renderPage(page, target, { ...render, max_actions: 1 })
    assert.equal(partial.issue, 'action_limit')
    const unknown = await renderPage(page, target, { ...render, end_selector: undefined })
    assert.equal(unknown.issue, 'unknown_end')
  },
)

test(
  'virtual rows with identical labels and changing data attributes keep advancing',
  { skip: !executablePath },
  async (t) => {
    const browser = await chromium.launch({ executablePath })
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `
 <main><article data-id="1">same title</article></main>
 <button id="more" onclick="const row=document.querySelector('article');row.dataset.id=Number(row.dataset.id)+1;if(row.dataset.id==='5')document.querySelector('footer').hidden=false">more</button>
 <footer hidden>Done</footer>`,
      }),
    )
    const target = {
      url: 'https://example.org/',
      role: 'list',
      source_id: 'events',
      list: { container_selector: 'main', row_selector: 'article' },
    }
    const render = renderSpec.parse({
      mode: 'browser',
      advance: 'click_more',
      more_selector: '#more',
      end_selector: 'footer',
    })
    const result = await renderPage(page, target, render)
    assert.equal(result.issue, undefined)
    assert.deepEqual(
      result.frames.map((s) => s.html.match(/data-id="(\d+)"/)[1]),
      ['1', '2', '3', '4', '5'],
    )
  },
)
