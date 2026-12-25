import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { isToolKey, keyLabel, keyTurn, TUNING } from '@pascal-app/core'
import { Glob } from 'bun'

const packages = join(import.meta.dir, '../../..')
const saved = structuredClone(TUNING.keys)
afterEach(() => {
  Object.assign(TUNING.keys, saved)
})

const OWN =
  /^(?:export )?const ([A-Z_]*(?:SNAP|ALIGN|CATCH|MAGNETIC|PORT|DRAG)[A-Z_]*(?:DISTANCE|RADIUS|TOLERANCE|THRESHOLD|SLOP|STEP)[A-Z_]*|ALIGNMENT[A-Z_]*)(?:: \w+)? = [\d(M]/gm

test('the tools take what they catch on from the one table', async () => {
  const own: string[] = []
  for (const folder of ['editor/src/components/{tools,editor-2d}', 'editor/src/lib', 'nodes/src'])
    for await (const file of new Glob(`${folder}/**/*.{ts,tsx}`).scan(packages)) {
      if (/\.test\.|__tests__/.test(file)) continue
      const text = await Bun.file(join(packages, file)).text()
      for (const [, name] of text.matchAll(OWN)) own.push(`${file} ${name}`)
    }
  expect(own, 'Add it to core/src/tuning.ts and read it from there.').toEqual([])
})

test('a key changed in the table changes what is pressed and what the hint says', () => {
  expect([keyTurn('R'), keyTurn('t'), keyTurn('x')]).toEqual([1, -1, 0])
  TUNING.keys.turn = 'x'
  expect([keyTurn('r'), keyTurn('X')]).toEqual([0, 1])
  expect(isToolKey('X', 'turn')).toBe(true)
  expect(keyLabel('turn', 'turnBack')).toBe('X / T')
})
