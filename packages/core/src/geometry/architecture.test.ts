import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

// Bundling follows the runtime graph (type-only imports are erased). This entry deliberately
// has no external runtime dependencies, including indirect imports through a core barrel.
test('geometry runtime graph is standalone and has no renderer or DOM dependency', async () => {
  const runtimeFiles = new Set<string>()
  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'index.ts')],
    target: 'browser',
    minify: true,
    plugins: [
      {
        name: 'geometry-runtime-boundary',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (!args.path.startsWith('.') && !args.path.startsWith('/'))
              throw new Error(`External runtime dependency: ${args.path}`)
          })
          build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) => {
            runtimeFiles.add(args.path)
          })
        },
      },
    ],
  })
  expect(result.logs).toEqual([])
  expect(result.success).toBe(true)
  expect(runtimeFiles.size).toBeGreaterThan(1)
  for (const path of runtimeFiles) expect(path.startsWith(import.meta.dir)).toBe(true)
  const source = await result.outputs[0]!.text()
  expect(source).not.toMatch(
    /\b(window|document|HTMLElement|HTMLCanvasElement|OffscreenCanvas|WebGLRenderingContext)\b/,
  )
})
