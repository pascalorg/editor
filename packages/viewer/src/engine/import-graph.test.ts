import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

const FORBIDDEN_PACKAGES = [
  /^react(\/|$)/,
  /^react-dom(\/|$)/,
  /^react-reconciler(\/|$)/,
  /^@react-three\//,
  /^zustand(\/|$)/,
  /^@pascal-app\/editor(\/|$)/,
]

// Bundling follows the full transitive runtime module graph (type-only imports
// are erased). The engine entry must remain plain TypeScript with no React or
// editor code anywhere in its runtime graph.
test('engine runtime import graph pulls in no React, R3F, or editor code', async () => {
  const viewerSrcRoot = resolve(import.meta.dir, '..')
  const externalPackages = new Set<string>()
  const loadedFiles = new Set<string>()

  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'index.ts')],
    target: 'browser',
    minify: false,
    plugins: [
      {
        name: 'engine-import-boundary',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (!args.path.startsWith('.') && !args.path.startsWith('/')) {
              // Follow workspace core modules so their transitive dependencies are checked.
              if (args.path.startsWith('@pascal-app/core/')) return undefined
              externalPackages.add(args.path)
              for (const pattern of FORBIDDEN_PACKAGES) {
                if (pattern.test(args.path)) {
                  throw new Error(`Forbidden runtime dependency in engine entry: ${args.path}`)
                }
              }
              return { path: args.path, external: true }
            }
            return undefined
          })
          build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) => {
            loadedFiles.add(args.path)
            return undefined
          })
        },
      },
    ],
  })

  expect(result.success).toBe(true)
  expect(result.logs).toEqual([])
  expect(loadedFiles.size).toBeGreaterThan(1)

  // Only rendering dependencies are external; forbidden packages already throw during resolution.
  for (const pkg of externalPackages)
    expect(pkg === 'three' || pkg.startsWith('three/') || pkg === 'three-mesh-bvh', pkg).toBe(true)

  for (const file of loadedFiles) {
    expect(file.endsWith('.tsx')).toBe(false)
    if (file.startsWith(viewerSrcRoot)) {
      expect(file.includes('/components/')).toBe(false)
      expect(file.includes('/hooks/')).toBe(false)
      expect(file.includes('/store/')).toBe(false)
    }
  }
})
