import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

type Snapshot = { shapes?: unknown[]; signature?: string; calls: number }
const args = process.argv.slice(2)
if (args[0] === 'build') {
  await build({
    entryPoints: {
      page: 'scripts/perf/openings-page.tsx',
      'geometry.worker': 'packages/nodes/dist/shared/geometry.worker.js',
      'systems/geometry/legacy.worker': 'packages/viewer/dist/systems/geometry/legacy.worker.js',
    },
    outdir: args[1],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    minify: true,
    logLevel: 'warning',
  })
  process.exit(0)
}
const [folder, file = 'fixtures/viewer-live/scene.json', count = '20'] = args
if (!folder || !Number.isSafeInteger(+count) || +count < 2 || +count % 2)
  throw new Error('Pass a bundle directory, scene and even edit count')
// The repeated fixture keeps each opening and its wall independently editable.
async function repeatedRooms() {
  const scene = await Bun.file('fixtures/viewer-live/scene.json').json()
  const level = scene.nodes.level_fixture
  for (let i = 1; i < 24; i++) {
    const offset = [(i % 6) * 7, Math.floor(i / 6) * 5]
    for (const side of ['south', 'east', 'north', 'west']) {
      const wall = structuredClone(scene.nodes[`wall_${side}`])
      wall.id += `_${i}`
      for (const point of [wall.start, wall.end]) {
        point[0] += offset[0]!
        point[1] += offset[1]!
      }
      wall.children = wall.children.map((id: string) => {
        const n = structuredClone(scene.nodes[id])
        n.id += `_${i}`
        n.parentId = wall.id
        n.wallId = wall.id
        scene.nodes[n.id] = n
        return n.id
      })
      level.children.push(wall.id)
      scene.nodes[wall.id] = wall
    }
  }
  return JSON.stringify(scene)
}
const scene = file === 'repeated' ? await repeatedRooms() : Bun.file(file)
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/')
      return new Response(
        '<style>body{margin:0}#root{height:100vh}</style><div id="root"></div><script type="module" src="/page.js"></script>',
        { headers: { 'Content-Type': 'text/html' } },
      )
    if (path === '/scene.json')
      return new Response(scene, { headers: { 'Content-Type': 'application/json' } })
    if (path === '/cube.gltf')
      return new Response(Bun.file('fixtures/viewer-live/public/cube.gltf'))
    if (['/page.js', '/geometry.worker.js', '/systems/geometry/legacy.worker.js'].includes(path))
      return new Response(Bun.file(resolve(folder!, path.slice(1))))
    return new Response(null, { status: 404 })
  },
})
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({
  executablePath:
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync(chrome) ? chrome : undefined),
  args: [
    '--enable-unsafe-webgpu',
    '--enable-unsafe-swiftshader',
    '--disable-background-timer-throttling',
  ],
})
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
  const cdp = await page.context().newCDPSession(page)
  const errors: string[] = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.error(e.stack?.slice(0, 500))
  })
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text().slice(0, 180))
  })
  await page.route('**/*', (r) =>
    r.request().url().startsWith(`${server.url.origin}/`) ? r.continue() : r.abort(),
  )
  const url = new URL(server.url)
  if (process.env.OPENING_GPU_TRACE === '1') url.searchParams.set('trace', '1')
  if (process.env.OPENING_SWEEP === '1') url.searchParams.set('sweep', '1')
  await page.goto(url.href)
  await page.waitForFunction(() => 'run' in window, null, { timeout: 20000 })
  const result = await page.evaluate(
    (n) =>
      (
        window as unknown as { run: (n: number) => Promise<{ initial: Snapshot; final: Snapshot }> }
      ).run(n),
    Number(count),
  )
  if (process.env.OPENING_SCREENSHOT)
    await page.screenshot({ path: process.env.OPENING_SCREENSHOT })
  const system = await browser.newBrowserCDPSession()
  const gpu = (await system.send('SystemInfo.getInfo')).gpu.devices[0]?.deviceString
  const memory = await cdp.send('Runtime.getHeapUsage')
  await cdp.send('HeapProfiler.collectGarbage')
  const retained = await cdp.send('Runtime.getHeapUsage')
  for (const row of [result.initial, result.final]) {
    row.signature = createHash('sha256').update(JSON.stringify(row.shapes)).digest('hex')
    delete row.shapes
    if (!row.calls) throw new Error('No draws')
  }
  if (errors.length) throw new Error(errors[0])
  console.log(JSON.stringify({ browser: browser.version(), gpu, ...result, memory, retained }))
} finally {
  await browser.close()
  server.stop(true)
}
