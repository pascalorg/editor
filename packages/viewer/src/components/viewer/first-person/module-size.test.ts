import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const lines = (path: string) => readFileSync(path, 'utf8').split('\n').length - 1

test('the walk and the drive stay in modules of at most 600 lines', () => {
  const long = readdirSync(import.meta.dir)
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => [name, lines(join(import.meta.dir, name))] as const)
    .filter(([, count]) => count > 600)
  expect(long).toEqual([])
})

test('the controller that mounts them does not grow past what it was before the drive', () => {
  expect(lines(join(import.meta.dir, '../live-walkthrough-controller.tsx'))).toBeLessThanOrEqual(
    2239,
  )
})
