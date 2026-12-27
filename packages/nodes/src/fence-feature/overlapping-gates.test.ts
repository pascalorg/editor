import { expect, test } from 'bun:test'
import { FenceNode, type GeometryContext } from '@pascal-app/core'
import { buildFenceFloorplan } from '../fence/floorplan'
import { generateFenceSlotGeometries } from '../fence/geometry-parts'

const passage = (id: string, center: number, width: number) => ({
  id,
  kind: 'opening' as const,
  center,
  width,
  showPosts: false,
})
const context: GeometryContext = {
  resolve: () => undefined,
  children: [],
  siblings: [],
  parent: null,
}

// One inside the other, then one past the other's end.
for (const features of [
  [passage('narrow', 4, 1), passage('wide', 4.2, 4)],
  [passage('first', 3.2, 2), passage('second', 5.2, 2)],
])
  test(`the fence is cut for both of ${features.map(({ id }) => id).join(' and ')}, in 3D and in the plan`, () => {
    const fence = { ...FenceNode.parse({ start: [0, 0], end: [10, 0] }), features }
    const { base, rail } = generateFenceSlotGeometries(fence)
    for (const geometry of [base, rail]) {
      const position = geometry.getAttribute('position')
      const inside = Array.from({ length: position.count }, (_, i) => position.getX(i)).filter(
        (x) => x > 2.21 && x < 6.19,
      )
      expect(position.count).toBeGreaterThan(0)
      expect(inside).toEqual([])
    }
    // Each passage also has its own line to pick it by; the fence itself is what is not a group.
    const drawnFence = (features: ReturnType<typeof passage>[]) => {
      const plan = buildFenceFloorplan({ ...fence, features }, context)
      return plan?.kind === 'group' && plan.children.filter(({ kind }) => kind !== 'group')
    }
    expect(drawnFence(features)).toEqual(drawnFence([passage('one', 4.2, 4)]))
  })
