import { describe, expect, test } from 'bun:test'
import { BuildingNode } from '../schema/nodes/building'
import { ElementNode } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { StructuralGridNode } from '../schema/nodes/structural-grid'
import type { AnyNode, AnyNodeId } from '../schema/types'
import {
  cloneNodesInto,
  collectSubtree,
  nodeReferencesTarget,
  withoutSourceIdentity,
} from './subtree'

function makeNode(id: string, type: string, extra: Record<string, unknown> = {}): AnyNode {
  return {
    object: 'node',
    id,
    type,
    parentId: null,
    visible: true,
    metadata: {},
    ...extra,
  } as unknown as AnyNode
}

describe('collectSubtree', () => {
  test('returns null for missing root', () => {
    expect(collectSubtree({}, 'missing' as AnyNodeId)).toBeNull()
  })

  test('returns just the root for a leaf node', () => {
    const root = makeNode('shelf_1', 'shelf', { width: 1 })
    const sub = collectSubtree({ ['shelf_1' as AnyNodeId]: root }, 'shelf_1' as AnyNodeId)
    expect(sub?.root).toBe(root)
    expect(sub?.descendants).toEqual([])
  })

  test('walks descendants in BFS / declaration order', () => {
    const nodes: Record<AnyNodeId, AnyNode> = {
      ['shelf_1' as AnyNodeId]: makeNode('shelf_1', 'shelf', {
        position: [0, 0, 0],
        children: ['item_a', 'item_b'],
        width: 1,
      }),
      ['item_a' as AnyNodeId]: makeNode('item_a', 'item', {
        parentId: 'shelf_1',
        position: [0, 0, 0],
      }),
      ['item_b' as AnyNodeId]: makeNode('item_b', 'item', {
        parentId: 'shelf_1',
        position: [0.3, 0, 0],
      }),
    }
    const sub = collectSubtree(nodes, 'shelf_1' as AnyNodeId)
    expect(sub?.descendants.map((n) => n.id)).toEqual(['item_a', 'item_b'])
  })

  test('returned nodes are live references — no cloning', () => {
    const item = makeNode('item_a', 'item', { parentId: 'shelf_1', position: [0, 0, 0] })
    const nodes: Record<AnyNodeId, AnyNode> = {
      ['shelf_1' as AnyNodeId]: makeNode('shelf_1', 'shelf', { children: ['item_a'] }),
      ['item_a' as AnyNodeId]: item,
    }
    const sub = collectSubtree(nodes, 'shelf_1' as AnyNodeId)
    expect(sub?.descendants[0]).toBe(item)
  })
})

describe('cloneNodesInto', () => {
  test('clones a single root with fresh id and supplied position', () => {
    const original = makeNode('door_orig', 'door', {
      position: [1, 2, 3],
      wallId: 'wall_x',
      width: 0.9,
    })
    const { rootId, nodes } = cloneNodesInto([original], {
      rootId: 'door_orig' as AnyNodeId,
      position: [10, 0, -4],
    })
    expect(nodes).toHaveLength(1)
    const cloned = nodes[0] as any
    expect(cloned.id).toBe(rootId)
    expect(cloned.id).not.toBe('door_orig')
    expect(cloned.id.startsWith('door_')).toBe(true)
    expect(cloned.position).toEqual([10, 0, -4])
    expect(cloned.width).toBe(0.9)
    // cloneNodesInto is host-ref-agnostic — wallId is preserved
    // verbatim. Stripping is the caller's job (see getHostRefFields).
    expect(cloned.wallId).toBe('wall_x')
  })

  test('preserves root position when none is supplied', () => {
    const original = makeNode('shelf_orig', 'shelf', { position: [5, 0, 5] })
    const { nodes } = cloneNodesInto([original], { rootId: 'shelf_orig' as AnyNodeId })
    expect((nodes[0] as any).position).toEqual([5, 0, 5])
  })

  test('preserves parent/child subtree with remapped ids and relative positions', () => {
    const shelf = makeNode('shelf_1', 'shelf', {
      position: [5, 0, 5],
      children: ['item_a', 'item_b'],
    })
    const itemA = makeNode('item_a', 'item', { parentId: 'shelf_1', position: [0, 0, 0] })
    const itemB = makeNode('item_b', 'item', { parentId: 'shelf_1', position: [0.3, 0, 0] })

    const { rootId, nodes: out } = cloneNodesInto([shelf, itemA, itemB], {
      rootId: 'shelf_1' as AnyNodeId,
      position: [99, 0, -99],
    })
    expect(out).toHaveLength(3)
    const root = out[0] as any
    expect(root.id).toBe(rootId)
    expect(root.id).not.toBe('shelf_1')
    expect(root.position).toEqual([99, 0, -99])
    // Root's children rewritten to fresh ids; descendants' parentIds
    // point at the new root id.
    const ids = new Set(out.map((n) => (n as any).id))
    expect(root.children).toHaveLength(2)
    for (const cid of root.children) expect(ids.has(cid)).toBe(true)
    for (let i = 1; i < out.length; i += 1) {
      const desc = out[i] as any
      expect(desc.parentId).toBe(rootId)
      expect(Array.isArray(desc.position)).toBe(true)
    }
    expect((out[1] as any).position).toEqual([0, 0, 0])
    expect((out[2] as any).position).toEqual([0.3, 0, 0])
  })

  for (const outside of [false, true])
    test(`offset copies move level-space and bound descendants, including frozen bindings (outside=${outside})`, () => {
      const building = BuildingNode.parse({})
      const other = BuildingNode.parse({})
      const level = LevelNode.parse({ parentId: building.id })
      const destination = LevelNode.parse({ parentId: other.id })
      const axis = StructuralGridNode.parse({ parentId: level.id, start: [0, 0], end: [10, 0] })
      const root = ElementNode.parse({
        bimClass: 'building-element-proxy',
        parentId: level.id,
        containedIn: level.id,
        position: [2, 1, 3],
        base: { target: level.id, offset: 1 },
        planBinding: { primary: { target: axis.id, offset: 3 }, along: 2 },
      })
      const bound = ElementNode.parse({
        bimClass: root.bimClass,
        parentId: root.id,
        containedIn: level.id,
        partOf: { assemblyId: root.id, partId: 'bound' },
        position: [4, 2, 5],
        planBinding: { primary: { target: axis.id, offset: 5 }, along: 4 },
      })
      const levelSpace = ElementNode.parse({
        bimClass: root.bimClass,
        parentId: level.id,
        containedIn: level.id,
        position: [3, 0, 1],
      })
      const relative = ElementNode.parse({
        bimClass: root.bimClass,
        parentId: root.id,
        containedIn: level.id,
        partOf: { assemblyId: root.id, partId: 'relative' },
        position: [0.5, 0.25, 1],
      })
      root.children = [bound.id, levelSpace.id, relative.id]
      const sources = [root, bound, levelSpace, relative]
      const before = structuredClone(sources)
      const scene = new Map(
        [building, other, level, destination, axis, ...sources].map((node) => [node.id, node]),
      )
      const result = cloneNodesInto(
        sources,
        { rootId: root.id, parentId: outside ? destination.id : level.id, position: [6, 2.5, 1] },
        (id) => scene.get(id),
      )
      const copies = result.nodes as ElementNode[]
      expect(copies.map((node) => node.position)).toEqual([
        [6, 2.5, 1],
        // A part bound only in plan keeps its parent-local height: it follows its parent.
        [8, 2, 3],
        [7, 1.5, -1],
        relative.position,
      ])
      if (outside) {
        expect(copies[0]!.planBinding).toBeUndefined()
        expect(copies[1]!.planBinding).toBeUndefined()
      } else {
        expect(copies[1]!.planBinding).toMatchObject({
          primary: { target: axis.id, offset: 3 },
          along: 8,
        })
      }
      expect(sources).toEqual(before)
    })

  test('remaps associative measurement references inside the cloned subtree', () => {
    const wall = makeNode('wall_1', 'wall', { parentId: 'level_1' })
    const measurement = makeNode('measurement_1', 'measurement', {
      parentId: 'level_1',
      measurement: {
        kind: 'distance',
        points: [
          {
            kind: 'feature',
            reference: { nodeId: 'wall_1', featureId: 'wall:start' },
            fallback: [0, 0, 0],
          },
          [1, 0, 0],
        ],
      },
    })
    const result = cloneNodesInto([wall, measurement], {
      rootId: 'wall_1' as AnyNodeId,
    })
    const clonedMeasurement = result.nodes.find((node) => node.type === 'measurement')

    expect(clonedMeasurement?.type).toBe('measurement')
    if (
      clonedMeasurement?.type === 'measurement' &&
      clonedMeasurement.measurement.kind === 'distance'
    ) {
      const anchor = clonedMeasurement.measurement.points[0]
      expect(Array.isArray(anchor)).toBe(false)
      if (anchor && !Array.isArray(anchor)) {
        expect(anchor.reference.nodeId).toBe(result.idMap.get('wall_1' as AnyNodeId)!)
      }
    }
  })

  test('remaps associative construction-dimension anchors inside the cloned subtree', () => {
    const wall = makeNode('wall_1', 'wall', { parentId: 'level_1' })
    const dimension = makeNode('construction-dimension_1', 'construction-dimension', {
      parentId: 'level_1',
      anchors: [
        {
          kind: 'feature',
          reference: { nodeId: 'wall_1', featureId: 'wall:start' },
          fallback: [0, 0, 0],
        },
        [1, 0, 0],
        {
          kind: 'feature',
          reference: { nodeId: 'wall_1', featureId: 'wall:end' },
          fallback: [2, 0, 0],
        },
      ],
      baseline: { origin: [0, 1], direction: [1, 0] },
      chainMode: 'continuous',
    })
    const result = cloneNodesInto([wall, dimension], {
      rootId: 'wall_1' as AnyNodeId,
    })
    const clonedDimension = result.nodes.find((node) => node.type === 'construction-dimension')

    expect(clonedDimension?.type).toBe('construction-dimension')
    if (clonedDimension?.type === 'construction-dimension') {
      const anchor = clonedDimension.anchors[0]
      expect(Array.isArray(anchor)).toBe(false)
      if (anchor && !Array.isArray(anchor)) {
        expect(anchor.reference.nodeId).toBe(result.idMap.get('wall_1' as AnyNodeId)!)
      }
      const lastAnchor = clonedDimension.anchors[2]
      expect(Array.isArray(lastAnchor)).toBe(false)
      if (lastAnchor && !Array.isArray(lastAnchor)) {
        expect(lastAnchor.reference.nodeId).toBe(result.idMap.get('wall_1' as AnyNodeId)!)
      }
    }
  })

  test('remaps a construction dimension foundation controller when both are cloned', () => {
    const controller = makeNode('construction-dimension_foundation', 'construction-dimension', {
      parentId: 'level_1',
      anchors: [
        [0, 0, 0],
        [4, 0, 0],
      ],
      baseline: { origin: [0, 1], direction: [1, 0] },
      drawingType: 'foundation-plan',
    })
    const dependent = makeNode('construction-dimension_floor', 'construction-dimension', {
      parentId: 'level_1',
      anchors: [
        [0, 0, 0],
        [1, 0, 0],
      ],
      baseline: { origin: [0, 1], direction: [1, 0] },
      controllingDimensionId: controller.id,
    })

    const result = cloneNodesInto([controller, dependent], {
      rootId: controller.id as AnyNodeId,
    })
    const clonedDependent = result.nodes.find(
      (node) => node.id === result.idMap.get(dependent.id as AnyNodeId),
    )

    expect(clonedDependent?.type).toBe('construction-dimension')
    if (clonedDependent?.type === 'construction-dimension') {
      expect(clonedDependent.controllingDimensionId).toBe(
        result.idMap.get(
          controller.id as AnyNodeId,
        ) as typeof clonedDependent.controllingDimensionId,
      )
    }
  })

  test('parents the cloned root under opts.parentId when supplied', () => {
    const orig = makeNode('shelf_1', 'shelf', { parentId: 'level_old' })
    const { nodes } = cloneNodesInto([orig], {
      rootId: 'shelf_1' as AnyNodeId,
      parentId: 'level_new' as AnyNodeId,
    })
    expect((nodes[0] as any).parentId).toBe('level_new')
  })

  test('two clones produce disjoint id sets', () => {
    const orig = makeNode('shelf_1', 'shelf', {
      position: [0, 0, 0],
      children: ['item_a'],
    })
    const child = makeNode('item_a', 'item', { parentId: 'shelf_1', position: [0, 0, 0] })
    const first = cloneNodesInto([orig, child], { rootId: 'shelf_1' as AnyNodeId })
    const second = cloneNodesInto([orig, child], { rootId: 'shelf_1' as AnyNodeId })
    const idsA = new Set(first.nodes.map((n) => (n as any).id))
    const idsB = new Set(second.nodes.map((n) => (n as any).id))
    for (const id of idsA) expect(idsB.has(id)).toBe(false)
  })

  test('throws if rootId is missing from the input array', () => {
    const orig = makeNode('shelf_1', 'shelf', {})
    expect(() => cloneNodesInto([orig], { rootId: 'shelf_other' as AnyNodeId })).toThrow(/rootId/)
  })
})

describe('withoutSourceIdentity (preset save, D5)', () => {
  const wallProvenance = {
    refs: [{ ns: 'al', id: 'ground-exterior-01' }],
    lineage: { op: 'split', fromIds: ['wall_before'] },
  }
  const windowProvenance = {
    refs: [
      { ns: 'al', id: 'roof-native-134755-83', role: 'absorbed' },
      { ns: 'al', id: 'roof-native-135186-86', role: 'absorbed' },
    ],
  }
  const imported = (): Record<AnyNodeId, AnyNode> => ({
    ['level_l' as AnyNodeId]: makeNode('level_l', 'level', { children: ['wall_a'] }),
    ['wall_a' as AnyNodeId]: makeNode('wall_a', 'wall', {
      parentId: 'level_l',
      children: ['window_a'],
      metadata: { sourceIds: ['ground-exterior-01'], expressID: 42 },
      provenance: wallProvenance,
    }),
    ['window_a' as AnyNodeId]: makeNode('window_a', 'window', {
      parentId: 'wall_a',
      wallId: 'wall_a',
      provenance: windowProvenance,
    }),
  })

  test('an imported node saved as a preset and placed again claims no source element', () => {
    const scene = imported()
    const subtree = collectSubtree(scene, 'wall_a' as AnyNodeId)!
    const stored = JSON.stringify({
      root: withoutSourceIdentity(subtree.root),
      descendants: subtree.descendants.map(withoutSourceIdentity),
    })

    const preset = JSON.parse(stored) as { root: AnyNode; descendants: AnyNode[] }
    const placed = cloneNodesInto([preset.root, ...preset.descendants], {
      rootId: preset.root.id,
      parentId: 'level_l' as AnyNodeId,
    })
    expect(placed.nodes).toHaveLength(2)
    for (const node of placed.nodes) expect(Object.hasOwn(node, 'provenance')).toBe(false)
    // The saved-from nodes keep their identity.
    expect((scene['wall_a' as AnyNodeId] as any).provenance).toEqual(wallProvenance)
    expect((scene['window_a' as AnyNodeId] as any).provenance).toEqual(windowProvenance)
  })

  test('drops the importer source ids too and keeps every other field, IFC ids included', () => {
    const wall = imported()['wall_a' as AnyNodeId]!
    const { provenance: _, ...rest } = wall as AnyNode & { provenance?: unknown }
    // `metadata.sourceIds[]` is a `source` row the inventory strips on preset; `expressID` keeps.
    expect(withoutSourceIdentity(wall)).toEqual({ ...rest, metadata: { expressID: 42 } } as AnyNode)
  })
})

describe('nodeReferencesTarget', () => {
  const slabId = 'slab_legacy'

  test('detects every inventoried node reference targeting a slab, including lean-to hostSlabId', () => {
    expect(
      nodeReferencesTarget(makeNode('wall_1', 'wall', { parentId: slabId }), slabId, 'slab'),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('wall_2', 'wall', { parentId: 'lvl0', supportSlabId: slabId }),
        slabId,
        'slab',
      ),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('stair_1', 'stair', { parentId: 'lvl0', deckSlabId: slabId }),
        slabId,
        'slab',
      ),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('stair_2', 'stair', { parentId: 'lvl0', destinationSurfaceId: slabId }),
        slabId,
        'slab',
      ),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('fence_1', 'fence', { parentId: 'lvl0', supportSurfaceNodeId: slabId }),
        slabId,
        'slab',
      ),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('leanto_1', 'lean-to-extension', { parentId: 'lvl0', hostSlabId: slabId }),
        slabId,
        'slab',
      ),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('zone_1', 'zone', { parentId: 'lvl0', floor: { sourceSlabId: slabId } }),
        slabId,
        'slab',
      ),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('opening_1', 'floor-opening', {
          parentId: 'lvl0',
          legacyPlateCuts: { [slabId]: [] },
        }),
        slabId,
        'slab',
      ),
    ).toBe(true)
    expect(
      nodeReferencesTarget(
        makeNode('item_1', 'item', { parentId: 'lvl0', metadata: { balcony: { id: slabId } } }),
        slabId,
        'slab',
      ),
    ).toBe(true)
  })

  test('ignores self, children[] arrays, authorScene bookkeeping, and non-slab targetKinds', () => {
    expect(nodeReferencesTarget(makeNode(slabId, 'slab', {}), slabId, 'slab')).toBe(false)
    expect(
      nodeReferencesTarget(makeNode('lvl0', 'level', { children: [slabId] }), slabId, 'slab'),
    ).toBe(false)
    expect(
      nodeReferencesTarget(
        makeNode('lvl0', 'level', { metadata: { authorSceneWritten: { ids: [slabId] } } }),
        slabId,
        'slab',
      ),
    ).toBe(false)
    expect(
      nodeReferencesTarget(
        makeNode('door_1', 'door', { parentId: 'lvl0', wallId: slabId }),
        slabId,
        'slab',
      ),
    ).toBe(false)
  })
})

test('an offset copy keeps a height-bound part on its assembly in plan', () => {
  const building = BuildingNode.parse({})
  const level = LevelNode.parse({ parentId: building.id })
  const root = ElementNode.parse({
    bimClass: 'building-element-proxy',
    parentId: level.id,
    containedIn: level.id,
    position: [2, 0, 3],
  })
  const part = ElementNode.parse({
    bimClass: root.bimClass,
    parentId: root.id,
    containedIn: level.id,
    partOf: { assemblyId: root.id, partId: 'leg' },
    position: [0.5, 0.25, 1],
    base: { target: level.id, offset: 0.25 },
  })
  root.children = [part.id]
  const scene = new Map([building, level, root, part].map((node) => [node.id, node]))
  const result = cloneNodesInto(
    [root, part],
    { rootId: root.id, parentId: level.id, position: [6, 1, 3] },
    (id) => scene.get(id),
  )
  const copy = result.nodes[1] as ElementNode
  expect(copy.position[0]).toBe(0.5)
  expect(copy.position[2]).toBe(1)
  expect(copy.base?.offset).toBe(1.25)
})
