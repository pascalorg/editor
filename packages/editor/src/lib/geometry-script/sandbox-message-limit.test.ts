import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chromium, type Page } from 'playwright-core'

const HARNESS = new URL('./sandbox-message-limit.harness.ts', import.meta.url).pathname

function chromeExecutable(): string {
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  const found = candidates.find((path) => existsSync(path))
  if (!found) throw new Error('Chrome is required to run the geometry-script sandbox')
  return found
}

async function bundleHarness(): Promise<string> {
  const built = await Bun.build({
    entrypoints: [HARNESS],
    target: 'browser',
    format: 'esm',
  })
  if (!built.success) {
    throw new Error(built.logs.map((log) => log.message).join('\n'))
  }
  const [output] = built.outputs
  if (!output) throw new Error('the sandbox harness bundle was empty')
  return output.text()
}

const PAGE = `<!doctype html>
<meta charset="utf-8">
<script type="module">
  import './harness.js'
  window.__done = null
  window.runSandboxMessageLimit()
    .then((result) => { window.__done = { ok: true, result } })
    .catch((error) => { window.__done = { ok: false, error: String(error && error.stack || error) } })
</script>`

test('a saved geometry script cannot copy worker payloads into the editor page', async () => {
  const javascript = await bundleHarness()
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/harness.js') {
        return new Response(javascript, {
          headers: { 'content-type': 'text/javascript; charset=utf-8' },
        })
      }
      return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    },
  })

  const browser = await chromium.launch({
    executablePath: chromeExecutable(),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  let page: Page | null = null
  try {
    page = await browser.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.goto(server.url.origin)
    await page.waitForFunction(() => window.__done !== null, null, { timeout: 90_000 })
    const done = await page.evaluate(() => window.__done)
    expect(pageErrors, pageErrors.join('\n')).toEqual([])
    if (!done?.ok || !done.result)
      throw new Error(done?.error ?? 'the sandbox harness did not finish')
    const result = done.result

    // The sandbox still compiles an ordinary module. The attack modules below are
    // what a stale finish script and an authored object re-run from stored text.
    expect(result.benignBytes).toBeGreaterThan(0)
    expect(result.staleAtStart).toBeGreaterThan(0)

    // Opening the editor (not read-only) recompiles each stale finish script.
    // Buffers the module asks the worker to deliver must not be copied into the page,
    // however many times it asks and however it names the worker global.
    expect(result.finishPayloads).toBe(0)
    expect(result.finishBytes).toBe(0)
    const finishRan =
      result.staleAfter < result.staleAtStart || result.finishErrors.length >= result.staleAtStart
    expect(finishRan, JSON.stringify(result)).toBe(true)

    // Authored objects (items, doors, windows, columns) compile through the same sandbox.
    expect(result.authorPayloads).toBe(0)
    expect(result.authorBytes).toBe(0)
    if (result.authorError) {
      expect(result.authorError).not.toMatch(/did not start|could not be read/)
    }
  } finally {
    await page?.close()
    await browser.close()
    server.stop(true)
  }
}, 120_000)

declare global {
  interface Window {
    __done: { ok: boolean; result?: SandboxProbe; error?: string } | null
  }
}

type SandboxProbe = {
  benignBytes: number
  staleAtStart: number
  staleAfter: number
  finishErrors: string[]
  finishPayloads: number
  finishBytes: number
  authorPayloads: number
  authorBytes: number
  authorError: string | null
}
