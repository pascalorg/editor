import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type CanonicalHandleDescriptor,
  createSceneApi,
  FenceGateNode,
  FenceNode,
  FenceOpeningNode,
  fenceWithFeatures,
  LevelNode,
  nodeRegistry,
  type PointHandle,
  registerNode,
  resolveFenceFeatures,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  editByHand,
  startPlanHandleDrag,
  useEditor,
  useFloorplanMode,
  useHandleReadout,
  usePlacementPreview,
} from '@pascal-app/editor'
import { createPointDrag } from '../../../editor/src/components/editor/handles/descriptor-drag'
import { clearHandleReadout } from '../../../editor/src/store/use-handle-readout'
import { carryFenceFeatures } from './carry'
import { fenceDefinition } from './definition'

const level = LevelNode.parse({ id: 'level_1' })
const KEYS = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
const fence = (data: Record<string, unknown> = {}) =>
  FenceNode.parse({ id: 'fence_a', parentId: level.id, start: [0, 0], end: [4, 0], ...data })
const gate = (id: string, center: number, width = 1, data = {}) =>
  FenceGateNode.parse({
    id: `fence-gate_${id}`,
    parentId: 'fence_a',
    name: id,
    center,
    width,
    ...data,
  })
const passage = (id: string, center: number, width = 1) =>
  FenceOpeningNode.parse({
    id: `fence-opening_${id}`,
    parentId: 'fence_a',
    name: id,
    center,
    width,
  })

const now = <N extends AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as N
const centers = () =>
  now<FenceNode>('fence_a').children.map((id) => now<ReturnType<typeof gate>>(id).center)
const standing = () => {
  const host = now<FenceNode>('fence_a')
  return resolveFenceFeatures(
    fenceWithFeatures(
      host,
      host.children.map((id) => now(id)),
    ),
  )
}

function scene(host: FenceNode, ...children: AnyNode[]) {
  const nodes = [level, { ...host, children: children.map(({ id }) => id) }, ...children]
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) as never,
    readOnly: false,
  })
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
}

let restore: ReturnType<typeof nodeRegistry._snapshot>
let previous: ReturnType<typeof useScene.getState>
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  previous = useScene.getState()
  registerNode(fenceDefinition)
  useEditor.setState({
    snappingModeByContext: { wall: 'off', polygon: 'off', item: 'off', rotation: 'off' },
  } as never)
})
afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  usePlacementPreview.getState().clear()
  clearHandleReadout()
  useFloorplanMode.getState().dismissNotice()
  useScene.setState(previous, true)
  restore()
})

describe('what a shorter fence does to its gates and passages', () => {
  const carried = (to: Record<string, unknown>, ...children: AnyNode[]) => {
    const was = { ...fence(), children: children.map(({ id }) => id) } as FenceNode
    const nodes = Object.fromEntries([was, ...children].map((node) => [node.id, node]))
    const out = carryFenceFeatures(was, { ...was, ...to } as FenceNode, nodes)
    return Array.isArray(out)
      ? out.map(({ id, data }) => [id, (data as { center: number }).center])
      : out.needs.name
  }

  test('what still fits is not touched', () => {
    expect(carried({ end: [3, 0] }, gate('g', 1))).toEqual([])
    expect(carried({ start: [0, 2], end: [4, 2] }, gate('g', 3.4))).toEqual([])
  })
  test('what stuck out slides just inside, and its neighbours before it', () => {
    const [last] = carried({ end: [3, 0] }, gate('g', 3.4)) as [string, number][]
    expect(last![1]).toBeCloseTo(2.45, 5)
    const both = carried({ end: [3, 0] }, gate('g', 3.4), passage('p', 2.2)) as [string, number][]
    expect(both.map(([id]) => id)).toEqual(['fence-opening_p', 'fence-gate_g'])
    expect(both[1]![1] - both[0]![1]).toBeGreaterThanOrEqual(1.1)
  })
  test('without room it says which one needs it, hidden ones too', () => {
    expect(carried({ end: [1, 0] }, gate('g', 2))).toBe('g')
    expect(carried({ end: [2.05, 0] }, gate('g', 1), passage('p', 3))).toBe('p')
    expect(carried({ end: [1, 0] }, gate('g', 2, 1, { visible: false }))).toBe('g')
  })
  test('the bigger of two over each other slides too, though the other is nearer the end', () => {
    const [[id, center]] = carried({ end: [3.2, 0] }, gate('Big', 2.4, 3), gate('Small', 2.5)) as [
      [string, number],
    ]
    expect(id).toBe('fence-gate_Big')
    expect(center).toBeCloseTo(1.65, 6)
  })
  test('they stay where they were when the start moves', () => {
    expect(carried({ start: [1, 0] }, gate('g', 3))).toEqual([['fence-gate_g', 2]])
    expect(carried({ start: [-1, 0] }, gate('g', 3))).toEqual([['fence-gate_g', 4]])
  })
  test('one that did not stand on it before holds nothing up', () => {
    expect(carried({ end: [3, 0] }, gate('g', 9))).toEqual([])
  })
})

/** Every control that shortens a fence, at the length it is asked for. */
const controls: Record<string, (length: number) => { write(): boolean; reason(): string | null }> =
  {
    'an end in the plan': (length) => planDrag('end', [4, 0], [length, 0]),
    'the other end in the plan': (length) => planDrag('start', [0, 0], [4 - length, 0]),
    'a point of its path in the plan': (length) => {
      const { children: _, ...host } = now<FenceNode>('fence_a')
      useScene.setState({
        nodes: {
          ...useScene.getState().nodes,
          fence_a: {
            ...now<FenceNode>('fence_a'),
            path: [host.start, host.end],
            spanModes: ['straight'],
          },
        } as never,
      })
      useScene.temporal.getState().clear()
      return planDrag('path.1', [4, 0], [length, 0])
    },
    'an end in 3D': (length) => {
      const host = now<FenceNode>('fence_a')
      const sceneApi = createSceneApi(useScene)
      const descriptor = findHandle(host, 'end')
      const drag = createPointDrag({
        descriptor,
        initialNode: host,
        nodeId: host.id as AnyNodeId,
        sceneApi,
        start: [4, 0, 0],
      })
      const patch = drag.move([length - 4, 0, 0], { altKey: false, shiftKey: false })!
      const stop = useHandleReadout.getState().stop
      const refused = !!drag.plan?.()?.refused
      return {
        write: () => {
          clearHandleReadout()
          if (refused) return false
          drag.commit?.(patch)
          return true
        },
        reason: () => stop?.reason ?? null,
      }
    },
    'a typed length': (length) => {
      let ok = false
      return {
        write: () => {
          ok = editByHand([{ id: 'fence_a' as AnyNodeId, data: { end: [length, 0] } }]).ok
          return ok
        },
        reason: () => useFloorplanMode.getState().notice?.message ?? null,
      }
    },
  }
function findHandle(host: FenceNode, field: string): PointHandle<FenceNode> {
  const handles = (
    typeof fenceDefinition.handles === 'function'
      ? fenceDefinition.handles(host, createSceneApi(useScene))
      : (fenceDefinition.handles ?? [])
  ) as CanonicalHandleDescriptor<FenceNode>[]
  const handle = handles.find((h) => h.kind === 'point' && h.field === field)
  if (!handle || handle.kind !== 'point') throw new Error(`missing point handle ${field}`)
  return handle
}
function planDrag(field: string, from: [number, number], to: [number, number]) {
  const host = now<FenceNode>('fence_a')
  const gesture = startPlanHandleDrag({
    descriptor: findHandle(host, field) as CanonicalHandleDescriptor,
    nodeId: host.id as AnyNodeId,
    levelId: host.parentId,
    planPoint: from,
    modifiers: KEYS,
  })!
  gesture.preview({ planPoint: to, modifiers: KEYS })
  const reason =
    usePlacementPreview.getState().reason ?? useHandleReadout.getState().stop?.reason ?? null
  return {
    write() {
      const before = useScene.getState().nodes
      gesture.commit()
      const wrote = useScene.getState().nodes !== before
      if (gesture.active) gesture.cancel()
      return wrote
    },
    reason: () => reason,
  }
}

describe.each(Object.keys(controls))('a fence shortened by %s', (name) => {
  test('keeps its gates, in one step', () => {
    scene(fence(), gate('Left', 0.8), gate('Right', 3.2))
    const before = structuredClone(useScene.getState().nodes)
    const edit = controls[name]!(3)
    expect(edit.write()).toBe(true)
    const host = now<FenceNode>('fence_a')
    expect(Math.hypot(host.end[0] - host.start[0], host.end[1] - host.start[1])).toBeCloseTo(3, 6)
    expect(standing()).toHaveLength(2)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(centers()).toEqual([0.8, 3.2])
    expect(now<FenceNode>('fence_a').end).toEqual((before['fence_a' as AnyNodeId] as FenceNode).end)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  })

  test('is let go to where a gate just fits, and no further', () => {
    scene(fence(), gate('Yard', name === 'the other end in the plan' ? 3.45 : 0.55))
    expect(controls[name]!(1.09).write()).toBe(false)
    expect(controls[name]!(1.1).write()).toBe(true)
    expect(standing().map((one) => one.id)).toEqual(['fence-gate_Yard'])
    // Why the last try was refused does not stay up beside the one that was not.
    expect(useFloorplanMode.getState().notice).toBeNull()
  })

  test('keeps both of two gates over each other where the bigger just fits, and no further', () => {
    scene(fence(), gate('Big', 1.55, 3), gate('Small', 1.5))
    const short = controls[name]!(3.09)
    expect(short.write()).toBe(false)
    expect(short.reason()).toBe('Big needs this space.')
    expect(standing()).toHaveLength(2)
    expect(controls[name]!(3.1).write()).toBe(true)
    expect(standing()).toHaveLength(2)
  })

  test('is refused where a gate has no room, and says which', () => {
    scene(fence(), gate('Yard', 2, 3))
    const edit = controls[name]!(2)
    const before = structuredClone(useScene.getState().nodes)
    expect(edit.write()).toBe(false)
    expect(edit.reason()).toBe('Yard needs this space.')
    expect(useScene.getState().nodes).toEqual(before)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  })
})
