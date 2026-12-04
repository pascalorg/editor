import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

const FORBIDDEN =
  /(?:packages\/geometry-script\/|three\/build\/three\.webgpu|@react-three\/|packages\/viewer\/(?:src|dist)\/index\.)/

// onLoad sees resolved files, including bare imports and transitive dependencies.
test('nodes/geometry has no browser or compiler modules in its build graph', async () => {
  const forbidden: string[] = []
  const setup = (build: Bun.PluginBuilder) =>
    build.onLoad({ filter: FORBIDDEN }, (args) => void forbidden.push(args.path))
  const entrypoints = [resolve(import.meta.dir, '../geometry.ts')]
  const result = await Bun.build({
    entrypoints,
    target: 'bun',
    plugins: [{ name: 'headless', setup }],
  })
  expect(result.logs.filter((l) => l.level === 'error')).toEqual([])
  expect(result.success).toBe(true)
  expect(forbidden).toEqual([])
}, 30_000)
