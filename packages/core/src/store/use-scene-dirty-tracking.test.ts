import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { nodeRegistry } from '../registry/registry'
import type { AnyNodeDefinition } from '../registry/types'
import { BuildingNode, ColumnNode, LevelNode, StructuralGridNode } from '../schema'
import type { AnyNode, AnyNodeId } from '../schema/types'
import useLiveNodeOverrides from './use-live-node-overrides'
import useScene, { applySceneOperationPatch } from './use-scene'

const untrackedDef = {
  kind: 'test-untracked',
  schemaVersion: 1,
  schema: {} as never,
  category: 'furnishing',
  defaults: () => ({}),
  capabilities: {},
  dirtyTracking: false,
} as unknown as AnyNodeDefinition

const trackedDef = {
  ...untrackedDef,
  kind: 'test-tracked',
  dirtyTracking: undefined,
} as unknown as AnyNodeDefinition

const UNTRACKED = 'item_untracked' as AnyNodeId
const TRACKED = 'item_tracked' as AnyNodeId
const UNREGISTERED = 'item_unregistered' as AnyNodeId

const makeNode = (id: AnyNodeId, type: string): AnyNode =>
  ({
    object: 'node',
    id,
    type,
    parentId: null,
    visible: true,
    metadata: {},
    children: [],
  }) as unknown as AnyNode

describe('dirty tracking', () => {
  beforeEach(() => {
    if (!nodeRegistry.has(untrackedDef.kind)) nodeRegistry._register(untrackedDef)
    if (!nodeRegistry.has(trackedDef.kind)) nodeRegistry._register(trackedDef)
    useScene.getState().unloadScene()
    useScene.setState({ readOnly: false })
    useScene.setState({
      nodes: {
        [UNTRACKED]: makeNode(UNTRACKED, 'test-untracked'),
        [TRACKED]: makeNode(TRACKED, 'test-tracked'),
        [UNREGISTERED]: makeNode(UNREGISTERED, 'unregistered-kind'),
      },
      rootNodeIds: [UNTRACKED, TRACKED, UNREGISTERED],
      collections: {},
    } as never)
    useScene.temporal.getState().clear()
  })

  afterEach(() => {
    useScene.getState().unloadScene()
    useScene.temporal.getState().clear()
  })

  // Membership asserts (not set size/equality): the scene store is a module
  // singleton, and subscribers leaked by other test files can add their own
  // dirty marks when `setState` fires.
  test.each(['authored', 'operation'] as const)(
    '%s grid axis move marks its resolved columns dirty',
    (path) => {
      const building = BuildingNode.parse({ id: 'building_dirty' })
      const axis = StructuralGridNode.parse({
        id: 'structural-grid_dirty',
        parentId: building.id,
        start: [0, 3],
        end: [10, 3],
      })
      const levels = [0, 1, 2].map((level) =>
        LevelNode.parse({ id: `level_dirty${level}`, level, parentId: building.id }),
      )
      const columns = levels.map((level, i) =>
        ColumnNode.parse({
          id: `column_dirty${i}`,
          parentId: level.id,
          position: [2, 0, 3],
          planBinding: { primary: { target: axis.id, offset: 0 }, along: 2 },
        }),
      )
      useScene.setState({
        nodes: Object.fromEntries(
          [building, axis, ...levels, ...columns].map((node) => [node.id, node]),
        ),
        rootNodeIds: [building.id],
      })
      useScene.getState().dirtyNodes.clear()
      const data = { start: [0, 7], end: [10, 7] } as Partial<StructuralGridNode>
      if (path === 'authored') useScene.getState().updateNode(axis.id, data)
      else
        applySceneOperationPatch({
          nodeUpdates: [{ id: axis.id, data, removeFields: [] }],
          nodeCreates: [],
          nodeDeletes: [],
          materialChanges: [],
        })
      for (const col of columns) {
        expect((useScene.getState().nodes[col.id] as ColumnNode).position).toEqual([2, 0, 7])
        expect(useScene.getState().dirtyNodes.has(col.id)).toBe(true)
      }
    },
  )

  test('markDirty skips kinds whose definition opts out', () => {
    useScene.getState().markDirty(UNTRACKED)
    expect(useScene.getState().dirtyNodes.has(UNTRACKED)).toBe(false)
  })

  test('markDirty tracks kinds without the opt-out, registered or not', () => {
    useScene.getState().markDirty(TRACKED)
    useScene.getState().markDirty(UNREGISTERED)
    expect(useScene.getState().dirtyNodes.has(TRACKED)).toBe(true)
    expect(useScene.getState().dirtyNodes.has(UNREGISTERED)).toBe(true)
  })

  test('raw dirtyNodes.add applies the same consumer-kind guard as markDirty', () => {
    useScene.getState().dirtyNodes.add(UNTRACKED)
    useScene.getState().dirtyNodes.add(TRACKED)
    expect(useScene.getState().dirtyNodes.has(UNTRACKED)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(TRACKED)).toBe(true)
  })

  test('raw dirtyNodes.add accepts ids with no node yet', () => {
    const pending = 'item_pending_create' as AnyNodeId
    useScene.getState().dirtyNodes.add(pending)
    expect(useScene.getState().dirtyNodes.has(pending)).toBe(true)
  })

  test('undo clears dirty marks whose node no longer exists', async () => {
    const NEW = 'item_undone_away' as AnyNodeId
    // Tracked write: pushes the pre-write state (without NEW) onto pastStates.
    useScene.setState({
      nodes: { ...useScene.getState().nodes, [NEW]: makeNode(NEW, 'test-tracked') },
    } as never)
    useScene.getState().markDirty(NEW)
    expect(useScene.getState().dirtyNodes.has(NEW)).toBe(true)

    useScene.temporal.getState().undo()
    // The sweep runs in the temporal subscriber's microtask.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(useScene.getState().nodes[NEW]).toBeUndefined()
    expect(useScene.getState().dirtyNodes.has(NEW)).toBe(false)
  })

  test('deleteNodes removes deleted ids from the dirty set', () => {
    useScene.getState().markDirty(TRACKED)
    expect(useScene.getState().dirtyNodes.has(TRACKED)).toBe(true)
    useScene.getState().deleteNodes([TRACKED])
    expect(useScene.getState().nodes[TRACKED]).toBeUndefined()
    expect(useScene.getState().dirtyNodes.has(TRACKED)).toBe(false)
  })

  test('a node drawn from a live override rebuilds once the override goes, whoever clears it', () => {
    const overrides = useLiveNodeOverrides.getState()
    const dirty = () => useScene.getState().dirtyNodes
    overrides.set(TRACKED, { polygon: [[0, 0]], holes: [] })
    dirty().clear()
    // Updating the preview is the previewer's to mark; nothing is forced here.
    overrides.set(TRACKED, { polygon: [[1, 1]] })
    expect(dirty().has(TRACKED)).toBe(false)
    // Dropping one field rebuilds…
    overrides.clearFields(TRACKED, ['holes'])
    expect(dirty().has(TRACKED)).toBe(true)
    dirty().clear()
    // …and so does dropping the override, alone or with every other one.
    overrides.clear(TRACKED)
    expect(dirty().has(TRACKED)).toBe(true)
    dirty().clear()
    overrides.setMany([
      [TRACKED, { polygon: [] }],
      ['item_gone', { polygon: [] }],
    ])
    dirty().clear()
    overrides.clearAll()
    expect([...dirty()]).toEqual([TRACKED])
  })

  test('visibility updates mark dirty before the batched RAF callback', () => {
    let scheduled: ((time: number) => void) | null = null
    const previousRaf = globalThis.requestAnimationFrame
    const previousCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((callback: (time: number) => void) => {
      scheduled = callback
      return 1
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

    try {
      useScene.getState().updateNode(TRACKED, { visible: false })

      expect(scheduled).not.toBeNull()
      expect(useScene.getState().dirtyNodes.has(TRACKED)).toBe(true)
      ;(scheduled as ((time: number) => void) | null)?.(0)
    } finally {
      globalThis.requestAnimationFrame = previousRaf
      globalThis.cancelAnimationFrame = previousCancelRaf
    }
  })
})
