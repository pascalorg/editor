import { expect, test } from 'bun:test'
import {
  type AnyNode,
  DormerNode,
  getRoofSegmentSurfaceY,
  nodeRegistry,
  RoofSegmentNode,
  registerNode,
} from '@pascal-app/core'
import { roofThroughCut } from './roof-through-cut'

test('the pointer keeps to the roof across the hole its dormer cuts, and nowhere else', () => {
  const registry = nodeRegistry._snapshot()
  registerNode({
    kind: 'dormer',
    schemaVersion: 1,
    schema: DormerNode,
    category: 'structure',
    defaults: () => ({}),
    capabilities: {
      alignmentFootprint: (node: AnyNode) => {
        const { width, depth } = node as DormerNode
        return {
          shape: 'aabb',
          minX: -width / 2,
          maxX: width / 2,
          minZ: -depth / 2,
          maxZ: depth / 2,
        }
      },
    },
  } as never)
  try {
    const roof = RoofSegmentNode.parse({ roofType: 'gable', width: 10, depth: 8, pitch: 35 })
    const dormer = DormerNode.parse({ position: [1, 0, 2], width: 1.6, depth: 1.4 })
    const down = (x: number, z: number) =>
      roofThroughCut(roof, dormer, { origin: [x, 20, z], direction: [0, -1, 0] })
    const hit = down(1.5, 2.3)!
    expect(hit.feature).toBe('slope:front')
    expect(hit.point[1]).toBeCloseTo(getRoofSegmentSurfaceY(roof, 1.5, 2.3))
    expect(hit.distance).toBeCloseTo(20 - hit.point[1])
    expect(down(3, 2)).toBeNull()
    expect(down(1, -2)).toBeNull()
    // From below, the slope is not what is seen.
    expect(roofThroughCut(roof, dormer, { origin: [1, 0, 2], direction: [0, 1, 0] })).toBeNull()
  } finally {
    registry()
  }
})
