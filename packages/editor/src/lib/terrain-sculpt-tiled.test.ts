import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  advanceStroke,
  applyHeightPatch,
  beginStroke,
  commitTerrainField,
  createTerrainField,
  heightAt,
  minBrushRadius,
  persistedTerrainFieldOf,
  type SiteNode,
  type TerrainTileNode,
  tileFieldOf,
  useLiveTerrain,
  useScene,
} from '@pascal-app/core'
import {
  brushFieldForSite,
  brushRadiusRange,
  clipTerrainPatchToSite,
  commitStroke,
  flattenSite,
  resetSiteTerrain,
  sculptFieldForSite,
} from './terrain-sculpt'

type RafFn = (callback: (time: number) => void) => number
;(globalThis as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}

const rectangle = (x0: number, z0: number, x1: number, z1: number): Array<[number, number]> => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

function site(points: Array<[number, number]>, rest: Partial<SiteNode> = {}): SiteNode {
  return {
    id: 'site_1',
    type: 'site',
    parentId: null,
    children: [],
    terrainVersion: 2,
    polygon: { type: 'polygon', points },
    ...rest,
  } as unknown as SiteNode
}

function open(target: SiteNode) {
  useScene.setState({ nodes: { [target.id]: target }, rootNodeIds: [target.id] } as never)
  useScene.temporal.getState().clear()
  useScene.temporal.getState().resume()
}

const nodes = () => useScene.getState().nodes
const live = () => nodes()['site_1' as SiteNode['id']] as SiteNode
const tiles = () =>
  Object.values(nodes()).filter((node) => node.type === 'terrain-tile') as TerrainTileNode[]
const ground = () => persistedTerrainFieldOf(live(), nodes())!
const steps = () => useScene.temporal.getState().pastStates.length

/** One raise gesture of a full-strength brush through `centres`, clipped to the lot as the tool does. */
function raise(target: SiteNode, radius: number, centres: Array<[number, number]>) {
  const before = sculptFieldForSite(target)
  const stroke = beginStroke({
    field: before,
    verb: 'raise',
    settings: { radius, falloff: 0, strength: 1 },
  })
  let field = before
  for (const [x, z] of centres) {
    const patch = advanceStroke(stroke, x, z)
    if (patch) field = applyHeightPatch(field, clipTerrainPatchToSite(field, patch, target))
  }
  commitStroke(target.id, field, before)
}

const empty = useScene.getState()
beforeEach(() => useLiveTerrain.getState().endAll())
afterEach(() => {
  useScene.setState(empty)
  useScene.temporal.getState().clear()
})

describe('the brush on a tiled lot', () => {
  test('an oversized lot is refused before a dense field is allocated', () => {
    const target = site(rectangle(0, 0, 10_000, 10_000))
    open(target)
    const Native = globalThis.Int16Array
    let largest = 0
    globalThis.Int16Array = new Proxy(Native, {
      construct(ctor, args, newTarget) {
        if (typeof args[0] === 'number') largest = Math.max(largest, args[0])
        if (largest > 1_000_000) throw new Error('Oversized terrain allocation reached')
        return Reflect.construct(ctor, args, newTarget)
      },
    })
    try {
      expect(brushFieldForSite(target)).toBeNull()
      flattenSite(target, 3)
    } finally {
      globalThis.Int16Array = Native
    }
    expect(tiles()).toHaveLength(0)
    expect(live().terrain).toBeUndefined()
  })

  test('writes half-metre samples whatever the lot or an imported base measures', () => {
    const coarse = createTerrainField({ cols: 33, rows: 33, spacing: 4, origin: [-64, -64] })
    const imported = site(rectangle(-10, -10, 10, 10), { terrain: commitTerrainField(coarse) })
    const huge = site(rectangle(0, 0, 400, 400))
    for (const target of [imported, huge]) {
      open(target)
      expect(sculptFieldForSite(target).spacing).toBe(0.5)
      expect(brushRadiusRange(target)[0]).toBeCloseTo(minBrushRadius({ spacing: 0.5 }), 6)
    }
  })

  test('raises an off-lattice imported slope through one tile, leaving the import as it was', () => {
    // y = .996 + .2x + .4z; the imported samples lie exactly on centimetres.
    const slope = createTerrainField({ cols: 69, rows: 69, spacing: 0.95, origin: [0.13, 0.27] })
    for (let row = 0; row < slope.rows; row++)
      for (let col = 0; col < slope.cols; col++)
        slope.heights[row * slope.cols + col] = 113 + 19 * col + 38 * row
    const target = site(rectangle(1, 1, 63, 63), { terrain: commitTerrainField(slope) })
    open(target)
    const frozen = JSON.stringify(target.terrain)
    const before = ground()

    raise(target, 1, [[8, 8]])

    expect(tiles()).toHaveLength(1)
    expect(tiles()[0]).toMatchObject({ parentId: target.id, ix: 0, iz: 0 })
    // 5.796 m is stored as 5.80 m, then a full-strength dab adds one metre.
    expect(heightAt(before, 8, 8)).toBeCloseTo(5.796, 10)
    expect(heightAt(ground(), 8, 8)).toBeCloseTo(6.8, 10)
    for (const [x, z] of [
      [4.13, 4.27],
      [16.25, 12.75],
      [30.4, 30.1],
    ] as const)
      expect(Math.abs(heightAt(ground(), x, z) - heightAt(before, x, z))).toBeLessThanOrEqual(0.01)
    expect(heightAt(ground(), 48.13, 48.27)).toBe(heightAt(before, 48.13, 48.27))
    expect(JSON.stringify(live().terrain)).toBe(frozen)
  })

  test('crosses a tile edge without a step, and undoes as one gesture', () => {
    const base = createTerrainField({ cols: 129, rows: 65, spacing: 0.5 })
    base.heights.fill(100)
    const target = site(rectangle(0, 0, 64, 32), { terrain: commitTerrainField(base) })
    open(target)
    const untouched = structuredClone(nodes())

    raise(target, 2, [
      [31, 16],
      [32, 16],
      [33, 16],
    ])

    const fieldAt = (ix: number) =>
      tileFieldOf(tiles().find((tile) => tile.ix === ix && tile.iz === 0)!)!
    for (let row = 0; row < 65; row++)
      expect(fieldAt(0).heights[row * 65 + 64]).toBe(fieldAt(1).heights[row * 65]!)
    for (const x of [31.5, 32, 32.5]) expect(heightAt(ground(), x, 16)).toBe(2)
    expect(heightAt(ground(), 32, 10)).toBe(1)
    expect(steps()).toBe(1)
    const sculpted = nodes()
    useScene.temporal.getState().undo()
    expect(nodes()).toEqual(untouched)
    useScene.temporal.getState().redo()
    expect(nodes()).toEqual(sculpted)
  })

  test('levelling stays inside the property line, and clearing keeps the lot on v2', () => {
    const target = site(rectangle(-10, -10, 10, 10))
    open(target)
    flattenSite(target, 3)
    expect(heightAt(ground(), 0, 0)).toBeCloseTo(3, 6)
    expect(heightAt(ground(), 14, 0)).toBeCloseTo(0, 6)
    expect(live().terrain).toBeUndefined()
    resetSiteTerrain(live())
    expect(tiles()).toHaveLength(0)
    expect(live().terrainVersion).toBe(2)
  })
})

test('a v1 lot is sculpted into its own heightfield and never gains a tile', () => {
  const target = site(rectangle(-10, -10, 10, 10), { terrainVersion: undefined })
  open(target)
  raise(target, 2, [[0, 0]])
  expect(live().terrain).toBeDefined()
  expect(live().terrainVersion).toBeUndefined()
  expect(tiles()).toHaveLength(0)
  expect(heightAt(ground(), 0, 0)).toBeCloseTo(1, 6)
})
