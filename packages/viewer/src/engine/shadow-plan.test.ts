import { expect, test } from 'bun:test'
import { Box3, Vector3 } from 'three'
import {
  commitShadow,
  isTinyDecoration,
  planShadows,
  recordCasterDelta,
  type ShadowKey,
  sameShadowKey,
  selectShadowCaster,
} from './shadow-plan'

const key: ShadowKey = {
  lightIdentity: 'sun',
  assignmentGeneration: 1,
  projection: 'ortho',
  transform: 'fixed',
  mapConfig: 'depth',
  clipPolicy: '',
  casterContentGeneration: 1,
  deviceGeneration: 2,
}
const receipt = commitShadow(key, 1, { rendered: true, currentGeneration: 1 })!
const lamp = { key, active: true, committed: receipt }

test('unchanged keys have zero entry redraws, dirty dependencies override the local refresh budget', () => {
  for (let i = 0; i < 64; i++)
    expect(planShadows([lamp], null, i).decisions[0]?.action).toBe('reuse')
  for (const field of Object.keys(key) as (keyof ShadowKey)[]) {
    const changed = { ...key, [field]: typeof key[field] === 'number' ? 3 : 'changed' }
    const plan = planShadows([{ ...lamp, key: changed, refreshPriority: 0 }], null, 2, 0)
    expect(plan.decisions[0]?.action).toBe('draw')
    expect(plan.decisions[0]?.reasons).toEqual([field])
    expect(plan.overruns).toBe(1)
  }
  expect(planShadows([lamp], new Map([['sun', 'expanded']]), 3).decisions[0]?.action).toBe('draw')
  expect(planShadows([{ ...lamp, active: false }], null, 2).decisions[0]?.action).toBe('paused')
  expect(commitShadow(key, 2, { rendered: false, currentGeneration: 2 })).toBeNull()
  expect(commitShadow(key, 2, { rendered: true, currentGeneration: 3 })).toBeNull()
})

const box = (x: number, y: number, z: number, size = 1) =>
  new Box3(new Vector3(x, y, z), new Vector3(x + size, y + size, z + size))
test('old and new caster bounds cover both footprints and survive source mutation', () => {
  const before = box(-9, 0, 0),
    after = box(6, 0, 0)
  const delta = recordCasterDelta(before, after, 'pose')
  before.makeEmpty()
  expect(delta.bounds?.min.x).toBe(-9)
  expect(delta.bounds?.max.x).toBe(7)
  expect(recordCasterDelta(after, null, 'removed').bounds?.min.x).toBe(6)
  expect(recordCasterDelta(null, null, 'edit').bounds).toBeNull()
})

test('sun retains upper, off-camera and grazing blockers along the full padded receiver sweep', () => {
  const volume = box(-100, -100, -150, 200)
  const receivers = [box(0, 0, -110), box(8, 0, -60)]
  const testCaster = (b: Box3) => selectShadowCaster(b, volume, receivers, 0.5)
  expect(testCaster(box(0, 0, 40))).toBe('keep')
  expect(testCaster(box(9.49, 0, 0))).toBe('keep')
  expect(testCaster(box(12, 0, 0))).toBe('outside-sweep')
  expect(testCaster(box(0, 0, -125))).toBe('outside-sweep')
  expect(testCaster(box(0, 0, 60))).toBe('outside-light')
  expect(testCaster(box(-9, 0, -30, 10))).toBe('keep')
  expect(testCaster(new Box3())).toBe('keep')
  const tiny = (
    texels: number,
    pixels: number,
    previouslySkipped = false,
    protectedCaster = false,
  ) =>
    selectShadowCaster(box(0, 0, 0, 0.001), volume, receivers, 0.5, {
      texels,
      pixels,
      previouslySkipped,
      protected: protectedCaster,
    })
  expect(tiny(0.99, 0.49)).toBe('subpixel')
  expect(tiny(1, 0.49)).toBe('keep')
  expect(tiny(0.9, 0.5)).toBe('keep')
  expect(tiny(1.99, 0.99, true)).toBe('subpixel')
  expect(tiny(2, 0.9, true)).toBe('keep')
  expect(tiny(1.1, 1, true)).toBe('keep')
  expect(tiny(0.2, 0.01, true, true)).toBe('keep')
  expect(tiny(0.2, Number.NaN, true)).toBe('keep')
})

test('removing restricted coverage invalidates a resident key and bounded decor uses strict metres', () => {
  const restricted = { ...key, receiverCoverage: 'restricted' }
  const committed = commitShadow(restricted, 4, { rendered: true, currentGeneration: 4 })!
  expect(sameShadowKey(restricted, key)).toBe(false)
  expect(planShadows([{ ...lamp, committed }], null, 5).decisions[0]?.reasons).toEqual([
    'receiverCoverage',
  ])
  expect(isTinyDecoration(box(0, 0, 0, 0.449))).toBe(true)
  expect(isTinyDecoration(box(0, 0, 0, 0.45))).toBe(false)
  expect(isTinyDecoration(new Box3())).toBe(false)
})
