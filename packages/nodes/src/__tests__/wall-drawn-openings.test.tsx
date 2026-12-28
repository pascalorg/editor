import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  DoorNode,
  initializeWallLayout,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { RenderCompiler, type ViewerEngine } from '@pascal-app/viewer/engine'
import { act } from '@react-three/test-renderer'
import { Box3, type BufferGeometry, Group, type Material, Matrix4, type Mesh, Vector3 } from 'three'
import { HandleDrafts3D } from '../../../editor/src/components/editor/handles/handle-readout'
import {
  getActiveRoomHandleDrag,
  runFloorplanRoomPush,
} from '../../../editor/src/lib/room-handle-drag'
import { CompilerBridge } from '../../../viewer/dist/components/viewer/compiler-bridge'
import { DocumentCompiler } from '../../../viewer/dist/engine/compiler/document-compiler'
import { type DrawnView, openView, storey } from './drawn-views'
import { building, installEditorScene, level } from './editor-scene'

// A door on the half of a wall that stays goes to a new wall when the other half is pushed away.
// Read from what is drawn, not from what the drag says is drawn: the shapes on the plan, and the
// meshes and compiled parts in 3D. It stands still, and is there once.

let view: DrawnView | null = null
afterEach(async () => {
  getActiveRoomHandleDrag()?.cancel()
  await view?.close()
  view = null
  useLiveNodeOverrides.getState().clearAll()
})

installEditorScene()

const seed = (mode: '2d' | '3d') => {
  storey([], mode)
  const wall = WallNode.parse({
    id: 'wall_a',
    parentId: level.id,
    start: [0, 0],
    end: [8, 0],
  })
  const door = DoorNode.parse({
    id: 'door_a',
    parentId: wall.id,
    wallId: wall.id,
    position: [7, 1.05, 0],
  })
  initializeWallLayout([wall])
  useScene.getState().applyNodeChanges({
    create: [
      { node: wall, parentId: level.id as AnyNodeId },
      { node: door, parentId: wall.id as AnyNodeId },
    ],
  })
  useScene.temporal.getState().clear()
  useEditor.getState().setSnappingMode('wall', 'grid')
}
/** Takes the arrow beside the first half of the wall and brings it one metre out. */
let pointer: [number, number] = [2, 0]
const push = async () => {
  await act(
    async () =>
      void runFloorplanRoomPush({
        handle: {
          key: 'a',
          wallId: 'wall_a',
          t0: 0,
          t1: 0.5,
          position: [2, 0],
          outward: [0, 1],
          line: 0,
          height: 1,
        } as never,
        levelId: level.id,
        press: { clientX: 200, clientY: 0 },
        toPlan: () => pointer,
      }),
  )
  pointer = [2, 1]
  await view!.move([2, 1])
}
test('on the plan', async () => {
  pointer = [2, 0]
  seed('2d')
  view = await openView('2d')
  const all = (query: string) =>
    [...view!.plan!.root().querySelectorAll(query)] as unknown as Element[]
  /** The leaf's opening, in plan metres: the first shape a door is drawn with. */
  const doors = () => [
    ...all('[data-node-id="door_a"] polygon').map((shape) => shape.getAttribute('points')),
    ...all('[data-handle-drafts] polygon').map((shape) => shape.getAttribute('points')),
  ]
  const before = doors()
  expect(before).toEqual(['6.55,0.05 7.45,0.05 7.45,-0.05 6.55,-0.05'])
  await push()
  expect(all('[data-node-id="door_a"]')).toHaveLength(0)
  expect(doors()).toEqual(before)
  await view.event('pointerup', [2, 1])
  expect((useScene.getState().nodes['door_a' as AnyNodeId] as DoorNode).parentId).not.toBe('wall_a')
  expect(all('[data-handle-drafts]')).toHaveLength(0)
  expect(doors()).toEqual(before)
})

test('in 3D', async () => {
  pointer = [2, 0]
  seed('3d')
  const compiledRoot = new Group()
  const compiler = new RenderCompiler(compiledRoot)
  let compile: DocumentCompiler | undefined
  const engine = {
    compiler,
    compiledRoot,
    requestFrame() {},
    onFrame: () => () => {},
    invalidateShadows() {},
    compileDocument(...[document, adapter]: Parameters<ViewerEngine['compileDocument']>) {
      compile = new DocumentCompiler(compiler, document, {
        ...adapter,
        continueOnTasks: () => false,
      })
      Object.assign(engine, { documentCompiler: compile })
      return () => compile!.dispose()
    },
  } as unknown as ViewerEngine
  try {
    view = await openView('3d', {
      also: (
        <>
          <CompilerBridge engine={engine} />
          <HandleDrafts3D />
        </>
      ),
    })
    // The timers of a test stand still, so nothing here may wait for one.
    const settle = () => act(() => compile!.settle(async () => {}))
    const round = (box: Box3) =>
      [box.min.x, box.max.x, box.min.z, box.max.z].map((v) => Math.round(v * 100) / 100)
    /** Where the compiled door is seen, if it is. */
    const stored = () => {
      const box = new Box3()
      for (const key of compiler.identity.nodes.get('door_a') ?? []) {
        const { part, matrix } = compiler.identity.slots.get(key)!.primitive
        if (part.visible === false || part.metadata?.shadowOnly) continue
        const at = new Vector3()
        for (let i = 0; i < part.positions.length; i += 3)
          box.expandByPoint(
            at.fromArray(part.positions as never, i).applyMatrix4(matrix ?? new Matrix4()),
          )
      }
      return box.isEmpty() ? null : round(box)
    }
    await settle()
    const before = stored()!
    expect((before[0]! + before[1]!) / 2).toBeCloseTo(7, 1)
    await push()
    await settle()
    expect(stored()).toBeNull()
    // Its new drawing is a mesh of its own, in the group the drafts are drawn in.
    await act(async () => void (await import('../door/preview')))
    await act(async () => {})
    // From the scene down, as every frame does.
    view.canvas!.scene().updateMatrixWorld()
    sceneRegistry.nodes.get(building.id)!.updateMatrixWorld()
    const boxes: number[][] = []
    for (const group of sceneRegistry.nodes.get(level.id)!.children) {
      const box = new Box3()
      group.traverseVisible((one) => {
        const { geometry, material } = one as Mesh<BufferGeometry, Material>
        if (geometry && material.visible) box.expandByObject(one, true)
      })
      if (!box.isEmpty()) boxes.push(round(box))
    }
    // The rest of the wall, the jog, and the door where it was.
    expect(boxes).toHaveLength(3)
    expect(boxes).toContainEqual(before)
    await view.event('pointerup', [2, 1])
    await settle()
    expect(stored()).toEqual(before)
  } finally {
    compiler.clear()
  }
})
