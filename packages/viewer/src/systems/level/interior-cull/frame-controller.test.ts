import { expect, test } from 'bun:test'
import {
  emitter,
  LevelNode,
  ProceduralItemNode,
  RoofNode,
  sceneRegistry,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { applyIsolation, clearIsolation } from '../../../lib/isolation'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../../lib/layers'
import { acquireLod0Lock } from '../../../lib/visual-lod'
import { useItemLightPool } from '../../../store/use-item-light-pool'
import useViewer from '../../../store/use-viewer'
import { ItemLightSystem } from '../../item-light/item-light-system'
import {
  culled,
  graph,
  hiddenOf,
  isolateCullTests,
  makeItem,
  makeRoom,
  mountItem,
  ROOM_LEVEL,
  rect,
  roofedRoom,
} from './__tests__/cull-scene.fixture'
import { walkFixture } from './__tests__/walk-scene.fixture'
import { isEligibleInteriorCullNode } from './eligibility'
import { createInteriorCullController } from './frame-controller'
import {
  getDistanceCullRevision,
  hasDistanceCulledNodes,
  withDistanceCullSuspended,
} from './suspension'

isolateCullTests()

const eye = (z: number) => new THREE.Vector3(0, 0, z)

test('a prop hides 54 m from the eye and shows again within 43 m, and architecture never hides', () => {
  // By the wall that faces the eye, the distance to the prop decides, not the one to the hull.
  const sofa = makeItem('item_sofa', ROOM_LEVEL, [2, 1, 1], { position: [0, 0, 8] })
  const kept = [
    makeItem('item_frame', ROOM_LEVEL, [12, 2, 1]),
    makeItem('item_fin', ROOM_LEVEL, [1, 3, 1], { metadata: { role: 'facade' } }),
    makeItem('item_arch', 'building_room', [40, 160, 10], { transversal: 'structure' }),
    makeItem('item_bench', 'site_room', [2, 2, 2]),
  ]
  const nodes = roofedRoom(10, sofa, ...kept)
  const { mesh } = mountItem(sofa)
  const keptMeshes = kept.map((item) => mountItem(item).mesh)
  const nearSide = 8 + Math.sqrt(1.5)
  const controller = createInteriorCullController()
  const revision = getDistanceCullRevision()
  const step = (distance: number) => controller.update(eye(nearSide + distance), nodes)
  const drawn = () => mesh.layers.isEnabled(SCENE_LAYER)
  try {
    expect(step(53.9)).toBe(false)
    expect(culled(sofa)).toEqual([false])
    expect(drawn()).toBe(true)

    expect(step(54.1)).toBe(true)
    expect(culled(sofa)).toEqual([true])
    expect(getDistanceCullRevision()).toBe(revision + 1)
    expect(hasDistanceCulledNodes()).toBe(true)
    expect(drawn()).toBe(false)
    expect(mesh.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(false)
    for (const keptMesh of keptMeshes) expect(keptMesh.layers.isEnabled(SCENE_LAYER)).toBe(true)

    expect(step(43.1)).toBe(false)
    expect(culled(sofa)).toEqual([true])

    expect(step(42.9)).toBe(true)
    expect(culled(sofa)).toEqual([false])
    expect(hasDistanceCulledNodes()).toBe(false)
    expect(drawn()).toBe(true)
  } finally {
    controller.restoreAll()
  }
})

test('nothing in a deep room hides within 48 m of its hull, or stays hidden within 40 m', () => {
  // The sofa itself is more than 80 m away throughout.
  const sofa = makeItem('item_deep', ROOM_LEVEL, [2, 1, 1], { position: [0, 0, -20] })
  const nodes = roofedRoom(24, sofa)
  mountItem(sofa)
  const controller = createInteriorCullController()
  try {
    for (const [hullDistance, hidden] of [
      [47.9, false],
      [48.1, true],
      [40.1, true],
      [39.9, false],
    ] as const) {
      controller.update(eye(24 + hullDistance), nodes)
      expect([hullDistance, ...culled(sofa)]).toEqual([hullDistance, hidden])
    }
  } finally {
    controller.restoreAll()
  }
})

test('captures, isolation, split storeys, a flat lens and a selection each show what distance hides', async () => {
  const lamp = makeItem('item_lamp', ROOM_LEVEL, [0.4, 0.6, 0.4])
  const nodes = roofedRoom(20, lamp)
  const { group } = mountItem(lamp)
  const far = eye(150)
  const flat = new THREE.OrthographicCamera(-20, 20, 20, -20, 0.1, 1000)
  flat.position.copy(far)
  const session = (active: boolean) =>
    emitter.emit('camera-controls:capture-session', { owner: 'interior-cull-test', active })
  const during = (changes: Partial<ReturnType<typeof useViewer.getState>>) => () => {
    const previous = useViewer.getState()
    useViewer.setState(changes)
    return () => useViewer.setState(previous, true)
  }
  const cases: [
    name: string,
    enter: () => (() => void) | Promise<() => void>,
    view?: THREE.Camera,
  ][] = [
    [
      'capture session',
      () => {
        session(true)
        return () => session(false)
      },
    ],
    ['finest detail lock', () => acquireLod0Lock()],
    ['isolated room', during({ isolatedZoneId: 'zone_1' })],
    [
      'isolated subtree',
      () => {
        applyIsolation([lamp.id])
        return clearIsolation
      },
    ],
    ['solo storey', during({ levelMode: 'solo' })],
    ['exploded storeys', during({ levelMode: 'exploded' })],
    [
      'selection',
      during({ selection: { ...useViewer.getState().selection, selectedIds: [lamp.id] } }),
    ],
    ['orthographic lens', () => () => {}, flat],
  ]
  const controller = createInteriorCullController()
  try {
    for (const [name, enter, view = far] of cases) {
      controller.update(far, nodes)
      expect([name, ...culled(lamp)]).toEqual([name, true])
      const leave = await enter()
      try {
        controller.update(view, nodes)
        expect([name, ...culled(lamp)]).toEqual([name, false])
        expect(group.layers.isEnabled(SCENE_LAYER)).toBe(true)
      } finally {
        leave()
      }
    }
  } finally {
    session(false)
    controller.restoreAll()
  }
})

test('the light of a hidden lamp fades to zero and stays mounted', async () => {
  const lamp = makeItem('item_lamp', ROOM_LEVEL, [0.4, 0.6, 0.4])
  const nodes = roofedRoom(20, lamp)
  useScene.setState({ nodes })
  mountItem(lamp)
  useItemLightPool.getState().register({
    key: 'cull_lamp',
    nodeId: lamp.id,
    color: '#ffffff',
    distance: 6,
    getWorldPosition: (out) => {
      out.set(0, 1, 0)
      return true
    },
    getIntensity: () => 3,
    isEligible: () => true,
  })
  const controller = createInteriorCullController()
  const renderer = await create(createElement(ItemLightSystem))
  try {
    const lights = renderer.scene
      .findAllByType('PointLight')
      .map((entry) => entry.instance as unknown as THREE.PointLight)
    controller.update(eye(5), nodes)
    await renderer.advanceFrames(5, 1 / 30)
    expect(lights.some((light) => light.intensity > 0)).toBe(true)
    controller.update(eye(150), nodes)
    await renderer.advanceFrames(30, 1 / 30)
    expect(lights.every((light) => light.intensity === 0 && light.visible)).toBe(true)
  } finally {
    controller.restoreAll()
    await renderer.unmount()
  }
})

test('a model that arrives over 8 m shows at once, and measuring never builds a compiled stand-in', () => {
  const late = makeItem('item_late', ROOM_LEVEL)
  const compiled = makeItem('item_compiled', ROOM_LEVEL)
  const nodes = roofedRoom(2, late, compiled)
  const root = new THREE.Group()
  sceneRegistry.nodes.set(late.id, root)
  sceneRegistry.byType.item!.add(late.id)
  let materialized = 0
  const standIn = new CompilerStandIn(
    {
      registry: sceneRegistry,
      identity: { nodes: new Map(), slots: new Map() },
      expandNodeBounds: () => {},
      proxy: () => new THREE.Object3D(),
      setVisibility: () => {},
    } as never,
    compiled.id,
    'item',
  )
  standIn.materialize = () => {
    materialized++
  }
  const controller = createInteriorCullController()
  try {
    controller.update(eye(120), nodes)
    expect(culled(late)).toEqual([true])
    expect(materialized).toBe(0)
    root.add(new THREE.Mesh(new THREE.BoxGeometry(12, 1, 1), new THREE.MeshStandardMaterial()))
    controller.update(eye(120), nodes)
    expect(culled(late)).toEqual([false])
  } finally {
    controller.restoreAll()
  }
})

test('a prop attached to a pitched procedural host is placed by its live transform, never by guess', () => {
  const host = ProceduralItemNode.parse({
    id: 'procedural-item_table',
    parentId: ROOM_LEVEL,
    rotation: [-Math.PI / 2, 0, 0],
    attachments: { item_attached: 'top:0:board:top' },
    recipe: {
      version: 1,
      name: 'Table',
      description: 'Support table',
      parameters: [
        { id: 'width', label: 'Width', default: 1, min: 0.5, max: 2, step: 0.1, unit: 'm' },
      ],
      slots: [{ id: 'wood', label: 'Wood', color: '#805030' }],
      parts: [
        {
          id: 'top',
          label: 'Top',
          count: 1,
          shapes: [
            {
              id: 'board',
              primitive: 'box',
              slot: 'wood',
              size: [1, 0.04, 1],
              position: [0, 0.72, 0],
              support: true,
            },
          ],
        },
      ],
      constraints: [],
    },
  })
  const attached = makeItem('item_attached', host.id, [0.5, 0.5, 0.5])
  const nodes = roofedRoom(2, host, attached)
  const controller = createInteriorCullController()
  const hidden = () => {
    controller.update(eye(120), nodes)
    return culled(attached)[0]
  }
  const level = new THREE.Group()
  const table = new THREE.Group()
  table.rotation.x = -Math.PI / 2
  const surface = new THREE.Group()
  level.add(table.add(surface))
  sceneRegistry.nodes.set(ROOM_LEVEL, level)
  sceneRegistry.nodes.set(host.id, table)
  mountItem(attached, surface)
  try {
    expect(isEligibleInteriorCullNode(attached, nodes)).toBe(false)
    // Pitched back, the height of the surface runs along the floor: 5 m is past the wall, 1 m is not.
    surface.position.y = 5
    expect(hidden()).toBe(false)
    surface.position.y = 1
    expect(hidden()).toBe(true)
  } finally {
    controller.restoreAll()
  }
})

test('a whole crowd shows at once when its proof is lost, a selected prop with it', () => {
  const props = Array.from({ length: 75 }, (_, i) => makeItem(`item_${i}`, ROOM_LEVEL))
  const nodes = roofedRoom(10, ...props)
  for (const item of props) mountItem(item)
  const controller = createInteriorCullController()
  const count = () => culled(...props).filter(Boolean).length
  try {
    controller.update(eye(150), nodes)
    expect(count()).toBe(75)
    expect(controller.movementMargin).toBeGreaterThan(0)
    const viewer = useViewer.getState()
    controller.update(eye(0), nodes, {
      ...viewer,
      selection: { ...viewer.selection, selectedIds: [props.at(-1)!.id] },
    })
    expect(count()).toBe(0)
    expect(controller.revealsPending).toBe(false)
  } finally {
    controller.restoreAll()
  }
})

test('from an empty room, an opaque wall hides the prop next door until a pane opens it', () => {
  const level = LevelNode.parse({ id: 'level_rooms', height: 3, level: 0 })
  const wall = (key: string, start: number[], end: number[]) =>
    WallNode.parse({ id: `wall_${key}`, parentId: level.id, start, end, height: 3 })
  const common = wall('partition', [0, -4], [0, 4])
  const makeHalf = (side: number, key: string) => {
    const x = side * 4
    const walls = [
      wall(`${key}1`, [0, -4], [x, -4]),
      wall(`${key}2`, [x, -4], [x, 4]),
      wall(`${key}3`, [x, 4], [0, 4]),
    ]
    const room = ZoneNode.parse({
      id: `zone_${key}`,
      name: key,
      parentId: level.id,
      autoFromWalls: true,
      boundaryWallIds: [common.id, ...walls.map((w) => w.id)],
      polygon: rect(0, -4, x, 4),
    })
    return [room, ...walls]
  }
  const chair = makeItem('item_room_chair', level.id, [1, 1, 1], { position: [2, 1, 0] })
  const nodes = graph(
    level,
    ...makeHalf(-1, 'left'),
    ...makeHalf(1, 'right'),
    common,
    chair,
    RoofNode.parse({ id: 'roof_rooms', parentId: level.id }),
  )
  const { mesh } = mountItem(chair)
  mesh.castShadow = true
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(-2, 1, 0)
  camera.lookAt(2, 1, 0)
  const controller = createInteriorCullController()
  daylightUniforms.cameraOutside.value = 0
  try {
    controller.update(camera, nodes)
    expect(culled(chair)).toEqual([false])
    controller.update(camera, nodes)
    expect(culled(chair)).toEqual([true])
    expect(mesh.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    const pane = WindowNode.parse({ id: 'window_shared', parentId: common.id })
    controller.update(camera, graph(...Object.values(nodes), pane))
    expect(culled(chair)).toEqual([false])
    expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
  } finally {
    controller.restoreAll()
  }
})

test('far Orbit hides tiny enclosed decor behind glazing, and the lens, Walk, a capture or a hover shows it', () => {
  const level = LevelNode.parse({ id: ROOM_LEVEL, level: 0, height: 4 })
  const room = (key: string, name: string, x: number) =>
    makeRoom(`zone_${key}`, level.id, rect(x - 6, -6, x + 6, 6), { name })
  const small = (key: string, x: number, category = 'decor', extra: object = {}) => {
    const item = makeItem(`item_${key}`, level.id, [0.65, 0.8, 0.6], {
      position: [x, 0.5, 0],
      ...extra,
    })
    item.asset.category = category
    return item
  }
  const chair = small('chair', 0, 'armchairs')
  const keep = [
    small('exterior', 1, 'chairs', { metadata: { role: 'exterior' } }),
    small('dining', 15),
    small('deck', -15),
    small('pier', 1, 'structure'),
    small('glass', 2, 'envelope'),
    small('balcony', 5.9),
    small('outside', 24),
    small('tree', -1, 'outdoor'),
    makeItem('item_large', level.id, [5, 1, 1]),
    makeItem('item_trim', level.id, [0.1, 1, 0.1], { metadata: { role: 'facade' } }),
  ]
  const nodes = graph(
    level,
    RoofNode.parse({ id: 'roof_far', parentId: level.id }),
    room('suite', 'Suite', 0),
    room('dining', 'Panoramic Dining & Sky Bar', 15),
    room('deck', 'Open terrace', -15),
    WallNode.parse({
      id: 'wall_facade',
      parentId: level.id,
      wallType: 'curtain',
      start: [-21, 6],
      end: [21, 6],
      height: 4,
    }),
    chair,
    ...keep,
  )
  useScene.setState({ nodes })
  const { mesh }: { mesh: THREE.Mesh } = mountItem(chair)
  mesh.castShadow = true
  // A basic material takes no distance fade, which would hide it sooner.
  mesh.material = new THREE.MeshBasicMaterial()
  for (const item of keep) mountItem(item)
  const camera = new THREE.PerspectiveCamera(46, 1.8, 0.1, 750)
  const controller = createInteriorCullController()
  const drawn = (z = 215, zoom = 1) => {
    camera.position.set(0, 2, z)
    camera.zoom = zoom
    camera.updateProjectionMatrix()
    controller.update(camera, nodes)
    return mesh.layers.isEnabled(SCENE_LAYER)
  }
  try {
    expect(drawn()).toBe(false)
    expect(mesh.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    expect(hiddenOf(keep)).toEqual([])
    const revision = getDistanceCullRevision()
    for (let i = 0; i < 20; i++) expect(controller.update(camera, nodes)).toBe(false)
    expect(getDistanceCullRevision()).toBe(revision)
    expect(drawn(140)).toBe(false)
    expect(drawn(120)).toBe(true)
    expect(drawn()).toBe(false)
    expect(drawn(215, 6)).toBe(true)
    for (const walkthroughMovement of ['walk', 'drone'] as const) {
      useViewer.setState({ walkthroughMode: false })
      expect(drawn()).toBe(false)
      useViewer.setState({ walkthroughMode: true, walkthroughMovement })
      expect(drawn()).toBe(true)
    }
    useViewer.setState({ walkthroughMode: false })
    expect(drawn()).toBe(false)
    controller.update(camera, nodes, useViewer.getState(), { captureActive: true })
    expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(drawn()).toBe(false)
    useViewer.setState({ hoveredId: chair.id })
    expect(drawn()).toBe(true)
  } finally {
    controller.restoreAll()
  }
})

test('tiny enclosed props hide under 4.5 px and show over 7.5 px, in Walk as in Orbit', () => {
  const f = walkFixture()
  const { controller, camera, nodes, chair } = f
  const mesh = sceneRegistry.nodes.get(chair.id)!
  const visible = () => mesh.layers.isEnabled(SCENE_LAYER)
  const drawn = (viewportHeight: number, captureActive = false) => {
    controller.update(camera, nodes, useViewer.getState(), { viewportHeight, captureActive })
    return visible()
  }
  try {
    camera.position.set(0, 14.5, 40)
    camera.lookAt(0, 14.5, 0)
    // At 40 m the 0.433 m radius projects to about 0.019 of the viewport height.
    for (const walk of [true, false]) {
      useViewer.setState({ walkthroughMode: walk })
      daylightUniforms.cameraOutside.value = walk ? 0 : 1
      withDistanceCullSuspended(() => expect(drawn(230)).toBe(true))
      expect(drawn(300)).toBe(true)
      expect(drawn(230)).toBe(false)
      expect(mesh.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
      expect(drawn(390)).toBe(false)
      withDistanceCullSuspended(() => {
        expect(visible()).toBe(true)
        expect(culled(chair)).toEqual([false])
        expect(drawn(230)).toBe(true)
      })
      expect(visible()).toBe(false)
      expect(drawn(400)).toBe(true)
      expect(drawn(230)).toBe(false)
      expect(drawn(230, true)).toBe(true)
      expect(drawn(230)).toBe(false)
      useViewer.setState({ hoveredId: chair.id })
      expect(drawn(230)).toBe(true)
      useViewer.setState({ hoveredId: null })
      expect(drawn(230)).toBe(false)
      camera.position.z = 18
      expect(drawn(50)).toBe(true)
      camera.position.z = 40
    }
  } finally {
    f.dispose()
  }
})
