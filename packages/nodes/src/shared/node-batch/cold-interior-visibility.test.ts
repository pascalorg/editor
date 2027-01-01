import { expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import {
  createInteriorCullController,
  SCENE_LAYER,
  SHADOW_ONLY_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import {
  BoxGeometry,
  type BufferGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import ClippingContext from 'three/src/renderers/common/ClippingContext.js'
import { WebGPURenderer } from 'three/webgpu'
import { FrameWorkBudget } from '../../../../viewer/dist/engine/frame-work-budget'
import { Residency } from '../../../../viewer/dist/engine/residency'
import { planStoreyInteriors } from '../../../../viewer/dist/systems/level/interior-cull/storey-envelopes'
import { withDistanceCullSuspended } from '../../../../viewer/dist/systems/level/interior-cull/suspension'
import {
  createLinkedLevelSyncState,
  syncLinkedLevels,
} from '../../../../viewer/dist/systems/level/linked-level-system'
import { itemFurnishes } from '../../item/furnishes'
import { itemBatchable } from './batchable'
import { resetNodeBatchState, runBatchFrame } from './system'

// Use the very same viewer modules as the batch system, including the distance-cull subscribers.
// The CPU drawing pipeline only needs a canvas shape. No device or GPU pass is initialized.
const whole = ['left back', 'left seat', 'right back', 'right seat']

const untagged = ['animation', 'proxy', 'child'] as const
const helpers = ['collider', 'material', 'branch'] as const
type Detail = 'plain' | (typeof untagged)[number] | (typeof helpers)[number]

function fixture(mode: string, x: number, z: number, detail: Detail = 'plain') {
  const renderer = new WebGPURenderer({
    canvas: { width: 800, height: 600, style: {} } as HTMLCanvasElement,
  })
  const camera = new PerspectiveCamera(65, 4 / 3, 0.1, 150)
  const scene = new Scene()
  const oldViewer = useViewer.getState()
  const oldScene = useScene.getState()
  const registry = nodeRegistry._snapshot()
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { search: `?phase5=${mode}` } },
  })
  nodeRegistry._register({
    kind: 'item',
    schemaVersion: 1,
    capabilities: { batchable: itemBatchable, furnishes: itemFurnishes },
  } as never)
  sceneRegistry.clear()
  resetNodeBatchState()
  const building = BuildingNode.parse({
    id: 'building_chairs',
    children: ['level_source', 'level_link'],
  })
  const level = LevelNode.parse({ id: 'level_source', parentId: building.id, height: 4, level: 0 })
  const linked = LevelNode.parse({
    id: 'level_link',
    parentId: building.id,
    height: 4,
    level: 1,
    instanceOf: { prototypeLevelId: level.id, rotationDeg: 0 },
  })
  const room = ZoneNode.parse({
    id: 'zone_suite',
    name: 'Suite',
    parentId: level.id,
    enclosureStatus: 'enclosed',
    polygon: [
      [-30, -33],
      [30, -33],
      [30, 4],
      [-30, 4],
    ],
  })
  const world = new Group(),
    root = new Group(),
    copy = new Group()
  scene.add(world)
  world.add(root, copy)
  copy.position.y = 4
  sceneRegistry.nodes.set(building.id, world)
  sceneRegistry.nodes.set(level.id, root)
  sceneRegistry.nodes.set(linked.id, copy)
  sceneRegistry.byType.level!.add(level.id)
  sceneRegistry.byType.level!.add(linked.id)
  const seat = new BoxGeometry(0.55, 0.18, 0.8),
    back = new BoxGeometry(0.55, 0.65, 0.16)
  const seatMat = new MeshStandardMaterial({ color: 0x112233 })
  const backMat = new MeshStandardMaterial({ color: 0x445566 })
  const collider = new BoxGeometry(0.55, 0.65, 1.4)
  const hiddenMat = new MeshStandardMaterial({ visible: detail !== 'material' })
  const childNodes: Array<ReturnType<typeof ItemNode.parse>> = []
  const chairs = [-x, x].map((px, index) => {
    const chair = ItemNode.parse({
      id: `item_chair${index}`,
      parentId: level.id,
      position: [px, 0, z],
      asset: {
        id: 'chair',
        name: 'Chair',
        category: 'seating',
        thumbnail: '/chair.png',
        src: '/chair.glb',
        dimensions: [0.55, 1.4, 0.95],
      },
    })
    if (detail === 'child') {
      const child = ItemNode.parse({
        id: `item_back${index}`,
        parentId: chair.id,
        asset: chair.asset,
        position: [0, 1.2, -0.45],
      })
      chair.children = [child.id]
      childNodes.push(child)
    }
    return chair
  })
  function mount() {
    for (const [index, chair] of chairs.entries()) {
      const group = new Group()
      group.userData.itemModelSettled = true
      if (!untagged.some((kind) => kind === detail)) group.userData.nodeId = chair.id
      if (detail === 'animation') group.userData.itemHasAnimations = true
      if (detail === 'proxy') {
        const proxy = new Group()
        proxy.userData.compilerProxy = true
        proxy.visible = false
        group.add(proxy)
      }
      if (helpers.some((kind) => kind === detail)) {
        const box = new Mesh(collider, hiddenMat)
        box.position.y = 0.8
        if (detail === 'collider') box.visible = false
        if (detail === 'branch') {
          const helper = new Group()
          helper.visible = false
          helper.add(box)
          group.add(helper)
        } else group.add(box)
      }
      group.position.set(...chair.position)
      const a = new Mesh(seat, seatMat),
        b = new Mesh(back, backMat)
      a.castShadow = b.castShadow = true
      a.position.y = 0.8
      b.position.set(0, 1.2, -0.45)
      if (detail === 'child') {
        const child = childNodes[index]!
        b.userData.nodeId = child.id
        b.userData.itemModelSettled = true
        sceneRegistry.nodes.set(child.id, b)
        sceneRegistry.byType.item!.add(child.id)
      }
      group.add(a, b)
      root.add(group)
      sceneRegistry.nodes.set(chair.id, group)
      sceneRegistry.byType.item!.add(chair.id)
    }
  }
  mount()
  level.children = [room.id, ...chairs.map((c) => c.id)]
  const nodes = Object.fromEntries(
    [building, level, linked, room, ...chairs, ...childNodes].map((n) => [n.id, n]),
  )
  useScene.setState({
    nodes,
    materials: {},
    rootNodeIds: [building.id],
    hydrationToken: {},
    dirtyNodes: new Set(),
  })
  useViewer.setState({
    levelMode: 'stacked',
    wallMode: 'up',
    walkthroughMode: false,
    walkthroughMovement: 'walk',
    sectionEnabled: false,
    isolatedZoneId: null,
    hideLevelsAboveSelection: false,
    hoveredId: null,
    previewSelectedIds: [],
    externalSelectedIds: [],
    selection: { ...oldViewer.selection, levelId: null, selectedIds: [] },
    shading: 'solid',
    cameraDragging: false,
  })
  const links = createLinkedLevelSyncState(true)
  const controller = createInteriorCullController()
  const frameBudget = new FrameWorkBudget(() => 0)
  const residency = new Residency({ epoch: 'chairs', sequence: 1, generation: 1 })
  const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
  const look = (eyeZ: number) => {
    camera.position.set(0, 1, eyeZ)
    camera.updateMatrixWorld()
    scene.updateMatrixWorld()
    syncLinkedLevels(links, camera, 600)
    controller.update(camera, nodes, useViewer.getState(), { requireDaylightMirror: true })
    scene.updateMatrixWorld()
  }
  const run = () => {
    frameBudget.beginFrame({
      epoch: residency.epoch,
      deadline: 100,
      moving: false,
      capture: false,
      pass: 'beauty',
      viewMatrix: camera.matrixWorldInverse.elements,
      projectionMatrix: camera.projectionMatrix.elements,
      projection: 'perspective',
      clipping: [camera.near, camera.far],
      viewport: { width: 800, height: 600, dpr: 1 },
    })
    runBatchFrame(() => {}, wakeRef, camera, { frameBudget, residency })
    scene.updateMatrixWorld()
  }
  // Inspect the submitted indexed triangles, not batch membership or the cull controller's bookkeeping.
  // Each box contributes twelve triangles. Every vertex of a box is on its owner's side of x=0.
  function project(shadow: boolean, batches?: Set<Mesh>) {
    const eye = camera.clone()
    eye.layers.set(SCENE_LAYER)
    if (shadow) eye.layers.enable(SHADOW_ONLY_LAYER)
    eye.updateMatrixWorld()
    const source = new Map<string, number>(),
      linkedParts = new Map<string, number>()
    const list = {
      push(mesh: Mesh, geo: BufferGeometry, material: MeshStandardMaterial) {
        if (shadow && !mesh.castShadow) return
        if (mesh.userData.nodeBatch) batches?.add(mesh)
        if (!material.color.equals(seatMat.color) && !material.color.equals(backMat.color))
          throw new Error('Unrecognized chair material')
        const part = material.color.equals(seatMat.color) ? 'seat' : 'back'
        const index = geo.getIndex()!
        const position = geo.getAttribute('position')
        const end = Math.min(index.count, geo.drawRange.start + geo.drawRange.count)
        for (let i = 0; i < (mesh instanceof InstancedMesh ? mesh.count : 1); i++) {
          const transform = new Matrix4()
          if (mesh instanceof InstancedMesh) mesh.getMatrixAt(i, transform)
          transform.premultiply(mesh.matrixWorld)
          for (let offset = geo.drawRange.start; offset < end; offset += 3) {
            const ia = index.getX(offset),
              ib = index.getX(offset + 1),
              ic = index.getX(offset + 2)
            if (ia === ib || ib === ic || ic === ia) continue
            const point = new Vector3().fromBufferAttribute(position, ia).applyMatrix4(transform)
            const key = `${point.x < 0 ? 'left' : 'right'} ${part}`
            const counts = point.y >= 4 ? linkedParts : source
            counts.set(key, (counts.get(key) ?? 0) + 1)
          }
        }
      },
    }
    const pipeline = renderer.drawingPipeline
    pipeline.begin(eye, {})
    const clipping = new ClippingContext()
    clipping.updateGlobal(scene, eye)
    pipeline.project(world, eye, 0, list, clipping)
    for (const counts of [source, linkedParts]) for (const n of counts.values()) expect(n).toBe(12)
    return { source: [...source.keys()].sort(), copy: [...linkedParts.keys()].sort() }
  }
  function check(visible: string[]) {
    const casters = project(true)
    expect(casters.source).toEqual(whole)
    if (visible.length) expect(casters.copy).toEqual(whole)
    const color = project(false)
    // The linked-level gate normally hides distant rows. A capture must recover all casters.
    withDistanceCullSuspended(() => {
      expect(project(true)).toEqual({ source: whole, copy: whole })
      expect(project(false)).toEqual({ source: whole, copy: whole })
    })
    expect(project(false)).toEqual(color)
    expect(project(true)).toEqual(casters)
    expect(color).toEqual({ source: visible, copy: visible })
  }
  function grant() {
    // Observe the actual grant since publishing can invalidate hydration inside this frame.
    const admitted = spyOn(frameBudget, 'borrowColdSlice')
    try {
      run()
      expect(admitted).toHaveReturnedWith(true)
    } finally {
      admitted.mockRestore()
    }
  }
  function cold() {
    look(39)
    expect(planStoreyInteriors(camera.position, nodes, false).get(level.id)).toBe(52)
    check([])
    grant()
    look(39)
    check([])
  }
  function near() {
    look(0)
    grant()
    look(0)
    finishFirstDraw()
  }
  // Only projected batches get their first-draw notification. Its real callback restores
  // frustum culling and lets the next native linked snapshot expose semantic picks.
  function finishFirstDraw() {
    const projected = new Set<Mesh>()
    expect(project(false, projected)).toEqual({ source: whole, copy: whole })
    for (const mesh of projected) Reflect.apply(mesh.onAfterRender, mesh, [])
    look(0)
    check(whole)
  }
  function remount() {
    useScene.setState({ hydrationToken: null })
    let now = performance.now()
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    try {
      for (const item of [...chairs, ...childNodes]) {
        sceneRegistry.nodes.get(item.id)!.removeFromParent()
        sceneRegistry.nodes.delete(item.id)
        sceneRegistry.byType.item!.delete(item.id)
      }
      run()
      look(0)
      expect(project(false)).toEqual({ source: [], copy: [] })
      mount()
      look(0)
      run()
      // Let the normal batch settle delay elapse after reattaching the registered roots.
      now += 1000
      run()
      look(0)
      finishFirstDraw()
    } finally {
      clock.mockRestore()
    }
  }
  function pick() {
    for (const [index, chair] of chairs.entries()) {
      expect(sceneRegistry.nodes.get(chair.id)!.userData.nodeId).toBeUndefined()
      for (const [y, nodeId] of [
        [4.81, chair.id],
        [5.21, childNodes[index]?.id ?? chair.id],
      ] as const) {
        // Aim just off the face diagonal to avoid a double hit on the shared edge.
        const ray = new Raycaster(
          new Vector3(chair.position[0] + 0.01, y, z + 2),
          new Vector3(0, 0, -1),
        )
        const [hit] = ray.intersectObject(world)
        expect((hit as { semantic?: object })?.semantic).toMatchObject({
          levelId: linked.id,
          nodeId,
        })
      }
    }
  }
  function walk(eyeZ: number, expected: string[] = whole, radius = 26) {
    useScene.setState({ hydrationToken: null })
    useViewer.setState({ walkthroughMode: true, walkthroughMovement: 'walk' })
    look(eyeZ)
    run()
    look(eyeZ)
    expect(planStoreyInteriors(camera.position, nodes, true).get(level.id)).toBe(radius)
    check(expected)
  }
  function dispose() {
    controller.restoreAll()
    if (wakeRef.current) clearTimeout(wakeRef.current)
    resetNodeBatchState()
    frameBudget.dispose()
    residency.dispose()
    sceneRegistry.clear()
    syncLinkedLevels(links)
    registry()
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    useViewer.setState(oldViewer, true)
    useScene.setState(oldScene, true)
    seat.dispose()
    back.dispose()
    collider.dispose()
    hiddenMat.dispose()
    seatMat.dispose()
    backMat.dispose()
    renderer.dispose()
  }
  return { cold, walk, near, pick, remount, dispose }
}

for (const mode of ['off', 'shadows', 'both']) {
  test(`cold packing must not reveal chairs across an empty span (${mode})`, () => {
    // Both owners are beyond 52 m, but an AABB spanning the two straddles the radius.
    const tower = fixture(mode, 23, -10)
    try {
      tower.cold()
    } finally {
      tower.dispose()
    }
  })

  test(`Walk reveals the seat and back of each chair on the same frame (${mode})`, () => {
    // The owners intersect the 26 m radius, while the separate back material would miss.
    const tower = fixture(mode, 1, -26)
    try {
      tower.cold()
      tower.walk(0)
      tower.walk(-1)
    } finally {
      tower.dispose()
    }
  })

  for (const detail of untagged) {
    test(`untagged ${detail} keeps linked pick ownership (${mode})`, () => {
      const tower = fixture(mode, 1, -10, detail)
      try {
        tower.near()
        tower.pick()
      } finally {
        tower.dispose()
      }
    })
    test(`untagged ${detail} restores linked pick ownership after remount (${mode})`, () => {
      const tower = fixture(mode, 1, -10, detail)
      try {
        tower.near()
        tower.remount()
        tower.pick()
      } finally {
        tower.dispose()
      }
    })
    test(`untagged ${detail} disappears at range after near hydration (${mode})`, () => {
      const tower = fixture(mode, 1, -10, detail)
      try {
        tower.near()
        // At 65 m the plan suppresses the entire interior of this storey.
        tower.walk(65, [], -1)
        tower.walk(0)
      } finally {
        tower.dispose()
      }
    })
  }
  for (const detail of ['plain', ...helpers] as const) {
    test(`Walk culls both levels at the visible chair boundary, ${detail} (${mode})`, () => {
      // The visible seat stops 15 cm outside the radius. Only the hidden box reaches inside.
      const tower = fixture(mode, 1, -26.55, detail)
      try {
        tower.near()
        tower.walk(0, [])
        tower.walk(-1)
      } finally {
        tower.dispose()
      }
    })
  }
}
