import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  ColumnNode,
  LevelNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, type Object3D } from 'three'
import { RenderCompiler } from '../engine/compiler/render-compiler'
import { createNodeTopSurfaceHeightSampler } from './node-top-surface-height'
import { sectionBounds } from './section-bounds'
import { worldBounds } from './world-bounds'

const box = new BoxGeometry(2, 2, 2)
const material = new MeshBasicMaterial()
const building = BuildingNode.parse({ id: 'building_bounds' })
const level = LevelNode.parse({ id: 'level_bounds', parentId: building.id, level: 0 })
const wall = WallNode.parse({ id: 'wall_bounds', parentId: level.id, start: [0, 0], end: [1, 0] })
const palm = ColumnNode.parse({ id: 'column_palm', parentId: level.id })

let compiler: RenderCompiler
let before: ReturnType<typeof useScene.getState>
const objects = new Map<string, Object3D>()

/** React draws the wall at the origin; the compiler draws the palm at x = 20, beside the building. */
beforeEach(() => {
  before = useScene.getState()
  const nodes = {
    [building.id]: { ...building, children: [level.id] },
    [level.id]: { ...level, children: [wall.id, palm.id] },
    [wall.id]: wall,
    [palm.id]: palm,
  } as unknown as Record<string, AnyNode>
  useScene.setState({ nodes, rootNodeIds: [building.id] } as never)
  const mount = (node: AnyNode, object: Object3D, parent?: Object3D) => {
    parent?.add(object)
    sceneRegistry.nodes.set(node.id, object)
    sceneRegistry.byType[node.type]!.add(node.id)
    objects.set(node.id, object)
    return object
  }
  const root = mount(building, new Group())
  const storey = mount(level, new Group(), root)
  mount(wall, new Mesh(box, material), storey)

  compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  const revision = { epoch: 'bounds', sequence: 1 }
  compiler.expectRevision(revision)
  compiler.apply({
    revision,
    upsert: [
      {
        key: palm.id,
        address: palm.id,
        nodeId: palm.id,
        nodeType: palm.type,
        parentId: level.id,
        storeyId: level.id,
        geometryHash: 'bounds-box',
        material,
        matrix: new Matrix4().makeTranslation(20, 0, 0),
        part: {
          partId: 'trunk',
          materialSlot: 'body',
          positions: box.attributes.position!.array as Float32Array,
          normals: box.attributes.normal!.array as Float32Array,
          indices: box.index!.array as Uint16Array,
          bounds: [-1, -1, -1, 1, 1, 1],
        },
      },
    ],
  })
})

afterEach(() => {
  compiler.clear()
  for (const [id, object] of objects) {
    if (sceneRegistry.nodes.get(id) === object) sceneRegistry.nodes.delete(id)
    for (const kind of ['building', 'level', 'wall']) sceneRegistry.byType[kind]!.delete(id)
  }
  objects.clear()
  useScene.setState(before)
})

const spanX = (object: Object3D, shownOnly = false) => {
  const { min, max } = worldBounds(object, undefined, shownOnly)
  return [min.x, max.x]
}

test('a building and its level span the compiled nodes on them, without a proxy', () => {
  expect(spanX(objects.get(building.id)!)).toEqual([-1, 21])
  expect(spanX(objects.get(level.id)!)).toEqual([-1, 21])
  expect(spanX(objects.get(wall.id)!)).toEqual([-1, 1])
  expect(compiler.standIns.get(palm.id)!.children).toHaveLength(0)
})

test('what is hidden, or stands on a hidden level, is left out only when asked', () => {
  const palmObject = sceneRegistry.nodes.get(palm.id)!
  palmObject.visible = false
  expect(spanX(objects.get(building.id)!)).toEqual([-1, 21])
  expect(spanX(objects.get(building.id)!, true)).toEqual([-1, 1])
  palmObject.visible = true
  objects.get(level.id)!.visible = false
  expect(worldBounds(objects.get(building.id)!, undefined, true).isEmpty()).toBe(true)
})

test('a walk of what a compiled node shows meets its parts, as `traverse` does', () => {
  const parts: string[] = []
  const collect = (object: Object3D) => {
    if ((object as Mesh).isMesh) parts.push(object.userData.partId)
  }
  const palmObject = sceneRegistry.nodes.get(palm.id)!
  palmObject.traverseVisible(collect)
  expect(parts).toEqual(['trunk'])
  palmObject.visible = false
  palmObject.traverseVisible(collect)
  expect(parts).toEqual(['trunk'])
})

test('the live section range reaches the compiled nodes', () => {
  const range = sectionBounds()!
  expect([range.min.x, range.max.x]).toEqual([-1, 21])
})

test('the top of a compiled node is found from above', () => {
  const height = createNodeTopSurfaceHeightSampler(palm.id, level.id)
  expect(height?.(20, 0)).toBeCloseTo(1)
  expect(height?.(0, 0)).toBeNull()
})
