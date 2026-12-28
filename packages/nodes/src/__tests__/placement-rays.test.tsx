/**
 * Placing where a person points in 3D: rays from a camera, hitting the meshes the scene draws. The
 * placement table (`placement-table.tsx`) names the host under the pointer; here the ray finds it.
 */
import { expect, test } from 'bun:test'
import {
  type AnyNode,
  DormerNode,
  ItemNode,
  RoofNode,
  RoofSegmentNode,
  ShelfNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { PlacementFamilyTool, useEditor, usePlacementPreview } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import type { RootStore } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { type Object3D, Vector3 } from 'three'
import { Grid, installEditorScene, level, pointerDispatcher, seed } from './editor-scene'
import {
  boxAsset,
  LevelScene,
  mountCompiled,
  RegisteredSystems,
  SceneSystems,
  settle,
} from './harness'

installEditorScene()

type Point = [number, number, number]
const on = { parentId: level.id }
const picture = { ...boxAsset, id: 'picture', dimensions: [0.4, 0.4, 0.05], attachTo: 'wall' }
const wall = WallNode.parse({ ...on, start: [-3, 0], end: [3, 0], height: 2.7 })
const floor = SlabNode.parse({
  ...on,
  polygon: [
    [-6, -6],
    [6, -6],
    [6, 6],
    [-6, 6],
  ],
})

async function open(scene: AnyNode[], hand: { place?: string; content?: object; move?: AnyNode }) {
  seed(scene)
  Object.assign(window, { location: { search: '' } })
  const { place, content, move } = hand
  useEditor.setState({
    mode: place ? 'build' : 'select',
    tool: place ?? null,
    toolDefaults: place ? { [place]: content ?? {} } : {},
    selectedItem: (content as { asset?: never })?.asset ?? null,
  } as never)
  if (move) useEditor.getState().setMovingNode(move as never)
  const renderer = await mountCompiled(
    <>
      <LevelScene level={level} />
      <Grid />
      <PlacementFamilyTool />
      <SceneSystems />
      <RegisteredSystems />
    </>,
  )
  await settle(renderer)
  const pointer = pointerDispatcher()
  const level3d = sceneRegistry.nodes.get(level.id) as Object3D & { __r3f: { root: RootStore } }
  const { camera } = level3d.__r3f.root.getState()
  return {
    renderer,
    async point(eye: Point, at: Point, click = false) {
      camera.position.set(...eye)
      camera.up.set(0, eye[0] === at[0] && eye[2] === at[2] ? 0 : 1, 0)
      if (!camera.up.y) camera.up.set(0, 0, -1)
      camera.lookAt(...at)
      camera.updateMatrixWorld()
      await pointer.send(new Vector3(...at), 'host first', click)
      await settle(renderer)
      const { node, valid, reason } = usePlacementPreview.getState()
      return { node: node as (AnyNode & { position: Point }) | null, valid, reason }
    },
  }
}
const rounded = (point: readonly number[]) => point.map((v) => Math.round(v * 100) / 100 + 0)

test('a picture goes on the wall beside a shelf, and behind one that stands on the floor', async () => {
  const shelf = ShelfNode.parse({
    ...on,
    position: [1, 0, 0.25],
    style: 'bookshelf',
    rows: 3,
    height: 1.8,
  })
  const { renderer, point } = await open([wall, shelf], {
    place: 'item',
    content: { asset: picture },
  })
  const beside = await point([-1, 1.4, 4], [-1, 1.4, 0.05])
  expect(beside).toMatchObject({ valid: true, node: { parentId: wall.id } })
  expect(rounded(beside.node!.position)).toEqual([2, 1.4, 0.05])
  // A board's edge does not take a picture, and the wall right behind it does.
  const board = await point([1, 1.23, 4], [1, 1.23, 0.4])
  expect(board).toMatchObject({ valid: true, node: { parentId: wall.id } })
  expect(rounded(board.node!.position)[0]).toBe(4)
  await renderer.unmount()
})

test('what hangs on a wall takes the hit, not the wall behind it', async () => {
  const hung = ItemNode.parse({
    parentId: wall.id,
    asset: { ...picture, dimensions: [0.8, 0.8, 0.3] },
    position: [3, 1, 0.05],
    wallId: wall.id,
  })
  const { renderer, point } = await open([wall, hung], {
    place: 'item',
    content: { asset: picture },
  })
  const free = await point([-1.5, 1.4, 4], [-1.5, 1.4, 0.05])
  expect(free.valid).toBe(true)
  const over = await point([0, 1.2, 4], [0, 1.2, 0.35])
  expect(over.valid).toBe(false)
  await renderer.unmount()
})

test('a window in hand stays on its wall while the pointer looks through its hole', async () => {
  const node = WindowNode.parse({
    parentId: wall.id,
    wallId: wall.id,
    position: [3, 1.5, 0],
    width: 1.5,
  })
  const behind = WallNode.parse({ ...on, start: [-3, -2], end: [3, -2], height: 2.7 })
  const { renderer, point } = await open([wall, node, behind], { move: node })
  for (const x of [0.2, 0.5, 0.6, 0.4]) {
    const { node: held, valid } = await point([x, 1.5, 4], [x, 1.5, 0.05])
    expect({ x, valid, parentId: held?.parentId }).toEqual({ x, valid: true, parentId: wall.id })
    expect(Math.abs(held!.position[0] - 3 - x)).toBeLessThan(0.02)
  }
  await renderer.unmount()
})

test('a dormer in hand stays on its roof while the pointer looks through its hole', async () => {
  const roof = RoofNode.parse({ ...on })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    width: 10,
    depth: 8,
    pitch: 30,
    wallHeight: 3,
  })
  const slope = (z: number) => 3 + (4 - z) * Math.tan(Math.PI / 6)
  const dormer = DormerNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [-2, slope(1.5), 1.5],
    height: 0.5,
  })
  const { renderer, point } = await open([floor, roof, segment, dormer], { move: dormer })
  const eye = (x: number, z: number): Point => [x, slope(z) + 6, z + 5]
  // Off its hole, then back over it: the floor shows through.
  for (const x of [-0.6, -1.2, -1.6, -1.9, -2.1]) {
    const { node: held, valid } = await point(eye(x, 1.5), [x, slope(1.5), 1.5])
    expect({ x, valid, parentId: held?.parentId }).toEqual({ x, valid: true, parentId: segment.id })
    expect(rounded([held!.position[0], held!.position[2]])).toEqual([x, 1.5])
  }
  await renderer.unmount()
})

test('an item goes on the table the pointer sees, not on the floor under it', async () => {
  const table = ItemNode.parse({
    ...on,
    asset: { ...boxAsset, surface: { height: 0.2 } },
    scale: [16, 4, 8],
  })
  const { renderer, point } = await open([floor, table], {
    place: 'item',
    content: { asset: { ...boxAsset, id: 'cup' } },
  })
  const top = await point([0.2, 4, 3], [0.2, 0.8, 0.1])
  expect(top).toMatchObject({ valid: true, node: { parentId: table.id } })
  const under = await point([2, 4, 3], [2, 0.05, 0.1])
  expect(under).toMatchObject({ valid: true, node: { parentId: level.id } })
  await renderer.unmount()
})

test('an opening goes on a wall the view hides', async () => {
  useViewer.setState({ wallMode: 'down' } as never)
  const { renderer, point } = await open([floor, wall], { place: 'window' })
  const aimed = await point([0.4, 1.5, 4], [0.4, 1.5, 0.05])
  expect(aimed).toMatchObject({ valid: true, node: { parentId: wall.id } })
  await act(async () => useEditor.getState().setTool(null))
  await renderer.unmount()
  expect(useScene.document.byKind('window')).toHaveLength(0)
})
