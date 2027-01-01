import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  applyHeightPatch,
  createTerrainField,
  encodeTerrainField,
  flattenPatch,
  planRampCreation,
  RampNode,
  type Ring,
  SiteNode,
  TerrainBreakNode,
  TerrainTileNode,
} from '@pascal-app/core'
import type { GeometryDetail, JsonValue, PlainGeometryResult } from '@pascal-app/core/geometry'
import {
  buildPlainTerrainBreakGeometry,
  buildPlainTerrainTileGeometry,
  createBuiltinGeometryBuilder,
  resolveTerrainGeometryDependenciesForNodes,
} from '../geometry'
import { getTerrainBreakGround, setTerrainBreakGround } from '../site/terrain-break-split'

const SITE = 'site_g'
const TILE = 'terrain-tile_g'
const square = (min: number, max: number): Ring => [
  [min, min],
  [max, min],
  [max, max],
  [min, max],
]

/** One tile, flat or with a mound in it, on a lot of this outline. */
function lot(
  points: Ring,
  { mound = true, line, left = 0.5 }: { mound?: boolean; line?: Ring; left?: number } = {},
) {
  const field = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
  const patch = flattenPatch(field, { minX: 8, minZ: 8, maxX: 18, maxZ: 18 }, 1.5)!
  const tile = TerrainTileNode.parse({
    id: TILE,
    parentId: SITE,
    ix: 0,
    iz: 0,
    heights: encodeTerrainField(mound ? applyHeightPatch(field, patch) : field).heights,
  })
  const site = SiteNode.parse({
    id: SITE,
    terrainVersion: 2,
    polygon: { type: 'polygon', points },
  })
  const nodes: Record<string, AnyNode> = { [SITE]: site, [TILE]: tile }
  if (line)
    nodes['terrain-break_g'] = TerrainBreakNode.parse({
      id: 'terrain-break_g',
      parentId: SITE,
      kind: 'retaining',
      line: [...line, line[0]!],
      left,
      right: 'ground',
    })
  return nodes
}

const ground = (nodes: Record<string, AnyNode>) =>
  createBuiltinGeometryBuilder(nodes)(nodes[TILE]!)!

type Corner = { x: number; y: number; z: number; normal: number[]; uv: number[] }

function* triangles({ parts }: PlainGeometryResult): Generator<[Corner, Corner, Corner]> {
  for (const { positions, normals, uvs, indices } of parts)
    for (let i = 0; i < indices!.length; i += 3)
      yield [0, 1, 2].map((k) => {
        const at = indices![i + k]!
        return {
          x: positions[at * 3]!,
          y: positions[at * 3 + 1]!,
          z: positions[at * 3 + 2]!,
          normal: [...normals!.subarray(at * 3, at * 3 + 3)],
          uv: [...uvs!.subarray(at * 2, at * 2 + 2)],
        }
      }) as [Corner, Corner, Corner]
}
const planArea = (result: PlainGeometryResult) =>
  [...triangles(result)].reduce(
    (sum, [a, b, c]) => sum + ((c.x - a.x) * (b.z - a.z) - (b.x - a.x) * (c.z - a.z)) / 2,
    0,
  )
/** The height of the ground over a place. */
function heightOf(result: PlainGeometryResult, x: number, z: number) {
  for (const [a, b, c] of triangles(result)) {
    const det = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z)
    if (Math.abs(det) < 1e-9) continue
    const u = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / det
    const v = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / det
    if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) return u * a.y + v * b.y + (1 - u - v) * c.y
  }
  return undefined
}

describe('the ground ends at the property line', () => {
  test.each([
    ['flat', false],
    ['shaped', true],
  ])('a lot inside one %s tile has nothing past it', (_, mound) => {
    const result = ground(lot(square(4, 22), { mound }))
    for (const corner of [...triangles(result)].flat()) {
      for (const value of [corner.x, corner.z]) {
        expect(value).toBeGreaterThanOrEqual(4)
        expect(value).toBeLessThanOrEqual(22)
      }
      // What the finish and the light read goes with the cut corners.
      expect(corner.uv[0]).toBeCloseTo(corner.x, 4)
      expect(corner.uv[1]).toBeCloseTo(corner.z, 4)
      expect(Math.hypot(...corner.normal)).toBeCloseTo(1, 4)
    }
    expect(planArea(result)).toBeCloseTo(18 * 18, 2)
    expect(heightOf(result, 13, 13)).toBeCloseTo(mound ? 1.5 : 0, 3)
    expect(heightOf(result, 5, 5)).toBeCloseTo(0, 3)
    expect(result.bounds.map((value) => Math.round(value * 1e3) / 1e3)).toEqual([
      4,
      0,
      4,
      22,
      mound ? 1.5 : 0,
      22,
    ])
  })

  test('a lot that turns back on itself keeps its bay open', () => {
    // A U, its bay from z = 10 up between x = 10 and 16, wound the other way round too.
    const u: Ring = [
      [4, 4],
      [22.3, 4],
      [22.3, 22.7],
      [16, 22.7],
      [16, 10],
      [10, 10],
      [10, 22.7],
      [4, 22.7],
    ]
    const area = 18.3 * 18.7 - 6 * 12.7
    for (const points of [u, [...u].reverse()]) {
      const result = ground(lot(points))
      expect(planArea(result)).toBeCloseTo(area, 1)
      expect(heightOf(result, 13, 16)).toBeUndefined()
      expect(heightOf(result, 9.5, 9.5)).toBeCloseTo(1.5, 3)
      expect(heightOf(result, 19, 20)).toBeCloseTo(0, 3)
    }
  })

  test('the opening of a ramp that leaves the lot stays open, and its soil stops at the line', () => {
    const nodes = lot(square(4, 22), { mound: false })
    const ramp = RampNode.parse({
      id: 'ramp_g',
      parentId: SITE,
      start: [12, 10],
      segments: [{ type: 'line', end: [28, 10] }],
      width: 3,
      endHeight: -2,
    })
    const { create = [], update = [] } = planRampCreation(ramp, nodes)
    for (const { node } of create) nodes[node.id] = node as AnyNode
    for (const { id, data } of update) nodes[id] = { ...nodes[id], ...data } as AnyNode
    const result = ground(nodes)
    const corners = [...triangles(result)].flat()
    expect(Math.max(...corners.map(({ x }) => x))).toBeCloseTo(22, 4)
    expect(heightOf(result, 18, 10)).toBeUndefined()
    expect(heightOf(result, 18, 14)).toBeCloseTo(0, 3)
    // The soil beside the roadway stands upright, along it as far as the line.
    const upright = corners.filter(({ normal }) => Math.abs(normal[1]!) < 1e-6)
    expect(Math.max(...upright.map(({ x }) => x))).toBeCloseTo(22, 4)
    expect(Math.min(...upright.map(({ y }) => y))).toBeLessThan(-0.8)
  })

  test('a lot that covers its tile leaves the mesh of it alone', () => {
    const whole = ground(lot(square(0, 32)))
    expect(whole.parts[0]!.bufferHash).toBe(ground(lot(square(-5, 40))).parts[0]!.bufferHash!)
  })
})

describe('the ground is tiled by the metre (E-009)', () => {
  const far = square(28, 30)
  const shading = getTerrainBreakGround()
  afterEach(() => setTerrainBreakGround(shading))

  for (const [name, mound] of [
    ['one quad', false],
    ['samples', true],
  ] as const)
    for (const [broken, line] of [
      ['without a break', undefined],
      ['with one', far],
    ] as const)
      for (const mode of ['faceted', 'smooth'] as const)
        test.each(['high', 'low'] as GeometryDetail[])(
          `${name}, ${broken}, ${mode}, at %s detail`,
          (detail) => {
            setTerrainBreakGround(mode)
            const nodes = lot(square(0, 32), { mound, line })
            const result = buildPlainTerrainTileGeometry({
              node: nodes[TILE] as TerrainTileNode,
              deps: resolveTerrainGeometryDependenciesForNodes(
                nodes[TILE]!,
                nodes,
              ) as unknown as JsonValue,
              detail,
              depsVersion: 't',
            })
            const { positions, uvs } = result.parts[0]!
            for (let i = 0; i < uvs!.length / 2; i++) {
              expect(uvs![i * 2]).toBeCloseTo(positions[i * 3]!, 4)
              expect(uvs![i * 2 + 1]).toBeCloseTo(positions[i * 3 + 2]!, 4)
            }
            expect(Math.max(...uvs!)).toBeCloseTo(32, 4)
          },
        )
})

test('the same input is the same shape, whatever the page is set to shade', () => {
  const shading = getTerrainBreakGround()
  try {
    setTerrainBreakGround('faceted')
    const nodes = lot(square(0, 32), { line: square(20, 28) })
    const edge = nodes['terrain-break_g'] as TerrainBreakNode
    const resolved = () => resolveTerrainGeometryDependenciesForNodes(nodes[TILE]!, nodes)
    const sent = JSON.stringify(resolved())
    const shapes = () =>
      (['high', 'low'] as const).flatMap((detail) => {
        const input = { deps: JSON.parse(sent) as JsonValue, detail, depsVersion: 't' }
        return [
          buildPlainTerrainTileGeometry({ ...input, node: nodes[TILE] as TerrainTileNode }),
          buildPlainTerrainBreakGeometry({ ...input, node: edge }),
        ].map(({ geometryHash, parts }) => ({
          geometryHash,
          vertices: parts.map(({ positions }) => positions.length / 3),
        }))
      })
    const faceted = shapes()
    setTerrainBreakGround('smooth')
    expect(shapes()).toEqual(faceted)
    // The setting is an input: what is resolved under it is another shape, and says so.
    expect(JSON.stringify(resolved())).not.toBe(sent)
  } finally {
    setTerrainBreakGround(shading)
  }
})
