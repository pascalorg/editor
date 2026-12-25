import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  ColumnNode,
  LevelNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  BatchedMesh,
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
} from 'three'
import { RenderCompiler } from '../engine/compiler/render-compiler'
import { OVERLAY_LAYER, SHADOW_ONLY_LAYER } from './layers'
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

let sequence = 0
const compile = (upsert: ReturnType<typeof part>[]) => {
  const revision = { epoch: 'bounds', sequence: ++sequence }
  compiler.expectRevision(revision)
  compiler.apply({ revision, upsert })
}
/** A box two metres wide that the compiler draws, `x` along and `y` up. */
const part = (nodeId: string, x: number, y = 0, storeyId: string = level.id) => ({
  key: `${nodeId}:${storeyId}`,
  address: nodeId,
  nodeId,
  nodeType: palm.type,
  parentId: level.id,
  storeyId,
  baseStoreyId: level.id,
  geometryHash: 'bounds-box',
  material,
  matrix: new Matrix4().makeTranslation(x, y, 0),
  part: {
    partId: 'trunk',
    materialSlot: 'body',
    positions: box.attributes.position!.array as Float32Array,
    normals: box.attributes.normal!.array as Float32Array,
    indices: box.index!.array as Uint16Array,
    bounds: [-1, -1, -1, 1, 1, 1] as const,
  },
})
/** An object that React draws and registers, on top of the scene of each test. */
const mount = (node: AnyNode, object: Object3D, parent?: Object3D) => {
  parent?.add(object)
  sceneRegistry.nodes.set(node.id, object)
  sceneRegistry.byType[node.type]!.add(node.id)
  objects.set(node.id, object)
  return object
}
const addNodes = (...added: AnyNode[]) =>
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      ...Object.fromEntries(added.map((node) => [node.id, node])),
    },
  } as never)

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
  const root = mount(building, new Group())
  const storey = mount(level, new Group(), root)
  mount(wall, new Mesh(box, material), storey)

  compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  compile([part(palm.id, 20)])
})

afterEach(() => {
  compiler.clear()
  for (const [id, object] of objects) {
    if (sceneRegistry.nodes.get(id) === object) sceneRegistry.nodes.delete(id)
    for (const kind of ['building', 'level', 'wall', 'column'])
      sceneRegistry.byType[kind]!.delete(id)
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

const column = (id: string, parentId: string = level.id) =>
  ColumnNode.parse({ id: `column_${id}`, parentId }) as AnyNode

test('a building is measured once, and again only where it changed', () => {
  const many = Array.from({ length: 2000 }, (_, i) => column(`many_${i}`))
  addNodes(...many)
  compile(many.map((node, i) => part(node.id, i % 100)))
  const byParent = spyOn(useScene.document, 'byParent')
  const measured = (change: () => void) => {
    change()
    const before = compiler.stats.boundsParts
    const span = spanX(objects.get(building.id)!, true)
    return { span, parts: compiler.stats.boundsParts - before }
  }
  try {
    expect(measured(() => {})).toEqual({ span: [-1, 100], parts: 2001 })
    byParent.mockClear()
    // Every frame of an orbit, and of a building that is dragged.
    expect(measured(() => {})).toEqual({ span: [-1, 100], parts: 0 })
    expect(byParent).toHaveBeenCalledTimes(1)
    expect(measured(() => compiler.storeys.get(level.id)!.position.setX(10))).toEqual({
      span: [-1, 110],
      parts: 0,
    })
    compiler.storeys.get(level.id)!.position.setX(0)
    // A pose and a visibility read their own page again, and no other.
    const last = `${many[1999]!.id}:${level.id}`
    const moved = measured(() => compiler.preview(last, new Matrix4().makeTranslation(300, 0, 0)))
    expect(moved.span).toEqual([-1, 301])
    expect(moved.parts).toBeLessThanOrEqual(512)
    const hidden = measured(() => {
      sceneRegistry.nodes.get(many[1999]!.id)!.visible = false
    })
    expect(hidden.span).toEqual([-1, 100])
    expect(hidden.parts).toBeLessThanOrEqual(512)
    compile([part(palm.id, 400)])
    expect(spanX(objects.get(building.id)!, true)).toEqual([-1, 401])
  } finally {
    byParent.mockRestore()
  }
})

test('a turned building keeps the box of its parts, not the box of a box', () => {
  compile([part(palm.id, 0, 0), part(column('corner').id, 20, 0)])
  addNodes(column('corner'))
  const root = objects.get(building.id)!
  const wide = spanX(root)[1]!
  compiler.storeys.get(level.id)!.rotation.y = Math.PI / 4
  expect(wide).toBe(21)
  expect(spanX(root)[1]).toBeCloseTo(20 * Math.SQRT1_2 + Math.SQRT2)
})

test('the part of a node on a hidden level, or on one that only casts shadows, does not show', () => {
  const upper = LevelNode.parse({ id: 'level_bounds_up', parentId: building.id, level: 1 })
  addNodes(upper)
  mount(upper, new Group(), objects.get(building.id)!)
  compile([part(palm.id, 20, 0), part(palm.id, 20, 3, upper.id)])
  const height = (id: string) => worldBounds(sceneRegistry.nodes.get(id)!, undefined, true).max.y
  expect(height(building.id)).toBe(4)
  compiler.setVisibility('storey', upper.id, { visible: false })
  expect([height(building.id), height(palm.id)]).toEqual([1, 1])
  compiler.setVisibility('storey', upper.id, { visible: true, mask: 1 << SHADOW_ONLY_LAYER })
  expect([height(building.id), height(palm.id)]).toEqual([1, 1])
})

test('what hangs under a hidden object of a plugin does not show', () => {
  const child = column('plugin')
  addNodes(child)
  const hidden = new Group()
  hidden.visible = false
  hidden.position.setX(100)
  objects.get(level.id)!.add(hidden)
  mount(child, new Mesh(box, material), hidden)
  objects.get(building.id)!.updateMatrixWorld(true)
  expect(spanX(objects.get(building.id)!, true)).toEqual([-1, 21])
  expect(spanX(objects.get(building.id)!)).toEqual([-1, 101])
})

test('a batch of a plugin is measured where its instances stand', () => {
  const batch = new BatchedMesh(1, 100, 100, material)
  batch.setMatrixAt(
    batch.addInstance(batch.addGeometry(box)),
    new Matrix4().makeTranslation(100, 0, 0),
  )
  mount(column('batch'), batch, objects.get(level.id)!)
  expect(spanX(batch)).toEqual([99, 101])
  expect(spanX(objects.get(building.id)!)).toEqual([-1, 101])
  batch.dispose()
})

test('nodes that are each other’s parents are measured once', () => {
  const circle = (id: string, parentId: string) =>
    ({
      ...BuildingNode.parse({ id: `building_${id}` }),
      parentId: `building_${parentId}`,
    }) as AnyNode
  const [a, b] = [circle('a', 'b'), circle('b', 'a')] as [AnyNode, AnyNode]
  // Only a load keeps such nodes: an edit refuses them.
  useScene.getState().setScene({ ...useScene.getState().nodes, [a.id]: a, [b.id]: b }, [])
  compile([part(palm.id, 20), part(a.id, 30), part(b.id, 40)])
  expect(spanX(sceneRegistry.nodes.get(a.id)!)).toEqual([29, 41])
})

test('the section range leaves out helpers and overlays that stand on a compiled host', () => {
  const child = column('hosted', palm.id)
  addNodes(child)
  const model = new Group()
  model.add(new Mesh(box, material))
  const overlay = new Mesh(box, material)
  overlay.position.setX(200)
  overlay.layers.set(OVERLAY_LAYER)
  overlay.userData.pascalExport = 'strip'
  model.add(overlay)
  mount(child, model)
  expect(sectionBounds()!.max.x).toBe(21)
})

test('height samplers share what they know of the registry', () => {
  const many = Array.from({ length: 50 }, (_, i) => column(`host_${i}`))
  addNodes(...many)
  compile(many.map((node, i) => part(node.id, i * 3)))
  const values = spyOn(sceneRegistry.nodes, 'values')
  try {
    for (const node of many)
      expect(createNodeTopSurfaceHeightSampler(node.id, level.id)).not.toBeNull()
    expect(values).not.toHaveBeenCalled()
  } finally {
    values.mockRestore()
  }
})

test('an object that React draws on a host is not the top of that host', () => {
  const host = column('table')
  const child = column('lamp', host.id)
  addNodes(host, child)
  const table = mount(host, new Mesh(box, material), objects.get(level.id)!)
  const lamp = mount(child, new Mesh(box, material), table)
  lamp.position.y = 2
  table.updateMatrixWorld(true)
  expect(createNodeTopSurfaceHeightSampler(host.id, level.id)?.(0, 0)).toBeCloseTo(1)
})
