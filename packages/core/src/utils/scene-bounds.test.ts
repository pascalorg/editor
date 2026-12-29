import { describe, expect, test } from 'bun:test'
import {
  applyHeightPatch,
  commitTerrainField,
  computeSceneBounds3D,
  computeSceneBoundsXZ,
  createTerrainField,
  editRecord,
  flattenPatch,
  quantize,
  SceneDocument,
  sceneMaxOrbitDistance,
  useLiveTerrain,
} from '@pascal-app/core'
import { type AnyNode, SiteNode } from '@pascal-app/core/schema'

const node = (type: string, id: string, fields: object = {}) =>
  ({
    object: 'node',
    id,
    type,
    parentId: null,
    visible: true,
    metadata: {},
    children: [],
    ...fields,
  }) as unknown as AnyNode

const rect = (minX: number, minZ: number, maxX: number, maxZ: number): [number, number][] => [
  [minX, minZ],
  [maxX, minZ],
  [maxX, maxZ],
  [minX, maxZ],
]

const makeWall = (start: [number, number], end: [number, number]) =>
  node('wall', `wall_${start.join('_')}_${end.join('_')}`, {
    start,
    end,
    frontSide: 'unknown',
    backSide: 'unknown',
  })

const makeZone = (polygon: [number, number][]) =>
  node('zone', 'zone_test', { name: 'Zone', polygon, color: '#000000' })

const makeSite = (points: [number, number][], fields: object = {}) =>
  node('site', 'site_test', { polygon: { type: 'polygon', points }, ...fields })

/** A record of one parsed square site, as a scene holds it, with its lot on the grid of `field`. */
const siteRecord = (id: string, side: number, field?: ReturnType<typeof createTerrainField>) => {
  const site = SiteNode.parse({
    id,
    polygon: { type: 'polygon', points: rect(0, 0, side, side) },
    ...(field && { terrain: commitTerrainField(field) }),
  })
  return { [site.id]: site } as Record<string, AnyNode>
}

/** The immutable record of a document that holds `node`: the only kind whose bounds are cached. */
const documentNodes = (node: AnyNode) => {
  const doc = new SceneDocument()
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) => tx.createNode(node))
  return doc.view().nodes
}

describe('computeSceneBoundsXZ', () => {
  test('returns null when given an empty array', () => {
    expect(computeSceneBoundsXZ([])).toBeNull()
  })

  test('returns null when no geometry is found on any node', () => {
    expect(computeSceneBoundsXZ([node('building', 'building_1')])).toBeNull()
  })

  test('computes bounds from wall endpoints', () => {
    const nodes: AnyNode[] = [makeWall([0, 0], [4, 0]), makeWall([4, 0], [4, 3])]
    const bounds = computeSceneBoundsXZ(nodes)!
    expect(bounds.min).toEqual([0, 0])
    expect(bounds.max).toEqual([4, 3])
    expect(bounds.size).toEqual([4, 3])
    expect(bounds.center).toEqual([2, 1.5])
  })

  test('includes zone polygons', () => {
    const bounds = computeSceneBoundsXZ([makeZone(rect(-10, -5, 10, 5))])!
    expect(bounds.min).toEqual([-10, -5])
    expect(bounds.max).toEqual([10, 5])
    expect(bounds.size).toEqual([20, 10])
  })

  test('ignores the default 30×30 site bootstrap polygon', () => {
    const nodes: AnyNode[] = [makeSite(rect(-15, -15, 15, 15)), makeWall([1, 1], [2, 2])]
    const bounds = computeSceneBoundsXZ(nodes)!
    // Only the wall should count — the default site polygon is skipped.
    expect(bounds.min).toEqual([1, 1])
    expect(bounds.max).toEqual([2, 2])
  })

  test('honours a non-default site polygon', () => {
    const bounds = computeSceneBoundsXZ([makeSite(rect(-25, -20, 25, 20))])!
    expect(bounds.min).toEqual([-25, -20])
    expect(bounds.max).toEqual([25, 20])
  })

  test('combines walls, zones and positions across the flat dict', () => {
    const nodes: Record<string, AnyNode> = {
      wallA: makeWall([-8, -3], [4, -3]),
      wallB: makeWall([4, -3], [4, 6]),
      zoneA: makeZone(rect(-8, -3, 4, 6)),
      item1: node('item', 'item_1', {
        position: [7, 0, 8],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        children: [],
        asset: {
          id: 'a',
          category: 'furniture',
          name: 'Chair',
          thumbnail: '',
          src: '',
          dimensions: [1, 1, 1],
          offset: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
      }),
    }
    const bounds = computeSceneBoundsXZ(nodes)!
    expect(bounds.min).toEqual([-8, -3])
    expect(bounds.max).toEqual([7, 8])
  })

  test('handles a single degenerate point with a minimum extent', () => {
    const nodes: AnyNode[] = [makeWall([2, 2], [2, 2])]
    const bounds = computeSceneBoundsXZ(nodes)!
    expect(bounds.size[0]).toBeGreaterThan(0)
    expect(bounds.size[1]).toBeGreaterThan(0)
    expect(bounds.center).toEqual([2, 2])
  })

  describe('ancestor transforms', () => {
    const makeBuilding = (id: string, position: [number, number, number], rotationY = 0) =>
      node('building', id, { position, rotation: [0, rotationY, 0] })

    const makeLevel = (id: string, parentId: string) => node('level', id, { parentId, level: 0 })

    const child = (of: AnyNode, parentId: string) => ({ ...of, parentId }) as AnyNode

    function expectClose(actual: [number, number], expected: [number, number]) {
      expect(actual[0]).toBeCloseTo(expected[0], 9)
      expect(actual[1]).toBeCloseTo(expected[1], 9)
    }

    test('carries building-local walls and zones through a translated building', () => {
      const nodes = [
        makeBuilding('building_a', [100, 0, 100]),
        makeLevel('level_a', 'building_a'),
        child(makeWall([-5, -4], [5, -4]), 'level_a'),
        child(makeZone(rect(-5, -4, 5, 4)), 'level_a'),
      ]
      const bounds = computeSceneBoundsXZ(nodes)!
      expectClose(bounds.min, [95, 96])
      expectClose(bounds.max, [105, 104])
      expectClose(bounds.center, [100, 100])
    })

    test('turns building-local geometry by the building yaw', () => {
      // three.js Y rotation by +90°: local (x, z) → (z, −x).
      const nodes = [
        makeBuilding('building_r', [10, 0, 0], Math.PI / 2),
        makeLevel('level_r', 'building_r'),
        child(makeWall([0, 0], [8, 0]), 'level_r'),
        child(makeWall([8, 0], [8, 2]), 'level_r'),
      ]
      const bounds = computeSceneBoundsXZ(nodes)!
      expectClose(bounds.min, [10, -8])
      expectClose(bounds.max, [12, 0])
      expectClose(bounds.size, [2, 8])
    })

    test('composes nested positioned and rotated ancestors', () => {
      const item = node('item', 'item_host', {
        parentId: 'level_n',
        position: [2, 0, 0],
        rotation: [0, Math.PI / 2, 0],
      })
      const hosted = node('item', 'item_hosted', {
        parentId: 'item_host',
        position: [1, 0, 0],
        rotation: [0, 0, 0],
      })
      // Building at (50, 50) turned 90°: the host lands at (50, 48), and the
      // hosted item (1, 0) under a total 180° yaw lands one metre further −x.
      const nodes = [
        makeBuilding('building_n', [50, 0, 50], Math.PI / 2),
        makeLevel('level_n', 'building_n'),
        item,
        hosted,
      ]
      const bounds = computeSceneBoundsXZ(nodes)!
      expectClose(bounds.min, [49, 48])
      expectClose(bounds.max, [50, 50])
    })

    test('leaves geometry under an untransformed building unchanged', () => {
      const nodes = [
        makeBuilding('building_0', [0, 0, 0]),
        makeLevel('level_0', 'building_0'),
        child(makeWall([0, 0], [4, 0]), 'level_0'),
        child(makeWall([4, 0], [4, 3]), 'level_0'),
      ]
      const bounds = computeSceneBoundsXZ(nodes)!
      expect(bounds.min).toEqual([0, 0])
      expect(bounds.max).toEqual([4, 3])
    })
  })

  test('a door on a wall is bounded by the wall, not its wall-local position', () => {
    const wall = makeWall([50, 50], [60, 50])
    const door = node('door', 'door_1', { parentId: wall.id, position: [2, 1, 0] })
    const bounds = computeSceneBoundsXZ([wall, door])!
    expect(bounds.min[0]).toBe(50)
    expect(bounds.max[0]).toBe(60)
    expect(bounds.center).toEqual([55, 50])
  })

  test('a repeated element is bounded by its placement rows in its own frame', () => {
    const set = node('element', 'element_set', {
      bimClass: 'column',
      containedIn: null,
      position: [10, 0, 0],
      rotation: [0, Math.PI / 2, 0],
      params: {},
      slots: {},
      placements: {
        generator: { kind: 'explicit' },
        rows: [
          { placementId: 'a', pose: [0, 0, 0, 0, 0, 0] },
          { placementId: 'b', pose: [20, 0, 0, 0, 0, 0] },
          { placementId: 'c', pose: [99, 0, 0, 0, 0, 0], suppressed: true },
        ],
      },
    })
    const bounds = computeSceneBoundsXZ([set])!
    // Yaw +90° turns local (20, 0) to (0, −20) around the element at (10, 0).
    expect(bounds.center[0]).toBeCloseTo(10, 9)
    expect(bounds.min[1]).toBeCloseTo(-20, 9)
    expect(bounds.max[1]).toBeCloseTo(0, 9)
  })

  test('skips non-finite coordinates', () => {
    const nodes: AnyNode[] = [makeWall([Number.NaN, 0], [4, 2]), makeWall([0, 0], [1, 1])]
    const bounds = computeSceneBoundsXZ(nodes)!
    // NaN should be ignored; the usable points are (4,2), (0,0), (1,1).
    expect(bounds.min).toEqual([0, 0])
    expect(bounds.max).toEqual([4, 2])
  })
})

describe('computeSceneBounds3D and sceneMaxOrbitDistance', () => {
  test('keeps 100 m max orbit distance for ordinary small residential scenes', () => {
    const nodes: AnyNode[] = [makeWall([-8, -6], [8, -6]), makeWall([-8, 6], [8, 6])]
    const b = computeSceneBounds3D(nodes)!
    expect(b.hasSculptedTerrain).toBe(false)
    expect(sceneMaxOrbitDistance(nodes, false)).toBe(100)
    expect(sceneMaxOrbitDistance(nodes, true)).toBe(1500)
  })

  test('scales 3D bounds and max orbit distance dynamically for large sculpted coastal cliffs', () => {
    const field = createTerrainField({ origin: [-120, -150], spacing: 10, cols: 25, rows: 23 })
    field.heights[0] = quantize(field, -8)
    field.heights[field.heights.length - 1] = quantize(field, 85)
    const site = makeSite(rect(-120, -150, 120, 70), {
      terrain: commitTerrainField(field),
      water: { levelM: 1, extent: 'horizon' },
    })
    const b = computeSceneBounds3D([site])!
    expect(b.hasSculptedTerrain).toBe(true)
    expect(b.min[1]).toBeCloseTo(-8, 1)
    expect(b.max[1]).toBeCloseTo(85, 1)
    expect(b.center[1]).toBeCloseTo(38.5, 1)
    expect(sceneMaxOrbitDistance([site], false)).toBeGreaterThan(1000)
  })

  test('memoizes record lookups, and hands out bounds a caller may change', () => {
    const field = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    field.heights.fill(quantize(field, 4))
    const record = documentNodes(siteRecord('site_memo_bounds', 32, field).site_memo_bounds!)
    const first = computeSceneBounds3D(record)!
    expect(first.hasSculptedTerrain).toBe(true)
    expect(first.min[1]).toBeCloseTo(4, 1)
    expect(first.max[1]).toBeCloseTo(4, 1)
    const cached = computeSceneBounds3D(record)!
    expect(cached).toEqual(first)
    first.min[0] = cached.min[0] = 9999
    expect(computeSceneBounds3D(record)!.min[0]).not.toBe(9999)
    expect(sceneMaxOrbitDistance(record, false)).toBeGreaterThanOrEqual(100)
  })

  test('tracks live terrain strokes on flat and dense sites without stale record cache', () => {
    const flatRecord = siteRecord('site_live_flat', 16)

    const denseBase = createTerrainField({ origin: [0, 0], cols: 17, rows: 17, spacing: 1 })
    const denseRecord = siteRecord('site_live_dense', 16, denseBase)

    try {
      const beforeFlat = computeSceneBounds3D(flatRecord)
      expect(beforeFlat?.hasSculptedTerrain).toBe(false)

      const strokeFlat = createTerrainField({ origin: [0, 0], cols: 17, rows: 17, spacing: 1 })
      const flatPatch = flattenPatch(strokeFlat, { minX: 4, minZ: 4, maxX: 8, maxZ: 8 }, 23)
      const raisedFlat = applyHeightPatch(strokeFlat, flatPatch as never)
      useLiveTerrain.getState().begin('site_live_flat', strokeFlat)
      useLiveTerrain.getState().advance('site_live_flat', raisedFlat, flatPatch as never)

      const afterFlat = computeSceneBounds3D(flatRecord)
      expect(afterFlat?.hasSculptedTerrain).toBe(true)
      expect(afterFlat?.max[1]).toBeGreaterThanOrEqual(23)

      const beforeDense = computeSceneBounds3D(denseRecord)
      expect(beforeDense?.max[1]).toBeLessThan(1)

      const densePatch = flattenPatch(denseBase, { minX: 4, minZ: 4, maxX: 8, maxZ: 8 }, 23)
      const raisedDense = applyHeightPatch(denseBase, densePatch as never)
      useLiveTerrain.getState().begin('site_live_dense', denseBase)
      useLiveTerrain.getState().advance('site_live_dense', raisedDense, densePatch as never)

      const afterDense = computeSceneBounds3D(denseRecord)
      expect(afterDense?.max[1]).toBeGreaterThanOrEqual(23)
    } finally {
      useLiveTerrain.getState().endAll()
    }
  })

  test('does not inflate small lot bounds past the highest sample', () => {
    const peakField = createTerrainField({ origin: [0, 0], cols: 5, rows: 5, spacing: 1 })
    peakField.heights[2 * 5 + 2] = quantize(peakField, 10)
    const smallRecord = siteRecord('site_small_peak', 4, peakField)
    const smallBounds = computeSceneBounds3D(smallRecord)!
    expect(smallBounds.min[1]).toBeCloseTo(0, 6)
    expect(smallBounds.max[1]).toBeCloseTo(10, 6)
    expect(sceneMaxOrbitDistance(smallRecord, false)).toBe(100)
  })

  test('invalidates scene bounds when a mutable record or versioned draft is edited in place', () => {
    const shortWall = makeWall([0, 0], [2, 0])
    const longWall = { ...shortWall, end: [200, 0] } as AnyNode
    const freshLongOrbit = sceneMaxOrbitDistance({ [longWall.id]: longWall })
    expect(freshLongOrbit).toBeGreaterThan(100)

    const mutableRecord: Record<string, AnyNode> = { [shortWall.id]: shortWall }
    expect(computeSceneBounds3D(mutableRecord)?.max[0]).toBe(2)
    expect(sceneMaxOrbitDistance(mutableRecord)).toBe(100)

    mutableRecord[shortWall.id] = longWall
    expect(computeSceneBounds3D(mutableRecord)?.max[0]).toBe(200)
    expect(sceneMaxOrbitDistance(mutableRecord)).toBe(freshLongOrbit)

    const draft = editRecord(
      documentNodes(
        node('wall', 'wall_doc_draft', {
          containedIn: null,
          shapeSource: { kind: 'native', recipeId: 'wall' },
          params: {},
          links: [],
          start: [0, 0],
          end: [2, 0],
          thickness: 0.2,
          height: 3,
          frontSide: 'unknown',
          backSide: 'unknown',
        }),
      ),
    )
    expect(computeSceneBounds3D(draft)?.max[0]).toBe(2)
    expect(sceneMaxOrbitDistance(draft)).toBe(100)

    draft.wall_doc_draft = { ...draft.wall_doc_draft!, end: [200, 0] } as AnyNode
    expect(computeSceneBounds3D(draft)?.max[0]).toBe(200)
    expect(sceneMaxOrbitDistance(draft)).toBe(freshLongOrbit)

    // Nested child drafts must observe parent writes, and mutating a draft entry's array in place
    // must not return stale cached bounds.
    const childDraft = editRecord(draft)
    expect(computeSceneBounds3D(childDraft)?.max[0]).toBe(200)
    draft.wall_doc_draft = { ...draft.wall_doc_draft!, end: [15, 0] } as AnyNode
    expect(computeSceneBounds3D(childDraft)?.max[0]).toBe(15)

    const mutableWall = { ...draft.wall_doc_draft!, end: [15, 0] as [number, number] }
    draft.wall_doc_draft = mutableWall as unknown as AnyNode
    expect(computeSceneBounds3D(draft)?.max[0]).toBe(15)
    mutableWall.end[0] = 300
    expect(computeSceneBounds3D(draft)?.max[0]).toBe(300)
    expect(sceneMaxOrbitDistance(draft)).toBe(
      sceneMaxOrbitDistance({ [mutableWall.id]: mutableWall as unknown as AnyNode }),
    )
  })
})
