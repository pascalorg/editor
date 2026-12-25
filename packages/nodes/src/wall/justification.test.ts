import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  bridgeWalls,
  createFloorplanContextExtensions,
  createSceneApi,
  DoorNode,
  deriveWallLinks,
  type GeometryContext,
  getWallBodyLine,
  ItemNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { Box3, type Mesh, Vector3 } from 'three'
import { createPointDrag } from '../../../editor/src/components/editor/handles/descriptor-drag'
import { inspectorRows, row } from '../__tests__/inspector-rows'
import { planHandleDrag } from '../__tests__/plan-handle-drag'
import { resolveCabinetWallSnapPlacement } from '../cabinet/wall-snap'
import { wallLocalToWorld as doorWorldPosition } from '../door/door-math'
import { buildDoorFloorplan } from '../door/floorplan'
import DoorPreview from '../door/preview'
import { resolveItemTransform } from '../item/floorplan'
import { buildWindowFloorplan } from '../window/floorplan'
import WindowPreview from '../window/preview'
import { wallLocalToWorld as windowWorldPosition } from '../window/window-math'
import { wallDefinition } from './definition'
import { buildWallFloorplan } from './floorplan'
import { wallHandles } from './handles'
import { wallMoveHandle } from './move'
import { wallReferenceModel } from './panel-model'
import { wallParametrics } from './parametrics'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}

const originalState = useScene.getState()
let restoreRegistry: () => void
beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  registerNode(wallDefinition as never)
})
afterEach(() => {
  restoreRegistry()
  useScene.setState(originalState)
  useLiveNodeOverrides.getState().clearAll()
})
const makeWall = () =>
  WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.2, justification: 'a' })
const context = (wall: WallNode): GeometryContext => ({
  parent: wall,
  children: [],
  siblings: [],
  resolve: (id) => (id === wall.id ? wall : undefined),
  viewState: { selected: true },
  extensions: createFloorplanContextExtensions({ automaticDimensions: false, purpose: 'document' }),
})

test('opening plan symbols sit on the body centre; openings use the shared gizmo', () => {
  const wall = makeWall()
  for (const geometry of [
    buildDoorFloorplan(DoorNode.parse({ position: [2, 1, 0] }), context(wall)),
    buildWindowFloorplan(WindowNode.parse({ position: [2, 1, 0] }), context(wall)),
  ]) {
    expect(geometry?.kind).toBe('group')
    if (geometry?.kind !== 'group') throw Error('Expected group')
    const polygon = geometry.children.find((child) => child.kind === 'polygon')
    if (polygon?.kind !== 'polygon') throw Error('Expected polygon')
    expect(Math.min(...polygon.points.map((p) => p[1]))).toBeCloseTo(0)
    expect(Math.max(...polygon.points.map((p) => p[1]))).toBeCloseTo(0.2)
    const legacy = geometry.children.find((child) => child.kind === 'move-handle')
    expect(legacy).toBeUndefined()
  }
})

test('floorplan wall body, hover polygon, face dots and side arrows follow justification', () => {
  const wall = makeWall()
  for (const selected of [false, true]) {
    const geometry = buildWallFloorplan(wall, {
      ...context(wall),
      parent: null,
      viewState: { selected, hovered: true },
    })
    if (geometry?.kind !== 'group') throw Error('Expected group')
    const polygon = geometry.children[0]!
    if (polygon.kind !== 'polygon') throw Error('Expected polygon')
    expect(Math.min(...polygon.points.map((p) => p[1]))).toBe(0)
    expect(Math.max(...polygon.points.map((p) => p[1]))).toBe(0.2)
    if (selected) {
      const faces = wallHandles(wall, createSceneApi(useScene)).flatMap((handle) =>
        handle.kind === 'extent'
          ? [handle.placement.position(wall, createSceneApi(useScene))[2]]
          : [],
      )
      // Each stands 12 cm off its face.
      expect(faces).toEqual([expect.closeTo(0.32), expect.closeTo(-0.12)])
      const arrows = geometry.children.filter((child) => child.kind === 'move-arrow')
      expect(arrows).toHaveLength(2)
      expect(arrows[0]).toMatchObject({ point: [2, 0.28500000000000003] })
      expect(arrows[1]).toMatchObject({ point: [2, -0.05] })
    }
  }
})

test('hosted items and cabinet snaps follow the two faces and body centre', () => {
  const wall = makeWall()
  for (const side of ['front', 'back'] as const) {
    const expectedZ = side === 'front' ? 0.2 : 0
    const item = ItemNode.parse({
      parentId: wall.id,
      position: [2, 1, 0],
      side,
      asset: {
        id: 'test',
        name: 'test',
        category: 'test',
        thumbnail: '/test.png',
        src: '/test.glb',
        dimensions: [1, 1, 0.5],
        attachTo: 'wall-side',
      },
    })
    expect(resolveItemTransform(item, context(wall))?.y).toBeCloseTo(expectedZ)
    const placement = resolveCabinetWallSnapPlacement({
      width: 1,
      depth: 0.6,
      hit: {
        wall,
        side,
        localX: 2,
        wallLength: 4,
        dirX: 1,
        dirY: 0,
        perpDistance: 0,
        itemRotation: 0,
      },
    })!
    expect(placement.position[2]).toBeCloseTo(expectedZ + (side === 'front' ? 0.3 : -0.3))
    expect(placement.guide.start[2]).toBeCloseTo(expectedZ)
    const embedded = { ...item, asset: { ...item.asset, attachTo: 'wall' as const } }
    expect(resolveItemTransform(embedded, context(wall))?.y).toBeCloseTo(0.1)
  }
})

describe('reference control', () => {
  // A 4 x 3 room drawn counter-clockwise: every wall has the room on its a side.
  const room = () => {
    const points: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ]
    return points.map((start, i) =>
      WallNode.parse({ start, end: points[(i + 1) % 4], thickness: 0.2 }),
    )
  }
  const asNodes = (walls: WallNode[]) => Object.fromEntries(walls.map((w) => [w.id, w]))
  const labels = (walls: WallNode[], nodes = asNodes(walls)) =>
    wallReferenceModel(walls, nodes).options.map((option) => option.label)

  test('a room on exactly one side reads outside / inside; otherwise left / right', () => {
    const walls = room()
    expect(labels([walls[0]!], asNodes(walls))).toEqual(['Outside face', 'Center', 'Inside face'])
    const lone = makeWall()
    expect(labels([lone])).toEqual(['Left', 'Center', 'Right'])
    // justification a puts the body on the left, so face b (right) sits on the line.
    expect(wallReferenceModel([lone], asNodes([lone])).value).toBe('right')
    const inside = { ...walls[0]!, justification: 'b' as const }
    expect(wallReferenceModel([inside], asNodes([inside, ...walls.slice(1)])).value).toBe('inside')
  })

  test('picking a face keeps the drawn line and undoes in one step', () => {
    const walls = room()
    const nodes = asNodes(walls)
    useScene.setState({ nodes, rootNodeIds: [] })
    useScene.temporal.getState().clear()
    useScene.temporal.getState().resume()
    wallReferenceModel([walls[0]!], nodes).apply('outside')
    const updated = useScene.getState().nodes[walls[0]!.id] as WallNode
    // Face b (outside) on the line: the body lies on the a side.
    expect(updated.justification).toBe('a')
    expect([updated.start, updated.end]).toEqual([walls[0]!.start, walls[0]!.end])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes).toEqual(nodes)
  })

  test('the inspector row offers the same choices and writes one step', () => {
    const walls = room()
    const nodes = asNodes(walls)
    useScene.setState({ nodes, rootNodeIds: [] })
    useScene.temporal.getState().clear()
    useScene.temporal.getState().resume()
    useViewer.getState().setSelection({ selectedIds: [walls[0]!.id] })
    const reference = row(inspectorRows(wallParametrics), 'reference')
    expect(reference.value).toBe('center')
    expect(reference.field.options).toEqual(['outside', 'center', 'inside'])
    reference.set('inside')
    expect((useScene.getState().nodes[walls[0]!.id] as WallNode).justification).toBe('b')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('a selection applies each wall its own inside / outside and shows no active mixed option', () => {
    const walls = room()
    // Redraw one wall backwards: its room now lies on its b side.
    const reversed = { ...walls[2]!, start: walls[2]!.end, end: walls[2]!.start }
    const all = [walls[0]!, walls[1]!, reversed, walls[3]!]
    const nodes = asNodes(all)
    useScene.setState({ nodes, rootNodeIds: [] })
    useScene.temporal.getState().clear()
    useScene.temporal.getState().resume()
    const model = wallReferenceModel([walls[0]!, reversed], nodes)
    expect(model.options.map((option) => option.label)).toEqual([
      'Outside face',
      'Center',
      'Inside face',
    ])
    model.apply('outside')
    const after = useScene.getState().nodes
    expect((after[walls[0]!.id] as WallNode).justification).toBe('a')
    expect((after[reversed.id] as WallNode).justification).toBe('b')
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    const again = wallReferenceModel(
      [after[walls[0]!.id] as WallNode, after[reversed.id] as WallNode],
      after,
    )
    expect(again.value).toBe('outside')
    const mixed = wallReferenceModel(
      [
        after[walls[0]!.id] as WallNode,
        { ...(after[reversed.id] as WallNode), justification: undefined },
      ],
      after,
    )
    expect(mixed.value).toBeNull()
  })

  test('a selection mixing room walls and free walls falls back to left / right', () => {
    const walls = room()
    const lone = WallNode.parse({ start: [10, 0], end: [14, 0], thickness: 0.2 })
    expect(labels([walls[0]!, lone], asNodes([...walls, lone]))).toEqual([
      'Left',
      'Center',
      'Right',
    ])
  })

  test('generic inspectors never see the stored a / b value', () => {
    expect(
      wallParametrics.groups
        .flatMap((group) => group.fields)
        .find((field) => field.key === 'justification'),
    ).toBeUndefined()
    expect('justification' in WallNode.parse({ start: [0, 0], end: [4, 0] })).toBe(false)
  })
})

test('2D endpoint crossing keeps stored orientation', () => {
  const wall = makeWall()
  useScene.setState({ nodes: { [wall.id]: wall } })
  const drag = planHandleDrag(wall.id, 'start', wall.start)
  drag.move([6, 0], true)
  const preview = { ...wall, ...useLiveNodeOverrides.getState().get(wall.id) } as WallNode
  expect(preview.justification).toBe('a')
  expect(getWallBodyLine(preview).start.y).toBeCloseTo(-0.1)
  drag.move([-2, 0], true)
  const returned = { ...wall, ...useLiveNodeOverrides.getState().get(wall.id) } as WallNode
  expect(returned.justification).toBe('a')
  expect(getWallBodyLine(returned).start.y).toBeCloseTo(0.1)
  drag.move([6, 0], true)
  drag.release()
  const committed = useScene.getState().nodes[wall.id] as WallNode
  expect(getWallBodyLine(committed)).toEqual(getWallBodyLine(preview))
})

test('a bridge inherits source orientation', () => {
  const wall = makeWall()
  const plans = [
    { wall, originalPoint: [0, 0] as [number, number], movedEndpoint: 'start' as const },
  ]
  const [bridge] = bridgeWalls(plans, { start: [-2, 0], end: [2, 0] }, [wall])
  expect(bridge!.justification).toBe('a')
  expect(getWallBodyLine(bridge!).start.y).toBeCloseTo(-0.1)
})

test('whole-wall move leaves linked wall orientation fields unchanged', () => {
  const wall = makeWall()
  const linked = WallNode.parse({
    start: [0, 0],
    end: [0, 2.5],
    thickness: 0.2,
    justification: 'a',
  })
  const walls = [wall, linked]
  const joins = deriveWallLinks(walls)
  for (const w of walls) w.links = joins.get(w.id)!
  useScene.setState({ nodes: { [wall.id]: wall, [linked.id]: linked } })
  const drag = createPointDrag({
    descriptor: wallMoveHandle(wall) as never,
    initialNode: wall,
    nodeId: wall.id,
    sceneApi: createSceneApi(useScene),
    start: [2, 0, 0],
  })
  const patch = drag.move([0, 0, 2], { altKey: false, shiftKey: false })!
  useLiveNodeOverrides.getState().setMany(drag.related!())
  const preview = { ...linked, ...useLiveNodeOverrides.getState().get(linked.id) } as WallNode
  expect(preview.justification).toBe('a')
  expect(getWallBodyLine(preview).start).toEqual({ x: expect.closeTo(-0.1), y: 2 })
  drag.commit!(patch)
  const committed = useScene.getState().nodes[linked.id] as WallNode
  expect(getWallBodyLine(committed)).toEqual(getWallBodyLine(preview))
})

test('opening world cursor uses the body centre on rotated justified walls', () => {
  const wall = { ...makeWall(), end: [0, 4] as [number, number] }
  for (const position of [doorWorldPosition, windowWorldPosition]) {
    const point = position(wall, 2, 1, 3, 0.2)
    expect(point[0]).toBeCloseTo(-0.1)
    expect(point[1]).toBeCloseTo(4.2)
    expect(point[2]).toBeCloseTo(2)
  }
})

for (const justification of [undefined, 'a', 'b'] as const)
  test(`endpoint rotation across 90 degrees preserves orientation fields: ${justification ?? 'center'}`, () => {
    const wall = {
      ...makeWall(),
      justification,
      frontSide: 'interior' as const,
      backSide: 'exterior' as const,
      curveOffset: 0.25,
    }
    useScene.setState({ nodes: { [wall.id]: wall } })
    const drag = planHandleDrag(wall.id, 'end', wall.end)
    for (const angle of [89, 91]) {
      const radians = (angle * Math.PI) / 180
      drag.move([4 * Math.cos(radians), 4 * Math.sin(radians)], true)
      const preview = { ...wall, ...useLiveNodeOverrides.getState().get(wall.id) }
      expect(preview.justification).toBe(justification)
      expect(preview.frontSide).toBe('interior')
      expect(preview.backSide).toBe('exterior')
      expect(preview.curveOffset).toBe(0.25)
    }
    drag.release()
    expect(useScene.getState().nodes[wall.id]).toMatchObject({
      frontSide: 'interior',
      backSide: 'exterior',
      curveOffset: 0.25,
    })
    expect((useScene.getState().nodes[wall.id] as WallNode).justification).toBe(justification)
  })

test('opening previews keep host thickness while suppressing only their placement offset', async () => {
  const wall = { ...makeWall(), thickness: 0.4 }
  useScene.setState({ nodes: { [wall.id]: wall } })
  const props = { parentId: wall.id, position: [0, 0, 0] }
  for (const element of [
    createElement(DoorPreview, { node: DoorNode.parse(props) }),
    createElement(WindowPreview, { node: WindowNode.parse(props) }),
  ]) {
    const renderer = await create(element)
    try {
      const mesh = renderer.scene.children[0]!.instance as Mesh
      expect(mesh.position.z).toBe(0)
      mesh.updateMatrixWorld(true)
      const bounds = new Box3().setFromObject(mesh.getObjectByName('cutout')!)
      expect(bounds.getSize(new Vector3()).z).toBeCloseTo(0.48, 6)
      expect(bounds.getCenter(new Vector3()).z).toBeCloseTo(0)
    } finally {
      await renderer.unmount()
    }
  }
})
