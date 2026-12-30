import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  useDrawingFamilyPreview,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useNodeEvents } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { isValidElement, type ReactNode } from 'react'
import { Group, Ray, Vector3 } from 'three'
import { type DrawnView, openView, peerEdit, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'
import { paintFrame, stubHtml } from './harness'

type At = [number, number]
const canopy = 'lean-to-extension'
const preview = () => useDrawingFamilyPreview.getState().preview
const placed = (kind: string) => useScene.document.byKind(kind)
function positionOf(node?: AnyNode | null) {
  if (!node || !('position' in node)) throw new Error('Expected a preview with a position')
  return node.position
}
const wall = (z: number) =>
  WallNode.parse({ parentId: level.id, start: [-3, z], end: [3, z], height: 3, thickness: 0.2 })
const far = wall(-9)
const rename = () =>
  peerEdit(({ nodes }) => {
    nodes[far.id]!.name += ' renamed'
  })
const remove = (node: AnyNode) =>
  peerEdit(({ nodes }) => {
    delete nodes[node.id]
    const parent = nodes[level.id] as typeof level
    parent.children = parent.children.filter((id) => id !== node.id)
  })
let view: DrawnView
afterEach(async () => {
  await view?.close()
})
installEditorScene()

async function open(
  tool: string,
  layout: '2d' | '3d' | 'split',
  nodes: AnyNode[] = [],
  chain = false,
) {
  storey(nodes, layout)
  useEditor.getState().setContinuation('canopy', chain ? 'continuous' : 'single')
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.getState().setContinuation('wall', 'single')
  useEditor.getState().setGridSnapStep(0.5)
  useEditor.getState().armToolMode({ mode: 'build', tool })
  view = await openView(layout, { ground: layout !== '2d' })
  return view
}

const slab = SlabNode.parse({
  parentId: level.id,
  elevation: 3,
  thickness: 0.2,
  polygon: [
    [-3, -4],
    [3, -4],
    [3, 0],
    [-3, 0],
  ],
})
const roof = RoofNode.parse({ parentId: level.id, position: [0, 3, -2] })
const eave = RoofSegmentNode.parse({
  parentId: roof.id,
  roofType: 'gable',
  width: 6,
  depth: 4,
  wallHeight: 0,
  pitch: 25,
  overhang: 0.3,
})
const near = wall(0)
const under = { ...near, thickness: 0.1 }

for (const [hostKind, nodes, expected] of [
  ['freestanding', [], { parentId: level.id }],
  ['slab-edge', [slab], { hostSlabId: slab.id }],
  ['wall', [under, roof, eave], { parentId: under.id, hostRoofId: roof.id }],
] as const)
  test(`site under the pointer allows a ${hostKind} canopy`, async () => {
    const v = await open(canopy, '3d', [...nodes])
    const at: At = [0, 0.1]
    await v.hover(at)
    expect(preview()?.nodes[0]).toMatchObject({ hostKind, ...expected })
    await v.event('pointerleave', at)
    await v.event('pointerenter', at)
    await v.pressHere(at)
    expect(placed(canopy)).toMatchObject([{ hostKind, ...expected }])
  })

test('a finished canopy side leaves the plan to the next drafting click', async () => {
  const v = await open(canopy, '2d', [], true)
  await v.click([-3, -2])
  await v.click([3, -2])
  expect(placed(canopy)).toHaveLength(1)
  expect(useInteractionScope.getState().scope.kind).toBe('drafting')
  await v.key('Escape')
  await v.key('Escape')
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
})

test('a peer deleting the pointed wall in plan shows the free canopy before it can be saved', async () => {
  const v = await open(canopy, '2d', [near])
  const at: At = [-1, 0.12]
  await v.hover(at)
  expect(preview()?.nodes[0]?.parentId).toBe(near.id)
  await remove(near)
  await v.pressHere(at)
  expect(placed(canopy)).toHaveLength(0)
  const shown = preview()?.nodes[0]
  expect(shown).toMatchObject({ hostKind: 'freestanding' })
  await v.pressHere(at)
  expect(placed(canopy)).toMatchObject([{ position: positionOf(shown) }])
})

test('a still wall hit survives a peer rename and a mesh leave and enter', async () => {
  const v = await open(canopy, '3d', [near, far])
  const object = new Group()
  object.position.set(-3, 0, 0)
  const point = new Vector3(-1, 1.2, 0.1)
  const origin = new Vector3(0, 13, 10)
  const ray = new Ray(origin, point.clone().sub(origin).normalize())
  const floor = ray.at(-origin.y / ray.direction.y, new Vector3())
  const event = {
    point,
    object,
    ray,
    face: { normal: new Vector3(0, 0, 1) },
    button: 0,
    stopPropagation() {},
    nativeEvent: { ...v.canvas!.screen([floor.x, floor.z]), stopPropagation() {} },
  } as never
  const handlers = useNodeEvents(near, near.type)
  await act(async () => handlers.onPointerMove(event))
  await act(async () => paintFrame())
  expect(preview()?.nodes[0]?.parentId).toBe(near.id)
  await rename()
  await act(async () => {
    handlers.onPointerLeave(event)
    handlers.onPointerEnter(event)
    handlers.onPointerDown(event)
    handlers.onPointerUp(event)
  })
  expect(placed(canopy)).toMatchObject([{ parentId: near.id }])
})

for (const tool of ['column', canopy])
  test(`a peer rename keeps the still 3D click of a ${tool}`, async () => {
    const v = await open(tool, '3d', [near, far])
    const at: At = tool === canopy ? [-1, 0.1] : [1, 3]
    await v.hover(at)
    const shown = usePlacementPreview.getState().node
    expect(shown?.parentId).toBe(tool === canopy ? near.id : level.id)
    await rename()
    await v.event('pointerleave', at)
    await v.event('pointerenter', at)
    await v.pressHere(at)
    expect(placed(tool)).toMatchObject([{ position: positionOf(shown), parentId: shown!.parentId }])
  })

for (const [tool, radius] of [
  ['pipe-segment', 0.0254],
  ['duct-segment', 0.1016],
] as const) {
  test(`${tool} repeated moves over the same ground keep one start`, async () => {
    const v = await open(tool, '3d')
    const at: At = [0, 1]
    await v.move(at)
    const start = preview()?.cursor
    expect(start?.[1]).toBeCloseTo(radius, 6)
    for (let i = 0; i < 10; i++) await v.move(at)
    expect(preview()?.cursor).toEqual(start)
    expect(preview()?.sample?.surface?.hostId).toBeUndefined()
    await v.pressHere(at)
    await v.click([2, 1])
    expect(placed(tool)).toMatchObject([{ path: [start, [2, radius, 1]] }])
  })

  test(`${tool} stays level from the 3D ground to the plan in split view`, async () => {
    const v = await open(tool, 'split')
    await v.hover([0, 1])
    await v.pressHere([0, 1])
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
      await v.plan!.event(type, [2, 1], { buttons: type === 'pointerdown' ? 1 : 0, detail: 1 })
    expect(placed(tool)).toMatchObject([
      {
        path: [
          [0, radius, 1],
          [2, radius, 1],
        ],
      },
    ])
  })

  test(`${tool} prompts for the next endpoint at the 3D cursor`, async () => {
    const v = await open(tool, '3d')
    const labels: ReactNode[] = []
    stubHtml(({ children }) => {
      const label = isValidElement<{ children?: ReactNode }>(children) && children.props.children
      if (
        isValidElement<{ children?: ReactNode }>(label) &&
        'data-connection-feedback' in label.props
      )
        labels.push(label.props.children)
      return null
    })
    for (const x of [-3, 0]) {
      labels.length = 0
      await v.click([x, 2])
      expect(labels.at(-1)).toContain('Choose an endpoint')
    }
  })

  for (const layout of ['2d', '3d'] as const) {
    test(`${layout} ${tool} keeps drawing through a peer rename`, async () => {
      const v = await open(tool, layout, [far])
      await v.click([-3, 2])
      await v.hover([-1, 2])
      const start = preview()!.points[0]!
      await rename()
      expect(preview()?.points).toEqual([start])
      await v.click([0, 2])
      expect(placed(tool)).toHaveLength(1)
      await v.hover([2, 2])
      await rename()
      await v.pressHere([2, 2])
      expect(placed(tool)).toHaveLength(2)
      await v.hover([4, 2])
      await remove(placed(tool).at(-1)!)
      expect(preview()?.points ?? []).toEqual([])
    })

    test(`${layout} ${tool} waits for an endpoint after each click`, async () => {
      const v = await open(tool, layout)
      for (const x of [-3, 0]) {
        await v.click([x, 2])
        expect(usePlacementPreview.getState()).toMatchObject({ valid: true, reason: null })
        await v.move([x, 2])
        expect(preview()?.cursor).toEqual(preview()?.points[0])
        expect(usePlacementPreview.getState()).toMatchObject({ valid: true, reason: null })
      }
      await v.move([0.02, 2], { altKey: true })
      expect(preview()?.reason).toContain('at least')
    })
  }
}

test('a third 3D duct leg follows two size increases and Q', async () => {
  const v = await open('duct-segment', '3d')
  for (const x of [-4, -2, 0, 2]) {
    if (x === 0) {
      await v.key(']')
      await v.key(']')
    }
    if (x === 2) await v.key('q')
    const at: At = [x, 0]
    const { clientX, clientY } = v.canvas!.screen(at)
    const pixel = { clientX: Math.round(clientX), clientY: Math.round(clientY) }
    await v.move(at, { clientX: pixel.clientX + 3, clientY: pixel.clientY + 2 })
    await v.move(at, pixel)
    await v.pressHere(at, pixel)
    await act(async () => paintFrame())
  }
  expect(placed('duct-segment')).toHaveLength(3)
  expect(placed('duct-segment').at(-1)).toMatchObject({ shape: 'oval' })
})

test('a comma is decimal for a run, and goes on to the angle for a wall', async () => {
  const draw = async (tool: string) => {
    const v = await open(tool, '2d')
    await v.click([0, 0])
    await v.move([3, 0])
    for (const key of ['1', ',', '5', 'Enter']) await v.key(key)
    return placed(tool)[0] as unknown as { path: number[][]; end: number[] }
  }
  expect((await draw('pipe-segment')).path[1]).toEqual([1.5, 0.0254, 0])
  const { end } = await draw('wall')
  expect(Math.hypot(end[0]!, end[1]!)).toBeCloseTo(1)
  expect(Math.abs(Math.atan2(end[1]!, end[0]!))).toBeCloseTo((5 * Math.PI) / 180)
})
