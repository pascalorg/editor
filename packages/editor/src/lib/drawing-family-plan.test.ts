import { afterEach, expect, test } from 'bun:test'
import {
  BuildingNode,
  clearSceneHistory,
  LevelNode,
  SlabNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { createDrawingFamilyController, type DrawingDefinition } from './drawing-family'
import { cancelGestures } from './gesture-lifecycle'

afterEach(() => cancelGestures('unmount'))

test('a drawn area commits its whole edit plan in one undo and selects what the plan names', () => {
  const building = BuildingNode.parse({ id: 'building_drawplan' })
  const level = LevelNode.parse({ id: 'level_drawplan', parentId: building.id })
  const wall = WallNode.parse({
    id: 'wall_drawplan',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
  })
  const nodes = [building, { ...level, children: [wall.id] }, wall]
  useScene.getState().setScene(Object.fromEntries(nodes.map((n) => [n.id, n])), [building.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  const companion = SlabNode.parse({
    id: 'slab_companion',
    parentId: level.id,
    polygon: [
      [5, 5],
      [6, 5],
      [6, 6],
    ],
  })
  const definition: DrawingDefinition = {
    family: 'draw-area',
    options: { holes: false, elevation: 'level' },
    create: (node) => ({
      node,
      creates: [{ node: companion, parentId: level.id }],
      changes: [{ id: wall.id, data: { height: 2 } }],
      selection: [companion.id],
    }),
  }
  let previewed: unknown
  const controller = createDrawingFamilyController({
    node: SlabNode.parse({ id: 'slab_drawn', parentId: level.id, polygon: [] }),
    definition,
    onPreview: () => {
      previewed ??= useLiveNodeOverrides.getState().get(wall.id)
    },
  })
  const at = (x: number, z: number) => ({
    point: [x, 0, z] as [number, number, number],
    gridStep: 0,
    angleSnap: false,
  })
  for (const [x, z] of [
    [0, 0],
    [3, 0],
    [3, 3],
  ] as const)
    controller.click(at(x, z))
  controller.move(at(0, 3))
  previewed = undefined
  controller.move(at(0, 3.01))
  // The preview carries the plan's change as a transient override only.
  expect(previewed).toMatchObject({ height: 2 })
  expect(useScene.document.get(companion.id)).toBeUndefined()
  const ids = controller.click(at(0, 3), true)
  expect(ids).toEqual([companion.id])
  expect(useScene.document.get('slab_drawn' as never)).toBeDefined()
  expect(useScene.document.get(companion.id)).toBeDefined()
  expect(useScene.document.get(wall.id)).toMatchObject({ height: 2 })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.get(companion.id)).toBeUndefined()
  expect(useScene.document.get(wall.id)).toEqual(wall)
})
