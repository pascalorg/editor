import { expect, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  ItemNode,
  RockNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { SCENE_LAYER } from '../../../lib/layers'
import { hideFromScene, showInScene } from '../../../lib/scene-visibility'
import { readShadowCacheStats } from '../../../lib/shadow-cache'
import useViewer from '../../../store/use-viewer'
import {
  culled,
  hiddenOf,
  isolateCullTests,
  type Ring,
  rect,
  withNodes,
} from './__tests__/cull-scene.fixture'
import { coveredSuite, packedPage } from './__tests__/walk-scene.fixture'
import { behindFloor } from './floor-occlusion'
import {
  isDistanceCulledNode,
  subscribeDistanceCullChanges,
  withDistanceCullSuspended,
} from './suspension'

isolateCullTests()

test('Walk tests the entire eye-to-prop footprint beyond 8 m and releases any lost slab proof', () => {
  const f = coveredSuite()
  const { controller, camera, nodes, chair, floor, slab, keep } = f
  const tick = () => controller.update(camera, nodes)
  const hidden = () => isDistanceCulledNode(chair.id)
  try {
    tick()
    expect(hidden()).toBe(false)
    tick()
    expect(hidden()).toBe(true)
    expect(hiddenOf(keep)).toEqual([])
    camera.position.y = 6
    tick()
    expect(hidden()).toBe(false)
    camera.position.y = 5
    for (const change of [
      (active: boolean) => {
        floor.visible = !active
      },
      (active: boolean) => {
        floor.material.transparent = active
      },
      (active: boolean) => {
        floor.position.x = active ? 9 : 0
      },
      (active: boolean) => {
        useViewer.setState({ walkthroughMovement: active ? 'drone' : 'walk' })
      },
    ]) {
      tick()
      tick()
      expect(hidden()).toBe(true)
      change(true)
      tick()
      expect(hidden()).toBe(false)
      change(false)
    }
    tick()
    tick()
    expect(hidden()).toBe(true)
    // The projected corners are still covered. The opening is inside their hull.
    controller.update(camera, {
      ...nodes,
      [slab.id]: {
        ...slab,
        holes: [rect(-0.05, 0.11, 0.05, 0.16)],
      },
    })
    expect(hidden()).toBe(false)
  } finally {
    f.dispose()
  }
})

test('a rock of the site that rises through the slab breaks its proof, unless it is hidden', () => {
  const f = coveredSuite()
  const site = SiteNode.parse({ id: 'site_rock' })
  const building = BuildingNode.parse({ id: 'building_rock', parentId: site.id })
  const rock = RockNode.parse({
    id: 'rock_tall',
    parentId: site.id,
    polygon: rect(-1, -1, 1, 1),
    height: 20,
  })
  const storeys = ['level_lower', f.upper.id].map((id) => ({
    ...f.nodes[id as AnyNodeId],
    parentId: building.id,
  })) as AnyNode[]
  const nodes = withNodes(f.nodes, site, building, ...storeys)
  try {
    for (const [input, hidden] of [
      [nodes, true],
      [withNodes(nodes, rock), false],
      [withNodes(nodes, { ...rock, visible: false }), true],
    ] as const) {
      f.controller.update(f.camera, input)
      f.controller.update(f.camera, input)
      expect(culled(f.chair)).toEqual([hidden])
    }
  } finally {
    f.dispose()
  }
})

test('Walk from above needs a visible solid ceiling cap, and restores through an uncovered void', () => {
  const f = coveredSuite()
  const { upper, camera, chair, controller } = f
  const ceiling = CeilingNode.parse({
    id: 'ceiling_suite',
    parentId: upper.id,
    height: 3.5,
    polygon: f.slab.polygon,
  })
  const nodes = withNodes(f.nodes, ceiling)
  const cap = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial(),
  )
  cap.name = 'ceiling-cap'
  const root = new THREE.Group()
  root.position.y = 3.5
  root.add(cap)
  sceneRegistry.nodes.set(ceiling.id, root)
  sceneRegistry.nodes.get(upper.id)!.add(root)
  const tick = () => controller.update(camera, nodes)
  try {
    useViewer.setState({ showCeilingTops: true })
    camera.position.set(0, 23, 1)
    camera.lookAt(0, 14.5, 0)
    tick()
    tick()
    expect(culled(chair)).toEqual([true])
    cap.visible = false
    expect(controller.hasStructureDrift(nodes)).toBe(true)
    tick()
    expect(culled(chair)).toEqual([false])
    cap.visible = true
    useViewer.setState({ showCeilingTops: false })
    tick()
    tick()
    expect(culled(chair)).toEqual([false])
  } finally {
    cap.geometry.dispose()
    cap.material.dispose()
    f.dispose()
  }
})

test('a batched slab needs a live matching draw for its projection to count', () => {
  const f = coveredSuite()
  const { floor, controller, nodes, camera, chair, slab } = f
  const replacement = packedPage(new THREE.Mesh(floor.geometry, floor.material), [slab.id])
  floor.parent!.add(replacement)
  hideFromScene(floor, 'batched')
  const tick = () => controller.update(camera, nodes)
  try {
    tick()
    tick()
    expect(culled(chair)).toEqual([true])
    replacement.visible = false
    expect(controller.hasStructureDrift(nodes)).toBe(true)
    tick()
    expect(culled(chair)).toEqual([false])
    replacement.visible = true
    replacement.userData.templateNodeIds = [chair.id]
    tick()
    tick()
    expect(culled(chair)).toEqual([false])
  } finally {
    showInScene(floor, 'batched')
    replacement.removeFromParent()
    f.dispose()
  }
})

test('off-storey bathtub slices require full room and plate coverage and release immediately', () => {
  const f = coveredSuite()
  const { controller, camera, chair, nodes, upper, floor } = f
  const obj = sceneRegistry.nodes.get(chair.id)!
  chair.asset.category = 'bathtubs'
  hideFromScene(obj, 'batched')
  const events: boolean[] = []
  const stop = subscribeDistanceCullChanges((changes) => {
    if (changes.has(chair.id)) events.push(isDistanceCulledNode(chair.id))
  })
  const tick = (input = nodes) => controller.update(camera, input)
  const hidden = () => isDistanceCulledNode(chair.id)
  try {
    const requests = readShadowCacheStats().requests
    tick()
    tick()
    expect(hidden()).toBe(true)
    tick()
    expect(events).toEqual([true])
    withDistanceCullSuspended(() => expect(hidden()).toBe(false))
    expect(events).toEqual([true, false, true])
    expect(readShadowCacheStats().requests).toBe(requests)
    for (const change of [
      (on: boolean) => useViewer.setState({ hoveredId: on ? chair.id : null }),
      (on: boolean) =>
        useViewer.setState({
          selection: { ...useViewer.getState().selection, selectedIds: on ? [chair.id] : [] },
        }),
      (on: boolean) => {
        floor.material.transparent = on
      },
      (on: boolean) => {
        floor.material.wireframe = on
      },
      (on: boolean) => {
        camera.position.y = on ? 6 : 5
      },
      (on: boolean) => {
        if (on) useLiveNodeOverrides.getState().set(upper.id, { height: 5 })
        else useLiveNodeOverrides.getState().clear(upper.id)
      },
    ]) {
      tick()
      tick()
      expect(hidden()).toBe(true)
      change(true)
      tick()
      expect(hidden()).toBe(false)
      change(false)
    }
    for (const patch of [
      { [chair.id]: { ...chair, metadata: { role: 'facade' } } },
      {
        [chair.id]: ItemNode.parse({
          ...chair,
          asset: { ...chair.asset, dimensions: [5.01, 1, 1] },
        }),
      },
      { zone_suite: ZoneNode.parse({ ...nodes.zone_suite, hasCeiling: false }) },
      { zone_suite: ZoneNode.parse({ ...nodes.zone_suite, name: 'Lobby' }) },
    ]) {
      const altered = { ...nodes, ...patch }
      tick(altered)
      tick(altered)
      expect(hidden()).toBe(false)
    }
    obj.position.x = 3.9
    tick()
    tick()
    expect(hidden()).toBe(false)
  } finally {
    stop()
    showInScene(obj, 'batched')
    useLiveNodeOverrides.getState().clear(upper.id)
    f.dispose()
  }
})

test('Walk never hides a hanging placement behind a slab it penetrates', () => {
  const f = coveredSuite()
  const { camera, controller, chair, nodes, upper } = f
  const loose = sceneRegistry.nodes.get(chair.id)!
  const batch = packedPage(
    new THREE.InstancedMesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicMaterial(), 2),
    [chair.id],
  )
  sceneRegistry.nodes.get(upper.id)!.add(batch)
  batch.setMatrixAt(0, new THREE.Matrix4().makeTranslation(1, 1, 0))
  try {
    for (const y of [0.26, 0.23]) {
      loose.position.y = y
      batch.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0, y, 0))
      batch.instanceMatrix.needsUpdate = true
      batch.computeBoundingBox()
      controller.update(camera, nodes)
      controller.update(camera, nodes)
      expect(batch.layers.isEnabled(SCENE_LAYER)).toBe(y < 0.25)
      expect(isDistanceCulledNode(chair.id)).toBe(y >= 0.25)
    }
  } finally {
    batch.dispose()
    batch.geometry.dispose()
    batch.material.dispose()
    f.dispose()
  }
})

test('Walk projects each placement onto its own slab in a rotated storey', () => {
  const f = coveredSuite()
  const { floor, slab, upper, chair, camera, controller } = f
  const level = sceneRegistry.nodes.get(upper.id)!
  level.position.x = 30
  level.rotation.y = Math.PI / 2
  const west = SlabNode.parse({
    ...slab,
    polygon: rect(-4, -4, -0.5, 4),
  })
  const east = SlabNode.parse({
    ...slab,
    id: 'slab_raised',
    elevation: 0.55,
    polygon: rect(0.5, -4, 4, 4),
  })
  const nodes = withNodes(f.nodes, west, east, { ...upper, name: 'Skyview' })
  useScene.setState({ nodes })
  floor.geometry.dispose()
  floor.geometry = new THREE.BoxGeometry(3.5, 0.25, 8).translate(-2.25, 0, 0)
  const raised = new THREE.Mesh(
    new THREE.BoxGeometry(3.5, 0.25, 8).translate(2.25, 0, 0),
    floor.material,
  )
  raised.position.y = east.elevation - east.thickness / 2
  raised.userData.nodeId = east.id
  sceneRegistry.nodes.set(east.id, raised)
  const batch = packedPage(
    Object.assign(
      new THREE.InstancedMesh(
        new THREE.BoxGeometry(0.5, 0.5, 0.5),
        new THREE.MeshBasicMaterial(),
        2,
      ),
      { instanceCount: 2 },
    ),
    [chair.id],
    { visibleSlices: 2 },
  )
  batch.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-2, 0.6, 0))
  level.add(raised, batch)
  camera.position.set(30, 1.6, 0)
  camera.lookAt(30, 15, 0)
  const visible = (y = 0.9) => {
    batch.setMatrixAt(1, new THREE.Matrix4().makeTranslation(2, y, 0))
    batch.instanceMatrix.needsUpdate = true
    batch.computeBoundingBox()
    level.updateWorldMatrix(true, true)
    controller.update(camera, nodes)
    return batch.layers.isEnabled(SCENE_LAYER)
  }
  try {
    expect(visible()).toBe(false)
    raised.visible = false
    expect(visible()).toBe(true)
    raised.visible = true
    expect(visible(0.73)).toBe(true) // 0.48 m penetrates the 0.55 m slab.
    expect(visible()).toBe(false)
    useViewer.setState({ walkthroughMovement: 'drone' })
    expect(visible()).toBe(true)
  } finally {
    raised.geometry.dispose()
    batch.geometry.dispose()
    batch.material.dispose()
    batch.dispose()
    f.dispose()
  }
})

test('curved and concave plate proofs match independent corner projection throughout moving eye cubes', () => {
  let seed = 0x4b1d
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const camera = new THREE.PerspectiveCamera()
  const world = new THREE.Matrix4()
  const box = new THREE.Box3()
  const eye = new THREE.Vector3()
  const point = new THREE.Vector3()
  const projected = new THREE.Box3()
  let hits = 0,
    misses = 0
  for (const scale of [1, 100000]) {
    const polygon: Ring = [
      [-10, -10],
      [8, -10],
      [10, -5],
      [10, 10],
      [3, 10],
      [2, 1],
      [-1, 1],
      [-2, 10],
      [-10, 10],
    ]
    const holes: Ring[] = [
      rect(-7, -3, -4, 3),
      [
        [1, -8],
        [6, -7],
        [4, -4],
      ],
      [
        [-2.51, -4.01],
        [-2.49, -4.01],
        [-2.5, -3.99],
      ],
    ]
    for (const ring of [polygon, ...holes])
      for (const p of ring) {
        p[0] *= scale
        p[1] *= scale
      }
    const slab = SlabNode.parse({ id: 'slab_cut', polygon, holes, elevation: 0, thickness: 0.25 })
    const cap = CeilingNode.parse({
      id: 'ceiling_cut',
      polygon: [...polygon].reverse(),
      holes,
      height: 4,
    })
    for (const plate of [slab, cap]) {
      const above = plate === cap
      const height = above ? 4 : -0.25
      const planes = new Map([[plate, height]])
      for (let i = 0; i < 500; i++) {
        world
          .makeRotationY(random() * Math.PI)
          .scale(new THREE.Vector3(-1, 1, 1))
          .setPosition(-13, i % 30, 5)
        box.min.set((random() * 21 - 11) * scale, random(), (random() * 21 - 11) * scale)
        box.max
          .copy(box.min)
          .add(new THREE.Vector3(random() * 6 * scale, random() * 2, random() * 6 * scale))
        const ex = Math.floor((random() * 32 - 16) * scale)
        const ez = Math.floor((random() * 32 - 16) * scale)
        const ey = above ? 5 + (i % 30) : -2 - (i % 30)
        for (let sample = 0; sample < 10; sample++) {
          const offset = (axis: number) =>
            sample < 8 ? (sample & axis ? 0.499999 : 0.000001) : random() * 0.5
          eye.set(ex + offset(1), ey + offset(2), ez + offset(4))
          camera.position.copy(eye).applyMatrix4(world)
          camera.updateMatrixWorld()
          projected.makeEmpty()
          for (let j = 0; j < 8; j++) {
            point.set(
              j & 1 ? box.min.x : box.max.x,
              j & 2 ? box.min.y : box.max.y,
              j & 4 ? box.min.z : box.max.z,
            )
            const t = (height - eye.y) / (point.y - eye.y)
            projected.expandByPoint(point.sub(eye).multiplyScalar(t).add(eye))
          }
          const { min, max } = projected.expandByScalar(0.05)
          const footprint: Ring = [
            [min.x, min.z],
            [min.x, max.z],
            [max.x, max.z],
            [max.x, min.z],
          ]
          const exact =
            core.polygonContainsPolygon(plate.polygon, footprint) &&
            !core.polygonsIntersect(plate.polygon, footprint) &&
            !holes.some((h) => core.polygonsOverlap(h, footprint))
          if (exact) hits++
          else misses++
          expect(behindFloor(camera, world, box, [plate], planes, above)).toBe(exact)
        }
      }
    }
  }
  expect(hits).toBeGreaterThan(1000)
  expect(misses).toBeGreaterThan(1000)
})

test('plate SAT handles closed grid edges, a tiny internal hole and a concave notch without stale eye reuse', () => {
  const polygon: Ring = [
    [-8, -8],
    [8, -8],
    [8, 8],
    [0.1, 8],
    [0.1, 3],
    [-0.1, 3],
    [-0.1, 8],
    [-8, 8],
  ]
  const slab = SlabNode.parse({
    id: 'slab_grid',
    elevation: 0,
    thickness: 0.25,
    polygon,
    holes: [
      rect(-4, -2, -2, 2),
      [
        [2.24, 2.24],
        [2.25, 2.26],
        [2.26, 2.24],
      ],
    ],
  })
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(0, -10.25, 0)
  camera.updateMatrixWorld()
  const world = new THREE.Matrix4()
  // The target plane is at t=1/2. Remove the 5 cm padding from the input.
  const box = new THREE.Box3()
  const planes = new Map<typeof slab, number | undefined>([[slab, -0.25]])
  const covered = () => behindFloor(camera, world, box, [slab], planes, false)
  const project = (x: number, z: number, r: number, b: number) => {
    box.min.set(2 * (x + 0.05), 9.75, 2 * (z + 0.05))
    box.max.set(2 * (r - 0.05), 9.75, 2 * (b - 0.05))
    return covered()
  }
  expect(project(-1, -1, 1, 1)).toBe(true)
  const exact = spyOn(core, 'polygonContainsPolygon')
  const raster = spyOn(core, 'pointInPolygon2D')
  const invert = spyOn(THREE.Matrix4.prototype, 'invert')
  try {
    for (let i = 0; i < 30; i++) {
      expect(project(4, -5, 5 + i / 100, -4)).toBe(true)
      expect(project(-5, -4, 1 + i / 100, 4)).toBe(false)
    }
    expect(exact).toHaveBeenCalledTimes(0)
    expect(invert).toHaveBeenCalledTimes(0)
    const linked = new THREE.Matrix4().makeTranslation(0, 20, 0)
    expect(behindFloor(camera, linked, box, [slab], planes, false)).toBe(false)
    expect(raster).toHaveBeenCalledTimes(0)
    expect(invert).toHaveBeenCalledTimes(1)
    expect(project(-1, 2.5, 1, 5)).toBe(false)
    expect(project(2, 2, 2.5, 2.5)).toBe(false)
    expect(project(2, 2, 2.2, 2.2)).toBe(true)
    expect(project(-2, -1, -1, 1)).toBe(false)
    expect(project(-1.999, -1, -1, 1)).toBe(true)
    expect(project(-5, -1, -4.1, 1)).toBe(true)
    camera.position.x = 0.49
    camera.updateMatrixWorld()
    expect(covered()).toBe(false)
    camera.position.x = 0
    camera.updateMatrixWorld()
    expect(covered()).toBe(true)
    planes.set(slab, undefined)
    expect(covered()).toBe(false)
    planes.set(slab, -0.25)
    world.makeScale(0, 1, 1)
    expect(covered()).toBe(false)
    expect(exact.mock.calls.length).toBeGreaterThan(0)
  } finally {
    exact.mockRestore()
    raster.mockRestore()
    invert.mockRestore()
  }
})
