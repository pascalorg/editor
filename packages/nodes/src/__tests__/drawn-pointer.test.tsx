import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  applySceneSnapshot,
  beginScenePreview,
  ColumnNode,
  emitter,
  getSceneDocument,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  useDrawnOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  useDrawingFamilyPreview,
  useEditor,
  useFloorplanMode,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useNodeEvents, useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { isValidElement, type ReactNode } from 'react'
import { Group, Ray, Vector3 } from 'three'
import { drawPipe } from '../pipe-segment/draw-plan'
import * as caps from '../shared/automatic-run-end-cap'
import { type DrawnView, openView, peerEdit, storey } from './drawn-views'
import { installEditorScene, level, site } from './editor-scene'
import { paintFrame, stubHtml } from './harness'
import { click } from './press-click'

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
let view: DrawnView | undefined
afterEach(async () => {
  await view?.close()
  view = undefined
})
installEditorScene()

async function open(
  tool: string,
  layout: '2d' | '3d' | 'split',
  nodes: AnyNode[] = [],
  chain = false,
) {
  await view?.close()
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

const notice = () => useFloorplanMode.getState().notice?.message
const changeWall = (patch: object) =>
  peerEdit(({ nodes }) => {
    Object.assign(nodes[near.id]!, patch)
  })

test('a wall slid along itself needs a second click on the new canopy in plan', async () => {
  const v = await open(canopy, '2d', [near])
  const at: At = [0, 0.15]
  await v.hover(at)
  expect(preview()?.nodes[0]?.parentId).toBe(near.id)
  useFloorplanMode.getState().dismissNotice()
  await changeWall({ start: [-1, 0], end: [5, 0] })
  await v.pressHere(at)
  expect(placed(canopy)).toHaveLength(0)
  expect(notice()).toContain('Someone else')
  const shown = preview()?.nodes[0]
  expect(shown?.parentId).toBe(near.id)
  await v.pressHere(at)
  expect(placed(canopy)).toMatchObject([{ parentId: near.id, position: positionOf(shown) }])
})

test('a 1 cm slide and a new finish still take the canopy shown on the wall', async () => {
  const v = await open(canopy, '2d', [near])
  const at: At = [0, 0.15]
  await v.hover(at)
  await changeWall({ start: [-2.99, 0], end: [3.01, 0], name: 'Painted', materialPreset: 'wood' })
  await v.pressHere(at)
  expect(placed(canopy)).toMatchObject([{ parentId: near.id }])
})

function wallHit(x: number, z = 0) {
  const nativeEvent = { clientX: 500 + x * 50, clientY: 400 }
  const localRay = { origin: [x, 3, 2.1], direction: [0, -0.6, -0.8] }
  const position = [x, 1.5, z + 0.1]
  const face = {
    nativeEvent,
    localRay,
    position,
    localPosition: position,
    surfaceLocalPosition: position,
    surfaceNormal: [0, 0, 1],
    surfaceHit: { kind: 'wall', hostId: near.id, levelId: level.id, face: 'side', side: 'front' },
  }
  const floor = { nativeEvent, localRay, position: [x, 0, -1.9], localPosition: [x, 0, -1.9] }
  const send = (run: () => void) =>
    act(async () => {
      run()
      paintFrame()
    })
  return {
    hover: () => send(() => emitter.emit('grid:move', face as never)),
    press: (onWall = false) => send(() => click('grid:click', onWall ? face : floor)),
  }
}

test('a 1 cm slide keeps the pipe start on the wall', async () => {
  await open('pipe-segment', '3d', [near])
  const hit = wallHit(1)
  await hit.hover()
  await changeWall({ start: [-2.99, 0], end: [3.01, 0] })
  await hit.press(true)
  expect(preview()?.points).toHaveLength(1)
})

test('even a small change of wall thickness needs a fresh pipe start', async () => {
  await open('pipe-segment', '3d', [near])
  const hit = wallHit(1)
  await hit.hover()
  useFloorplanMode.getState().dismissNotice()
  await changeWall({ thickness: 0.205 })
  await hit.press(true)
  expect(preview()?.points).toEqual([])
  expect(notice()).toContain('Someone else')
})

test('a changed supporting outline needs a fresh duct start at the same height', async () => {
  await open('duct-segment', '3d', [slab])
  const position = [0, slab.elevation, -2]
  const hit = {
    position,
    localPosition: position,
    nativeEvent: { clientX: 500, clientY: 400 },
    surfaceHit: { kind: 'slab', hostId: slab.id, levelId: level.id, face: 'top' },
  }
  await act(async () => emitter.emit('grid:move', hit as never))
  await act(async () => paintFrame())
  expect(preview()?.sample?.surface?.hostId).toBe(slab.id)
  useFloorplanMode.getState().dismissNotice()
  await peerEdit(({ nodes }) => {
    ;(nodes[slab.id] as typeof slab).polygon[0] = [-4, -4]
  })
  await act(async () => click('grid:click', hit))
  await act(async () => paintFrame())
  expect(preview()?.points).toEqual([])
  expect(notice()).toContain('Someone else')
})

for (const tool of [canopy, 'pipe-segment'])
  for (const [change, patch] of [
    ['moved away', { start: [-3, -5], end: [3, -5] }],
    ['shortened', { end: [-1, 0] }],
  ] as const)
    test(`a ${change} wall gives way to the live floor behind the 3D ${tool}`, async () => {
      await open(tool, '3d', [near])
      const hit = wallHit(2)
      await hit.hover()
      expect(preview()?.sample?.host?.id).toBe(near.id)
      useFloorplanMode.getState().dismissNotice()
      await changeWall(patch)
      await hit.press()
      expect(placed(tool)).toHaveLength(0)
      expect(preview()?.points).toEqual([])
      expect(notice()).toContain('Someone else')
      expect(preview()?.valid).toBe(true)
      if (tool === canopy) {
        expect(preview()?.nodes[0]).toMatchObject({ hostKind: 'freestanding' })
        await hit.press()
        expect(placed(tool)).toMatchObject([{ parentId: level.id }])
      } else {
        expect(preview()?.sample?.surface?.hostId).toBeUndefined()
        expect(preview()?.cursor?.[1]).toBeCloseTo(0.0254)
        const start = preview()?.cursor
        await hit.press()
        expect(preview()?.points).toEqual([start!])
      }
    })

for (const tool of ['pipe-segment', 'duct-segment']) {
  test(`Enter before starting a ${tool} stays quiet after a peer edit`, async () => {
    const v = await open(tool, '2d', [far])
    await v.hover([0, 2])
    useFloorplanMode.getState().dismissNotice()
    await rename()
    await v.key('Enter')
    expect(notice()).toBeUndefined()
    expect(preview()?.points).toEqual([])
  })

  test(`a renamed and repainted wall still takes the locked ${tool}`, async () => {
    await open(tool, '3d', [near])
    const start = wallHit(-2)
    await start.hover()
    await start.press(true)
    const end = wallHit(1)
    await end.hover()
    await changeWall({ name: 'Blue', material: { properties: { color: '#0000ff' } } })
    await end.press(true)
    expect(placed(tool)).toMatchObject([{ wallAttachment: { wallId: near.id } }])
  })
}

for (const leg of [1, 2])
  test(`a still endpoint cannot commit leg ${leg} locked to a wall that moved`, async () => {
    await open('pipe-segment', '3d', [near])
    for (const x of [-2, 0].slice(0, leg)) {
      const start = wallHit(x)
      await start.hover()
      await start.press(true)
    }
    const end = wallHit(2)
    await end.hover()
    expect(preview()?.sample?.surface?.hostId).toBe(near.id)
    useFloorplanMode.getState().dismissNotice()
    await peerEdit(({ nodes }) => {
      Object.assign(nodes[near.id]!, { start: [-3, -5], end: [3, -5] })
      const first = placed('pipe-segment')[0]
      if (first) nodes[first.id]!.name = 'Renamed'
    })
    await end.press()
    expect(notice()).toContain('Someone else')
    expect(placed('pipe-segment')).toHaveLength(leg - 1)
    expect(preview()?.sample?.surface?.hostId).toBeUndefined()
  })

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

/** The pointer on the near wall's own mesh, with the floor behind it at the same pixel. */
function meshHit(v: DrawnView) {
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
  return { event, handlers }
}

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

for (const layout of ['3d', 'split'] as const)
  test(`${layout} stays drawn when a peer deletes the wall a canopy is aimed at`, async () => {
    const v = await open(canopy, layout, [near, far])
    const { event, handlers } = meshHit(v)
    await act(async () => handlers.onPointerMove(event))
    await act(async () => paintFrame())
    expect(preview()?.nodes[0]?.parentId).toBe(near.id)
    // The view can draw again after the delete and before the tool has read it.
    const aimed = preview()
    await remove(near)
    await act(async () => useDrawingFamilyPreview.setState({ preview: { ...aimed! } }))
    const at: At = [1, 2]
    await v.hover(at)
    const shown = preview()?.nodes[0]
    expect(shown).toMatchObject({ hostKind: 'freestanding' })
    await v.pressHere(at)
    expect(placed(canopy)).toMatchObject([{ position: positionOf(shown) }])
  })

test('a still wall hit survives a peer rename and a mesh leave and enter', async () => {
  const v = await open(canopy, '3d', [near, far])
  const { event, handlers } = meshHit(v)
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

for (const tool of [canopy, 'column'])
  test(`a still click after confirmation takes the nearest mesh for ${tool}`, async () => {
    const v = await open(tool, '3d', [near, far])
    const at =
      tool === canopy
        ? v.canvas!.pointAt(near, new Vector3(-1, 1.2, 0.1))
        : v.canvas!.pointAt(site, new Vector3(1, 0, 3))
    await v.hover(at)
    const shown = usePlacementPreview.getState().node
    expect(shown?.parentId).toBe(tool === canopy ? near.id : level.id)
    if (tool === canopy) expect(preview()?.sample?.host?.id).toBe(near.id)
    await rename()
    await v.pressHere(at)
    expect(placed(tool)).toMatchObject([{ position: positionOf(shown), parentId: shown!.parentId }])
  })

for (const tool of ['pipe-segment', 'duct-segment'])
  for (const layout of ['2d', '3d'] as const)
    test(`${layout} ${tool} takes the second and third legs after confirmation`, async () => {
      const v = await open(tool, layout, [far])
      await v.click([-3, 2])
      await v.click([0, 2])
      await v.hover([2, 2])
      await peerEdit(({ nodes }) => {
        const leg = nodes[placed(tool)[0]!.id]!
        Reflect.deleteProperty(leg, 'containedIn')
        nodes[leg.id] = nodeRegistry.forNode(leg)!.schema.parse(leg) as AnyNode
      })
      await v.pressHere([2, 2])
      expect(placed(tool)).toHaveLength(2)
      await v.hover([4, 2])
      await rename()
      await v.pressHere([4, 2])
      expect(placed(tool)).toHaveLength(3)
    })

test('undo takes back a canopy side with the tool still armed', async () => {
  const v = await open(canopy, '2d', [], true)
  await v.click([-3, -2])
  await v.click([3, -2])
  expect(placed(canopy)).toHaveLength(1)
  await v.key('z', { metaKey: true, code: 'KeyZ' })
  expect(placed(canopy)).toHaveLength(0)
  expect(useEditor.getState().tool).toBe(canopy)
  expect(preview()?.points ?? []).toEqual([])
})

for (const tool of ['pipe-segment', 'duct-segment']) {
  test(`${tool} can aim and place above the horizon`, async () => {
    const v = await open(tool, '3d')
    const { camera } = v.canvas!
    camera.position.set(0, 1.5, 6)
    camera.lookAt(0, 1.5, 0)
    camera.updateMatrixWorld()
    await act(async () =>
      useEditor.getState().setToolDefaults(tool, { routingMode: 'horizontal', elevation: 3 }),
    )
    await v.click([0, 0])
    const above = { clientX: 740, clientY: 300 }
    await v.move([0, 0], above)
    const end = preview()?.cursor
    expect(end?.[1]).toBe(3)
    await v.pressHere([0, 0], above)
    expect(placed(tool)).toMatchObject([{ path: [[0, 3, 0], end] }])
  })

  test(`${tool} reads a leading decimal comma`, async () => {
    const v = await open(tool, '2d')
    await v.click([0, 0])
    await v.move([3, 0])
    for (const key of [',', '5', 'Enter']) await v.key(key)
    expect(placed(tool)).toMatchObject([
      {
        path: [
          [0, expect.any(Number), 0],
          [0.5, expect.any(Number), 0],
        ],
      },
    ])
  })

  test(`${tool} publishes one changed side and clears it on leave`, async () => {
    const v = await open(tool, '3d')
    await v.click([0, 2])
    const frames: boolean[] = []
    const publish = () => frames.push(!!preview()?.nodes.length)
    const stops = [
      useDrawingFamilyPreview.subscribe(publish),
      usePlacementPreview.subscribe(publish),
    ]
    try {
      for (let i = 0; i < 6; i++) await v.move([2 + i / 100, 2])
      await v.event('pointerleave', [2, 2])
      expect(frames).toEqual([true, false])
    } finally {
      for (const stop of stops) stop()
    }
  })
}

for (const tool of ['pipe-segment', canopy])
  test(`loading a different scene on the same storey ends the ${tool} draft`, async () => {
    const v = await open(tool, '2d', [far], true)
    await v.click([-3, 2])
    await v.move([0, 2])
    expect(preview()?.points).toHaveLength(1)
    const other = structuredClone(getSceneDocument())
    other.nodes[far.id]!.name = 'Other scene'
    await act(async () => {
      applySceneSnapshot(other, { origin: 'load' })
      await Promise.resolve()
      paintFrame()
    })
    expect(preview()?.points ?? []).toEqual([])
    await v.pressHere([0, 2])
    expect(placed(tool)).toHaveLength(0)
  })

test('a canopy chain loses its start when a peer removes the last side', async () => {
  const v = await open(canopy, '2d', [far], true)
  const before = structuredClone(getSceneDocument())
  await v.click([-3, 2])
  await v.click([0, 2])
  await v.move([0, 4])
  await rename()
  expect(preview()?.points).toEqual([[0, 0, 2]])
  await peerEdit((scene) => Object.assign(scene, before))
  expect(preview()?.points ?? []).toEqual([])
  await v.pressHere([0, 4])
  expect(placed(canopy)).toHaveLength(0)
})

test('a confirmed plan elbow checks one leg without disturbing selection or live siblings', async () => {
  const v = await open('pipe-segment', '2d')
  await v.click([-3, 2])
  await v.click([0, 2])
  let overrides = 0
  const stop = useDrawnOverrides.subscribe(() => overrides++)
  const picks = spyOn(drawPipe.section!, 'freeEnd')
  const plans = spyOn(drawPipe, 'plan')
  const ends = spyOn(caps, 'runEndCapEdits')
  const selection = spyOn(useViewer.getState(), 'setSelection')
  try {
    await v.move([0, 4])
    await peerEdit(() => {})
    for (const spy of [picks, plans, ends, selection]) spy.mockClear()
    await v.pressHere([0, 4])
    expect(placed('pipe-segment')).toHaveLength(2)
    expect({
      overrides,
      picks: picks.mock.calls.length,
      plans: plans.mock.calls.length,
      caps: ends.mock.calls.length,
      selection: selection.mock.calls.length,
    }).toEqual({ overrides: 0, picks: 1, plans: 1, caps: 1, selection: 0 })
  } finally {
    stop()
    for (const spy of [picks, plans, ends, selection]) spy.mockRestore()
  }
})

test('swapping to a scene preview ends the active run', async () => {
  const v = await open('pipe-segment', '2d', [far])
  await v.click([-3, 2])
  await v.move([0, 2])
  const other = structuredClone(getSceneDocument())
  other.nodes[far.id]!.name = 'Another version'
  await act(async () => {
    const swap = beginScenePreview(other)
    expect(swap).not.toBeNull()
    swap!.end()
  })
  expect(preview()?.points ?? []).toEqual([])
})

test('a vertical plan click stops at the target without planning an extra leg', async () => {
  const tool = 'pipe-segment'
  const v = await open(tool, '2d')
  await act(async () =>
    useEditor.getState().setToolDefaults(tool, { routingMode: 'vertical', targetElevation: 3 }),
  )
  await v.click([0, 2])
  await v.move([1, 2])
  const plans = spyOn(drawPipe, 'plan')
  try {
    await v.pressHere([1, 2])
    expect(placed(tool)).toHaveLength(1)
    expect(plans).toHaveBeenCalledTimes(1)
    expect(preview()?.reason).toBeUndefined()
  } finally {
    plans.mockRestore()
  }
})

test('a vertical drag can cross the horizon', async () => {
  const v = await open('pipe-segment', '3d')
  const { camera } = v.canvas!
  camera.position.set(0, 1.5, 6)
  camera.lookAt(0, 1.5, 0)
  camera.updateMatrixWorld()
  await v.click([0, 0])
  await v.key('v')
  const above = { clientX: 500, clientY: 300 }
  await v.move([0, 0], above)
  const end = preview()?.cursor
  expect(end?.[1]).toBeGreaterThan(3)
  await v.pressHere([0, 0], above)
  expect(placed('pipe-segment')).toMatchObject([{ path: [[0, 0.0254, 0], end] }])
})

for (const own of [true, false])
  test(`a column held back by ${own ? 'an own' : 'a peer'} edit names someone else only for the peer's`, async () => {
    const v = await open('column', '2d', [slab])
    const at: At = [0, -2]
    await v.hover(at)
    useFloorplanMode.getState().dismissNotice()
    if (own) await act(async () => useScene.getState().deleteNode(slab.id))
    else await remove(slab)
    await act(async () => paintFrame())
    await v.pressHere(at)
    if (own) expect(notice()).toBeUndefined()
    else expect(notice()).toContain('Someone else')
    await v.pressHere(at)
    expect(placed('column')).toHaveLength(1)
  })

test('small steps of a wall add up until a locked run lets go of it', async () => {
  await open('pipe-segment', '3d', [near])
  await wallHit(-2).press(true)
  const end = wallHit(1)
  await end.hover()
  const attached = () =>
    (preview()?.nodes[0] as { wallAttachment?: { wallId: string } } | undefined)?.wallAttachment
  expect(attached()?.wallId).toBe(near.id)
  for (let step = 1; step <= 5; step++) {
    await changeWall({ start: [-3, step * -0.008], end: [3, step * -0.008] })
    await wallHit(1, step * -0.008).hover()
  }
  expect(preview()?.points).toHaveLength(1)
  expect(attached()).toBeFalsy()
})

/** The pointer on a wall's front face, as the canvas camera sees it. */
function faceHit(v: DrawnView, x: number, y: number, z: number) {
  const { camera } = v.canvas!
  const point = new Vector3(x, y, z)
  const seen = point.clone().project(camera)
  const position = point.toArray()
  const origin = camera.position.toArray()
  const direction = point.clone().sub(camera.position).normalize().toArray()
  return {
    nativeEvent: { clientX: (seen.x + 1) * 500, clientY: (1 - seen.y) * 500 },
    localRay: { origin, direction },
    position,
    localPosition: position,
    surfaceLocalPosition: position,
    surfaceNormal: [0, 0, 1],
    surfaceHit: { kind: 'wall', hostId: near.id, levelId: level.id, face: 'side', side: 'front' },
  }
}
const emit = (name: 'grid:move' | 'grid:click', event: object) =>
  act(async () => {
    if (name === 'grid:click') click(name, event)
    else emitter.emit(name, event as never)
    paintFrame()
  })

test('a leg that went from view when its end wall slid is shown again before it is taken', async () => {
  const v = await open('pipe-segment', '3d', [near])
  await v.click([0, 4])
  const end = faceHit(v, 0, 1.2, 0.1)
  await emit('grid:move', end)
  useFloorplanMode.getState().dismissNotice()
  await changeWall({ start: [-2.5, 0], end: [3.5, 0] })
  expect(preview()).toBeNull()
  await emit('grid:click', end)
  expect(placed('pipe-segment')).toHaveLength(0)
  expect(notice()).toContain('Someone else')
  const { path } = preview()!.nodes[0] as { path: number[][] }
  await emit('grid:click', end)
  expect(placed('pipe-segment')).toMatchObject([{ path }])
})

test('a leg held back by an own change blames nobody', async () => {
  const v = await open('pipe-segment', '3d', [near])
  await v.click([0, 4])
  const end = faceHit(v, 0, 1.2, 0.1)
  await emit('grid:move', end)
  useFloorplanMode.getState().dismissNotice()
  await act(async () => useScene.getState().deleteNode(near.id))
  const { surfaceHit: _, ...floor } = end
  await emit('grid:click', floor)
  expect(placed('pipe-segment')).toHaveLength(0)
  expect(notice()).toBeUndefined()
})

test('a leg whose end wall is deleted goes, and the click says so before it takes the floor', async () => {
  const v = await open('pipe-segment', '3d', [near])
  await v.click([0, 4])
  const end = faceHit(v, 0, 1.2, 0.1)
  await emit('grid:move', end)
  useFloorplanMode.getState().dismissNotice()
  await remove(near)
  expect(preview()).toBeNull()
  const { surfaceHit: _, ...floor } = end
  await emit('grid:click', floor)
  expect(placed('pipe-segment')).toHaveLength(0)
  expect(notice()).toContain('Someone else')
  expect(preview()?.nodes[0]).toMatchObject({ type: 'pipe-segment' })
})

for (const tool of ['pipe-segment', 'duct-segment']) {
  test(`Enter right after a ${tool} leg lays nothing until the pointer aims again`, async () => {
    const v = await open(tool, '2d')
    await v.click([-3, 2])
    await v.click([0, 2])
    expect(placed(tool)).toHaveLength(1)
    await v.key('Enter')
    expect(placed(tool)).toHaveLength(1)
    await v.move([2, 2])
    await v.key('Enter')
    expect(placed(tool)).toHaveLength(2)
  })

  test(`Enter never lays a ${tool} leg against a wall that moved away`, async () => {
    const v = await open(tool, '3d', [near])
    await v.click([0, 4])
    await emit('grid:move', faceHit(v, 0, 1.2, 0.1))
    await changeWall({ start: [-3, -5], end: [3, -5] })
    await v.key('Enter')
    await v.key('Enter')
    expect(placed(tool)).toHaveLength(0)
    await emit('grid:move', faceHit(v, 0, 1.2, -4.9))
    await v.key('Enter')
    expect(placed(tool)).toHaveLength(1)
  })
}

for (const tool of ['wall', 'pipe-segment', 'duct-segment'])
  for (const mode of ['2d', '3d'] as const)
    test(`a short right click ends a ${tool} being drawn in ${mode} and puts the tool away`, async () => {
      const v = await open(tool, mode)
      await v.click([-3, 2])
      await v.move([0, 2])
      expect(preview()?.points).toHaveLength(1)
      await act(async () => {
        const at = { button: 2, clientX: 5, clientY: 5 }
        // The plan has a window of its own, the 3D view only the global one.
        const PressEvent = window.Event ?? Event
        window.dispatchEvent(Object.assign(new PressEvent('pointerdown'), at, { buttons: 2 }))
        window.dispatchEvent(Object.assign(new PressEvent('pointerup'), at))
      })
      expect(placed(tool)).toHaveLength(0)
      expect(preview()?.points ?? []).toHaveLength(0)
      expect(useEditor.getState().tool).toBeNull()
    })

test('the plan grip keeps the point picked up in split view', async () => {
  const node = ColumnNode.parse({ parentId: level.id, position: [2, 0, 2] })
  storey([node], 'split')
  useViewer.getState().setSelection({ selectedIds: [node.id] })
  view = await openView('split')
  const plan = view.plan!
  const grip = plan.root().querySelector('[data-floorplan-handle-layer] [style*="cursor: move"]')!
  expect(grip).toBeTruthy()
  const saved = globalThis.PointerEvent
  try {
    globalThis.PointerEvent = plan.dom.PointerEvent as never
    await plan.event('pointerdown', [2, 2.6], { buttons: 1 }, grip)
    await act(async () => paintFrame())
    await plan.event('pointermove', [3, 2.6], { buttons: 1 })
    await act(async () => paintFrame())
    await plan.event('pointerup', [3, 2.6])
    expect(positionOf(useScene.document.get(node.id))).toEqual([3, 0, 2])
  } finally {
    globalThis.PointerEvent = saved
  }
})
