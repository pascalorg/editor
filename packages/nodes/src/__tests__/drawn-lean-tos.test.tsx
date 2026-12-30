import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  DoorNode,
  emitter,
  getEffectiveNode,
  LeanToExtensionNode,
  RoofNode,
  RoofSegmentNode,
  type SceneCommit,
  SlabNode,
  sceneRegistry,
  subscribeSceneCommits,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { withIdAllocator } from '@pascal-app/core/runtime'
import {
  CONTINUATION_PROFILES,
  FloatingMenu,
  getActiveContinuationContext,
  getMovingNode,
  getSavedSceneDocument,
  InspectedNodesContext,
  Inspector,
  NodeArrowHandles,
  sceneLayout,
  sfxEmitter,
  useDrawingFamilyPreview,
  useEditor,
  useFloorplanMode,
  useInspectorExpanded,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useNodeEvents, useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { createRoot } from 'react-dom/client'
import { Group, Vector3 } from 'three'
import * as parts from '../lean-to-extension/assembly'
import { createLeanToAssembly } from '../lean-to-extension/assembly'
import * as managed from '../lean-to-extension/managed-preview'
import { initializeLeanToExtensionSync } from '../lean-to-extension/system'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level, menuAction } from './editor-scene'
import { paintFrame } from './harness'
import { pressDown } from './press-click'

const kind = 'lean-to-extension'
type Point = [number, number]
type Layout = '3d' | '2d' | 'split'
const nodes = () => getSavedSceneDocument().nodes
// The schema regenerates the unused roof reference on replay. Keep the distinction
// between an absent, unbound and resolved host and preserve every actual node id.
function saved() {
  const scene = nodes()
  return JSON.parse(
    JSON.stringify(scene, (key, value) =>
      key === 'hostRoofId' && value && !scene[value as AnyNodeId] ? 'unbound' : value,
    ),
  )
}
const steps = () => useScene.temporal.getState().pastStates.length
const selection = () => useViewer.getState().selection.selectedIds
const canopies = () =>
  Object.values(nodes()).filter((node): node is LeanToExtensionNode => node.type === kind)
const frame = () => act(async () => paintFrame())
let stop: (() => void) | undefined
let view: DrawnView | undefined
afterEach(async () => {
  await view?.close()
  view = undefined
  stop?.()
  stop = undefined
})
installEditorScene()

// Compare every saved field, including the direction of every link. Give generated ids
// local names, and allow for the projection of the canvas ray onto the ground.
function graph() {
  const { nodes: scene, rootNodeIds } = getSavedSceneDocument()
  const all = Object.values(scene)
  expect(rootNodeIds).toEqual(all.filter((n) => n.parentId === null).map((n) => n.id))
  const names = new Map(all.map((node, i) => [String(node.id), node.type + i]))
  let serial = names.size
  for (const node of all) {
    if (node.type === 'gutter')
      for (const outlet of node.outlets) {
        const name = `outlet${serial++}`
        names.set(outlet.id, name)
        names.set(`outlet:${outlet.id}`, `outlet:${name}`)
      }
    if (node.type === kind)
      for (const id of [node.hostSlabId, node.hostRoofId])
        if (id && !names.has(id)) names.set(id, `unbound${serial++}`)
  }
  const json = JSON.stringify(all, (_, value) => {
    if (typeof value === 'number') return +value.toFixed(8)
    if (typeof value === 'string') return names.get(value) ?? value
    if (value && typeof value === 'object' && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en')))
    return value
  })
  return Bun.hash(json).toString(16)
}
const wallAt = (z = 0, curveOffset = 0, length = 6) =>
  WallNode.parse({
    parentId: level.id,
    start: [0, z],
    end: [length, z],
    height: 3,
    thickness: 0.1,
    curveOffset,
  })
const slab = SlabNode.parse({
  parentId: level.id,
  polygon: [
    [0, 0],
    [6, 0],
    [6, 5],
    [0, 5],
  ],
  elevation: 3,
  thickness: 0.2,
})
const roof = RoofNode.parse({ parentId: level.id, position: [3, 0, 0] })
const segment = (roofType: 'conical' | 'gable') =>
  RoofSegmentNode.parse({
    parentId: roof.id,
    roofType,
    width: 6,
    depth: 6,
    wallHeight: 3,
    pitch: 30,
    overhang: 0.3,
  })

async function open(
  layout: Layout,
  entries: AnyNode[] = [],
  continuous = false,
  selected?: LeanToExtensionNode,
) {
  const plan = layout !== '3d'
  storey(entries, layout)
  useFloorplanMode.getState().dismissNotice()
  stop = initializeLeanToExtensionSync(createSceneApi(useScene))
  useEditor.setState({ isFloorplanHovered: plan })
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.getState().setContinuation('canopy', continuous ? 'continuous' : 'single')
  useScene.temporal.getState().clear()
  if (selected) {
    const object = new Group()
    object.position.set(...selected.position)
    sceneRegistry.nodes.set(selected.id, object)
    useViewer.getState().setSelection({ selectedIds: [selected.id] })
  } else useEditor.getState().armToolMode({ mode: 'build', tool: kind })
  const mounted = await openView(layout, {
    also: (
      <>
        {layout !== '2d' && <FloatingMenu />}
        {selected && !plan && <NodeArrowHandles />}
      </>
    ),
  })
  view = mounted
  let serial = 0
  // The first leg owns a shared post when it has the lower id.
  const allocate = (prefix: string) => `${prefix}_${String(++serial).padStart(6, '0')}`
  const send = plan ? mounted.plan!.event : mounted.canvas!.event
  const event = async (type: string, at: Point, extra = {}) => {
    await withIdAllocator(allocate, () => send(type, at, { detail: 1, ...extra }))
    await frame()
  }
  const click = async (at: Point, extra = {}) => {
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
      await event(type, at, extra)
  }
  async function hit(
    node: AnyNode,
    at: Point,
    y = 1.5,
    normal = [0, 0, 1],
    commit = true,
    extra = {},
  ) {
    if (plan && useEditor.getState().isFloorplanHovered)
      return commit ? click(at) : event('pointermove', at)
    // Supply the intersection that the viewer would get from a raycast. Its node
    // event handlers still route hover, press and release to the mounted editor.
    const object = new Group()
    if (node.type === 'wall' && 'start' in node)
      object.position.set(node.start[0], 0, node.start[1])
    if (node.type === 'roof-segment' || node.type === 'roof') object.position.set(...roof.position)
    if (node.type === 'roof') object.name = 'merged-roof'
    if (node.type === 'door') {
      const wall = nodes()[node.parentId!] as WallNode
      const host = new Group()
      host.position.set(wall.start[0], 0, wall.start[1])
      host.add(object)
      object.position.set(...node.position)
      sceneRegistry.nodes.set(wall.id, host)
    }
    const handlers = useNodeEvents(nodes()[node.id]!, node.type)
    const e = {
      button: 0,
      point: new Vector3(at[0], y, at[1]),
      object,
      face: { normal: new Vector3(...normal) },
      nativeEvent: { ...(!plan && mounted.canvas!.screen(at)), ...extra, stopPropagation() {} },
      stopPropagation() {},
      timeStamp: serial,
    } as never
    await act(async () => withIdAllocator(allocate, () => handlers.onPointerMove(e)))
    if (commit)
      await act(async () =>
        withIdAllocator(allocate, () => {
          pressDown()
          handlers.onPointerDown(e)
          handlers.onPointerUp(e)
        }),
      )
  }

  const before = saved()
  return { ...mounted, click, event, hit, before }
}

// These fingerprints cover the full save, including fields outside the visible assembly.
// Also check the part tree and the user-facing dimensions directly. History comparisons
// below keep the real ids so replacing one part with an identical copy cannot pass.
const placements = {
  free: '9a1a71cbf38b6320',
  gable: '3874a5803950f47b',
  butterfly: '55155f49688a2e6e',
  wall: 'ec759959c2f967a6',
  curve: '4f9154422c7cf09d',
  door: 'bf3cdc8f32475819',
  eave: 'cd5dc45189aed904',
  cone: 'b503f5388b872bf1',
  slab: '49f11443ed28ea65',
}
type Placement = keyof typeof placements

function assembly(node: LeanToExtensionNode, posts: number, segments = 1, drains = 1) {
  const children = (parent: AnyNode) =>
    Object.values(nodes()).filter((n) => n.parentId === parent.id)
  const direct = children(node)
  expect(direct.map((n) => n.id).sort()).toEqual([...node.children].sort())
  expect(direct.filter((n) => n.type === 'column')).toHaveLength(posts)
  const roofs = direct.filter((n) => n.type === 'roof')
  expect(roofs).toHaveLength(1)
  const slopes = children(roofs[0]!)
  expect(slopes.map((n) => n.type)).toEqual(Array(segments).fill('roof-segment'))
  const drainage = slopes.flatMap(children)
  for (const part of ['gutter', 'downspout'])
    expect(drainage.filter((n) => n.type === part)).toHaveLength(drains)
}
const history = async (action: 'undo' | 'redo') => {
  await act(async () => useScene.temporal.getState()[action]())
}
async function pickUp(id: string) {
  await frame()
  await act(async () => menuAction('onMove')!({ stopPropagation() {} }))
  expect(getMovingNode()?.id).toBe(id)
  expect(selection()).toEqual([])
}
async function place(layout: Layout, what: Placement) {
  const wall = wallAt(what === 'eave' ? 3 : 0, what === 'curve' ? 1 : 0)
  const door = DoorNode.parse({ parentId: wall.id, wallId: wall.id, position: [3, 1, 0] })
  const cone = segment('conical')
  const hosts: Record<Placement, AnyNode[]> = {
    free: [],
    gable: [],
    butterfly: [],
    wall: [wall],
    curve: [wall],
    door: [wall, door],
    eave: [wall, roof, segment('gable')],
    cone: [roof, cone],
    slab: [slab],
  }
  const v = await open(layout, hosts[what])
  if (!hosts[what].length) {
    await v.event('pointermove', [2, 2])
    if (what === 'gable') {
      await v.key('f')
      await v.key('r')
    }
    if (what === 'butterfly') {
      await v.key('f')
      await v.key('f')
      await v.key('t')
    }
    await v.click([2, 2])
  } else if (what === 'cone') await v.hit(cone, [3, 3])
  else if (what === 'slab') await v.hit(slab, [2, 0], 3, [0, 1, 0])
  else
    await v.hit(what === 'door' ? door : wall, [3, what === 'curve' ? -1.05 : wall.start[1] + 0.05])
  expect(canopies()).toHaveLength(1)
  const node = canopies()[0]!
  expect(selection()).toEqual([node.id])
  expect(useEditor.getState().tool).toBeNull()
  expect(steps()).toBe(1)
  expect(graph()).toBe(placements[what])
  return { v, wall, cone, node }
}

const moves = {
  free: '50687c114f261fb9',
  wall: '753c515b49b1e854',
  slab: 'e44f37bad51b2457',
}
function checkPosts(before: LeanToExtensionNode) {
  const posts = before.children.filter((id) => nodes()[id]?.type === 'column')
  expect(posts.length).toBeGreaterThan(0)
  for (const id of posts) expect(nodes()[id]?.parentId).toBe(before.id)
  expect(canopies().find((n) => n.id === before.id)!.children).toEqual(before.children)
}

for (const layout of ['3d', '2d', 'split'] as const)
  describe(layout, () => {
    const plan = layout !== '3d'
    for (const what of Object.keys(placements) as Placement[])
      test(`place ${what} and replay the complete assembly`, async () => {
        const { v, wall, cone, node } = await place(layout, what)
        switch (what) {
          case 'free':
          case 'gable':
          case 'butterfly':
            expect(node.hostKind).toBe('freestanding')
            expect(node.canopyForm).toBe(what === 'free' ? 'mono' : what)
            expect(node.rotation[1]).toBeCloseTo(
              ({ free: 0, gable: 1, butterfly: -1 }[what] * Math.PI) / 4,
            )
            assembly(node, 6, what === 'free' ? 1 : 2, what === 'gable' ? 2 : 1)
            break
          case 'slab':
            expect(node).toMatchObject({ hostKind: 'slab-edge', hostSlabId: slab.id })
            expect(node.hostSlabEdgeT!).toBeCloseTo(1 / 3)
            assembly(node, 3)
            break
          case 'cone':
            expect(node).toMatchObject({
              hostKind: 'conical-roof',
              parentId: cone.id,
              spanArcRadius: 3,
            })
            expect(node.span).toBeCloseTo(6 * Math.PI)
            assembly(node, 7)
            break
          default:
            expect(node).toMatchObject({ hostKind: 'wall', parentId: wall.id })
            if (what === 'eave') {
              expect(node.hostRoofEdge).toBe('+Z')
              expect(node.highEdgeHeight).toBeCloseTo(3.04408)
            } else expect(node.highEdgeHeight).toBeCloseTo(2.9)
            if (what === 'curve') expect(node.spanArcRadius).toBeCloseTo(5)
            else expect(node.span).toBeCloseTo(5.7)
            assembly(node, what === 'curve' ? 4 : 3)
        }
        const placed = saved()
        await history('undo')
        expect(saved()).toEqual(v.before)
        await history('redo')
        expect(saved()).toEqual(placed)
      })

    for (const what of ['free', 'slab', 'wall'] as const)
      test(`menu move ${what}`, async () => {
        const { v, wall, node } = await place(layout, what)
        const placed = saved()
        await pickUp(node.id)
        if (what === 'wall') await v.hit(wall, [4, 0.05])
        else await v.click([5, 4])
        expect(getMovingNode()).toBeNull()
        expect(selection()).toEqual(plan ? [node.id] : [])
        expect(steps()).toBe(2)
        const moved = canopies()[0]!
        if (what === 'free') expect(moved.position).toEqual([5, 0, 2.625])
        if (what === 'slab') expect(moved.hostSlabEdgeT!).toBeCloseTo(5 / 6)
        // The auto-sized run already covers the wall. It cannot slide any further.
        if (what === 'wall') {
          expect(moved.position[0]).toBeCloseTo(3)
          expect(moved.autoSpan).toBe(false)
        }
        checkPosts(node)
        expect(graph()).toBe(moves[what])
        const dropped = saved()
        await history('undo')
        expect(saved()).toEqual(placed)
        await history('redo')
        expect(saved()).toEqual(dropped)
      })
    test('Escape puts every part back', async () => {
      const { v, node } = await place(layout, 'free')
      await pickUp(node.id)
      await v.event('pointermove', [5, 4])
      expect(useLiveNodeOverrides.getState().overrides.size).toBeGreaterThan(0)
      await v.key('Escape')
      expect(getMovingNode()).toBeNull()
      expect(selection()).toEqual([])
      expect(steps()).toBe(1)
      expect(graph()).toBe(placements.free)
      checkPosts(node)
    })
    async function neighbours() {
      const wall = wallAt(0, 0, 12),
        second = wallAt(5, 0, 12)
      const make = (x: number, h: number) =>
        LeanToExtensionNode.parse({
          parentId: wall.id,
          position: [x, 0, 0.05],
          span: 2,
          autoSpan: false,
          connectionMode: 'manual',
          highEdgeHeight: h,
        })
      let count = 100
      const [a, b] = withIdAllocator(
        (prefix) => `${prefix}_${String(++count).padStart(6, '0')}`,
        () => [make(2, 2.5), make(8, 3.2)] as const,
      )
      const v = await open(layout, [wall, second, a, b], false, a)
      await pickUp(a.id)

      return { v, wall, second, a }
    }
    if (plan)
      for (const altKey of [false, true])
        test(`neighbor snap with plan grid off, Alt ${altKey}`, async () => {
          const { v, a } = await neighbours()
          await act(async () => useEditor.getState().setSnappingMode('polygon', 'off'))
          await v.event('pointermove', [5.68, 0.05], { altKey })
          const moved = useLiveNodeOverrides.getState().get(a.id) as Partial<LeanToExtensionNode>
          expect(moved.position?.[0]).toBeCloseTo(altKey ? 5.68 : 5.7, 8)
          expect(steps()).toBe(0)
          await v.click([5.68, 0.05], { altKey })
          expect(canopies()[0]?.position[0]).toBeCloseTo(altKey ? 5.68 : 5.7, 8)
          expect(steps()).toBe(1)
        })
    test('an overlapping wall drop stays in hand', async () => {
      const { v, wall, a } = await neighbours()
      await v.hit(wall, [8, 0.05], 1.5, undefined, false)
      if (plan)
        expect(useLiveNodeOverrides.getState().get(a.id)).toMatchObject({
          position: [8, 0, 0.05],
        })
      await v.hit(wall, [8, 0.05])
      expect(canopies()[0]!.position).toEqual(a.position)
      expect(steps()).toBe(0)
      expect(selection()).toEqual([])
      expect(useFloorplanMode.getState().notice).toBeNull()
      expect(usePlacementPreview.getState().reason).toBeNull()
      expect(graph()).toBe('1deb95d783a582b7')
      expect(saved()).toEqual(v.before)
      expect(getMovingNode()?.id).toBe(a.id)
      if (plan) expect(useLiveNodeOverrides.getState().get(a.id)?.position).toEqual([8, 0, 0.05])
      await v.hit(wall, [4, 0.05])
      expect(getMovingNode()).toBeNull()
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
      expect(canopies()[0]!.position[0]).toBeCloseTo(4)
      expect(steps()).toBe(1)
    })
    test('stay on the original wall, snap to a neighbour’s end and height, then separate', async () => {
      const { v, wall, second, a } = await neighbours()
      await v.hit(second, [5.68, 5.05])
      if (!plan) {
        expect(saved()).toEqual(v.before)
        expect(getMovingNode()?.id).toBe(a.id)
        await v.hit(wall, [4, 0.05], 1.5, undefined, false)
        await v.hit(wall, [5.68, 0.05], 2)
      }
      const [left, right] = canopies()
      expect(left).toMatchObject({
        parentId: wall.id,
        highEdgeHeight: 3.2,
        rightEndCondition: 'joined',
      })
      expect(left!.position[0]).toBeCloseTo(5.7)
      expect(right!.leftEndCondition).toBe('joined')
      expect([left!.children.length, right!.children.length]).toEqual([3, 2])
      expect(graph()).toBe('27f7946e913670ff')
      expect(steps()).toBe(1)
      expect(selection()).toEqual(plan ? [a.id] : [])
      await act(async () => useViewer.getState().setSelection({ selectedIds: [a.id] }))
      await pickUp(a.id)
      await v.hit(wall, [2, 0.05])
      for (const n of canopies())
        expect([n.leftEndCondition, n.rightEndCondition]).toEqual(['open', 'open'])
      expect(graph()).toBe('ba5ddb78c021e7c3')
      expect(steps()).toBe(2)
    })

    test('changing the canopy form off canvas keeps only the run anchor', async () => {
      const v = await open(layout, [], true)
      await v.click([1, 1])
      await v.event('pointermove', [3, 1])
      await act(async () => emitter.emit('grid:leave'))
      await v.key('f')
      await frame()
      expect(useDrawingFamilyPreview.getState().preview).toMatchObject({
        points: [[1, 0, 1]],
        cursor: null,
        nodes: [],
      })
      expect(usePlacementPreview.getState().reason).toBeNull()
      await v.click([3, 1])
      expect(canopies()).toHaveLength(1)
    })
    test('continuous run rejects a short leg, joins four corners and starts afresh after closure', async () => {
      const v = await open(layout, [], true)
      await v.click([0, 0])
      await v.click([0.2, 0])
      expect(saved()).toEqual(v.before)
      expect(usePlacementPreview.getState().reason).toBeNull()
      expect(useFloorplanMode.getState().notice).toBeNull()
      const legs: [Point, string][] = [
        [[6, 0], 'ec8f925a03d7a06a'],
        [[6, -6], '6279fc5222b01a8c'],
        [[0, -6], '316dea6005b833b8'],
        [[0, -0.02], 'b9a7a6befb533250'],
      ]
      for (const [i, [point, expected]] of legs.entries()) {
        await v.click(point)
        expect(graph()).toBe(expected)
        expect(steps()).toBe(i + 1)
        expect(selection()).toEqual([canopies().at(-1)!.id])
        expect(useEditor.getState().tool).toBe(kind)
      }
      for (const n of canopies()) {
        expect(n.span).toBeCloseTo(6)
        expect([n.leftEndCondition, n.rightEndCondition]).toEqual(['joined', 'joined'])
      }
      const closed = saved(),
        last = selection()
      await v.click([8, 5])
      await v.key('Escape')
      expect(useEditor.getState().tool).toBe(kind)
      expect(selection()).toEqual(last)
      await v.key('Escape')
      expect(useEditor.getState().tool).toBeNull()
      expect(selection()).toEqual(plan ? last : [])
      expect(saved()).toEqual(closed)
      await history('undo')
      expect(graph()).toBe(legs[2]![1])
      await history('redo')
      expect(graph()).toBe(legs[3]![1])
    })
    test('C starts continuous placement, Enter keeps the anchor, R and T flip the run side', async () => {
      const v = await open(layout)
      expect(useEditor.getState().getContinuation('canopy')).toBe('single')
      await v.key('c')
      expect(useEditor.getState().getContinuation('canopy')).toBe('continuous')
      await v.click([0, 0])
      await v.event('pointermove', [6, 0])
      await v.key('Enter')
      expect(saved()).toEqual(v.before)
      await v.key('r')
      await v.click([6, 0])
      expect(canopies()[0]!.rotation[1]).toBeCloseTo(-Math.PI)
      expect(graph()).toBe('f8fc5b7f4361b48d')
      await v.key('t')
      await v.click([6, -6])
      expect(canopies()[1]!.rotation[1]).toBeCloseTo(Math.PI / 2)
      expect(graph()).toBe('4c6ca31176caf141')
    })
    for (const host of ['wall', 'cone'])
      test(`continuous placement silently refuses the occupied ${host}`, async () => {
        const wall = wallAt(),
          cone = segment('conical')
        const v = await open(layout, host === 'wall' ? [wall] : [roof, cone], true)
        if (!plan && host === 'cone') {
          await v.hit(cone, [3, 3], 3, [0, 1, 0])
          expect(saved()).toEqual(v.before)
        }
        const hit = () => (host === 'wall' ? v.hit(wall, [3, 0.05]) : v.hit(roof, [3, 3]))
        await hit()
        expect(graph()).toBe(host === 'wall' ? placements.wall : placements.cone)
        const first = saved()
        await hit()
        expect(steps()).toBe(1)
        expect(saved()).toEqual(first)
        expect(selection()).toEqual([canopies()[0]!.id])
        expect(useEditor.getState().tool).toBe(kind)
        expect(usePlacementPreview.getState().reason).toBeNull()
        expect(useFloorplanMode.getState().notice).toBeNull()
        if (plan) expect(v.plan!.root().querySelector('[stroke="#ef4444"]')).not.toBeNull()
      })
  })

test('the split canvas places once, including the click behind a mesh hit', async () => {
  const wall = wallAt()
  const v = await open('split', [wall])
  await act(async () => useEditor.setState({ isFloorplanHovered: false }))
  await v.hit(wall, [3, 0.05], 1.5, undefined, false)
  await frame()
  expect(steps()).toBe(0)
  for (const type of ['pointerdown', 'pointerup', 'click']) await v.canvas!.event(type, [2, 2])
  expect(graph()).toBe(placements.wall)
  expect(steps()).toBe(1)
  expect(selection()).toEqual([canopies()[0]!.id])
  expect(useEditor.getState().tool).toBeNull()
})

test('several moves publish just the last preview on the next frame', async () => {
  const v = await open('2d')
  const previews: AnyNode[] = []
  const unsubscribe = usePlacementPreview.subscribe(({ node }, previous) => {
    if (node && node !== previous.node) previews.push(node)
  })
  try {
    for (const x of [1, 2, 3, 4]) await v.input('pointermove', [x, 2])
    expect(previews).toHaveLength(0)
    await frame()
    expect(previews).toHaveLength(1)
    expect(previews[0]).toMatchObject({ position: [4, 0, 0.625] })
    expect(saved()).toEqual(v.before)
  } finally {
    unsubscribe()
  }
})

test('a deleted wall cannot be painted by the first queued canopy preview', async () => {
  const wall = wallAt()
  const v = await open('2d', [wall])
  await v.input('pointermove', [3, 0.05])
  await act(async () => {
    useScene.getState().deleteNode(wall.id)
  })
  await frame()
  expect(usePlacementPreview.getState().node).toBeNull()
  for (const type of ['pointerdown', 'pointerup', 'click'])
    await v.input(type, [3, 0.05], { detail: 1 })
  expect(canopies()).toHaveLength(0)
  await v.click([3, 0.05])
  expect(canopies()[0]?.parentId).toBe(level.id)
})

test('deleting a wall takes its painted drawing out of both previews', async () => {
  const wall = wallAt()
  const v = await open('2d', [wall])
  await v.event('pointermove', [3, 0.05])
  expect(usePlacementPreview.getState().node?.parentId).toBe(wall.id)
  await act(async () => useScene.getState().deleteNode(wall.id))
  await frame()
  expect(usePlacementPreview.getState().node?.parentId).not.toBe(wall.id)
  expect(useDrawingFamilyPreview.getState().preview?.nodes[0]?.parentId).not.toBe(wall.id)
  expect(canopies()).toHaveLength(0)
})

test('a resize before the first move frame repaints the held canopy and confirms once', async () => {
  const { v, node } = await place('2d', 'free')
  await pickUp(node.id)
  await v.input('pointermove', [5, 4])
  await act(async () => useScene.getState().updateNode(node.id, { span: 7 }))
  await frame()
  expect(usePlacementPreview.getState().node).toMatchObject({ span: 7, position: [5, 0, 2.625] })
  await v.click([5, 4])
  expect(getMovingNode()?.id).toBe(node.id)
  await v.click([5, 4])
  expect(getMovingNode()).toBeNull()
  expect(canopies()[0]).toMatchObject({ span: 7, position: [5, 0, 2.625] })
})

test('a refused write keeps the anchor and the proposed identity for a single retry', async () => {
  const v = await open('2d', [], true)
  await v.click([1, 1])
  await v.event('pointermove', [4, 1])
  const proposed = usePlacementPreview.getState().node!.id
  const write = spyOn(useScene, 'transaction').mockImplementationOnce(() => {
    throw new Error('refused')
  })
  try {
    await v.click([4, 1])
    expect(useFloorplanMode.getState().notice).toBeTruthy()
    expect(steps()).toBe(0)
    expect(saved()).toEqual(v.before)
    expect(usePlacementPreview.getState().node?.id).toBe(proposed)
  } finally {
    write.mockRestore()
    useFloorplanMode.getState().dismissNotice()
  }
  await v.click([4, 1])
  expect(canopies()).toHaveLength(1)
  expect(canopies()[0]).toMatchObject({ id: proposed, span: 3 })
  expect(steps()).toBe(1)
  await history('undo')
  expect(saved()).toEqual(v.before)
})

test('releasing the 3D move cross drops the canopy once', async () => {
  const a = LeanToExtensionNode.parse({
    parentId: level.id,
    hostKind: 'freestanding',
    position: [2, 0, 0.625],
  })
  const v = await open('3d', [a], false, a)
  await frame()
  // The move cross is the only handle at ground level. Press its mounted R3F hit mesh.
  const presses: Array<(event: unknown) => void> = []
  sceneRegistry.nodes.get(level.id)!.traverse((o) => {
    const press = (
      o as unknown as { __r3f?: { handlers: { onPointerDown?: (e: unknown) => void } } }
    ).__r3f?.handlers.onPointerDown
    if (press && o.parent?.parent?.position.y === 0.02) presses.push(press)
  })
  expect(presses).toHaveLength(1)
  const nativeEvent = { button: 0, pointerId: 1, buttons: 1, ...v.canvas!.screen([2, 2]) }
  await act(async () => presses[0]!({ ...nativeEvent, nativeEvent, stopPropagation() {} }))
  await v.event('pointermove', [5, 4], { buttons: 1 })
  await v.event('pointerup', [5, 4])
  expect(getMovingNode()).toBeNull()
  expect(steps()).toBe(1)
  await v.event('click', [5, 4])
  expect(graph()).toBe('c8bf8e7c39a8f9fa')
  expect(getMovingNode()).toBeNull()
  expect(selection()).toEqual([a.id])
  expect(steps()).toBe(1)
})

for (const layout of ['2d', 'split'] as const)
  test(`${layout} no plan move grip, Ctrl-dragging the body moves the whole canopy`, async () => {
    const { v, node } = await place(layout, 'free')
    const plan = v.plan!
    const entry = `[data-node-id="${node.id}"]`
    const handles = plan.root().querySelector(`.floorplan-registry-handles ${entry}`)!
    expect(handles.querySelector('path')).not.toBeNull()
    expect(handles.querySelector('circle')).toBeNull()
    const target = plan.root().querySelector(`${entry} polygon`)!
    const old = Object.getOwnPropertyDescriptor(globalThis, 'PointerEvent')
    Object.assign(globalThis, { PointerEvent: plan.dom.PointerEvent })
    try {
      await plan.event('pointerdown', [2, 2], { buttons: 1, ctrlKey: true }, target)
      await v.event('pointermove', [2.3, 2], { buttons: 1 })
      await v.event('pointermove', [5, 4], { buttons: 1 })
      expect(getMovingNode()?.id).toBe(node.id)
      await v.event('pointerup', [5, 4])
      expect(graph()).toBe(moves.free)
      checkPosts(node)
    } finally {
      if (old) Object.defineProperty(globalThis, 'PointerEvent', old)
      else Reflect.deleteProperty(globalThis, 'PointerEvent')
    }
  })

test('the selected canopy’s panel changes roof form, gutters and downspout', async () => {
  const { node } = await place('2d', 'free')
  const prior = useInspectorExpanded.getState()
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <InspectedNodesContext.Provider value={[node.id]}>
          <Inspector />
        </InspectedNodesContext.Provider>,
      ),
    )
    for (const label of [
      'Post layout',
      'Count',
      'Target spacing',
      'Framing',
      'Gutter profile',
      'When resizing',
      'Roof covering',
      'Footings',
    ])
      expect(container.textContent).toContain(label)
    for (const [label, expected] of [
      ['Gable', 'b377a1cf95afae97'],
      ['Butterfly', 'd70a344a6e22e115'],
      ['Downspout', '187b6a262ed251ff'],
      ['Gutters', '7c6225ebc11d3e28'],
    ] as const) {
      const button = [...container.querySelectorAll('button')].find((b) => b.textContent === label)!
      await act(async () => button.click())
      expect(graph()).toBe(expected)
      expect(selection()).toEqual([node.id])
    }
    expect(steps()).toBe(5)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    useInspectorExpanded.setState(prior, true)
  }
})

test('the panel’s continuation action switches from one canopy to a run', async () => {
  const v = await open('split')
  const context = getActiveContinuationContext()
  expect(context).toBe('canopy')
  expect(CONTINUATION_PROFILES[context!].options).toEqual(['single', 'continuous'])
  await act(async () => {
    useEditor.getState().cycleContinuation(context!)
  })
  await v.click([0, 0])
  expect(saved()).toEqual(v.before)
  await v.click([6, 0])
  expect(graph()).toBe('ec8f925a03d7a06a')
})

test('moving in plan after placing in 3D publishes the move alone', async () => {
  const v = await open('split')
  await act(async () => {
    useEditor.getState().setViewLayout(sceneLayout('3d'))
    useEditor.setState({ isFloorplanHovered: false })
  })
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await v.canvas!.event(type, [2, 2])
  expect(graph()).toBe(placements.free)
  const node = canopies()[0]!
  await act(async () => {
    useEditor.getState().setViewLayout(sceneLayout('2d'))
    useEditor.setState({ isFloorplanHovered: true })
    useViewer.getState().setSelection({ selectedIds: [] })
  })
  const plan = v.plan!
  const target = () => plan.root().querySelector(`[data-node-id="${node.id}"] polygon`)!
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await plan.event(type, [2, 2], { detail: 1 }, target())
  expect(selection()).toEqual([node.id])
  await pickUp(node.id)
  await v.event('pointermove', [5, 4])
  expect(useLiveNodeOverrides.getState().get(node.id)).toMatchObject({ position: [5, 0, 2.625] })
  const commits: SceneCommit[] = []
  const stopListening = subscribeSceneCommits((commit) => commits.push(commit))
  try {
    for (const type of ['pointerdown', 'pointerup', 'click'])
      await plan.event(type, [5, 4], { detail: 1 }, target())
  } finally {
    stopListening()
  }
  expect(commits).toHaveLength(1)
  expect(commits[0]!.patch.nodeCreates).toHaveLength(0)
  expect(commits[0]!.patch.nodeUpdates).toMatchObject([
    { id: node.id, data: { position: [5, 0, 2.625] } },
  ])
  expect(graph()).toBe(moves.free)
  expect(steps()).toBe(2)
  checkPosts(node)
  expect(useFloorplanMode.getState().notice).toBeNull()
})

for (const pane of ['plan', 'canvas'] as const)
  test(`split move from the ${pane} shows one complete canopy in plan`, async () => {
    const { v, node } = await place('split', 'free')
    const svg = v.plan!.root()
    const footprint = () =>
      svg.querySelector(`[data-node-id="${node.id}"] polygon`)?.getAttribute('points')
    const before = footprint()
    expect(before).toBeTruthy()
    if (pane === 'canvas') {
      Object.assign(svg, {
        getBoundingClientRect: () => ({ left: -5000, top: 0, right: -1, bottom: 1000 }),
      })
      await act(async () => useEditor.setState({ isFloorplanHovered: false }))
    }
    await pickUp(node.id)
    await v[pane]!.event('pointermove', [5, 4])
    await frame()
    expect(footprint()).toBeTruthy()
    expect(footprint()).not.toBe(before)
    expect(svg.querySelector('[data-floorplan-placement-preview] polygon')).toBeNull()
    expect(v.canvas!.scene().getObjectByName('placement-preview')).toBeUndefined()
    const live = useLiveNodeOverrides.getState()
    expect(live.get(node.id)?.position).toEqual([5, 0, 2.625])
    for (const child of node.children) {
      const part = nodes()[child]!
      if (part.type === 'column') expect(live.get(child)?.position).toBeDefined()
      if (part.type === 'roof') expect(live.get(part.children[0]!)).toBeDefined()
    }
    await v[pane]!.event('pointermove', [2, 2])
    await frame()
    expect(footprint()).toBe(before)
    expect(svg.querySelector('[data-floorplan-placement-preview] polygon')).toBeNull()
    expect(steps()).toBe(1)
  })

test('split move from the canvas', async () => {
  const { v, node } = await place('split', 'free')
  // Keep the canvas outside the plan's synthetic bounds.
  Object.assign(v.plan!.root(), {
    getBoundingClientRect: () => ({ left: -5000, top: 0, right: -1, bottom: 1000 }),
  })
  await act(async () => useEditor.setState({ isFloorplanHovered: false }))
  await pickUp(node.id)
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await v.canvas!.event(type, [5, 4])
  expect(graph()).toBe(moves.free)
  expect(steps()).toBe(2)
  expect(getMovingNode()).toBeNull()
  expect(selection()).toEqual([])
  checkPosts(node)
})

for (const layout of ['3d', '2d'] as const) {
  for (const change of ['delete', 'rename'] as const)
    test(`${layout} move respects a concurrent ${change}`, async () => {
      const { v, node } = await place(layout, 'free')
      await pickUp(node.id)
      await v.event('pointermove', [5, 4])
      await act(async () => {
        if (change === 'delete') useScene.getState().deleteNode(node.id)
        else useScene.getState().updateNode(node.id, { name: 'New name' })
      })
      await v.click([5, 4])
      expect(getMovingNode()).toBeNull()
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
      if (change === 'delete') {
        expect(saved()).toEqual(v.before)
        expect(steps()).toBe(2)
      } else {
        expect(canopies()[0]).toMatchObject({ name: 'New name', position: [5, 0, 2.625] })
        expect(graph()).toBe('d8825bfe850b6ddb')
        expect(steps()).toBe(3)
      }
    })
}

test('a split run shares the same anchor in both directions', async () => {
  const v = await open('split', [], true)
  await v.click([0, 0])
  expect(steps()).toBe(0)
  await act(async () => useEditor.setState({ isFloorplanHovered: false }))
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await v.canvas!.event(type, [3, 0])
  expect(canopies().map((n) => n.span)).toEqual([3])
  await act(async () => useEditor.setState({ isFloorplanHovered: true }))
  await v.click([3, 4])
  expect(canopies().map((n) => n.span)).toEqual([3, 4])
  expect(steps()).toBe(2)
})

test('Enter leaves a focused tile alone and keeps the anchor', async () => {
  const v = await open('2d', [], true)
  await v.click([0, 0])
  const { dom } = v.plan!
  const button = dom.document.createElement('button')
  dom.document.body.appendChild(button)
  button.focus()
  const enter = v.plan!.keyEvent('keydown', 'Enter', {})
  await act(async () => {
    button.dispatchEvent(enter as never)
  })
  expect(enter.defaultPrevented).toBe(true)
  await v.click([3, 0])
  expect(canopies().map((n) => n.span)).toEqual([3])
})

for (const layout of ['2d', '3d'] as const)
  for (const loss of ['blur', 'pointercancel', 'lostpointercapture', 'second touch', 'camera']) {
    test(`${layout} ignores the click after ${loss} and accepts the next press`, async () => {
      const v = await open(layout)
      const at: Point = [2, 2]
      await v.event('pointermove', at)
      await v.event('pointerdown', at, { buttons: 1 })
      if (loss === 'second touch')
        await v.event('pointerdown', at, {
          pointerId: 2,
          isPrimary: false,
          pointerType: 'touch',
          buttons: 1,
        })
      else if (loss === 'camera') await v.event('pointermove', at, { buttons: 5 })
      else {
        const Kind = (window as unknown as { Event?: typeof Event }).Event ?? Event
        await act(async () => {
          window.dispatchEvent(Object.assign(new Kind(loss), { pointerId: 1 }))
        })
      }
      await v.event('pointerup', at)
      await v.event('click', at)
      expect(steps()).toBe(0)
      expect(saved()).toEqual(v.before)
      await v.click(at)
      expect(steps()).toBe(1)
      expect(graph()).toBe(placements.free)
    })
  }

test('wall height follows the change from the first 3D contact', async () => {
  const wall = wallAt(0, 0, 12)
  const node = LeanToExtensionNode.parse({
    parentId: wall.id,
    position: [2, 0, 0.05],
    autoSpan: false,
    span: 2,
    connectionMode: 'manual',
    highEdgeHeight: 2.5,
  })
  const v = await open('3d', [wall, node], false, node)
  await pickUp(node.id)
  await v.hit(wall, [3, 0.05], 1.25, undefined, false)
  await frame()
  expect(useLiveNodeOverrides.getState().get(node.id)?.visible).toBe(false)
  await v.hit(wall, [4, 0.05], 1.75)
  expect(canopies()[0]!.highEdgeHeight).toBeCloseTo(3)
  expect(useLiveNodeOverrides.getState().get(node.id)).toBeUndefined()
  expect(steps()).toBe(1)
})

for (const change of ['rename', 'resize', 'delete'] as const)
  test(`rechecks the shown host on a peer ${change} before the next paint`, async () => {
    const wall = wallAt()
    const v = await open('2d', [wall])
    const at: Point = [3, 0.05]
    await v.event('pointermove', at)
    await act(async () => {
      if (change === 'delete') useScene.getState().deleteNode(wall.id)
      else
        useScene
          .getState()
          .updateNode(wall.id, change === 'resize' ? { end: [9, 0] } : { name: 'New name' })
    })
    for (const type of ['pointerdown', 'pointerup', 'click'])
      await v.plan!.event(type, at, { detail: 1 })
    if (change === 'rename') {
      expect(canopies()[0]?.parentId).toBe(wall.id)
      expect(nodes()[wall.id]?.name).toBe('New name')
    } else {
      expect(canopies()).toHaveLength(0)
      await frame()
      await v.click(at)
      expect(canopies()[0]?.parentId).toBe(change === 'delete' ? level.id : wall.id)
    }
    expect(steps()).toBe(2)
  })

test('Escape immediately after a canopy menu pickup leaves the selection clear', async () => {
  const { v, node } = await place('3d', 'free')
  await pickUp(node.id)
  await v.key('Escape')
  expect(getMovingNode()).toBeNull()
  expect(selection()).toEqual([])
  expect(steps()).toBe(1)
})

test('a move publishes one preview per paint and accepts the latest point before paint', async () => {
  const { v, node } = await place('2d', 'free')
  await pickUp(node.id)
  const patches = spyOn(managed, 'leanToManagedPreviewOverrides')
  const previews: AnyNode[] = []
  const unsubscribe = usePlacementPreview.subscribe(({ node }, before) => {
    if (node && before.node !== node) previews.push(node)
  })
  try {
    for (const x of [3, 4, 5]) await v.input('pointermove', [x, 4])
    expect(previews).toHaveLength(0)
    expect(patches).not.toHaveBeenCalled()
    await frame()
    expect(patches).toHaveBeenCalledTimes(1)
    expect(previews).toHaveLength(1)
    expect(previews[0]).toMatchObject({ position: [5, 0, 2.625] })
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
      await v.input(type, [7, 4], { detail: 1 })
    expect(canopies()[0]?.position).toEqual([7, 0, 2.625])
    expect(steps()).toBe(2)
    await frame()
    expect(previews).toHaveLength(1)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    expect(patches).toHaveBeenCalledTimes(1)
  } finally {
    patches.mockRestore()
    unsubscribe()
  }
})

test('switching views hands off an accepted anchor and leaves no hidden preview', async () => {
  const v = await open('split', [], true)
  await act(async () => useEditor.getState().setViewLayout(sceneLayout('2d')))
  await v.click([1, 1])
  expect(steps()).toBe(0)
  await act(async () => {
    useEditor.getState().setViewLayout(sceneLayout('3d'))
    useEditor.setState({ isFloorplanHovered: false })
  })
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await v.canvas!.event(type, [5, 1])
  expect(canopies().map((n) => n.span)).toEqual([4])
  await v.key('Escape')
  await frame()
  expect(usePlacementPreview.getState().node).toBeNull()
  expect(useEditor.getState().tool).toBe(kind)
})

for (const layout of ['2d', '3d'] as const)
  for (const command of ['menu', 'Ctrl+D'] as const)
    test(`${layout} ${command} carries a visible wall copy with its own parts`, async () => {
      const wall = wallAt(0, 0, 12)
      const { extension, children, posts } = createLeanToAssembly(
        LeanToExtensionNode.parse({
          parentId: wall.id,
          position: [2, 0, 0.05],
          autoSpan: false,
          span: 2,
        }),
      )
      const v = await open(layout, [wall, extension, ...children], false, extension)
      await frame()
      if (command === 'menu') await act(async () => menuAction()!({ stopPropagation() {} }))
      else await v.key('d', { ctrlKey: true })
      await frame()
      const draft = getMovingNode()!
      expect(draft?.type).toBe(kind)
      await v.hit(wall, [7, 0.05], 1.5, undefined, false)
      await frame()
      if (v.plan) {
        const visible = v.plan.root().querySelector('[data-floorplan-placement-preview] polygon')
        const live = useLiveNodeOverrides.getState().get(draft.id)
        expect(!!visible || (live?.visible !== false && live?.position?.[0] === 7)).toBe(true)
      }
      await v.hit(wall, [7, 0.05])
      expect(getMovingNode()).toBeNull()
      const copy = canopies().find((n) => n.id !== extension.id)!
      expect(copy).toMatchObject({ parentId: wall.id, position: [7, 0, 0.05] })
      assembly(copy, posts.length)
      checkPosts(extension)
      expect(steps()).toBe(1)
      await history('undo')
      expect(saved()).toEqual(v.before)
    })

for (const layout of ['2d', '3d'] as const) {
  test(`${layout} F leaves a move alone`, async () => {
    const { v, node } = await place(layout, 'free')
    await pickUp(node.id)
    await v.key('f')
    expect(getMovingNode()?.id).toBe(node.id)
    expect(useEditor.getState().tool).toBeNull()
    await v.click([5, 4])
    expect(graph()).toBe(moves.free)
  })
  test(`${layout} C ends the run before the next turn`, async () => {
    const v = await open(layout, [], true)
    await v.click([0, 0])
    await v.key('c')
    await frame()
    expect(useEditor.getState().draftVertexCount).toBe(0)
    await v.key('r')
    await v.click([2, 2])
    expect(canopies()[0]?.rotation[1]).toBeCloseTo(Math.PI / 4)
  })
  test(`${layout} Ctrl and Cmd leave R to the browser`, async () => {
    const v = await open(layout)
    for (const key of ['ctrlKey', 'metaKey']) await v.key('r', { [key]: true })
    await v.click([2, 2])
    expect(graph()).toBe(placements.free)
  })
  test(`${layout} losing the supporting slab ends the move`, async () => {
    const { v, node } = await place(layout, 'slab')
    await pickUp(node.id)
    await v.event('pointermove', [5, 4])
    await act(async () => useScene.getState().deleteNode(slab.id))
    await frame()
    expect(getMovingNode()).toBeNull()
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  })
}
for (const prior of ['no paint', 'ground'] as const)
  for (const change of ['resize', 'delete', 'rename'] as const)
    test(`${prior} before a peer ${change} of the pending wall`, async () => {
      const wall = wallAt()
      const v = await open('2d', [wall])
      if (prior === 'ground') await v.event('pointermove', [2, 4])
      const at: Point = [3, 0.05]
      await v.input('pointermove', at)
      await act(async () => {
        if (change === 'delete') useScene.getState().deleteNode(wall.id)
        else
          useScene
            .getState()
            .updateNode(wall.id, change === 'resize' ? { end: [9, 0] } : { name: 'Renamed' })
      })
      for (const type of ['pointerdown', 'pointerup', 'click'])
        await v.input(type, at, { detail: 1 })
      if (change !== 'rename') {
        expect(canopies()).toHaveLength(0)
        await frame()
        expect(usePlacementPreview.getState().node?.parentId).toBe(
          change === 'delete' ? level.id : wall.id,
        )
        await v.click(at)
      }
      expect(canopies()).toHaveLength(1)
      expect(steps()).toBe(2)
    })

for (const gone of ['leave', 'mesh leave', 'delete', 'delete before paint', 'delete after leave'])
  test(`3d releases a wall on ${gone}`, async () => {
    const wall = wallAt()
    const v = await open('3d', [wall])
    await v.hit(wall, [3, 0.05], 1.5, undefined, false)
    if (gone !== 'delete before paint') await frame()
    await act(async () => {
      if (gone === 'leave' || gone === 'delete after leave') emitter.emit('grid:leave')
      if (gone === 'mesh leave') emitter.emit('node:leave', { node: wall } as never)
      if (gone.startsWith('delete')) useScene.getState().deleteNode(wall.id)
    })
    await frame()
    const deleted = gone.startsWith('delete')
    const at: Point = deleted ? [3, 0.05] : [4, 5]
    for (const type of ['pointerdown', 'pointerup', 'click']) await v.input(type, at)
    if (deleted) {
      expect(canopies()).toHaveLength(0)
      await frame()
      expect(usePlacementPreview.getState().node?.parentId).toBe(level.id)
      await v.click(at)
    }
    expect(canopies()[0]).toMatchObject({ parentId: level.id, hostKind: 'freestanding' })
  })

test('a wall deleted under the same pixel shows the ground proposal before placing it', async () => {
  const wall = wallAt()
  const v = await open('3d', [wall])
  const floor: Point = [3, -1.5]
  await v.hit(wall, [3, 0.05], 1.5, undefined, false, v.canvas!.screen(floor))
  await frame()
  expect(usePlacementPreview.getState().node?.parentId).toBe(wall.id)
  await act(async () => useScene.getState().deleteNode(wall.id))
  for (const type of ['pointerdown', 'pointerup', 'click']) await v.input(type, floor)
  await frame()
  expect(canopies()).toHaveLength(0)
  const shown = usePlacementPreview.getState().node
  expect(shown?.parentId).toBe(level.id)
  await v.click(floor)
  expect(canopies()).toMatchObject([{ position: shown!.position, parentId: level.id }])
})

for (const sameRay of [true, false])
  test(`a wall disappears without screen coordinates, same ray: ${sameRay}`, async () => {
    const wall = wallAt()
    await open('3d', [wall])
    const ray = sameRay
      ? { origin: new Vector3(3, 3, 1.6), direction: new Vector3(0, -1.5, -1.55).normalize() }
      : undefined
    const position = [3, 1.5, 0.05]
    const hit = {
      node: wall,
      position,
      localPosition: position,
      normal: [0, 0, 1],
      nativeEvent: { ray },
    }
    await act(async () => emitter.emit('node:move', hit as never))
    await frame()
    expect(usePlacementPreview.getState().node?.parentId).toBe(wall.id)
    await act(async () => useScene.getState().deleteNode(wall.id))
    const floor = [3, 0, sameRay ? -1.5 : 0.05]
    const click = { position: floor, localPosition: floor, nativeEvent: { ray } }
    await act(async () => emitter.emit('grid:click', click as never))
    expect(canopies()).toHaveLength(sameRay ? 0 : 1)
  })

test('a wall shortened below the held span shows the clamped position before dropping', async () => {
  const wall = wallAt()
  const node = LeanToExtensionNode.parse({
    parentId: wall.id,
    position: [2, 0, 0.05],
    span: 4,
    autoSpan: false,
    connectionMode: 'manual',
  })
  const v = await open('3d', [wall, node], false, node)
  await pickUp(node.id)
  const at: Point = [3, 0.05]
  const hit = (commit: boolean) => v.hit(wall, at, 1.5, undefined, commit, v.canvas!.screen(at))
  await v.hit(wall, at, 1, undefined, false)
  await hit(false)
  await frame()
  expect(usePlacementPreview.getState().node?.position?.[0]).toBeCloseTo(3)
  await act(async () => useScene.getState().updateNode(wall.id, { end: [2.5, 0] }))
  await hit(true)
  await frame()
  expect(getMovingNode()?.id).toBe(node.id)
  expect(steps()).toBe(1)
  const shown = usePlacementPreview.getState().node
  expect(shown?.position?.[0]).toBeLessThan(2.5)
  await hit(true)
  expect(getMovingNode()).toBeNull()
  expect(nodes()[node.id]?.position).toEqual(shown!.position)
  expect(steps()).toBe(2)
})

test('a click at a new screen point after the wall changes places there immediately', async () => {
  const wall = wallAt()
  const v = await open('3d', [wall])
  await v.hit(wall, [3, 0.05], 1.5, undefined, false, v.canvas!.screen([3, 0.05]))
  await act(async () => useScene.getState().updateNode(wall.id, { end: [9, 0] }))
  for (const type of ['pointerdown', 'pointerup', 'click']) await v.input(type, [4, 5])
  expect(canopies()[0]).toMatchObject({ parentId: level.id, position: [4, 0, 3.625] })
})

for (const leave of ['grid:leave', 'node:leave'] as const)
  test(`Escape still clears the 3D drawing selection after ${leave}`, async () => {
    const wall = wallAt()
    const v = await open('3d', [wall])
    await act(async () => useViewer.getState().setSelection({ selectedIds: [wall.id] }))
    await v.hit(wall, [3, 0.05], 1.5, undefined, false)
    await act(async () => emitter.emit(leave, { node: wall } as never))
    expect(selection()).toEqual([wall.id])
    await v.key('Escape')
    expect(selection()).toEqual([])
    expect(useEditor.getState().tool).toBeNull()
  })

test('a refused canvas move keeps the whole canopy on its wall', async () => {
  const { v, node, wall } = await place('3d', 'wall')
  await pickUp(node.id)
  await v.event('pointermove', [5, 4])
  expect(usePlacementPreview.getState().valid).toBe(false)
  expect(getEffectiveNode(node)).toMatchObject({ parentId: wall.id, position: node.position })
  await v.click([5, 4])
  expect(getMovingNode()?.id).toBe(node.id)
  expect(graph()).toBe(placements.wall)
  await v.hit(wall, [4, 0.05])
  expect(graph()).toBe(moves.wall)
})

async function wallMove(withNeighbor = false) {
  const wall = wallAt(0, 0, 12)
  const make = (x: number, height: number) =>
    LeanToExtensionNode.parse({
      parentId: wall.id,
      position: [x, 0, 0.05],
      span: 2,
      autoSpan: false,
      connectionMode: 'manual',
      highEdgeHeight: height,
    })
  const a = make(2, 2.5)
  const v = await open('3d', [wall, a, ...(withNeighbor ? [make(8, 3.2)] : [])], false, a)
  await pickUp(a.id)
  await v.hit(wall, [5, 0.05], 1.25, undefined, false)
  await frame()
  return { v, wall, a }
}
for (const cm of [1, 2])
  test(`a peer shifts the held canopy by ${cm} cm in plan`, async () => {
    const { v, wall, a } = await wallMove()
    await act(async () => useScene.getState().updateNode(wall.id, { end: [6.15 - cm / 100, 0] }))
    await v.hit(wall, [5, 0.05], 1.25)
    if (cm > 1) {
      expect(getMovingNode()?.id).toBe(a.id)
      await v.hit(wall, [5, 0.05], 1.25)
    }
    expect(getMovingNode()).toBeNull()
    expect(nodes()[a.id]?.position?.[0]).toBeCloseTo(5 - cm / 100, 5)
  })
for (const edit of ['shorten', 'width', 'rename'])
  test(`a peer can ${edit} during a wall move`, async () => {
    const { v, wall, a } = await wallMove()
    await act(async () => {
      if (edit === 'shorten') useScene.getState().updateNode(wall.id, { end: [5.5, 0] })
      else
        useScene.getState().updateNode(a.id, edit === 'width' ? { span: 4 } : { name: 'Renamed' })
    })
    await v.hit(wall, [5, 0.05], 1.25)
    if (edit !== 'rename') {
      expect(getMovingNode()?.id).toBe(a.id)
      expect(steps()).toBe(1)
      await frame()
      expect(usePlacementPreview.getState().node).toMatchObject(
        edit === 'width' ? { span: 4 } : { position: [4.35, 0, 0.05] },
      )
      await v.hit(wall, [5, 0.05], 1.25)
    }
    expect(getMovingNode()).toBeNull()
    expect(steps()).toBe(2)
    if (edit === 'rename') expect(nodes()[a.id]?.name).toBe('Renamed')
  })
for (const [y, expected] of [
  [4, 5.25],
  [20, 10],
  [-4, 0.8],
] as const)
  test(`wall move follows height to ${expected}`, async () => {
    const { v, wall } = await wallMove()
    await v.hit(wall, [6, 0.05], y)
    expect(canopies()[0]?.highEdgeHeight).toBeCloseTo(expected)
  })
test('R is silent on a wall move', async () => {
  const { v } = await wallMove()
  const sounds: string[] = []
  const onRotate = () => sounds.push('rotate')
  sfxEmitter.on('sfx:item-rotate', onRotate)
  try {
    await v.key('r')
    expect(sounds).toEqual([])
  } finally {
    sfxEmitter.off('sfx:item-rotate', onRotate)
  }
})
for (const alt of [false, true])
  test(`neighbor snap without a grid, Alt ${alt}`, async () => {
    const { v, wall } = await wallMove(true)
    await act(async () => useEditor.getState().setSnappingMode('polygon', 'off'))
    await v.hit(wall, [5.68, 0.05], 1.75, undefined, false, { altKey: alt })
    await frame()
    const held = usePlacementPreview.getState().node as LeanToExtensionNode
    expect(held.position[0]).toBeCloseTo(alt ? 5.68 : 5.7, 8)
    expect(useLiveNodeOverrides.getState().get(held.id)?.position).toEqual(held.position)
  })
test('hover draws the root without building parts and a 3D move only draws the ghost', async () => {
  const v = await open('3d')
  const build = spyOn(parts, 'createLeanToAssembly')
  const patches = spyOn(managed, 'leanToManagedPreviewOverrides')
  try {
    await v.event('pointermove', [2, 2])
    expect(usePlacementPreview.getState().node?.type).toBe(kind)
    expect(build).not.toHaveBeenCalled()
    await v.click([2, 2])
    expect(build).toHaveBeenCalledTimes(1)
    await pickUp(canopies()[0]!.id)
    await v.event('pointermove', [4, 4])
    expect(patches).not.toHaveBeenCalled()
  } finally {
    build.mockRestore()
    patches.mockRestore()
  }
})

for (const layout of ['2d', '3d'] as const)
  for (const what of ['free', 'wall'] as const)
    test(`${layout} paste ${what} with children`, async () => {
      const { v, node } = await place(layout, what)
      const before = saved()
      await v.key('c', { ctrlKey: true })
      await v.key('v', { ctrlKey: true })
      await frame()
      await v.click([8, 6])
      await frame()
      expect(canopies()).toHaveLength(2)
      const pasted = canopies().find((n) => n.id !== node.id)!
      expect(pasted.hostKind).toBe('freestanding')
      expect(pasted.position[0]).toBeCloseTo(8)
      expect(pasted.position[2]).toBeCloseTo(6)
      expect(pasted.children.some((id) => node.children.includes(id))).toBe(false)
      checkPosts(pasted)
      checkPosts(node)
      await history('undo')
      expect(saved()).toEqual(before)
    })
