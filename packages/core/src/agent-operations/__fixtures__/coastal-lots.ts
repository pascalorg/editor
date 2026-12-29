import { expect } from 'bun:test'
import { z } from 'zod'
import { readTerrainFactsTool, terrainFactsOutput } from '../../agent-tools/terrain-facts'
import { shapeSiteTerrainTool, shapeTerrainOutput } from '../../agent-tools/terrain'
import { encodeTerrainField } from '../../lib/terrain-codec'
import { createTerrainField, heightAt } from '../../lib/terrain-field'
import { persistedTerrainFieldOf } from '../../lib/terrain-source-persisted'
import {
  type AnyNode,
  BlockNode,
  BuildingNode,
  ColumnNode,
  ItemNode,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
} from '../../schema'
import type { TerrainFacts } from '../terrain-facts-types'
import type { SceneNodes } from '../types'
import { type Pt, runTool } from './sloped-lots'

/**
 * A 160 x 160 m lot by the sea (x and z -80..80), its open water on +z unless a case says so, and
 * what a causeway scene stands in it: piers, a deck, a seawall, a boat. The building is at the
 * datum, so a height on its ground level is a height above the datum.
 */

export const HALF_M = 80
export const COAST_LOT: Pt[] = rect(-HALF_M, -HALF_M, HALF_M, HALF_M)
export const SOUTH_SEA = { levelM: 0, extent: 'coast', shoreDirection: 'south' } as const

export function rect(minX: number, minZ: number, maxX: number, maxZ: number): Pt[] {
  return [
    [minX, minZ],
    [maxX, minZ],
    [maxX, maxZ],
    [minX, maxZ],
  ]
}

export function coastalLot({
  water = SOUTH_SEA as Record<string, unknown> | null,
  ground,
  stands = [],
  buildingY = 0,
}: {
  water?: Record<string, unknown> | null
  ground?: (x: number, z: number) => number
  stands?: AnyNode[]
  buildingY?: number
} = {}): Record<string, AnyNode> {
  let terrain: ReturnType<typeof encodeTerrainField> | undefined
  if (ground) {
    const side = 2 * HALF_M + 1
    const field = createTerrainField({
      origin: [-HALF_M, -HALF_M],
      spacing: 1,
      cols: side,
      rows: side,
    })
    for (let row = 0; row < side; row++)
      for (let col = 0; col < side; col++)
        field.heights[row * side + col] = Math.round(
          ground(col - HALF_M, row - HALF_M) / field.step,
        )
    terrain = encodeTerrainField(field)
  }
  const nodes = [
    SiteNode.parse({
      terrainVersion: 2,
      id: 'site_coast',
      polygon: { type: 'polygon', points: COAST_LOT },
      children: ['building_coast'],
      ...(water ? { water } : {}),
      ...(terrain ? { terrain } : {}),
    }),
    BuildingNode.parse({
      id: 'building_coast',
      parentId: 'site_coast',
      position: [0, buildingY, 0],
      children: ['level_coast'],
    }),
    LevelNode.parse({
      id: 'level_coast',
      parentId: 'building_coast',
      level: 0,
      children: stands.map((node) => node.id),
    }),
    ...stands,
  ]
  return Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<string, AnyNode>
}

const on = 'level_coast'

/** A round bridge pier; `y` is what its position asks over the ground it rests on. */
export const pier = (id: string, [x, z]: Pt, y = 0, height = 4, name = 'Bridge pier') =>
  ColumnNode.parse({
    id: `column_${id}`,
    name,
    parentId: on,
    position: [x, y, z],
    height,
    radius: 0.6,
    width: 1.2,
    depth: 1.2,
  })

export const slab = (id: string, name: string, polygon: Pt[], topM: number, thickness: number) =>
  SlabNode.parse({ id: `slab_${id}`, name, parentId: on, polygon, elevation: topM, thickness })

export const block = (id: string, name: string, [x, z]: Pt, y: number, size: [number, number, number]) => {
  const [w, h, d] = size
  const vertices = [0, h].flatMap((at, layer) =>
    rect(-w / 2, -d / 2, w / 2, d / 2).map(([vx, vz], i) => ({
      id: `v${layer * 4 + i}`,
      position: [vx, at, vz],
    })),
  )
  const faces = [
    [3, 2, 1, 0],
    [4, 5, 6, 7],
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
  ].map((ring, i) => ({ id: `f${i}`, vertexIds: ring.map((v) => `v${v}`) }))
  const pairs = new Set(
    faces.flatMap(({ vertexIds: ring }) =>
      ring.map((from, i) => [from, ring[(i + 1) % ring.length]].sort().join(' ')),
    ),
  )
  const edges = [...pairs].map((pair) => ({ id: `e ${pair}`, vertexIds: pair.split(' ') }))
  return BlockNode.parse({
    id: `block_${id}`,
    name,
    parentId: on,
    position: [x, y, z],
    topology: { vertices, edges, faces },
  })
}

export const item = (id: string, name: string, [x, z]: Pt, y: number, size: [number, number, number]) =>
  ItemNode.parse({
    id: `item_${id}`,
    name,
    parentId: on,
    position: [x, y, z],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    asset: { id, category: 'outdoor', name, thumbnail: '', src: `/${id}.glb`, dimensions: size },
  })

export const wall = (id: string, name: string, start: Pt, end: Pt, height = 3) =>
  WallNode.parse({ id: `wall_${id}`, name, parentId: on, start, end, height })

/** A straight waterline across the lot at `z`, square to a southern sea. */
export const straightShore = (z: number): Pt[] => [
  [-HALF_M, z],
  [HALF_M, z],
]

/** The persisted ground at a site-frame point. */
export function seabedAt(nodes: SceneNodes): (x: number, z: number) => number {
  const field = persistedTerrainFieldOf(nodes.site_coast as SiteNode, nodes)
  return (x, z) => (field ? heightAt(field, x, z) : 0)
}

export type Nodes = Record<string, AnyNode>
type Coast = NonNullable<z.infer<z.ZodObject<typeof shapeTerrainOutput>>['coast']>

export const shapeInput = z.object(shapeSiteTerrainTool.input)
const shapeOutput = z.object(shapeTerrainOutput)
const factsInput = z.object(readTerrainFactsTool.input)
const factsOutput = z.object(terrainFactsOutput)

/** `shape_site_terrain` through its contract: what it takes parses, and it answers nothing unsaid. */
export function shape(nodes: Nodes, input: Record<string, unknown>): { nodes: Nodes; coast: Coast } {
  const out = runTool(nodes, 'shape_site_terrain', shapeInput.parse(input))
  const answer = shapeOutput.parse(out.result)
  expect(answer).toEqual(out.result as never)
  if (!answer.coast) throw new Error('no coast in the answer')
  return { nodes: out.nodes, coast: answer.coast }
}

export function facts(nodes: Nodes, input: Record<string, unknown> = {}): TerrainFacts {
  const { result } = runTool(nodes, 'read_terrain_facts', factsInput.parse(input))
  expect(factsOutput.parse(result)).toEqual(result as never)
  return result as unknown as TerrainFacts
}

const COASTAL = [
  'seabed_missing',
  'shore_abrupt',
  'structure_off_seabed',
  'structure_over_water',
  'boat_under_water',
  'water_as_solid',
]
export const coastalOpen = (nodes: Nodes, input = {}) =>
  facts(nodes, input)
    .open.filter(({ code }) => COASTAL.includes(code))
    .map(({ code, id }) => `${code}:${id}`)
    .sort()
export const statusOf = (nodes: Nodes, id: string) =>
  facts(nodes).coastal?.structures.find((each) => each.id === id)

export const shore = (nodes: Nodes, coast: Record<string, unknown> = {}, extra = {}) =>
  shape(nodes, { verb: 'shoreline', area: COAST_LOT, coast, ...extra })

/** Mainland to z = -20, a dredged channel, an island about z = 45. */
export function causeway(nodes: Nodes, seabedDepthM = 8): Nodes {
  const beach = shore(nodes, { shoreline: straightShore(-20), seabedDepthM })
  const channel = shape(beach.nodes, {
    verb: 'seabed',
    area: rect(-10, -5, 10, 25),
    coast: { seabedDepthM: seabedDepthM + 1 },
  })
  return shape(channel.nodes, {
    verb: 'island',
    area: { x: 0, z: 45, radiusM: 15 },
    coast: { seabedDepthM },
  }).nodes
}
