import { createTerrainField, encodeTerrainField, type TerrainField } from '@pascal-app/core'
import { type AnyNode, SiteNode, TerrainBreakNode, TerrainTileNode } from '@pascal-app/core/schema'

/*
 * Scenes shaped like a large graded site (24 tiles, five retaining breaks), small enough
 * for a test: a 35 × 50 m lot on 3 × 3 tiles of 32 m, graded between −6 and 0 m with a gentle
 * noise, and breaks of each kind the authority supports. Deterministic: no random source, so the
 * buffers an old build made are the buffers this file's scenes make.
 */

type Point = [number, number]
export type TerrainLagScene = {
  name: string
  site: SiteNode
  nodes: Record<string, AnyNode>
}

const LOT: Point[] = [
  [-17.5, -25],
  [17.5, -25],
  [17.5, 25],
  [-17.5, 25],
]

const noise = (a: number, b: number) => {
  let h = (Math.imul(a + 1013, 374761393) ^ Math.imul(b + 7919, 668265263)) >>> 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

const groundHeight = (x: number, z: number) =>
  -3 +
  2.6 * Math.sin(x / 9) * Math.cos(z / 7) -
  0.4 * Math.sin((x + z) / 3.1) +
  0.05 * noise(Math.round(x * 2), Math.round(z * 2))

function tileHeights(ix: number, iz: number): TerrainField {
  const field = createTerrainField({
    origin: [ix * 32, iz * 32],
    spacing: 0.5,
    cols: 65,
    rows: 65,
    step: 0.01,
  })
  for (let row = 0; row < 65; row++)
    for (let col = 0; col < 65; col++)
      field.heights[row * 65 + col] = Math.round(
        groundHeight(ix * 32 + col * 0.5, iz * 32 + row * 0.5) / field.step,
      )
  return field
}

const ring = (x0: number, z0: number, x1: number, z1: number): Point[] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
  [x0, z0],
]

const RING_A = ring(-8.7, -5.5, -1.65, 4.45)
const RING_B = ring(-6, 12, 11, 20)
const RING_C = ring(11.2, 5.6, 14.8, 8.4)
const OPEN_LINE: Point[] = [
  [4, -40],
  [4, 40],
]

function terrainLagScene(
  name: string,
  options: {
    legacy?: boolean
    breaks?: { line: Point[]; left: number | 'ground'; right: number | 'ground' }[]
  } = {},
): TerrainLagScene {
  const { legacy = false, breaks = [] } = options
  const siteId = 'site_lag'
  const tileNodes = [-1, 0, 1].flatMap((iz) =>
    [-1, 0, 1].map((ix) =>
      TerrainTileNode.parse({
        id: `terrain-tile_${ix + 1}_${iz + 1}`,
        parentId: siteId,
        ix,
        iz,
        level: 0,
        step: 0.01,
        heights: encodeTerrainField(tileHeights(ix, iz)).heights,
      }),
    ),
  )
  const breakNodes = breaks.map((entry, index) =>
    TerrainBreakNode.parse({
      id: `terrain-break_${index}`,
      parentId: siteId,
      kind: 'retaining',
      line: entry.line,
      left: entry.left,
      right: entry.right,
    }),
  )
  let terrain: ReturnType<typeof encodeTerrainField> | undefined
  if (legacy) {
    const base = createTerrainField({
      origin: [-16, -16],
      spacing: 0.5,
      cols: 65,
      rows: 65,
      step: 0.01,
    })
    for (let row = 0; row < 65; row++)
      for (let col = 0; col < 65; col++)
        base.heights[row * 65 + col] = Math.round(
          groundHeight(-16 + col * 0.5, -16 + row * 0.5) / 0.01,
        )
    terrain = encodeTerrainField(base)
  }
  const site = SiteNode.parse({
    terrainVersion: 2,
    id: siteId,
    polygon: { type: 'polygon', points: LOT },
    children: [...tileNodes, ...breakNodes].map((node) => node.id),
    ...(terrain ? { terrain } : {}),
  })
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [site, ...tileNodes, ...breakNodes].map((node) => [node.id, node]),
  )
  return { name, site, nodes }
}

/** The scenes the golden ground meshes and break faces were built from. */
export function terrainLagScenes(): TerrainLagScene[] {
  return [
    terrainLagScene('three rings, ground outside', {
      breaks: [
        { line: RING_A, left: -3.8, right: 'ground' },
        { line: RING_B, left: -4.7, right: 'ground' },
        { line: RING_C, left: -3.6, right: 'ground' },
      ],
    }),
    terrainLagScene('open break', { breaks: [{ line: OPEN_LINE, left: 2, right: 'ground' }] }),
    terrainLagScene('open break, ground on its left', {
      breaks: [{ line: OPEN_LINE, left: 'ground', right: -2.5 }],
    }),
    terrainLagScene('one ring, numeric both sides', {
      breaks: [{ line: RING_B, left: -4.7, right: 1.2 }],
    }),
    terrainLagScene('legacy, tiles and rings', {
      legacy: true,
      breaks: [
        { line: RING_A, left: -3.8, right: 'ground' },
        { line: RING_C, left: -3.6, right: 'ground' },
      ],
    }),
  ]
}
