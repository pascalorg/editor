import { expect, test } from 'bun:test'
import {
  type AnyNode,
  applyHeightPatch,
  createTerrainField,
  encodeTerrainField,
  flattenPatch,
  planRampCreation,
  RampNode,
  SiteNode,
  TerrainBreakNode,
  TerrainTileNode,
} from '@pascal-app/core'
import {
  type JsonValue,
  type PlainGeometryResult,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Vector3,
} from 'three'
import {
  buildPlainTerrainBreakGeometry,
  buildPlainTerrainTileGeometry,
  createBuiltinGeometryBuilder,
  resolveTerrainGeometryDependenciesForNodes,
} from './geometry'
import { buildRampGeometry } from './ramp/geometry'

const SITE = 'site_g'
const RAMP = 'ramp_g'
const BREAK = 'terrain-break_g'

/** A lot with a hollow in one corner, a wall that holds up half a metre, and a ramp going down. */
function lot(): Record<string, AnyNode> {
  const tileField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
  const hollow = { minX: 2, minZ: 20, maxX: 8, maxZ: 28 }
  const tile = TerrainTileNode.parse({
    id: 'terrain-tile_g',
    parentId: SITE,
    ix: 0,
    iz: 0,
    heights: encodeTerrainField(applyHeightPatch(tileField, flattenPatch(tileField, hollow, -0.7)!))
      .heights,
  })
  const wall = TerrainBreakNode.parse({
    id: BREAK,
    parentId: SITE,
    kind: 'retaining',
    line: [
      [20, 20],
      [28, 20],
      [28, 28],
      [20, 28],
      [20, 20],
    ],
    left: 0.5,
    right: 'ground',
  })
  const site = SiteNode.parse({
    id: SITE,
    terrainVersion: 2,
    children: [tile.id, wall.id],
    polygon: {
      type: 'polygon',
      points: [
        [0, 0],
        [32, 0],
        [32, 32],
        [0, 32],
      ],
    },
  })
  const nodes: Record<string, AnyNode> = { [SITE]: site, [tile.id]: tile, [wall.id]: wall }
  const ramp = RampNode.parse({
    id: RAMP,
    parentId: SITE,
    start: [6, 8],
    segments: [{ type: 'line', end: [16, 8] }],
    width: 3,
    endHeight: -1,
    retainingHeight: 0.3,
  })
  const { create = [], update = [] } = planRampCreation(ramp, nodes)
  for (const { node } of create) nodes[node.id] = node as AnyNode
  for (const { id, data } of update) nodes[id] = { ...nodes[id], ...data } as AnyNode
  return nodes
}

const nodes = lot()
const tileId = Object.keys(nodes).find((id) => nodes[id]!.type === 'terrain-tile')!
const kinds = [
  ['ramp', RAMP, ['surface', 'edge', 'retaining']],
  ['terrain-break', BREAK, ['face']],
  ['terrain-tile', tileId, ['ground']],
] as const

/** The height of the topmost face over a place. */
function topOf(result: PlainGeometryResult, x: number, z: number) {
  const meshes = result.parts.map((part) => {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
    if (part.indices) geometry.setIndex(new BufferAttribute(part.indices, 1))
    return new Mesh(geometry, new MeshBasicMaterial({ side: DoubleSide }))
  })
  const ray = new Raycaster(new Vector3(x, 50, z), new Vector3(0, -1, 0))
  return ray.intersectObjects(meshes, false)[0]?.point.y
}

test.each(kinds)('%s has a shape without a viewer, the same each time', (_, id, slots) => {
  const result = createBuiltinGeometryBuilder(nodes)(nodes[id]!)!
  expect(result.parts.length).toBeGreaterThan(0)
  for (const part of result.parts) expect(part.positions.length).toBeGreaterThan(0)
  expect(() => validateGeometryResult(result)).not.toThrow()
  expect(result.materialSlots.map(({ slotId }) => slotId)).toEqual([...slots])
  expect(new Set(result.parts.map(({ materialSlot }) => materialSlot))).toEqual(new Set(slots))

  const copy = JSON.parse(JSON.stringify(nodes)) as typeof nodes
  const again = createBuiltinGeometryBuilder(copy)(copy[id]!)!
  expect(again.geometryHash).toBe(result.geometryHash)
  expect(again.parts.map(({ bufferHash }) => bufferHash)).toEqual(
    result.parts.map(({ bufferHash }) => bufferHash),
  )
})

test('the shape is what the hash tells of, and not the paint', () => {
  const hashOf = (id: string, change: object) => {
    const changed = { ...nodes, [id]: { ...nodes[id], ...change } as AnyNode }
    return createBuiltinGeometryBuilder(changed)(changed[id]!)!.geometryHash
  }
  for (const [, id, [slot]] of kinds)
    expect(hashOf(id, { slots: { [slot]: '#123456' } })).toBe(hashOf(id, {}))
  expect(hashOf(RAMP, { width: 2.5 })).not.toBe(hashOf(RAMP, {}))
  expect(hashOf(BREAK, { left: 0.8 })).not.toBe(hashOf(BREAK, {}))
})

test('paint is named for each slot, and a ramp is drawn from the same buffers', () => {
  const ramp = { ...nodes[RAMP], slots: { surface: '#123456' } } as RampNode
  const result = createBuiltinGeometryBuilder(nodes)(ramp)!
  expect(result.materialSlots[0]).toMatchObject({ slotId: 'surface', materialRef: '#123456' })
  const drawn = buildRampGeometry(ramp).children as Mesh[]
  expect(drawn.map(({ name, userData }) => [name, userData.slotId])).toEqual(
    result.parts.map(({ name, materialSlot }) => [name!, materialSlot]),
  )
  for (const [i, part] of result.parts.entries())
    expect(drawn[i]!.geometry.getAttribute('position').array).toEqual(part.positions)
})

test('the ground is shaped, and open under the ramp', () => {
  const build = createBuiltinGeometryBuilder(nodes)
  const ground = build(nodes[tileId]!)!
  expect(topOf(ground, 5, 24)).toBeCloseTo(-0.7, 3)
  expect(topOf(ground, 30, 4)).toBeCloseTo(0, 3)
  expect(topOf(ground, 24, 24)).toBeCloseTo(0.5, 3)
  expect(topOf(ground, 11, 8)).toBeUndefined()
  expect(topOf(build(nodes[RAMP]!)!, 11, 8)).toBeCloseTo(-0.5, 3)
  const face = build(nodes[BREAK]!)!
  expect([face.bounds[1], face.bounds[4]]).toEqual([0, 0.5])
})

test('a worker is sent plain data', () => {
  const deps = resolveTerrainGeometryDependenciesForNodes(nodes[tileId]!, nodes)
  const sent = JSON.parse(JSON.stringify(deps)) as JsonValue
  for (const [id, builder] of [
    [tileId, buildPlainTerrainTileGeometry],
    [BREAK, buildPlainTerrainBreakGeometry],
  ] as const) {
    const input = { node: nodes[id] as never, detail: 'high', depsVersion: 't' } as const
    expect(builder({ ...input, deps: sent }).geometryHash).toBe(
      builder({ ...input, deps: deps as unknown as JsonValue }).geometryHash,
    )
  }
})

test('a tile past the lot has no shape, and a ramp that is refused takes nothing down', () => {
  const far = { ...nodes[tileId], id: 'terrain-tile_far', ix: 5 } as AnyNode
  expect(createBuiltinGeometryBuilder({ ...nodes, [far.id]: far })(far)!.parts).toEqual([])
  const back = {
    ...nodes[RAMP],
    segments: [
      { type: 'line', end: [16, 8] },
      { type: 'line', end: [6, 8] },
    ],
  } as RampNode
  expect(createBuiltinGeometryBuilder(nodes)(back)!.parts).toEqual([])
})
