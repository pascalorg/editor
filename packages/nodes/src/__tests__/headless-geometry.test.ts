import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

// onLoad sees resolved files, including bare imports and transitive dependencies.
test('nodes/geometry has no browser or compiler modules in its build graph', async () => {
  const forbidden: string[] = []
  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../geometry.ts')],
    target: 'bun',
    write: false,
    plugins: [
      {
        name: 'headless-graph',
        setup(build) {
          build.onLoad(
            {
              filter:
                /(?:packages\/geometry-script\/|three\/build\/three\.webgpu|@react-three\/|packages\/viewer\/(?:src|dist)\/index\.)/,
            },
            (args) => {
              forbidden.push(args.path)
              return undefined
            },
          )
        },
      },
    ],
  })
  expect(result.logs.filter((l) => l.level === 'error')).toEqual([])
  expect(result.success).toBe(true)
  expect(forbidden).toEqual([])
}, 30_000)
