import { TerrainBreakNode } from '../../schema'
import { isolatedTriangleFlags } from '../terrain-break-planes'
import { terrainBreakSideAt } from '../terrain-breaks'
import { createTerrainField } from '../terrain-field'

/** 366 tiles against one 128-sided break that touches two of them. */
const TILES = 366
const ROUNDS = 5

const ring: [number, number][] = Array.from({ length: 128 }, (_, i) => {
  const angle = (i / 128) * Math.PI * 2
  const radius = i % 2 === 0 ? 18 : 11
  return [Math.cos(angle) * radius, Math.sin(angle) * radius]
})
ring.push([ring[0]![0], ring[0]![1]])
const mutable = TerrainBreakNode.parse({
  id: 'terrain-break_star',
  parentId: 'site_star',
  kind: 'retaining',
  line: ring,
  left: 2,
  right: 'ground',
})
const frozen: TerrainBreakNode = {
  ...mutable,
  line: Object.freeze(ring.map((point) => Object.freeze(point))) as TerrainBreakNode['line'],
}

function flagTiles(node: TerrainBreakNode) {
  const accepts = (x: number, z: number) => terrainBreakSideAt(node, x, z) === 'right'
  const start = performance.now()
  for (let i = 0; i < TILES; i++) {
    const origin: [number, number] = [((i % 20) - 10) * 32, (Math.floor(i / 20) - 10) * 32]
    isolatedTriangleFlags(
      createTerrainField({ origin, cols: 65, rows: 65, spacing: 0.5 }),
      accepts,
      [node],
    )
  }
  return performance.now() - start
}

const median = (node: TerrainBreakNode) => {
  flagTiles(node)
  return Array.from({ length: ROUNDS }, () => flagTiles(node)).sort((a, b) => a - b)[
    Math.floor(ROUNDS / 2)
  ]
}

console.log(JSON.stringify({ tiles: TILES, frozenMs: median(frozen), mutableMs: median(mutable) }))
