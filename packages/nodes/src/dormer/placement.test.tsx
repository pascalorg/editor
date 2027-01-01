import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  createDormerDefaultWindow,
  DormerNode,
  emitter,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  type SceneCommit,
  sceneRegistry,
  subscribeSceneCommits,
  useScene,
} from '@pascal-app/core'
import {
  cancelActiveTool,
  duplicateNodeAndPickUp,
  PlacementFamilyTool,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Group, Vector3 } from 'three'
import { installMountedScene, mount } from '../__tests__/harness'

installMountedScene()
beforeEach(() => usePlacementPreview.getState().clear())
afterEach(() => usePlacementPreview.getState().clear())

function fixture(existing = false) {
  const building = BuildingNode.parse({
    id: 'building_b',
    position: [20, 5, -10],
    rotation: [0, 0.3, 0],
    children: ['level_l'],
  })
  const level = LevelNode.parse({
    id: 'level_l',
    parentId: building.id,
    baseElevation: 6,
    children: ['roof_r'],
  })
  const roof = RoofNode.parse({
    id: 'roof_r',
    parentId: level.id,
    position: [2, 1, 3],
    rotation: -0.2,
    children: ['rseg_s'],
  })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_s',
    parentId: roof.id,
    position: [1, 2, -1],
    rotation: 0.4,
    roofType: 'gable',
    width: 12,
    depth: 8,
    pitch: 45,
    wallHeight: 2,
    wallThickness: 0,
    deckThickness: 0.1,
    shingleThickness: 0.05,
    overhang: 0,
    gableOverhang: 0,
    children: existing ? ['dormer_old'] : [],
  })
  const dormer = DormerNode.parse({
    id: 'dormer_old',
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [0, 4.123, 2],
    rotation: 0.37,
    width: 1.4,
    depth: 1.8,
    height: 0.6,
    roofType: 'shed',
    shedHighSide: 'front',
    roofHeight: 0.7,
    metadata: { marker: 'preserve' },
    children: ['window_old'],
  })
  const window = {
    ...createDormerDefaultWindow(dormer, 'window_old', 'front'),
    position: [0.13, -0.2, 0.01] as [number, number, number],
    width: 0.54,
    height: 0.45,
    columnRatios: [1, 2],
    rowRatios: [1, 1, 1, 1],
  }
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [building, level, roof, segment, ...(existing ? [dormer, window] : [])].map((node) => [
      node.id,
      node,
    ]),
  )
  useScene.setState({ nodes, rootNodeIds: [building.id], readOnly: false, dirtyNodes: new Set() })
  const buildingObject = new Group(),
    levelObject = new Group(),
    roofObject = new Group(),
    segmentObject = new Group()
  buildingObject.position.fromArray(building.position)
  buildingObject.rotation.set(...building.rotation)
  levelObject.position.y = 6
  roofObject.position.fromArray(roof.position)
  roofObject.rotation.y = roof.rotation
  segmentObject.position.fromArray(segment.position)
  segmentObject.rotation.y = segment.rotation
  buildingObject.add(levelObject)
  levelObject.add(roofObject)
  roofObject.add(segmentObject)
  buildingObject.updateMatrixWorld(true)
  for (const [id, object] of [
    [building.id, buildingObject],
    [level.id, levelObject],
    [roof.id, roofObject],
    [segment.id, segmentObject],
  ] as const)
    sceneRegistry.nodes.set(id, object)
  if (existing) {
    const object = new Group()
    object.position.fromArray(dormer.position)
    object.rotation.y = dormer.rotation
    segmentObject.add(object)
    buildingObject.updateMatrixWorld(true)
    sceneRegistry.nodes.set(dormer.id, object)
  }
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: existing ? [dormer.id] : [],
  })
  clearSceneHistory()
  // As the store holds them, each with the storey it stands in.
  const before = structuredClone(useScene.getState().nodes)
  return { building, level, roof, segment, segmentObject, dormer, before }
}
let clock = 0
async function send(
  f: ReturnType<typeof fixture>,
  type: 'node:move' | 'node:click',
  x: number,
  z = 2,
) {
  // The finished covering of a 45 degree roof, through the transforms of real groups.
  const point = f.segmentObject.localToWorld(new Vector3(x, 6 - Math.abs(z) + 0.15 * Math.SQRT2, z))
  const event = {
    node: f.roof,
    position: point.toArray(),
    localPosition: point.toArray(),
    nativeEvent: { timeStamp: ++clock, altKey: true },
    stopPropagation() {},
  } as never
  await act(async () => {
    if (type === 'node:click') emitter.emit('node:pointerdown', event)
    emitter.emit(type, event)
  })
}
const nodes = () => useScene.getState().nodes
const undoSteps = () => useScene.temporal.getState().pastStates.length

test('a new dormer over the ridge is refused without a node or an undo step, and the tool stays usable', async () => {
  const f = fixture()
  useEditor.setState({ tool: 'dormer', movingNode: null })
  const renderer = await mount(<PlacementFamilyTool />)
  await send(f, 'node:move', 0, 0.2)
  await send(f, 'node:click', 0, 0.2)
  expect(nodes()).toEqual(f.before)
  expect(undoSteps()).toBe(0)
  expect(useViewer.getState().selection.selectedIds).toEqual([])
  await send(f, 'node:move', 0)
  expect(nodes()).toEqual(f.before)
  await send(f, 'node:click', 0)
  expect(useScene.document.byKind('dormer')).toMatchObject([{ flashing: true }])
  expect(undoSteps()).toBe(1)
  await renderer.unmount()
})

for (const cancel of [false, true]) {
  test(`a moved dormer ${cancel ? 'goes back when let go of' : 'keeps its yaw, its shape and its window in one undo'}`, async () => {
    const f = fixture(true)
    useEditor.getState().setMovingNode(f.dormer)
    const renderer = await mount(<PlacementFamilyTool />)
    await send(f, 'node:move', 1.5)
    await send(f, 'node:move', 3.5)
    expect(nodes()).toEqual(f.before)
    if (cancel) {
      await act(async () => void cancelActiveTool())
      expect(nodes()).toEqual(f.before)
      expect(undoSteps()).toBe(0)
    } else {
      await send(f, 'node:click', 3.5)
      const moved = nodes()[f.dormer.id] as DormerNode
      expect(moved.position[0]).toBeGreaterThan(1)
      expect(moved).toEqual({
        ...(f.before[f.dormer.id] as DormerNode),
        position: moved.position,
        surfaceBinding: moved.surfaceBinding,
        surfaceRotation: 0.37,
      })
      expect(nodes()['window_old']).toEqual(f.before['window_old']!)
      expect(undoSteps()).toBe(1)
      await act(async () => useScene.temporal.getState().undo())
      expect(nodes()).toEqual(f.before)
    }
    await renderer.unmount()
  })
}

test('a copy is refused on its source, then goes down with a window of its own', async () => {
  const f = fixture(true)
  await act(async () => duplicateNodeAndPickUp(f.dormer))
  const renderer = await mount(<PlacementFamilyTool />)
  const commits: SceneCommit[] = []
  const stop = subscribeSceneCommits((commit) => commits.push(commit))
  try {
    await send(f, 'node:move', 0)
    await send(f, 'node:click', 0)
    expect(commits).toHaveLength(0)
    expect(undoSteps()).toBe(0)
    expect(useInteractionScope.getState().scope.kind).not.toBe('idle')
    await send(f, 'node:move', 4.5)
    await send(f, 'node:click', 4.5)
    expect(commits).toHaveLength(1)
    const copy = useScene.document.byKind('dormer').find(({ id }) => id !== f.dormer.id)!
    expect(copy).toMatchObject({ rotation: 0.37, roofType: 'shed', width: 1.4, depth: 1.8 })
    // Only a dormer the tool made is flashed: a copy looks like what it was copied from.
    expect(copy.flashing).toBeUndefined()
    expect(nodes()[copy.children[0]!]).toMatchObject({
      parentId: copy.id,
      dormerId: copy.id,
      position: [0.13, -0.2, 0.01],
      columnRatios: [1, 2],
      rowRatios: [1, 1, 1, 1],
    })
    expect(nodes()[f.dormer.id]).toMatchObject({ children: ['window_old'] })
    expect(undoSteps()).toBe(1)
    await act(async () => useScene.temporal.getState().undo())
    expect(nodes()).toEqual(f.before)
  } finally {
    stop()
    await renderer.unmount()
  }
})
