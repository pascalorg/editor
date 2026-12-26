import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createZone,
  ElevatorNode,
  ElevatorOpeningSystem,
  generateId,
  initSpatialGridSync,
  LevelNode,
  SlabNode,
  StairNode,
  StairOpeningSystem,
  StairSegmentNode,
  sceneRegistry,
  structureChangeBatch,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { NodeArrowHandles, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { type Camera, Group, type Object3D, Vector3 } from 'three'
import { beginGroupSession } from '../../../editor/src/components/editor/group-session'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { building, installEditorScene, level } from './editor-scene'

// Whatever is dragged or resized, by whichever session: the holes of stairs and lifts are shown as
// the drop leaves them.

type At = [number, number]
type Surface = { id: string; polygon: At[]; holes: At[][] }
const upper = LevelNode.parse({ id: 'level_upper', parentId: building.id, level: 1, height: 3 })
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const live = (node: AnyNode): Surface => {
  const surface = { ...node, ...useLiveNodeOverrides.getState().get(node.id) } as Surface
  // One moved by itself is drawn where its transform puts it.
  const [x, , z] = useLiveTransforms.getState().transforms.get(node.id)?.position ?? [0, 0, 0]
  const at = (ring: At[]) => ring.map(([px, pz]): At => [px + x, pz + z])
  return { ...surface, polygon: at(surface.polygon), holes: surface.holes.map(at) }
}

const inside = ([x, z]: At, ring: At[]) =>
  ring.reduce((odd, [x1, z1], i) => {
    const [x2, z2] = ring[(i + 1) % ring.length]!
    return z1 > z !== z2 > z && x < ((x2 - x1) * (z - z1)) / (z2 - z1) + x1 ? !odd : odd
  }, false)
const plates = () =>
  Object.values(nodes()).flatMap((node) =>
    node.type === 'slab' || node.type === 'ceiling' ? [live(node)] : [],
  )
/** The outlines of the holes that stairs and lifts have, saved or shown. */
const cuts = () =>
  plates()
    .flatMap(({ holes }) => holes)
    .filter((hole) => width(hole) < 6)
const width = (ring: At[]) => Math.max(...ring.map(([x]) => x)) - Math.min(...ring.map(([x]) => x))
/** Where each floor and ceiling is closed, on a point each 10 cm (off every edge) in `rings`. */
const closed = (surfaces: Surface[], rings: At[][]) => {
  const spots: At[] = []
  for (let x = -4.9613; x < 16; x += 0.1)
    for (let z = -4.9613; z < 12; z += 0.1)
      if (rings.some((ring) => inside([x, z], ring))) spots.push([x, z])
  return Object.fromEntries(
    surfaces.map(({ id, polygon, holes }) => [
      id,
      spots
        .filter((at) => inside(at, polygon) && !holes.some((hole) => inside(at, hole)))
        .map((at) => at.map((v) => v.toFixed(1)).join()),
    ]),
  )
}

let view: DrawnView | null = null
let stops: (() => unknown)[] = []
afterEach(async () => {
  await view?.close()
  view = null
  aside = false
  for (const stop of stops.splice(0).reverse()) await stop()
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

const box = (x0: number, x1: number): At[] => [
  [x0, 0],
  [x1, 0],
  [x1, 6],
  [x0, 6],
]

const settle = () =>
  act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })

/** Shows the handles of a floor or ceiling, which has nothing drawn here, on a storey `y` up. */
async function handlesOf(id: string, on: string, y: number) {
  const storeyObject = new Group()
  storeyObject.position.y = y
  const surface = new Group()
  const buildingObject = sceneRegistry.nodes.get(building.id)!
  view!.canvas!.scene().add(buildingObject.add(storeyObject.add(surface)))
  sceneRegistry.nodes.set(on, storeyObject).set(id, surface)
  await act(async () =>
    useViewer.getState().setSelection({ levelId: on, selectedIds: [id] } as never),
  )
  for (let i = 0; i < 3; i++) await view!.move([2, 9])
}
const page = async (type: string, at: object) => {
  const buttons = type === 'pointerup' ? 0 : 1
  await view!.canvas!.event(type, [0, 0], { ...at, button: 0, buttons })
  await act(async () => {
    for (const frame of frames.splice(0)) frame()
  })
}

/** Presses the handle of what is selected that comes first `by`; where it was. */
async function press(by: (at: Vector3) => number) {
  type Part = Object3D & { __r3f?: { props: Record<string, (event: object) => void> } }
  const parts: Part[] = []
  view!.canvas!.scene().traverse((part) => parts.push(part))
  const all = parts.filter((part) => part.__r3f?.props.onPointerDown)
  const order = (part: Object3D) => by(part.getWorldPosition(new Vector3()))
  const part = all.sort((a, b) => order(a) - order(b))[0]!
  const point = part.getWorldPosition(new Vector3())
  await act(async () =>
    part.__r3f!.props.onPointerDown!({
      button: 0,
      object: part,
      point,
      nativeEvent: {
        ...seenAt(point),
        button: 0,
        pointerId: 1,
        stopPropagation() {},
        stopImmediatePropagation() {},
      },
      stopPropagation() {},
    }),
  )
  return point
}

/** An arrow's drag shows its latest place once a frame. */
let frames: (() => void)[] = []
let camera: Camera
let aside = false
/** Looks at the house from its side once `aside`, so that up is up on the screen. */
function Aside() {
  const three = useThree()
  useFrame(() => {
    camera = three.camera
    if (!aside) return
    camera.position.set(2, 4, 40)
    camera.up.set(0, 1, 0)
    camera.lookAt(2, 4, 0)
    camera.updateMatrixWorld()
  })
  return null
}
const seenAt = (point: Vector3) => {
  const { x, y } = point.clone().project(camera)
  return { clientX: (x + 1) * 500, clientY: (1 - y) * 500 }
}

/** Two storeys of 3 m with one room each, the way up in it and its openings cut. */
async function house(kind: 'stair' | 'elevator') {
  storey([], '3d')
  frames = []
  const requestAnimationFrame = (call: () => void) => frames.push(call)
  Object.assign(window, { requestAnimationFrame, cancelAnimationFrame() {} })
  useScene.getState().applyNodeChanges({
    update: [{ id: level.id as AnyNodeId, data: { height: 3 } }],
    create: [{ node: upper, parentId: building.id as AnyNodeId }],
  } as never)
  stops.push(initSpatialGridSync(), detectRooms())
  view = await openView('3d', {
    also: (
      <>
        <StairOpeningSystem />
        <ElevatorOpeningSystem />
        <NodeArrowHandles />
        <Aside />
      </>
    ),
  })
  await settle()
  for (const levelId of [level.id, upper.id])
    useScene
      .getState()
      .applyNodeChanges(
        structureChangeBatch(
          createZone(nodes(), { levelId, polygon: box(0, 8), enclose: true, mintId: generateId })
            .changes,
        ) as never,
      )
  await settle()
  const span = { fromLevelId: level.id, toLevelId: upper.id }
  const way =
    kind === 'elevator'
      ? [
          ElevatorNode.parse({
            id: 'elevator_way',
            parentId: building.id,
            position: [2, 0, 3],
            ...span,
          }),
        ]
      : [
          StairNode.parse({
            id: 'stair_way',
            parentId: level.id,
            position: [2, 0, 1],
            stairType: 'straight',
            slabOpeningMode: 'destination',
            children: ['sseg_way'],
            ...span,
          }),
          StairSegmentNode.parse({
            id: 'sseg_way',
            parentId: 'stair_way',
            segmentType: 'stair',
            width: 1,
            length: 3,
            height: 3,
            stepCount: 16,
          }),
        ]
  useScene
    .getState()
    .createNodes(way.map((node) => ({ node, parentId: node.parentId as AnyNodeId })) as never)
  await settle()
  useScene.temporal.getState().clear()
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.setState({ gridSnapStep: 0.1 })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: [],
  } as never)
  return `${kind}_way`
}
const of = (type: string, on: string = level.id) =>
  Object.values(nodes()).filter((node) => node.type === type && node.parentId === on)

/** A floor laid by hand outside the house, over a way up that now stands there. */
async function ownFloor(way: string) {
  const [x, , z] = (nodes()[way] as StairNode).position
  const polygon: At[] = [
    [0, 7],
    [5, 7],
    [5, 12],
    [0, 12],
  ]
  const slab = SlabNode.parse({ id: 'slab_own', parentId: upper.id, polygon })
  await act(async () => {
    useScene.getState().createNode(slab, upper.id as AnyNodeId)
    useScene.getState().updateNode(way as AnyNodeId, { position: [x, 0, z + 6.7] })
  })
  await settle()
  expect((nodes().slab_own as SlabNode).holes).toHaveLength(1)
}

/** What is shown of the openings is what `drop` leaves. */
async function landsAsShown(drop: () => unknown) {
  const [shown, rings] = [plates(), cuts()]
  await drop()
  await settle()
  expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  rings.push(...cuts())
  const [seen, left] = [closed(shown, rings), closed(plates(), rings)]
  const differ = Object.keys(left).filter((id) => seen[id] && String(seen[id]) !== String(left[id]))
  expect(
    differ.map((id) => {
      const [was, is] = [seen[id]!, left[id]!]
      const { type } = nodes()[id]!
      return [
        type,
        'closed too much',
        was.filter((p) => !is.includes(p)).length,
        'open too much',
        is.filter((p) => !was.includes(p)).length,
      ].join(' ')
    }),
  ).toEqual([])
}

describe.each(['stair', 'elevator'] as const)('with a %s', (kind) => {
  const groups: Record<string, (way: string) => string[]> = {
    'its walls': () => of('wall').map(({ id }) => id),
    'its walls and the way up': (way) => [...of('wall').map(({ id }) => id), way],
    'the way up and the floor over it': (way) => [way, of('slab', upper.id)[0]!.id],
    'the way up and the ceiling over it': (way) => [way, of('ceiling')[0]!.id],
    'two walls and the way up': (way) => [of('wall')[0]!.id, of('wall')[1]!.id, way],
  }
  for (const [name, ids] of Object.entries(groups))
    for (const by of [
      [0.3, 0],
      [3, 0],
      [-1, 2],
    ] as At[])
      test(`${name} carried by ${by} land as shown`, async () => {
        const way = await house(kind)
        const session = beginGroupSession({
          ids: ids(way),
          levelId: level.id,
          label: 'group-move',
        })!
        await act(async () => {
          session.carry([0.1, 0.1], [2, 2])
          session.carry(by, [2, 2])
        })
        await landsAsShown(() => session.drop())
        expect(session.active).toBe(false)
      })

  const alone: Record<string, (way: string) => string> = {
    'the way up': (way) => way,
    'a wall': () => of('wall')[0]!.id,
    'a floor over it': () => 'slab_own',
    'the ceiling over it': () => of('ceiling')[0]!.id,
  }
  for (const [name, pick] of Object.entries(alone))
    for (const by of [
      [0.3, 0.3],
      [3, 1],
    ] as At[])
      test(`${name} moved by ${by} lands as shown`, async () => {
        const way = await house(kind)
        const id = pick(way)
        if (id === 'slab_own') await ownFloor(way)
        const before = nodes()[id]
        await act(async () => useEditor.getState().setMovingNode(nodes()[id] as never))
        await view!.move([2, 3])
        await view!.move([2 + by[0], 3 + by[1]])
        const at: At = [2 + by[0], 3 + by[1]]
        await landsAsShown(async () => {
          // Past the checker of the walls' tests, which knows of no opening system.
          for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
            await view!.canvas!.event(type, at)
        })
        expect(nodes()[id]).not.toBe(before)
      })

  for (const [name, arrow] of [
    ['thickness', (at: Vector3) => -at.y],
    ['height', (at: Vector3) => at.y],
  ] as const)
    test.each([0.1, 0.33, 0.55, 0.83, 1.5])(
      `the ${name} arrow of a floor over it dragged up %d lands as shown`,
      async (up) => {
        await ownFloor(await house(kind))
        aside = true
        await handlesOf('slab_own', upper.id, 3)
        const from = await press(arrow)
        const before = nodes().slab_own
        const steps = 12
        for (let i = 1; i <= steps; i++)
          await page('pointermove', seenAt(from.clone().setY(from.y + (up * i) / steps)))
        expect(useLiveNodeOverrides.getState().get('slab_own')).toBeDefined()
        await landsAsShown(() => page('pointerup', seenAt(from.clone().setY(from.y + up))))
        expect(nodes().slab_own).not.toBe(before)
      },
    )

  for (const surface of ['ceiling', 'slab'])
    for (const [side, axis, to] of [
      ['left', 'x', 0],
      ['right', 'x', 8],
      ['back', 'z', 0],
      ['front', 'z', 6],
    ] as const)
      test(`its opening's ${side} edge dragged to the border of a ${surface} lands as shown`, async () => {
        await house(kind)
        const [on, y] = surface === 'slab' ? [upper.id, 3] : [level.id, 0]
        const { id, holes } = of(surface, on)[0] as SlabNode
        const [xs, zs] = [0, 1].map((i) => holes[0]!.map((at) => at[i]!)) as [number[], number[]]
        const middle = (all: number[]) => (Math.min(...all) + Math.max(...all)) / 2
        const edge = (to ? Math.max : Math.min)(...(axis === 'x' ? xs : zs))
        const start = new Vector3(middle(xs), 0, middle(zs))
        // The arrow of a side stands off it; where another is in its way, the side's middle.
        start[axis] = edge + (to ? 0.4 : -0.4)
        await handlesOf(id, on, y)
        const from = await press((at) => Math.hypot(at.x - start.x, at.z - start.z))

        const steps = 12
        const goal = from.clone()
        for (let i = 1; i <= steps; i++) {
          goal[axis] = from[axis] + ((to - edge) * i) / steps
          await page('pointermove', seenAt(goal))
        }
        const before = nodes()[id]
        await landsAsShown(() => page('pointerup', seenAt(goal)))
        expect(nodes()[id]).not.toBe(before)
      })

  // The panels and the level selector show a value so, and write it on release.
  const values: Record<string, [(way: string) => string, ...object[]]> = {
    'room height': [
      () => of('zone')[0]!.id,
      ...[3.4, 3.7, 4, 5].map((value) => ({ top: { value } })),
    ],
    'room over it': [() => of('zone', upper.id)[0]!.id, { top: { value: 4 } }],
    'level height': [() => level.id, { height: 2.6 }, { height: 3.4 }, { height: 5 }],
    'level over it': [() => upper.id, { height: 4 }],
    'floor height': [() => of('slab', upper.id)[0]!.id, { elevation: 0.2 }, { elevation: 0.6 }],
    'floor thickness': [() => of('slab', upper.id)[0]!.id, { thickness: 0.4 }],
    'floor it stands on': [() => of('slab')[0]!.id, { thickness: 0.4 }],
    'ceiling height': [() => of('ceiling')[0]!.id, { height: 2.4 }, { height: 3.9 }],
    'wall height': [() => of('wall')[0]!.id, { height: 2 }, { height: 4 }],
    'wall thickness': [() => of('wall')[0]!.id, { thickness: 0.6 }],
    'way up': [
      (way) => way,
      { rotation: 1 },
      ...(kind === 'elevator'
        ? [{ width: 2.5 }, { depth: 3 }, { shaftWidth: 4 }]
        : [{ width: 2 }, { stepCount: 8 }, { slabOpeningMode: 'none' }]),
    ],
    ...(kind === 'stair' && {
      flight: [() => 'sseg_way', { width: 2 }, { length: 5 }, { height: 2 }],
    }),
  }
  for (const [name, [pick, ...edits]] of Object.entries(values))
    for (const edit of edits)
      test(`${name} ${JSON.stringify(edit)} set in a panel lands as shown`, async () => {
        const id = pick(await house(kind)) as AnyNodeId
        await act(async () => useLiveNodeOverrides.getState().set(id, edit))
        await landsAsShown(() => {
          useLiveNodeOverrides.getState().clear(id)
          useScene.getState().updateNode(id, edit as never)
        })
      })
})
