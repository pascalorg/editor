// Run with bun src/lib/daylight/__bench__/room-radiance.ts [comparison.png].

import { join } from 'node:path'
import { chromium } from 'playwright'

const bundle = await Bun.build({
  entrypoints: [join(import.meta.dir, 'room-radiance.browser.ts')],
  target: 'browser',
})
if (!bundle.success) throw new AggregateError(bundle.logs, 'Fixture build failed')
const js = await bundle.outputs[0]!.text()
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-unsafe-webgpu', '--use-angle=metal'],
})
try {
  const page = await browser.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  // Serve both resources from memory in this isolated context.
  await page.route('https://room-radiance.test/**', (route) =>
    route.request().url().endsWith('/fixture.js')
      ? route.fulfill({ contentType: 'text/javascript', body: js })
      : route.fulfill({ contentType: 'text/html', body: '<body></body>' }),
  )
  await page.goto('https://room-radiance.test/')
  const run = (mode: 'original' | 'detail' | 'stress') =>
    page.evaluate(async (mode) => (await import('/fixture.js')).roomRadiance(mode), mode)
  const original = await run('original')
  const result = await run('detail')
  const stress = await run('stress')
  if (process.argv[2]) await page.locator('canvas').screenshot({ path: process.argv[2] })
  console.log(
    JSON.stringify(
      { chrome: browser.version(), original, ...result, stress, errors },
      (_, value) => (value === Infinity ? 'Infinity' : value),
      2,
    ),
  )
  for (const capture of [original, result]) {
    for (const { meanLumaDeltaPct, psnrDb } of [capture.gi, ...capture.pmrem]) {
      if (!(Math.abs(meanLumaDeltaPct) < 1.5 && psnrDb >= 36))
        throw new Error('Radiance parity gate failed')
    }
    if (Object.values<number>(capture.pipelines).reduce((a, b) => a + b, 0) > 10)
      throw new Error('Capture exceeded ten render pipelines')
    errors.push(...capture.gpuErrors)
  }
  errors.push(...stress.gpuErrors)
  if (errors.length) throw new Error(errors.join('\n'))
} finally {
  await browser.close()
}
