import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BlockNode,
  ColumnNode,
  capabilityOf,
  coreDefinitions,
  getFloorPlacedFootprints,
  isNodeDuplicable,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  nodeSlotDeclarations,
  SlabNode,
} from '@pascal-app/core'
import { PURE_CAPABILITIES } from '@pascal-app/core/registry'
import { builtinPlugin } from '../index'

test('hosted and headless operations see the same paint and copy rules', async () => {
  const restore = nodeRegistry._snapshot()
  try {
    const nodes: AnyNode[] = [
      ColumnNode.parse({ metadata: { managedByLeanTo: 'lean', leanToRole: 'post' } }),
      ColumnNode.parse({}),
      LevelNode.parse({}),
      BlockNode.parse({}),
      SlabNode.parse({
        polygon: [
          [0, 0],
          [4, 0],
          [0, 4],
        ],
      }),
    ]
    const answers = () =>
      nodes.map((node) => {
        const placement = capabilityOf(node, 'floorPlaced')
        return [
          isNodeDuplicable(node),
          nodeSlotDeclarations(node),
          capabilityOf(node, 'duplicateWith'),
          capabilityOf(node, 'sceneBounds')?.(node, 4, {}),
          capabilityOf(node, 'grid'),
          placement && getFloorPlacedFootprints(placement, node),
          capabilityOf(node, 'refs'),
          capabilityOf(node, 'hostRefFields'),
          capabilityOf(node, 'levelCopy'),
        ]
      })
    nodeRegistry._reset()
    const headless = answers()
    // A print host with just a slab renderer still frames a floor with no walls.
    const slab = builtinPlugin.nodes!.find((def) => def.kind === 'slab')!
    nodeRegistry._register({ ...slab, capabilities: {} })
    expect(answers()).toEqual(headless)
    nodeRegistry._reset()
    await loadPlugin(builtinPlugin)
    expect(answers()).toEqual(headless)
    expect(headless.map(([allowed]) => allowed)).toEqual([false, true, false, true, true])
  } finally {
    restore()
  }
})

test('every shipped schema declares its links to both hosts', () => {
  const missing: string[] = []
  for (const def of builtinPlugin.nodes ?? []) {
    if (!def.capabilities.refs?.some((ref) => ref.path === 'parentId')) missing.push(def.kind)
  }
  expect(missing).toEqual([])
})

test('a render definition says nothing of its own that a server has to know', () => {
  const own = (builtinPlugin.nodes ?? []).flatMap(({ kind, capabilities }) =>
    PURE_CAPABILITIES.filter(
      (key) =>
        capabilities[key] !== undefined && capabilities[key] !== coreDefinitions[kind]?.[key],
    ).map((key) => `${kind}.${key}`),
  )
  expect(own).toEqual([])
})
