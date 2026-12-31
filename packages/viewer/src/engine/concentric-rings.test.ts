import { expect, test } from 'bun:test'
import { ConcentricRingGrid, type RingItem, type RingTier } from './concentric-rings'

const tiers = ['micro', 'furniture', 'architecture', 'landmark'] as const
const origin = [0, 0, 0] as const

test('hysteresis survives oscillation in both directions at all three boundaries', () => {
  for (const [tier, exit, restore] of [
    ['micro', 18, 16],
    ['furniture', 45, 40],
    ['architecture', 120, 110],
  ] as const) {
    const grid = new ConcentricRingGrid()
    grid.register({ id: tier, tier, center: origin, radius: 1 })
    const move = (surface: number) => grid.updateCamera([0, surface + 1, 0])
    expect(move(exit).enteredIds).toEqual([tier])
    expect(move(exit + 0.5).exitedIds).toEqual([tier])
    for (let i = 0; i < 12; i++) {
      const diff = move(i % 2 === 0 ? exit - 0.5 : exit + 0.5)
      expect(diff.enteredIds).toEqual([])
      expect(diff.ringTransitions).toEqual([])
    }
    expect(move(restore).enteredIds).toEqual([tier])
    for (let i = 0; i < 12; i++) {
      const diff = move(i % 2 === 0 ? restore + 0.5 : restore - 0.5)
      expect(diff.exitedIds).toEqual([])
      expect(diff.ringTransitions).toEqual([])
    }
  }
})

test('dithered draws re-enter at the scaled fade end, even on a sub-0.5 m reversal', () => {
  for (const [tier, end] of [
    ['micro', 18],
    ['furniture', 45],
  ] as const) {
    const grid = new ConcentricRingGrid({ restoreAtFadeEnd: true })
    grid.register({ id: tier, tier, center: origin, radius: 1 })
    const move = (offset: number) =>
      grid.updateCamera([1 + end * 0.75 + offset, 0, 0], { radiusScale: 0.75 })
    expect(move(0.1).enteredIds).toEqual([])
    expect(move(0).enteredIds).toEqual([tier])
    expect(move(0.05).exitedIds).toEqual([tier])
    expect(move(-0.02).enteredIds).toEqual([tier])
  }
})

test('camera displacement accumulates from the last scan and no-change frames reuse all output storage', () => {
  const grid = new ConcentricRingGrid()
  grid.register({ id: 'hero', center: [-18, 0, 0], radius: 0, tier: 'micro' })
  const first = grid.updateCamera(origin)
  expect(first.enteredIds).toEqual(['hero'])
  const { enteredIds, exitedIds, ringTransitions, radii } = first
  for (let i = 0; i < 5; i++) {
    const idle = grid.updateCamera([i / 10, 0, 0])
    expect(idle).toBe(first)
    expect(idle.enteredIds).toBe(enteredIds)
    expect(idle.exitedIds).toBe(exitedIds)
    expect(idle.ringTransitions).toBe(ringTransitions)
    expect(idle.radii).toBe(radii)
    expect(idle.enteredIds.length + idle.exitedIds.length + idle.ringTransitions.length).toBe(0)
  }
  expect(grid.updateCamera([0.3, 0.4, 0]).exitedIds).toEqual(['hero'])
  expect(ringTransitions).toEqual([{ id: 'hero', from: 0, to: 1 }])
})

test('teleports cross multiple bands once, sphere extents count and landmarks never exit', () => {
  const grid = new ConcentricRingGrid()
  grid.register({ id: 'shell', center: origin, radius: 20, tier: 'landmark' })
  grid.register({ id: 'wall', center: [150, 0, 0], radius: 31, tier: 'architecture' })
  grid.register({ id: 'chair', center: origin, radius: 1, tier: 'furniture' })
  expect(new Set(grid.updateCamera(origin).enteredIds)).toEqual(new Set(['shell', 'wall', 'chair']))
  const far = grid.updateCamera([-300, 0, 0])
  expect(new Set(far.exitedIds)).toEqual(new Set(['wall', 'chair']))
  expect(far.ringTransitions).toContainEqual({ id: 'shell', from: 0, to: 3 })
  expect(far.ringTransitions).toContainEqual({ id: 'chair', from: 0, to: 3 })
  expect(far.ringTransitions).toHaveLength(3)
  expect(grid.updateCamera([160, 0, 0]).enteredIds).toEqual(['wall'])
})

test('scale changes at rest affect every band, bypass is immediate and preserves hysteresis', () => {
  const grid = new ConcentricRingGrid()
  for (const [i, tier] of tiers.entries()) {
    grid.register({ id: tier, center: [[17, 43, 115, 800][i]!, 0, 0], radius: 0, tier })
  }
  expect(grid.updateCamera(origin, { radiusScale: 2 }).enteredIds).toHaveLength(4)
  const small = grid.updateCamera(origin, { radiusScale: 0.2 })
  expect(new Set(small.exitedIds)).toEqual(new Set(tiers.slice(0, 3)))
  expect(small.radii).toEqual({
    enabled: true,
    microStart: 13 * 0.65,
    microEnd: 18 * 0.65,
    furnitureStart: 38 * 0.65,
    furnitureEnd: 45 * 0.65,
    architectureEnd: 120 * 0.65,
  })
  expect(grid.updateCamera(origin, { radiusScale: 0.917 }).radii.microEnd).toBe(18 * 0.917)
  expect(grid.updateCamera(origin).enteredIds).toEqual([])
  const capture = grid.updateCamera(origin, { bypass: true })
  expect(capture.enteredIds).toHaveLength(3)
  expect(capture.radii).toEqual({
    enabled: false,
    microStart: Infinity,
    microEnd: Infinity,
    furnitureStart: Infinity,
    furnitureEnd: Infinity,
    architectureEnd: Infinity,
  })
  expect(grid.updateCamera([100, 0, 0], { bypass: true }).ringTransitions).toEqual([])
  expect(grid.updateCamera(origin).exitedIds).toHaveLength(3)
})

test('a capture-first item starts in ring zero and invalid camera input cannot corrupt later deltas', () => {
  const grid = new ConcentricRingGrid()
  grid.register({ id: 'toy', center: [46, 0, 0], radius: 0.1, tier: 'micro' })
  const capture = grid.updateCamera(origin, { bypass: true })
  expect(capture.enteredIds).toEqual(['toy'])
  expect(capture.ringTransitions).toEqual([])
  expect(() => grid.updateCamera([Number.NaN, 0, 0])).toThrow()
  const resume = grid.updateCamera(origin)
  expect(resume.exitedIds).toEqual(['toy'])
  expect(resume.ringTransitions).toEqual([{ id: 'toy', from: 0, to: 2 }])
})

test('upserts and swap-removals invalidate only live ids, including on a stationary camera', () => {
  const grid = new ConcentricRingGrid<number>()
  for (let id = 0; id < 8; id++) {
    grid.register({ id, tier: 'micro', center: [Math.floor(id / 3) * 8, 0, 0], radius: 0 })
  }
  expect(grid.updateCamera(origin).enteredIds).toHaveLength(8)
  for (const id of [1, 0, 2, 6, 3]) grid.unregister(id)
  grid.register({ id: 4, tier: 'micro', center: [180, 0, 0], radius: 0 })
  expect(grid.updateCamera(origin).exitedIds).toEqual([4])
  grid.register({ id: 4, tier: 'landmark', center: [180, 0, 0], radius: 0 })
  expect(grid.updateCamera(origin).enteredIds).toEqual([4])
  expect(new Set(grid.updateCamera([500, 0, 0]).exitedIds)).toEqual(new Set([5, 7]))
  expect(() => grid.register({ id: 4, tier: 'micro', center: origin, radius: -1 })).toThrow()
})

function tower(count: number) {
  const grid = new ConcentricRingGrid<number>()
  const items: RingItem<number>[] = []
  let seed = 1987
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  for (let id = 0; id < count; id++) {
    const tier: RingTier = id % 29 === 0 ? 'landmark' : tiers[id % 3]!
    const item: RingItem<number> = {
      id,
      tier,
      center: [(random() - 0.5) * 76, (id % 29) * 4 + random() * 2, (random() - 0.5) * 64],
      radius: random() * (tier === 'micro' ? 0.25 : tier === 'furniture' ? 1.5 : 6),
    }
    items.push(item)
    grid.register(item)
  }
  return { items, grid }
}

test('incremental visibility matches a full sphere scan under motion, reversals and DRS', () => {
  const { grid, items } = tower(800)
  const active = new Set<number>()
  const reference = new Set<number>()
  const bounds = {
    micro: [18, 16],
    furniture: [45, 40],
    architecture: [120, 110],
    landmark: [Infinity, Infinity],
  } as const
  for (let i = 0; i < 200; i++) {
    const pos = [i < 100 ? i - 30 : 170 - i, i * 0.6, Math.sin(i / 10) * 15] as const
    const radiusScale = i < 80 ? 1 : 0.825 + 0.175 * Math.cos(i / 13)
    const delta = grid.updateCamera(pos, { radiusScale })
    for (const id of delta.enteredIds) active.add(id)
    for (const id of delta.exitedIds) active.delete(id)
    for (const {
      id,
      tier,
      center: [x, y, z],
      radius,
    } of items) {
      const threshold = bounds[tier][i === 0 || reference.has(id) ? 0 : 1]
      const distance = Math.hypot(x - pos[0], y - pos[1], z - pos[2]) - radius
      if (distance <= threshold * radiusScale) reference.add(id)
      else reference.delete(id)
    }
    expect(active).toEqual(reference)
  }
})

test('10,000 spheres across 29 storeys average under 0.25 ms per moving update', () => {
  const { grid } = tower(10_000)
  const path = Array.from(
    { length: 512 },
    (_, i) => [22 * Math.cos(i / 32), 57 + 52 * Math.sin(i / 75), 22 * Math.sin(i / 32)] as const,
  )
  for (const pos of path) grid.updateCamera(pos)
  let crossings = 0
  const start = performance.now()
  for (let repeat = 0; repeat < 4; repeat++) {
    for (const pos of path) crossings += grid.updateCamera(pos).ringTransitions.length
  }
  const ms = (performance.now() - start) / (4 * path.length)
  console.info(
    `10k spheres, 29 storeys, 2048 moves, ${crossings} transitions: ${ms.toFixed(4)} ms/move`,
  )
  expect(crossings).toBeGreaterThan(10_000)
  expect(ms).toBeLessThan(process.env.CI ? 1.0 : 0.25)
})
