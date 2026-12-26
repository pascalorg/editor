import { expect, test } from 'bun:test'
import { nodeRegistry, registerNode } from '../registry/registry'
import { CeilingNode, ItemNode, SlabNode } from '../schema'
import { hostedCutterHoles } from './object-cuts'

test('a new publisher cuts only the named face on its host, once', () => {
  const restore = nodeRegistry._snapshot()
  try {
    const polygon = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ]
    for (const host of [SlabNode.parse({ polygon }), CeilingNode.parse({ polygon })]) {
      const child = ItemNode.parse({
        parentId: host.id,
        asset: {
          id: 'example',
          name: 'Example',
          category: 'test',
          src: '/test',
          thumbnail: '',
          dimensions: [1, 1, 1],
        },
      })
      const surfaceId = host.type === 'slab' ? 'top' : 'underside'
      registerNode({
        kind: 'item',
        schema: ItemNode,
        schemaVersion: 1,
        capabilities: {
          cuts: () =>
            [host.id, 'other'].map((nodeId) => ({
              host: { nodeId, surfaceId },
              shape: { kind: 'circle', center: [2, 2], radius: 1 },
              depth: 'through',
            })),
        },
      })
      const holes = hostedCutterHoles(host, { [child.id]: child, [host.id]: host })
      expect(holes).toHaveLength(1)
      expect(holes[0]![0]).toEqual([3, 2])
    }
  } finally {
    restore()
  }
})
