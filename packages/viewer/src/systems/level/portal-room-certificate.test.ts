import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  calculateLevelMiters,
  DoorNode,
  getWallPlaneTop,
  LevelNode,
  SlabNode,
  sceneRegistry,
  useDrawnOverrides,
  useInteractive,
  useScene,
  WallNode,
  WindowNode,
  wallSupportForNodes,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { buildPortalGraph, type StructuralRecord } from '../../engine/portal-graph'
import { planVisibility } from '../../engine/visibility-plan'
import { hideFromScene } from '../../lib/scene-visibility'
import useViewer from '../../store/use-viewer'
import { generateExtrudedWall } from '../wall/wall-geometry'
import { visibleMaterialsOf } from '../wall/wall-presentation'
import { compiledParts } from './__tests__/compiled-parts.fixture'
import { getLevelCullMetadata } from './interior-cull/level-metadata'
import { EDGE_GUARD } from './interior-cull/plate-coverage'
import type { RoomProof } from './interior-structure-build'
import { createPortalPolicy } from './portal-glass-policy'
import { addStoreyCells, roomsBehindNearPlane } from './portal-room-certificate'
import { meshVolume, type Ring } from './portal-room-solids'

const HEIGHT = 3
let previousViewer = useViewer.getState()
const reset = () => {
  sceneRegistry.clear()
  useInteractive.setState({ doors: {}, doorAnimations: {}, windows: {}, windowAnimations: {} })
  useDrawnOverrides.setState({ overrides: new Map() })
}
beforeEach(() => {
  previousViewer = useViewer.getState()
  reset()
})
afterEach(() => {
  reset()
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
  useViewer.setState(previousViewer, true)
})

const rect = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const SQUARE = rect(-4, -4, 4, 4)
/** The notch is the quarter of the square where x and z are both positive. */
const L_SHAPE: Ring = [
  [-4, -4],
  [4, -4],
  [4, 0],
  [0, 0],
  [0, 4],
  [-4, 4],
]
const HEXAGON = Array.from({ length: 6 }, (_, i): Ring[number] => [
  4 * Math.cos((i * Math.PI) / 3),
  4 * Math.sin((i * Math.PI) / 3),
])

/** Paint and tiles are drawn by a colour graph on a material of the viewer's cache. */
const opaque = () => {
  const material = Object.assign(new THREE.MeshStandardMaterial(), { colorNode: {} })
  material.userData.__pascalCachedMaterial = true
  return material
}
function plateMesh({ polygon, thickness, elevation }: SlabNode) {
  const shape = new THREE.Shape(polygon.map(([x, z]) => new THREE.Vector2(x, -z)))
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false })
  geometry.rotateX(-Math.PI / 2).translate(0, elevation - thickness, 0)
  geometry.clearGroups()
  return new THREE.Group().add(new THREE.Mesh(geometry, opaque()))
}

type Options = {
  floors?: Ring[]
  above?: Partial<SlabNode>[]
  walls?: Record<number, Partial<WallNode>>
  opening?: DoorNode | WindowNode
  yaw?: number
}

/**
 * One room as the app draws it: walls from the real builder with their skirting on, drawn by the
 * compiler, the slab in a group, and a ceiling whose cap is hidden. Wall `i` runs along edge `i`, and
 * the opening is in wall 0, on the side of -z.
 */
function mountRoom(polygon: Ring, options: Options = {}) {
  const { floors = [polygon], above = [], walls: edits = {}, yaw = 0 } = options
  const parentId = 'level_a'
  const opening =
    options.opening ??
    DoorNode.parse({ id: 'door_a', parentId: 'wall_0', position: [2, 1, 0], width: 1, height: 2 })
  const zone = ZoneNode.parse({
    id: 'zone_room',
    name: 'Room',
    parentId,
    polygon,
    enclosureStatus: 'enclosed',
  })
  const walls = polygon.map((start, i) =>
    WallNode.parse({
      id: `wall_${i}`,
      parentId,
      start,
      end: polygon[(i + 1) % polygon.length],
      thickness: 0.2,
      skirting: { enabled: true },
      children: i ? [] : [opening.id],
      ...edits[i],
    }),
  )
  const slab = (level: string, i: number, over: Partial<SlabNode>) =>
    SlabNode.parse({
      id: `slab_${level}${i}`,
      parentId: level,
      thickness: 0.2,
      elevation: 0,
      ...over,
    })
  const slabs = floors.map((outline, i) => slab(parentId, i, { polygon: outline }))
  const roofs = above.map((over, i) => slab('level_b', i, over))
  const ceiling = CeilingNode.parse({ id: 'ceiling_a', parentId, polygon, height: 2.8 })
  const own = [zone, ceiling, ...walls, ...slabs]
  const levels = [
    LevelNode.parse({
      id: parentId,
      level: 0,
      parentId: 'building_a',
      height: HEIGHT,
      children: own.map(({ id }) => id),
    }),
    LevelNode.parse({
      id: 'level_b',
      level: 1,
      parentId: 'building_a',
      height: HEIGHT,
      children: roofs.map(({ id }) => id),
    }),
  ]
  const building = BuildingNode.parse({ id: 'building_a', children: [parentId, 'level_b'] })
  const nodes = Object.fromEntries(
    [building, ...levels, ...own, ...roofs, opening].map((node) => [node.id, node as AnyNode]),
  )
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode> })
  useScene.setState({ dirtyNodes: new Set() })
  useViewer.setState({ wallMode: 'up', levelMode: 'stacked' })

  const world = new THREE.Group()
  world.rotation.y = yaw
  const [root, upper] = levels.map((level) => {
    const group = new THREE.Group()
    group.position.y = level.level * HEIGHT
    world.add(group)
    sceneRegistry.nodes.set(level.id, group)
    return group
  }) as [THREE.Group, THREE.Group]
  const mount = (id: string, object: THREE.Object3D, parent: THREE.Object3D = root) => {
    parent.add(object)
    sceneRegistry.nodes.set(id, object)
    return object
  }
  for (const plate of slabs) mount(plate.id, plateMesh(plate))
  for (const plate of roofs) mount(plate.id, plateMesh(plate), upper)
  const cap = new THREE.Mesh(new THREE.BoxGeometry(20, 0, 20), opaque())
  cap.name = 'ceiling-cap'
  cap.visible = false
  const top = mount('ceiling_a', new THREE.Group().add(cap))
  top.position.y = 2.8

  const miters = calculateLevelMiters(walls)
  const build = (wall: WallNode, children: AnyNode[]) => {
    const support = wallSupportForNodes(wall, nodes)
    return generateExtrudedWall(
      wall,
      children,
      miters,
      support.elevation,
      support.baseElevation,
      support.baseSegments,
      getWallPlaneTop(wall, parentId, nodes),
      undefined,
      support.faceDatum,
    )
  }
  world.updateMatrixWorld(true)
  const drawn = compiledParts(parentId)
  const bodies = walls.map((wall, i) => {
    const geometry = build(wall, i ? [] : [opening])
    const material = opaque()
    const pose = new THREE.Object3D()
    pose.position.set(wall.start[0], wallSupportForNodes(wall, nodes).elevation, wall.start[1])
    pose.rotation.y = -Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
    const draw = (edit: { geometry?: THREE.BufferGeometry; material?: THREE.Material } = {}) =>
      drawn.wall(wall.id, edit.geometry ?? geometry, edit.material ?? material, pose)
    return { geometry, material, pose, draw, frame: draw() }
  })
  const leaf = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 0.04), opaque())
  leaf.userData.slotId = 'panel'
  mount(opening.id, new THREE.Group().add(leaf))
  world.updateMatrixWorld(true)

  const certify = (record: Readonly<Record<string, AnyNode>> = nodes) => {
    const records: StructuralRecord[] = []
    const proofs = new Map<string, RoomProof[]>()
    addStoreyCells(records, proofs, levels[0]!, root, record, getLevelCullMetadata(record))
    return { records, proofs, proof: proofs.get(parentId)?.[0] }
  }
  /** Whether a full-screen view from `eye`, in the building's own frame, may show the room. */
  const sees = (eye: [number, number, number], parallel = false) => {
    const camera = parallel
      ? new THREE.OrthographicCamera(-9, 9, 9, -9)
      : new THREE.PerspectiveCamera(170, 1, 0.01)
    camera.position.fromArray(eye).applyAxisAngle(THREE.Object3D.DEFAULT_UP, yaw)
    camera.lookAt(0, 1, 0)
    camera.updateMatrixWorld()
    const { records, proofs } = certify()
    const { reachable, incomplete } = planVisibility(
      {
        epoch: 1,
        frame: 1,
        viewKey: 'test',
        pass: 'beauty',
        pose: camera.position.toArray(),
        within: roomsBehindNearPlane(proofs.values(), camera),
        viewProjection: camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse)
          .elements,
      },
      [],
      buildPortalGraph(1, records),
      createPortalPolicy(nodes, { cameraOutside: false, perspective: !parallel }),
    )
    expect(incomplete).toBe(false)
    return reachable.has('zone_room')
  }
  return { nodes, root, walls, bodies, drawn, build, cap, opening, certify, sees }
}

const HALL: [number, number, number] = [0, 1.6, -12]
const SKY: [number, number, number] = [0, 12, -12]
const CELLAR: [number, number, number] = [0, -6, -12]

test('an eye inside the storey needs no ceiling to be drawn, and one above it does', () => {
  const room = mountRoom(SQUARE)
  expect(room.certify().proof?.valid()).toBe(true)
  expect(room.sees(HALL)).toBe(false)
  // An open court, as far as anyone can tell from above.
  expect(room.sees(SKY)).toBe(true)
  expect(room.sees([0, HEIGHT + 0.01, -12])).toBe(true)
  // Parallel rays reach places the eye does not.
  expect(room.sees(HALL, true)).toBe(true)
  room.cap.visible = true
  expect(room.sees(HALL, true)).toBe(false)
  expect(room.sees(SKY)).toBe(false)
})

test('only a drawn slab that meets the walls and covers the whole room roofs it', () => {
  const cases: [Partial<SlabNode>[], boolean][] = [
    [[{ polygon: SQUARE }], false],
    [[{ polygon: rect(-4, -4, 0, 4) }, { polygon: rect(0, -4, 4, 4) }], false],
    [[{ polygon: rect(-4, -4, 0, 4) }], true],
    [[{ polygon: rect(-4, -4, -0.05, 4) }, { polygon: rect(0.05, -4, 4, 4) }], true],
    [[{ polygon: SQUARE, holes: [rect(-1, -1, 1, 1)] }], true],
    [[{ polygon: SQUARE, elevation: 0.5 }], true],
    [[{ polygon: SQUARE, materialPreset: 'glass' }], true],
  ]
  for (const [above, seen] of cases) {
    reset()
    const room = mountRoom(SQUARE, { above })
    expect([above, room.sees(SKY)]).toEqual([above, seen])
    expect(room.sees(HALL)).toBe(false)
  }
  reset()
  const room = mountRoom(SQUARE, { above: [{ polygon: SQUARE }] })
  const { proof } = room.certify()
  sceneRegistry.nodes.get('slab_level_b0')!.visible = false
  expect(proof!.valid()).toBe(false)
  expect(room.sees(SKY)).toBe(true)
})

test('several slabs close a floor together, and a gap shows only from below', () => {
  const halves = mountRoom(SQUARE, { floors: [rect(-4, -4, 0, 4), rect(0, -4, 4, 4)] })
  expect(halves.sees(CELLAR)).toBe(false)
  // Furniture stands on the slab, so its lowest point has to be well within the room.
  expect(halves.certify().proof!.box.min.y).toBeLessThan(-EDGE_GUARD)
  reset()
  const split = mountRoom(SQUARE, { floors: [rect(-4, -4, -0.5, 4), rect(0.5, -4, 4, 4)] })
  expect(split.sees(CELLAR)).toBe(true)
  expect(split.sees(HALL)).toBe(false)
  reset()
  const bare = mountRoom(SQUARE)
  sceneRegistry.nodes.get('slab_level_a0')!.visible = false
  expect(bare.sees(HALL)).toBe(true)
})

test('any simple outline certifies, in a turned building too', () => {
  for (const outline of [SQUARE, L_SHAPE, HEXAGON])
    for (const yaw of [0, 0.7]) {
      reset()
      const room = mountRoom(outline, { yaw })
      expect(room.sees(HALL)).toBe(false)
      expect(room.sees(SKY)).toBe(true)
      expect(room.sees([-1, 1, -1])).toBe(true)
    }
})

test('the notch of a concave room is not the room', () => {
  const room = mountRoom(L_SHAPE)
  room.cap.visible = true
  const { records, proof } = room.certify()
  const box = (x: number, z: number) =>
    new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(x, 1, z), new THREE.Vector3(1, 1, 1))
  expect(proof!.box.containsBox(box(2, 2))).toBe(true)
  expect(proof!.holds!(box(2, 2))).toBe(false)
  expect(proof!.holds!(box(-2, 2))).toBe(true)
  // Its corners are in the room, and the notch cuts through its middle.
  const across = new THREE.Box3(new THREE.Vector3(-3, 0, -3), new THREE.Vector3(3, 1, 3))
  expect(proof!.holds!(across)).toBe(false)
  // An eye in the notch is within the room's bounds and yet outdoors.
  const { reachable } = planVisibility(
    { epoch: 1, frame: 1, viewKey: 'test', pass: 'beauty', pose: [2, 1, 2] },
    [],
    buildPortalGraph(1, [
      ...records,
      { kind: 'cell', id: 'yard', bounds: [-20, 0, -20, -10, 3, -10], complete: true, open: true },
    ]),
    createPortalPolicy(room.nodes, { cameraOutside: false, perspective: true }),
  )
  expect(reachable.has('yard')).toBe(true)
})

test('a door or a window is entered from its outer side only', () => {
  const door = mountRoom(SQUARE)
  const eyes = { front: HALL, behind: [0, 1.6, 12] as [number, number, number] }
  useInteractive.getState().setDoorOpenState(door.opening.id as DoorNode['id'], { swingAngle: 1.2 })
  expect(door.sees(eyes.front)).toBe(true)
  expect(door.sees(eyes.behind)).toBe(false)
  reset()
  const window = mountRoom(SQUARE, {
    opening: WindowNode.parse({
      id: 'window_a',
      parentId: 'wall_0',
      position: [4, 1.5, 0],
      width: 2,
      height: 1,
    }),
  })
  expect(window.sees(eyes.front)).toBe(true)
  expect(window.sees(eyes.behind)).toBe(false)
  expect(window.sees(eyes.behind, true)).toBe(true)
})

test('a room keeps its portals behind a round door or a round window, cut in the drawn wall', () => {
  const eyes = { front: HALL, behind: [0, 1.6, 12] as [number, number, number] }
  const at = { parentId: 'wall_0', openingShape: 'circle' as const, width: 1.8, height: 1.8 }
  const door = mountRoom(SQUARE, {
    opening: DoorNode.parse({ id: 'door_a', ...at, position: [3, 0.9, 0] }),
  })
  useInteractive.getState().setDoorOpenState(door.opening.id as DoorNode['id'], { swingAngle: 1.2 })
  expect(door.certify().proof).toBeDefined()
  expect([door.sees(eyes.front), door.sees(eyes.behind)]).toEqual([true, false])
  reset()
  const window = mountRoom(SQUARE, {
    opening: WindowNode.parse({ id: 'window_a', ...at, position: [4, 1.5, 0] }),
  })
  expect(window.certify().proof).toBeDefined()
  expect([window.sees(eyes.front), window.sees(eyes.behind)]).toEqual([true, false])
  reset()
  // The other shapes keep their room open, as before.
  const arch = mountRoom(SQUARE, {
    opening: WindowNode.parse({
      id: 'window_a',
      ...at,
      openingShape: 'arch',
      position: [4, 1.5, 0],
    }),
  })
  expect(arch.certify().proof).toBeUndefined()
})

test('a wall authored as glass is an opening from end to end', () => {
  for (const pane of ['curtain', 'glazed'] as const) {
    reset()
    const room = mountRoom(SQUARE, {
      walls: pane === 'curtain' ? { 2: { wallType: 'curtain' } } : {},
    })
    if (pane === 'glazed') {
      const material = opaque()
      material.transparent = true
      material.userData.isGlass = true
      room.bodies[2]!.draw({ material })
    }
    expect(room.sees([0, 1.6, 12])).toBe(true)
    expect(room.sees(HALL)).toBe(false)
  }
})

test('a wall that is missing, damaged or not what the document says leaves the room open', () => {
  type Room = ReturnType<typeof mountRoom>
  const unlisted = DoorNode.parse({ id: 'door_x', parentId: 'wall_2', position: [6, 1, 0] })
  const damage: Record<string, (room: Room) => void> = {
    unmounted: () => sceneRegistry.nodes.delete('wall_2'),
    'not built yet': ({ drawn }) => drawn.remove('wall_2'),
    'a hole nobody listed': ({ bodies, build, walls }) => {
      bodies[2]!.draw({ geometry: build(walls[2]!, [unlisted]) })
    },
    moved: ({ bodies }) => {
      bodies[2]!.pose.position.x += 1
      bodies[2]!.draw()
    },
    'see-through': ({ bodies }) => {
      bodies[2]!.material.transparent = true
    },
    'a colour graph that may discard': ({ bodies }) => {
      bodies[2]!.material.userData.__pascalCachedMaterial = false
    },
    'cut away': ({ bodies }) => {
      bodies[2]!.frame.userData.wallHidden = true
    },
    'shown through glass by its presentation': ({ bodies }) => {
      visibleMaterialsOf.set(bodies[2]!.frame, [new THREE.MeshBasicMaterial({ transparent: true })])
    },
    'held off the screen': ({ bodies }) => hideFromScene(bodies[2]!.frame, 'isolated'),
    'its storey hidden': ({ drawn }) =>
      drawn.compiler.setVisibility('storey', 'level_a', { visible: false }),
  }
  for (const [name, harm] of Object.entries(damage)) {
    reset()
    const room = mountRoom(SQUARE)
    const { proof } = room.certify()
    expect(proof!.valid()).toBe(true)
    harm(room)
    expect([name, room.certify().proof]).toEqual([name, undefined])
    if (name !== 'unmounted') expect([name, proof!.valid()]).toEqual([name, false])
    expect([name, room.sees(HALL)]).toEqual([name, true])
  }
  for (const walls of [
    { 2: { height: 1.1 } },
    { 2: { end: [0, 4] } },
    { 2: { endHeightOffset: -1 } },
    { 2: { wallType: 'railing' } },
    { 2: { visible: false } },
  ] as Options['walls'][]) {
    reset()
    expect([walls, mountRoom(SQUARE, { walls }).sees(HALL)]).toEqual([walls, true])
  }
  reset()
  const live = mountRoom(SQUARE)
  useDrawnOverrides.setState({ overrides: new Map([['wall_2', {}]]) })
  expect(live.sees(HALL)).toBe(true)
  useDrawnOverrides.setState({ overrides: new Map() })
  useScene.setState({ dirtyNodes: new Set(['wall_2' as AnyNodeId]) })
  expect(live.sees(HALL)).toBe(true)
  useScene.setState({ dirtyNodes: new Set() })
  useViewer.setState({ wallMode: 'cutaway' })
  expect(live.sees(HALL)).toBe(true)
})

test('a verdict outlives edits elsewhere, and not one that moves its door', () => {
  const room = mountRoom(SQUARE)
  const before = room.certify()
  expect(room.certify({ ...room.nodes }).records).toEqual(before.records)
  const moved = { ...room.opening, position: [6, 1, 0] } as AnyNode
  const after = room.certify({ ...room.nodes, [moved.id]: moved })
  expect(after.records).not.toEqual(before.records)
})

test('an eye in a wall, or close enough to clip it, sees past the faces it is behind', () => {
  // The outer face of this wall is at x = 4.1, and its door is out of reach.
  const room = mountRoom(SQUARE)
  expect(room.sees([4.5, 1.6, 3])).toBe(false)
  expect(room.sees([4.12, 1.6, 3])).toBe(true)
  expect(room.sees([4.05, 1.6, 3])).toBe(true)
  room.cap.visible = true
  expect(room.sees([0, 3.3, 0])).toBe(false)
  expect(room.sees([0, 2.8, 0])).toBe(true)
  expect(room.sees([0, -0.1, 0])).toBe(true)
  expect(room.sees([0, -1.5, 0])).toBe(false)
})

test('a storey drawn by copies of another is never sealed', () => {
  const room = mountRoom(SQUARE)
  const copy = LevelNode.parse({ id: 'level_c', level: 2, parentId: 'building_a', height: HEIGHT })
  const linked = { ...copy, instanceOf: { prototypeLevelId: 'level_a' } } as LevelNode
  const building = { ...room.nodes.building_a, children: ['level_a', 'level_b', 'level_c'] }
  const nodes = { ...room.nodes, building_a: building, [linked.id]: linked } as Record<
    string,
    AnyNode
  >
  const records: StructuralRecord[] = []
  const proofs = new Map<string, RoomProof[]>()
  const root = new THREE.Group()
  root.position.y = 2 * HEIGHT
  addStoreyCells(records, proofs, linked, root, nodes, getLevelCullMetadata(nodes))
  expect(proofs.size).toBe(0)
  expect(records).toMatchObject([{ kind: 'cell', id: 'level_c/zone_room', open: true }])
  expect(records[0]!.kind === 'cell' && records[0]!.bounds[1]).toBe(2 * HEIGHT)
})

test('volume tells a cut body from a whole one', () => {
  const { bodies, build, walls, opening } = mountRoom(SQUARE)
  const lost = meshVolume(build(walls[0]!, [])) - meshVolume(bodies[0]!.geometry)
  expect(opening.width).toBe(1)
  expect(lost).toBeCloseTo(1 * 2 * 0.2, 2)
})
