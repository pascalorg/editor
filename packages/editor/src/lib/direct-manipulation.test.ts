import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  hasRegistry3DMoveTool,
  isRegistryMovable,
  nodeRegistry,
  registerNode,
  TUNING,
} from '@pascal-app/core'
import { z } from 'zod'
import {
  canDirectMoveNode,
  EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY,
  pointerEventHitsEditorHandle,
  resolveDirectManipulationNode,
  resolveDirectRotationDragDelta,
  resolveMoveActionNode,
  shouldStartDirectMoveDrag,
  snapDirectRotationDelta,
} from './direct-manipulation'

function registerTestDefinition(kind: string, overrides: Partial<AnyNodeDefinition>) {
  if (nodeRegistry.has(kind)) return
  registerNode({
    kind,
    schemaVersion: 1,
    schema: z.object({ type: z.literal(kind) }) as never,
    category: 'structure',
    defaults: () => ({ type: kind }) as never,
    capabilities: {},
    renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
    ...overrides,
  } as AnyNodeDefinition)
}

describe('snapDirectRotationDelta', () => {
  test('snaps rotation deltas to the default angle increment', () => {
    expect(snapDirectRotationDelta(TUNING.turn.step * 0.49, false)).toBe(0)
    expect(snapDirectRotationDelta(TUNING.turn.step * 0.51, false)).toBeCloseTo(TUNING.turn.step)
    expect(snapDirectRotationDelta(TUNING.turn.step * -1.49, false)).toBeCloseTo(-TUNING.turn.step)
  })

  test('keeps the raw rotation delta while free-rotating', () => {
    const rawDelta = TUNING.turn.step * 0.42
    expect(snapDirectRotationDelta(rawDelta, true)).toBe(rawDelta)
  })
})

describe('resolveDirectRotationDragDelta', () => {
  test('maps horizontal pointer motion to the direct rotation delta direction', () => {
    const radiansPerPixel = TUNING.turn.step / 12

    expect(resolveDirectRotationDragDelta(100, 112, radiansPerPixel, false)).toBeCloseTo(
      -TUNING.turn.step,
    )
    expect(resolveDirectRotationDragDelta(100, 88, radiansPerPixel, false)).toBeCloseTo(
      TUNING.turn.step,
    )
  })

  test('keeps unsnapped drag deltas while free-rotating', () => {
    expect(resolveDirectRotationDragDelta(100, 103, 0.1, true)).toBeCloseTo(-0.3)
  })
})

describe('canDirectMoveNode', () => {
  // Accepts kinds with a 3D-mountable move tool (`movable` or
  // `affordanceTools.move`); floorplan-only movers (zone) are excluded.
  test('rejects floorplan-only move targets (no 3D tool mounts)', () => {
    const kind = 'direct-move-floorplan-only-test'
    registerTestDefinition(kind, { floorplanMoveTarget: {} as never })

    expect(canDirectMoveNode({ id: 'node_1', type: kind } as unknown as AnyNode)).toBe(false)
  })

  test('accepts a kind that only says where it goes, unless it stores no place', () => {
    const placement = { fit: (node: AnyNode) => ({ node }), goesOn: [{ facing: 'up' }] } as never
    registerTestDefinition('direct-move-placed-test', {
      placement,
      schema: z.object({
        type: z.literal('direct-move-placed-test'),
        position: z.array(z.number()),
      }) as never,
    })
    registerTestDefinition('direct-move-stays-test', { placement })
    registerTestDefinition('direct-move-opts-out-test', {
      placement: { family: 'draw-along-path' } as never,
      capabilities: { movable: false },
    })
    registerTestDefinition('direct-move-says-nothing-test', {
      placement: { family: 'draw-along-path' } as never,
      capabilities: { movable: undefined },
    })
    const placed = (type: string) => ({ id: 'node_1', type }) as unknown as AnyNode

    expect(canDirectMoveNode(placed('direct-move-placed-test'))).toBe(true)
    expect(isRegistryMovable('direct-move-placed-test')).toBe(true)
    expect(canDirectMoveNode(placed('direct-move-stays-test'))).toBe(false)
    expect(isRegistryMovable('direct-move-stays-test')).toBe(false)
    expect(canDirectMoveNode(placed('direct-move-opts-out-test'))).toBe(false)
    expect(isRegistryMovable('direct-move-opts-out-test')).toBe(false)
    expect(hasRegistry3DMoveTool('direct-move-opts-out-test')).toBe(false)
    // Said as undefined is not said: only `false` opts out.
    expect(canDirectMoveNode(placed('direct-move-says-nothing-test'))).toBe(true)
    expect(isRegistryMovable('direct-move-says-nothing-test')).toBe(true)
  })

  test('accepts kinds with a bespoke move tool', () => {
    const kind = 'direct-move-bespoke-tool-test'
    registerTestDefinition(kind, {
      affordanceTools: {
        move: async () => ({ default: () => null }),
      } as never,
    })

    expect(canDirectMoveNode({ id: 'node_1', type: kind } as unknown as AnyNode)).toBe(true)
  })

  test('accepts nodes with the generic movable capability', () => {
    const kind = 'direct-move-movable-test'
    registerTestDefinition(kind, {
      capabilities: {
        movable: { axes: ['x', 'z'], gridSnap: true },
      },
    } as Partial<AnyNodeDefinition>)

    expect(canDirectMoveNode({ id: 'node_1', type: kind } as unknown as AnyNode)).toBe(true)
  })

  test('rejects kinds with no registered move path', () => {
    const kind = 'direct-move-none-test'
    registerTestDefinition(kind, {})

    expect(canDirectMoveNode({ id: 'node_1', type: kind } as unknown as AnyNode)).toBe(false)
  })
})

describe('shouldStartDirectMoveDrag', () => {
  test('arms a plain drag for a kind that opts into direct dragging', () => {
    expect(
      shouldStartDirectMoveDrag({
        allowPlainDrag: true,
        commandModifier: false,
        handleOwnsPointer: false,
        nodeId: 'cabinet_existing',
        selectedIds: [],
      }),
    ).toBe(true)
  })

  test('keeps modifier dragging limited to the sole selected node', () => {
    expect(
      shouldStartDirectMoveDrag({
        allowPlainDrag: false,
        commandModifier: true,
        handleOwnsPointer: false,
        nodeId: 'item_selected',
        selectedIds: ['item_selected'],
      }),
    ).toBe(true)
    expect(
      shouldStartDirectMoveDrag({
        allowPlainDrag: false,
        commandModifier: true,
        handleOwnsPointer: false,
        nodeId: 'item_other',
        selectedIds: ['item_selected'],
      }),
    ).toBe(false)
  })

  test('does not arm body dragging when a resize handle owns the pointer', () => {
    expect(
      shouldStartDirectMoveDrag({
        allowPlainDrag: true,
        commandModifier: false,
        handleOwnsPointer: true,
        nodeId: 'cabinet_selected',
        selectedIds: ['cabinet_selected'],
      }),
    ).toBe(false)
  })
})

describe('pointerEventHitsEditorHandle', () => {
  test('keeps a visible resize handle from falling through to a nearer cabinet body', () => {
    expect(
      pointerEventHitsEditorHandle({
        intersections: [
          { object: { userData: {} } },
          {
            object: {
              userData: { [EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY]: true },
            },
          },
        ],
      }),
    ).toBe(true)
  })

  test('recognises a handle when it is the nearest R3F intersection', () => {
    expect(
      pointerEventHitsEditorHandle({
        intersections: [
          {
            object: {
              userData: { [EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY]: true },
            },
          },
          { object: { userData: {} } },
        ],
      }),
    ).toBe(true)
  })

  test('does not claim ordinary scene intersections', () => {
    expect(pointerEventHitsEditorHandle({ intersections: [{ object: { userData: {} } }] })).toBe(
      false,
    )
  })
})

describe('resolveDirectManipulationNode', () => {
  test('routes proxied members to their assembly for direct transforms', () => {
    const group = {
      id: 'direct_manipulation_group',
      type: 'direct-manipulation-group-test',
    } as unknown as AnyNode
    const member = {
      id: 'direct_manipulation_member',
      type: 'direct-manipulation-member-test',
      metadata: { nodeSelectionProxyId: group.id },
    } as unknown as AnyNode

    expect(
      resolveDirectManipulationNode(member, {
        [group.id]: group,
        [member.id]: member,
      }),
    ).toBe(group)
  })

  test('falls back to the selected node when the proxy target is missing', () => {
    const member = {
      id: 'direct_manipulation_orphan_member',
      type: 'direct-manipulation-member-test',
      metadata: { nodeSelectionProxyId: 'missing_group' },
    } as unknown as AnyNode

    expect(resolveDirectManipulationNode(member, { [member.id]: member })).toBe(member)
  })

  test('routes parent-frame children to their rotatable parent', () => {
    const parentKind = 'direct-manipulation-parent-frame-parent-test'
    const childKind = 'direct-manipulation-parent-frame-child-test'
    registerTestDefinition(parentKind, {
      capabilities: { rotatable: { axes: ['y'], snapAngles: [Math.PI / 4] } },
    })
    registerTestDefinition(childKind, {
      capabilities: {
        movable: {
          axes: ['x', 'z'],
          gridSnap: true,
          parentFrame: {
            resolveParent: (node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) =>
              (node.parentId ? nodes[node.parentId] : null) ?? null,
            parentRotationY: () => 0,
            localToPlan: (_parent: AnyNode, local: readonly [number, number, number]) => [
              local[0],
              local[1],
              local[2],
            ],
            planToLocal: (_parent: AnyNode, planX: number, localY: number, planZ: number) => [
              planX,
              localY,
              planZ,
            ],
          },
        },
      },
    })

    const parent = { id: 'direct_manipulation_parent', type: parentKind } as unknown as AnyNode
    const child = {
      id: 'direct_manipulation_child',
      type: childKind,
      parentId: parent.id,
    } as unknown as AnyNode

    expect(
      resolveDirectManipulationNode(child, {
        [parent.id]: parent,
        [child.id]: child,
      }),
    ).toBe(parent)
  })
})

describe('resolveMoveActionNode', () => {
  test('routes a nested same-kind child move to its host', () => {
    const kind = 'move-action-nested-kind-test'
    registerTestDefinition(kind, {
      capabilities: {
        movable: {
          axes: ['x', 'z'],
          parentFrame: {
            resolveParent: (node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) =>
              (node.parentId ? nodes[node.parentId] : null) ?? null,
            parentRotationY: () => 0,
            localToPlan: (_parent: AnyNode, local: readonly [number, number, number]) => [
              local[0],
              local[1],
              local[2],
            ],
            planToLocal: (_parent: AnyNode, planX: number, localY: number, planZ: number) => [
              planX,
              localY,
              planZ,
            ],
          },
        },
      },
    })
    const parent = { id: 'move_action_parent', type: kind } as unknown as AnyNode
    const child = {
      id: 'move_action_child',
      type: kind,
      parentId: parent.id,
    } as unknown as AnyNode

    expect(
      resolveMoveActionNode(child, {
        [parent.id]: parent,
        [child.id]: child,
      }),
    ).toBe(parent)
  })

  test('keeps a child independently movable when its parent is a different kind', () => {
    const parentKind = 'move-action-parent-kind-test'
    const childKind = 'move-action-child-kind-test'
    registerTestDefinition(parentKind, {})
    registerTestDefinition(childKind, {
      capabilities: {
        movable: {
          axes: ['x', 'z'],
          parentFrame: {
            resolveParent: (node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) =>
              (node.parentId ? nodes[node.parentId] : null) ?? null,
            parentRotationY: () => 0,
            localToPlan: (_parent: AnyNode, local: readonly [number, number, number]) => [
              local[0],
              local[1],
              local[2],
            ],
            planToLocal: (_parent: AnyNode, planX: number, localY: number, planZ: number) => [
              planX,
              localY,
              planZ,
            ],
          },
        },
      },
    })
    const parent = { id: 'move_action_run', type: parentKind } as unknown as AnyNode
    const child = {
      id: 'move_action_module',
      type: childKind,
      parentId: parent.id,
    } as unknown as AnyNode

    expect(
      resolveMoveActionNode(child, {
        [parent.id]: parent,
        [child.id]: child,
      }),
    ).toBe(child)
  })

  test('routes a parent-frame child move to a rotatable assembly parent', () => {
    const parentKind = 'move-action-rotatable-parent-kind-test'
    const childKind = 'move-action-rotatable-child-kind-test'
    registerTestDefinition(parentKind, {
      capabilities: { rotatable: { axes: ['y'], snapAngles: [Math.PI / 4] } },
    })
    registerTestDefinition(childKind, {
      capabilities: {
        movable: {
          axes: ['x', 'z'],
          gridSnap: true,
          parentFrame: {
            resolveParent: (node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) =>
              (node.parentId ? nodes[node.parentId] : null) ?? null,
            parentRotationY: () => 0,
            localToPlan: (_parent: AnyNode, local: readonly [number, number, number]) => [
              local[0],
              local[1],
              local[2],
            ],
            planToLocal: (_parent: AnyNode, planX: number, localY: number, planZ: number) => [
              planX,
              localY,
              planZ,
            ],
          },
        },
      },
    })
    const parent = { id: 'move_action_rotatable_run', type: parentKind } as unknown as AnyNode
    const child = {
      id: 'move_action_rotatable_module',
      type: childKind,
      parentId: parent.id,
    } as unknown as AnyNode

    expect(
      resolveMoveActionNode(child, {
        [parent.id]: parent,
        [child.id]: child,
      }),
    ).toBe(parent)
  })
})
