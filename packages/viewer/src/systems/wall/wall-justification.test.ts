import { afterEach, expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  DoorNode,
  getWallBodyCenterOffset,
  ItemNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { Box3, DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { buildDoorPreviewMesh } from '../door/door-system'
import { ItemSystem } from '../item/item-system'
import { buildWindowPreviewMesh } from '../window/window-system'
import { generateExtrudedWall } from './wall-geometry'

const original = useScene.getState()
afterEach(() => {
  useScene.setState(original)
  useLiveNodeOverrides.getState().clearAll()
})
for (const justification of ['a', 'b'] as const)
  for (const rotation of [0, Math.PI]) {
    test(`opening mesh and proxy share body centre: ${justification}, yaw ${rotation}`, () => {
      const wall = WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.4, justification })
      useScene.setState({ nodes: { [wall.id]: wall } })
      const props = { parentId: wall.id, position: [2, 1, 0], rotation: [0, rotation, 0] }
      const meshes = [
        buildDoorPreviewMesh(DoorNode.parse(props)),
        buildWindowPreviewMesh(WindowNode.parse(props)),
      ]
      for (const mesh of meshes) {
        mesh.updateMatrixWorld(true)
        expect(mesh.position.z).toBe(getWallBodyCenterOffset(wall))
        const proxy = mesh.getObjectByName('cutout')!
        const bounds = new Box3().setFromObject(proxy)
        expect(bounds.getCenter(new Vector3()).z).toBeCloseTo(getWallBodyCenterOffset(wall), 6)
        expect(bounds.min.z).toBeLessThan(justification === 'a' ? 0 : -0.4)
        expect(bounds.max.z).toBeGreaterThan(justification === 'a' ? 0.4 : 0)
        mesh.traverse((child) => {
          if (child instanceof Mesh) child.geometry.dispose()
        })
      }
    })
  }

test('justified door cuts through both wall faces at body-centred local z', () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.4, justification: 'a' })
  const door = DoorNode.parse({
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.05, 0],
    width: 0.9,
    height: 2.1,
  })
  const registered = new Mesh()
  sceneRegistry.nodes.set(wall.id, registered)
  const geometry = generateExtrudedWall(wall, [door], calculateLevelMiters([wall]))
  const material = new MeshBasicMaterial({ side: DoubleSide })
  const mesh = new Mesh(geometry, material)
  mesh.updateMatrixWorld(true)
  for (const z of [-1, 1]) {
    const ray = new Raycaster(new Vector3(2, 1, z), new Vector3(0, 0, -Math.sign(z)))
    expect(ray.intersectObject(mesh)).toHaveLength(0)
    ray.ray.origin.x = 0.5
    expect(ray.intersectObject(mesh).length).toBeGreaterThan(0)
  }
  geometry.dispose()
  material.dispose()
  registered.geometry.dispose()
  sceneRegistry.nodes.delete(wall.id)
})

test('opening previews follow an uncommitted host justification override', () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.4 })
  useScene.setState({ nodes: { [wall.id]: wall } })
  useLiveNodeOverrides.getState().set(wall.id, { justification: 'a' })
  const mesh = buildDoorPreviewMesh(DoorNode.parse({ parentId: wall.id }))
  expect(mesh.position.z).toBe(0.2)
  mesh.traverse((child) => {
    if (child instanceof Mesh) child.geometry.dispose()
  })
})

test('hosted item system places embedded meshes at body centre and mounted meshes at faces', async () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.4, justification: 'a' })
  for (const attachTo of ['wall', 'wall-side'] as const) {
    const item = ItemNode.parse({
      parentId: wall.id,
      position: [2, 1, 0],
      side: 'front',
      asset: {
        id: 'test',
        name: 'test',
        category: 'test',
        thumbnail: '',
        src: '/test.glb',
        attachTo,
      },
    })
    const mesh = new Mesh()
    sceneRegistry.nodes.set(item.id, mesh)
    useScene.setState({
      nodes: { [wall.id]: wall, [item.id]: item },
      dirtyNodes: new Set([item.id]),
    })
    const renderer = await create(createElement(ItemSystem))
    try {
      await act(async () => {
        await renderer.advanceFrames(1, 0.016)
      })
      expect(mesh.position.z).toBe(attachTo === 'wall' ? 0.2 : 0.4)
    } finally {
      await renderer.unmount()
      mesh.geometry.dispose()
      sceneRegistry.nodes.delete(item.id)
    }
  }
})

import { LevelNode } from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Exercise the built-in public render plugin.
import { renderPlugin } from '@pascal-app/nodes/render'
import { mountStructure } from '../../components/viewer/__tests__/compiled-walls'
import { subscribeNodeGeometryRebuilds } from '../geometry/geometry-rebuild-notifications'

test('changing a built host frame invalidates its children once without a rebuild loop', async () => {
  const level = LevelNode.parse({ children: ['wall_host'] })
  const wall = WallNode.parse({
    id: 'wall_host',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    thickness: 0.4,
    children: ['door_host'],
  })
  const door = DoorNode.parse({
    id: 'door_host',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1, 0],
  })
  const view = await mountStructure([level, wall, door], renderPlugin.nodes!)
  const notices: string[] = []
  const stop = subscribeNodeGeometryRebuilds((id) => notices.push(id))
  try {
    await view.settle()
    const frame = () => view.compiler.standIns.get(door.id)!.matrixWorld.elements[14]
    expect(frame()).toBeCloseTo(0)
    expect(Math.max(...view.slots(wall.id).map((s) => s.primitive.part.bounds[5]))).toBeCloseTo(0.2)
    expect(Math.min(...view.slots(wall.id).map((s) => s.primitive.part.bounds[2]))).toBeCloseTo(
      -0.2,
    )
    notices.length = 0
    useScene.getState().updateNode(wall.id, { justification: 'a' })
    await view.settle()
    expect(frame()).toBeCloseTo(getWallBodyCenterOffset({ ...wall, justification: 'a' }))
    expect(notices).toEqual([door.id])
    await view.settle()
    expect(notices).toEqual([door.id])
    expect(useScene.getState().dirtyNodes.has(door.id)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(false)
  } finally {
    stop()
    await view.close()
  }
})

import { BoxGeometry, Group, Matrix4 } from 'three'
import { compileAssetPrimitives } from '../../lib/compiled-asset'
import { wallAssetCutters } from './wall-inputs'

test('item apertures follow mount, compiled hidden cutters and the next host frame without a previous wall mesh', async () => {
  const level = LevelNode.parse({ children: ['wall_cutter'] })
  const wall = WallNode.parse({
    id: 'wall_cutter',
    parentId: level.id,
    start: [1, 0],
    end: [6, 0],
    children: ['item_cutter'],
  })
  const item = ItemNode.parse({
    id: 'item_cutter',
    parentId: wall.id,
    position: [2, 1, 0],
    asset: {
      id: 'inset',
      name: 'Inset',
      category: 'test',
      thumbnail: '',
      src: '/item.glb',
      attachTo: 'wall',
    },
  })
  const model = new Group()
  const cutter = new Mesh(new BoxGeometry(0.8, 0.8, 1))
  cutter.name = 'cut:wall'
  cutter.visible = false
  model.add(cutter, new Mesh(new BoxGeometry(0.1, 0.1, 0.1)))
  const view = await mountStructure([level, wall, item], renderPlugin.nodes!)
  try {
    sceneRegistry.nodes.set(item.id, model)
    expect(sceneRegistry.nodes.has(wall.id)).toBe(false)
    await view.settle()
    const solid = (x: number) =>
      new Raycaster(new Vector3(x, 1, 1), new Vector3(0, 0, -1)).intersectObject(
        view.compiler.standIns.get(wall.id)!,
      ).length > 0
    expect(solid(3)).toBe(false)
    expect(solid(4)).toBe(true)
    useScene.getState().updateNode(wall.id, { start: [2, 0], end: [7, 0] })
    await view.settle()
    expect(solid(3)).toBe(true)
    expect(solid(4)).toBe(false)
    sceneRegistry.nodes.delete(item.id)
    await view.settle()
    expect(solid(4)).toBe(true)
    const primitives = compileAssetPrimitives(model, item, level.id, new Matrix4())
    view.compiler.apply({ revision: useScene.document.revision(), upsert: primitives })
    const compiled = view.compiler.standIns.get(item.id)!
    const cut = wallAssetCutters(wall, item, compiled)
    expect(cut).toHaveLength(1)
    expect(Math.min(...cut[0]!.positions.filter((_, i) => i % 3 === 0))).toBeCloseTo(1.6)
    expect(compiled.children).toHaveLength(0)
  } finally {
    sceneRegistry.nodes.delete(item.id)
    await view.close()
    for (const mesh of model.children as Mesh[]) mesh.geometry.dispose()
  }
})

import { SlabNode } from '@pascal-app/core'

test('a new support raises both a compiled wall and its hosted opening and deletion restores both', async () => {
  const level = LevelNode.parse({ children: ['wall_raise'] })
  const wall = WallNode.parse({
    id: 'wall_raise',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    children: ['door_raise'],
  })
  const door = DoorNode.parse({
    id: 'door_raise',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1, 0],
  })
  const slab = SlabNode.parse({
    id: 'slab_raise',
    parentId: level.id,
    polygon: [
      [-1, -1],
      [5, -1],
      [5, 1],
      [-1, 1],
    ],
    elevation: 0.55,
  })
  const view = await mountStructure([level, wall, door], renderPlugin.nodes!)
  const y = (id: string) => view.compiler.standIns.get(id)!.matrixWorld.elements[13]!
  try {
    await view.settle()
    const start = [y(wall.id), y(door.id)]
    useScene.getState().createNode(slab, level.id)
    await view.settle()
    expect(y(wall.id)).toBeCloseTo(start[0] + 0.55)
    expect(y(door.id)).toBeCloseTo(start[1] + 0.55)
    useScene.getState().deleteNode(slab.id)
    await view.settle()
    expect([y(wall.id), y(door.id)]).toEqual(start)
  } finally {
    await view.close()
  }
})
test('failed structural builds keep a pickable cold body and retry on edit', async () => {
  const level = LevelNode.parse({ children: ['wall_retry'] })
  const wall = WallNode.parse({
    id: 'wall_retry',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    children: ['window_retry'],
  })
  const window = WindowNode.parse({
    id: 'window_retry',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1, 0],
  })
  let fail = true
  const definitions = renderPlugin.nodes!.map((def) =>
    !['wall', 'window'].includes(def.kind)
      ? def
      : {
          ...def,
          compiledGeometry: {
            ...def.compiledGeometry,
            createWorker: undefined,
            build: (input: never) => {
              if (fail) throw new Error('invalid band')
              return def.compiledGeometry!.build(input)
            },
          },
        },
  )
  const view = await mountStructure([level, wall, window], definitions)
  try {
    await view.settle()
    for (const node of [wall, window]) {
      expect(view.compiler.islandNodes.has(node.id)).toBe(false)
      expect(view.slots(node.id)).toHaveLength(1)
      expect(
        new Raycaster(new Vector3(2, 1, 2), new Vector3(0, 0, -1)).intersectObject(
          view.compiler.standIns.get(node.id)!,
        ).length,
      ).toBeGreaterThan(0)
    }
    fail = false
    useScene.getState().updateNode(wall.id, { thickness: 0.27 })
    await view.settle()
    for (const node of [wall, window]) expect(view.slots(node.id).length).toBeGreaterThan(1)
  } finally {
    await view.close()
  }
})

test('a compiled asset publishes its hidden wall cut after loading and moves it on the next edit', async () => {
  const level = LevelNode.parse({ children: ['wall_asset'] })
  const wall = WallNode.parse({
    id: 'wall_asset',
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    children: ['item_asset'],
  })
  const item = ItemNode.parse({
    id: 'item_asset',
    parentId: wall.id,
    position: [2, 1, 0],
    asset: {
      id: 'insert',
      name: 'Insert',
      category: 'test',
      thumbnail: '',
      src: '/insert.glb',
      attachTo: 'wall',
    },
  })
  const model = new Group()
  const cutter = new Mesh(new BoxGeometry(0.8, 0.8, 1))
  cutter.name = 'cut:wall'
  cutter.visible = false
  model.add(cutter, new Mesh(new BoxGeometry(0.1, 0.1, 0.1)))
  const definitions = renderPlugin.nodes!.map((d) =>
    d.kind !== 'item'
      ? d
      : {
          ...d,
          compiledAsset: {
            ...d.compiledAsset,
            eligible: () => true,
            load: async () => ({ root: model, release: () => {} }),
          },
        },
  )
  const view = await mountStructure([level, wall, item], definitions, ['wall', 'item'])
  const solid = (x: number) =>
    new Raycaster(new Vector3(x, 1, 1), new Vector3(0, 0, -1)).intersectObject(
      view.compiler.standIns.get(wall.id)!,
    ).length > 0
  try {
    await view.settle()
    expect(view.compiler.standIns.get(item.id)!.children).toHaveLength(0)
    expect([solid(2), solid(3)]).toEqual([false, true])
    useScene.getState().updateNode(item.id, { position: [3, 1, 0] })
    await view.settle()
    expect([solid(2), solid(3)]).toEqual([true, false])
    expect(view.compiler.standIns.get(item.id)!.children).toHaveLength(0)
  } finally {
    await view.close()
    for (const mesh of model.children as Mesh[]) mesh.geometry.dispose()
  }
})
