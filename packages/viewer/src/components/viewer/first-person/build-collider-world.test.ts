import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  applyHeightPatch,
  BuildingNode,
  CeilingNode,
  ColumnNode,
  createTerrainField,
  DoorNode,
  ElevatorNode,
  elementBaseKind,
  encodeTerrainField,
  flattenPatch,
  GeometryArtifactManifest,
  LevelNode,
  nodeRegistry,
  registerNode,
  ShelfNode,
  SiteNode,
  SlabNode,
  StairNode,
  sceneRegistry,
  useInteractive,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { STAND_CLEARANCE } from '@pascal-app/viewer'
import {
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Raycaster,
  RingGeometry,
  SphereGeometry,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { ClippingGroup } from 'three/webgpu'
import { FrameWorkBudget } from '../../../engine/frame-work-budget'
import { flushAfterViewerFrame } from '../../../lib/frame-demand'
import { holdLiveFrame } from '../../../lib/live-frame-hold'
import { hideFromScene, showInScene } from '../../../lib/scene-visibility'
import { setInteriorHold } from '../../../lib/shadow-only'
import useViewer from '../../../store/use-viewer'
import { notifyNodeGeometryRebuilt } from '../../../systems/geometry/geometry-rebuild-notifications'
import { notifyWallRebuilt } from '../../../systems/wall/wall-rebuild-notifications'
import {
  acquireFirstPersonColliderWorld,
  buildDoorColliderMeshes,
  buildFirstPersonColliderWorldFromRegistry,
  buildWindowColliderMesh,
  syncDoorColliderMeshes,
  withinWalkCoverage,
} from './build-collider-world'
import { stepCapsuleWithBvhCollisions } from './bvh-capsule-collision'
import { watchColliderEdits } from './collider-edits'
import { subscribeFirstPersonColliderInvalidation } from './collider-invalidation'
import { acquireWalkColliderCells } from './walk-collider-cells'

const OPENS = { extensions: { 'pascal:viewer': { opens: true } } }

function registerColliderDefinition(
  kind: AnyNode['type'],
  schema: AnyNodeDefinition['schema'],
  category: AnyNodeDefinition['category'],
  surfaceRole?: AnyNodeDefinition['surfaceRole'],
) {
  registerNode({
    kind,
    schema,
    schemaVersion: elementBaseKind(kind)?.version ?? 1,
    elementBase: Boolean(elementBaseKind(kind)),
    category,
    surfaceRole,
    capabilities: {},
    ...((kind === 'door' || kind === 'window') && OPENS),
  } as AnyNodeDefinition)
}

function mountNode(
  node: AnyNode,
  box: [number, number, number],
  position: [number, number, number],
) {
  const group = new Group()
  const mesh = new Mesh(new BoxGeometry(box[0], box[1], box[2]), new MeshBasicMaterial())
  mesh.position.set(position[0], position[1], position[2])
  group.add(mesh)
  group.updateMatrixWorld(true)
  sceneRegistry.nodes.set(node.id, group)
  sceneRegistry.byType[node.type]!.add(node.id)
}

function mountRegistryGroup(node: AnyNode, position: [number, number, number] = [0, 0, 0]) {
  const group = new Group()
  group.position.set(position[0], position[1], position[2])
  group.updateMatrixWorld(true)
  sceneRegistry.nodes.set(node.id, group)
  sceneRegistry.byType[node.type]!.add(node.id)
}

function setSceneNodes(nodes: AnyNode[]) {
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: nodes.map((node) => node.id),
  } as never)
}

// The stream works in slices of 8 ms, which a busy machine can use up before anything is built.
beforeEach(() => {
  spyOn(performance, 'now').mockReturnValue(performance.now())
})
afterEach(() => {
  spyOn(performance, 'now').mockRestore()
})

describe('buildFirstPersonColliderWorldFromRegistry', () => {
  afterEach(() => {
    sceneRegistry.clear()
    nodeRegistry._reset()
    useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
  })

  test('mirrored, rotated linked slabs and walls collide in both registry and streamed worlds', () => {
    registerColliderDefinition('slab', SlabNode, 'structure')
    registerColliderDefinition('wall', WallNode, 'structure')
    const building = BuildingNode.parse({
      id: 'building_link',
      children: ['level_proto', 'level_link'],
    })
    const proto = LevelNode.parse({
      id: 'level_proto',
      parentId: building.id,
      level: 0,
      height: 12,
      baseElevation: 2,
      children: ['slab_proto', 'wall_proto'],
    })
    const linked = LevelNode.parse({
      id: 'level_link',
      parentId: building.id,
      level: 1,
      instanceOf: { prototypeLevelId: proto.id, rotationDeg: 90, mirrorAxis: 'x' },
    })
    const slab = SlabNode.parse({
      id: 'slab_proto',
      parentId: proto.id,
      polygon: [
        [4, 1],
        [8, 1],
        [8, 3],
        [4, 3],
      ],
    })
    const wall = WallNode.parse({
      id: 'wall_proto',
      parentId: proto.id,
      start: [8, 1],
      end: [8, 3],
    })
    setSceneNodes([building, proto, linked, slab, wall])
    mountRegistryGroup(building, [30, 5, -12])
    const buildingRoot = sceneRegistry.nodes.get(building.id)!
    buildingRoot.rotation.y = Math.PI / 2
    mountRegistryGroup(proto, [0, 2, 0])
    mountRegistryGroup(linked, [0, 14, 0])
    const protoRoot = sceneRegistry.nodes.get(proto.id)!
    buildingRoot.add(protoRoot, sceneRegistry.nodes.get(linked.id)!)
    mountNode(slab, [4, 0.2, 2], [6, -0.1, 2])
    mountNode(wall, [0.2, 3, 2], [8, 1.5, 2])
    protoRoot.add(sceneRegistry.nodes.get(slab.id)!, sceneRegistry.nodes.get(wall.id)!)
    buildingRoot.updateWorldMatrix(true, true)

    // Local (6,2) becomes (2,6) after mirror + quarter turn. The building rotates it again.
    const landing = new Vector3(36, 20, -14)
    const lease = acquireWalkColliderCells(undefined)
    const eager = buildFirstPersonColliderWorldFromRegistry()!
    try {
      const streamed = lease.stream.ensurePositionReady(landing)!
      for (const world of [eager, streamed]) {
        const meshes = world.meshes ?? [world.mesh]
        const floor = new Raycaster(landing, new Vector3(0, -1, 0), 0, 2).intersectObjects(
          meshes,
        )[0]
        expect(floor?.point.y).toBeCloseTo(19)
        expect(floor?.face?.normal.y).toBeCloseTo(1)
        const wall = new Raycaster(landing, new Vector3(1, 0, 0), 0, 3).intersectObjects(meshes)[0]
        expect(wall?.point.x).toBeCloseTo(37.9)
        expect(wall?.face?.normal.x).toBeCloseTo(-1)
        const outside = new Raycaster(new Vector3(36, 20, -10), new Vector3(0, -1, 0), 0, 2)
        expect(outside.intersectObjects(meshes)).toHaveLength(0)
      }
    } finally {
      lease.release()
      eager.dispose()
    }
  })

  test('render culling leaves authored and linked support intact, including hidden source meshes', () => {
    registerColliderDefinition('slab', SlabNode, 'structure')
    const building = BuildingNode.parse({
      id: 'building_tower',
      children: ['level_low', 'level_high'],
    })
    const low = LevelNode.parse({
      id: 'level_low',
      level: 0,
      parentId: building.id,
      height: 12,
      children: ['slab_low'],
    })
    const high = LevelNode.parse({
      id: 'level_high',
      level: 1,
      parentId: building.id,
      instanceOf: { prototypeLevelId: low.id },
    })
    const slab = SlabNode.parse({
      id: 'slab_low',
      parentId: low.id,
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
    })
    setSceneNodes([building, low, high, slab])
    mountRegistryGroup(building)
    mountRegistryGroup(low)
    mountRegistryGroup(high, [0, 12, 0])
    mountNode(slab, [4, 0.2, 4], [0, -0.1, 0])
    const tower = sceneRegistry.nodes.get(building.id)!
    const source = sceneRegistry.nodes.get(slab.id)!
    tower.add(sceneRegistry.nodes.get(low.id)!, sceneRegistry.nodes.get(high.id)!)
    sceneRegistry.nodes.get(low.id)!.add(source)
    tower.traverse((object) => {
      object.visible = false
    })
    hideFromScene(tower, 'distance-cull')
    source.castShadow = true
    setInteriorHold(source, true)
    const support = () => {
      const lease = acquireWalkColliderCells(undefined)
      const world = buildFirstPersonColliderWorldFromRegistry()
      try {
        return [0, 12].map((y) => {
          const eye = new Vector3(0, y + 1, 0)
          const ray = new Raycaster(eye, new Vector3(0, -1, 0), 0, 1.5)
          const hit = world && ray.intersectObject(world.mesh)[0]
          return [!!hit, !!lease.stream.ensurePositionReady(eye)]
        })
      } finally {
        world?.dispose()
        lease.release()
      }
    }
    expect(support()).toEqual([
      [true, true],
      [true, true],
    ])
    // A linked copy owns its floor visibility, but still uses the template's authored children.
    setSceneNodes([building, { ...low, visible: false }, high, slab])
    expect(support()).toEqual([
      [false, false],
      [true, true],
    ])
    setSceneNodes([building, low, high, { ...slab, visible: false }])
    expect(support()).toEqual([
      [false, false],
      [false, false],
    ])
    setSceneNodes([{ ...building, visible: false }, low, high, slab])
    expect(support()).toEqual([
      [false, false],
      [false, false],
    ])
    const { selection, hideLevelsAboveSelection, levelMode } = useViewer.getState()
    setSceneNodes([building, low, high, slab])
    try {
      useViewer.setState({
        selection: { ...selection, levelId: low.id },
        hideLevelsAboveSelection: true,
      })
      expect(support()).toEqual([
        [true, true],
        [false, false],
      ])
      useViewer.setState({ selection: { ...selection, levelId: high.id }, levelMode: 'solo' })
      expect(support()).toEqual([
        [false, false],
        [true, true],
      ])
    } finally {
      useViewer.setState({ selection, hideLevelsAboveSelection, levelMode })
    }
    hideFromScene(sceneRegistry.nodes.get(high.id)!, 'room-isolated')
    setSceneNodes([building, low, high, slab])
    expect(support()).toEqual([
      [true, true],
      [false, false],
    ])
  })

  test('separate landings share a local BVH and never activate unresolved or unsupported cells', () => {
    const root = mountShelfMesh(new BoxGeometry(4, 0.2, 4))
    const copy = new Mesh(root.geometry)
    copy.position.x = 80
    root.add(copy)
    const near = new Vector3(0, 1, 0)
    const far = new Vector3(80, 1, 0)
    const epoch = { epoch: 'doc', sequence: 1, generation: 3 }
    const lease = acquireWalkColliderCells(undefined)
    try {
      const current = lease.stream.advance(near, false)!
      const next = lease.stream.acquireSupport(far, epoch)
      const gap = lease.stream.acquireSupport(new Vector3(74, 1, 0), epoch)
      expect(next.activate()).toBeNull()
      expect(withinWalkCoverage(current, far)).toBe(false)
      expect(lease.stream.advance(near, false)).toBe(current)
      expect(gap.signal.aborted).toBe(true)
      expect(gap.activate()).toBeNull()
      expect(next.generation).toBe(3)
      const landing = next.activate()!
      expect(landing.mesh.geometry.boundsTree).toBeDefined()
      expect(landing.mesh.geometry.boundsTree).toBe(current.mesh.geometry.boundsTree)
      expect(withinWalkCoverage(landing, far)).toBe(true)
      expect(
        new Raycaster(far, new Vector3(0, -1, 0)).intersectObject(landing.mesh)[0]?.point.y,
      ).toBeCloseTo(0.1)
      next.release()
      next.release()
      expect(next.activate()).toBeNull()
      expect(lease.stream.advance(far, false)).toBe(landing)
    } finally {
      lease.release()
    }
  })

  test('a covered but unsupported landing cannot reuse the departure floor as proof of support', () => {
    mountShelfMesh(new BoxGeometry(4, 0.2, 4))
    const lease = acquireWalkColliderCells(undefined)
    try {
      const world = lease.stream.advance(new Vector3(0, 1, 0), false)!
      const gap = new Vector3(6, 1, 0)
      expect(withinWalkCoverage(world, gap)).toBe(true)
      expect(lease.stream.ensurePositionReady(gap)).toBeNull()
    } finally {
      lease.release()
    }
  })

  test('a cancelled destination cannot revive when its shared worker result arrives', async () => {
    mountShelfMesh(new BoxGeometry(4, 0.2, 4))
    const finish = Promise.withResolvers<{}>()
    const lease = acquireWalkColliderCells({ run: () => finish.promise })
    const point = new Vector3(0, 1, 0)
    try {
      const ticket = lease.stream.acquireSupport(point, {
        epoch: 'doc',
        sequence: 1,
        generation: 1,
      })
      expect(lease.stream.advance(point, false)).toBeNull()
      ticket.cancel()
      finish.resolve({})
      await finish.promise
      await expect(ticket.ready).rejects.toMatchObject({ name: 'AbortError' })
      expect(lease.stream.advance(point, false)).not.toBeNull()
      expect(ticket.activate()).toBeNull()
      expect(lease.stream.pending).toBe(false)
    } finally {
      finish.resolve({})
      lease.release()
    }
  })

  test('dense indexed shapes yield between triangle ranges and keep mirrored faces walkable', () => {
    const geometry = new PlaneGeometry(4, 4, 64, 64).rotateX(-Math.PI / 2)
    geometry.computeBoundingBox()
    const root = mountShelfMesh(geometry)
    root.scale.set(-1, 1, 1)
    const lease = acquireWalkColliderCells(undefined)
    const position = new Vector3(0, 1, 0)
    let time = 0
    const budget = new FrameWorkBudget(() => (time += 0.1))
    const advance = () => {
      budget.beginFrame({
        moving: true,
        capture: false,
        pass: 'beauty',
        deadline: time + 8,
        viewport: { width: 640, height: 480, dpr: 1 },
        projection: 'perspective',
        viewMatrix: [],
        projectionMatrix: [],
        clipping: [0.1, 100],
        epoch: { epoch: 'doc', sequence: 1, generation: 2 },
      })
      return lease.stream.advance(position, false, budget, true)
    }
    try {
      expect(advance()).toBeNull()
      let world = advance()
      for (let i = 0; !world && i < 10; i++) world = advance()
      const floor = new Raycaster(position, new Vector3(0, -1, 0)).intersectObject(world!.mesh)[0]
      expect(floor?.point.y).toBeCloseTo(0)
      expect(floor?.face?.normal.y).toBeCloseTo(1)
      expect(geometry.index).not.toBeNull()
    } finally {
      lease.release()
    }
  })

  test('the first walk is ready after as long on slow frames as on fast ones', () => {
    const mesh = mountShelfMesh(new BoxGeometry(4, 0.2, 4))
    for (let i = 1; i <= 3000; i++) {
      const copy = new Mesh(mesh.geometry)
      copy.position.x = i * 40
      mesh.add(copy)
    }
    let time = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => (time += 0.02))
    const wait = (frame: number) => {
      useViewer.setState((state) => ({ geometryRevision: state.geometryRevision + 1 }))
      const lease = acquireWalkColliderCells(undefined)
      const from = time
      try {
        while (!lease.stream.advance(new Vector3(0, 1, 0), false)) time += frame
        return time - from
      } finally {
        lease.release()
      }
    }
    try {
      const [fast, slow] = [wait(30), wait(300)]
      expect(slow).toBeLessThan(fast + 2 * 300)
    } finally {
      clock.mockRestore()
    }
  })

  test('a large registry cannot force a synchronous walk or teleport drain', () => {
    const mesh = mountShelfMesh(new BoxGeometry(4, 0.2, 4))
    for (let i = 1; i <= 600; i++) {
      const copy = new Mesh(mesh.geometry)
      copy.position.x = i * 40
      mesh.add(copy)
    }
    const lease = acquireWalkColliderCells(undefined)
    const point = new Vector3(0, 1, 0)
    try {
      expect(lease.stream.ensurePositionReady(point)).toBeNull()
      expect(lease.stream.pending).toBe(true)
      for (let i = 0; i < 30 && lease.stream.pending; i++) lease.stream.advance(point, false)
      expect(lease.stream.pending).toBe(false)
      expect(lease.stream.advance(point, false)?.meshes).toHaveLength(1)
    } finally {
      lease.release()
    }
  })

  test('synchronous destination bake takes over a worker cell and disposes its late result once', async () => {
    const mesh = mountShelfMesh(new BoxGeometry(4, 0.2, 4))
    const finish = Promise.withResolvers<{}>()
    let workerPositions: Float32Array | undefined
    const lease = acquireWalkColliderCells({
      run(job) {
        if (job.kind !== 'bvh') throw new Error('Expected a collider BVH job')
        workerPositions = job.part.positions
        return finish.promise
      },
    })
    const position = new Vector3(0, 1, 0)
    const originalDispose = BufferGeometry.prototype.dispose
    let staleDisposals = 0
    const dispose = spyOn(BufferGeometry.prototype, 'dispose').mockImplementation(function (
      this: BufferGeometry,
    ) {
      if (workerPositions && this.getAttribute('position')?.array === workerPositions)
        staleDisposals++
      originalDispose.call(this)
    })
    try {
      expect(lease.stream.advance(position, false)).toBeNull()
      expect(workerPositions).toBeDefined()
      const world = lease.stream.ensurePositionReady(position)!
      expect(world.meshes).toHaveLength(1)
      expect(world.mesh.geometry.getAttribute('position').array).not.toBe(workerPositions)
      expect(staleDisposals).toBe(0)
      let liveDisposals = 0
      world.mesh.geometry.addEventListener('dispose', () => liveDisposals++)
      finish.resolve({})
      await finish.promise
      await Promise.resolve()
      expect(staleDisposals).toBe(1)
      expect(liveDisposals).toBe(0)
      expect(lease.stream.advance(position, false)).toBe(world)
      expect(lease.stream.pending).toBe(false)
      expect(
        new Raycaster(position, new Vector3(0, -1, 0)).intersectObject(world.mesh)[0]?.point.y,
      ).toBeCloseTo(0.1)
      expect(mesh.geometry.getAttribute('position').count).toBe(24)
    } finally {
      finish.resolve({})
      dispose.mockRestore()
      lease.release()
    }
  })

  function mountShelfMesh(geometry: Mesh['geometry']) {
    registerColliderDefinition('shelf', ShelfNode, 'furnish')
    const shelf = ShelfNode.parse({ id: 'shelf_proxy' })
    setSceneNodes([shelf])
    const mesh = new Mesh(geometry)
    sceneRegistry.nodes.set(shelf.id, mesh)
    return mesh
  }

  test('rotated and scaled furnish uses its local box while structure keeps every triangle', () => {
    const source = new SphereGeometry(1, 16, 8).translate(1, 2, 3)
    const shelf = mountShelfMesh(source)
    shelf.position.set(4, 5, 6)
    shelf.rotation.y = Math.PI / 4
    shelf.scale.set(-2, 1, 0.25)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    const vertices = world.mesh.geometry.getAttribute('position')
    expect(vertices.count).toBe(36)
    const inverse = shelf.matrixWorld.clone().invert()
    for (let i = 0; i < vertices.count; i++) {
      const corner = new Vector3().fromBufferAttribute(vertices, i).applyMatrix4(inverse)
      expect(Math.abs(corner.x - 1)).toBeCloseTo(1)
      expect(Math.abs(corner.y - 2)).toBeCloseTo(1)
      expect(Math.abs(corner.z - 3)).toBeCloseTo(1)
    }
    world.dispose()

    registerColliderDefinition('column', ColumnNode, 'structure')
    const column = ColumnNode.parse({ id: 'column_exact' })
    setSceneNodes([column])
    sceneRegistry.nodes.set(column.id, new Mesh(source))
    const exact = buildFirstPersonColliderWorldFromRegistry()!
    expect(exact.mesh.geometry.getAttribute('position').count).toBe(source.index!.count)
    exact.dispose()
  })

  test('retains the open back of a simple furnish panel at the 64-triangle cutoff', () => {
    mountShelfMesh(new PlaneGeometry(1, 1, 8, 4))
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(world.mesh.geometry.getAttribute('position').count / 3).toBe(64)
    expect(world.bounds!.getSize(new Vector3()).z).toBe(0)
    world.dispose()
  })

  test('skips scaled-down fittings and preserves scaled planar panels', () => {
    const mesh = mountShelfMesh(new PlaneGeometry(1, 2, 10, 10).toNonIndexed())
    mesh.scale.setScalar(0.03)
    expect(buildFirstPersonColliderWorldFromRegistry()).toBeNull()
    mesh.scale.set(0.5, 2, 0)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    const size = world.bounds!.getSize(new Vector3())
    expect(size.x).toBeCloseTo(0.5)
    expect(size.y).toBeCloseTo(4)
    expect(size.z).toBeCloseTo(0.02, 6)
    const hit = new Raycaster(new Vector3(0, 0, 1), new Vector3(0, 0, -1)).intersectObject(
      world.mesh,
    )[0]
    expect(hit?.point.z).toBeCloseTo(0.01)
    world.dispose()
  })

  test('builds collision for 500k furnish triangles in under 50 ms including cold bounds', () => {
    const source = new PlaneGeometry(4, 2, 500, 500)
    expect(source.index!.count / 3).toBe(500_000)
    mountShelfMesh(source)
    spyOn(performance, 'now').mockRestore()
    const start = performance.now()
    const world = buildFirstPersonColliderWorldFromRegistry()!
    const elapsed = performance.now() - start
    expect(world.mesh.geometry.getAttribute('position').count / 3).toBe(12)
    expect(elapsed).toBeLessThan(50)
    world.dispose()
  })

  function mergedPartsGeometry(
    specs: Array<{ size: [number, number, number]; pos: [number, number, number] }>,
  ) {
    const parts = specs.map(({ size, pos }) =>
      new BoxGeometry(size[0], size[1], size[2], 2, 4, 2).translate(pos[0], pos[1], pos[2]),
    )
    const merged = mergeGeometries(parts, false)!
    for (const part of parts) part.dispose()
    expect((merged.index?.count ?? merged.getAttribute('position').count) / 3).toBeGreaterThan(64)
    return merged
  }

  test('preserves exact collision for open architectural porte-cochere above 5 m extent', () => {
    const canopy = mergedPartsGeometry([
      { size: [0.8, 3.5, 0.8], pos: [-9.6, 1.75, -5.6] },
      { size: [0.8, 3.5, 0.8], pos: [9.6, 1.75, 5.6] },
      { size: [20, 0.3, 12], pos: [0, 3.35, 0] },
    ])
    mountShelfMesh(canopy)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(
      new Raycaster(new Vector3(0, 1.5, -10), new Vector3(0, 0, 1)).intersectObject(world.mesh),
    ).toHaveLength(0)
    const roofHit = new Raycaster(new Vector3(0, 5, 0), new Vector3(0, -1, 0)).intersectObject(
      world.mesh,
    )[0]
    expect(roofHit?.point.y).toBeCloseTo(3.5)
    world.dispose()
  })

  test('preserves exact walkthrough openings in arches and doorframes', () => {
    const arch = mergedPartsGeometry([
      { size: [0.3, 2.5, 0.3], pos: [-1.35, 1.25, 0] },
      { size: [0.3, 2.5, 0.3], pos: [1.35, 1.25, 0] },
      { size: [3.0, 0.3, 0.3], pos: [0, 2.35, 0] },
    ])
    mountShelfMesh(arch)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(
      new Raycaster(new Vector3(0, 1.2, -2), new Vector3(0, 0, 1)).intersectObject(world.mesh),
    ).toHaveLength(0)
    expect(
      new Raycaster(new Vector3(1.35, 1.2, -2), new Vector3(0, 0, 1)).intersectObject(world.mesh)
        .length,
    ).toBeGreaterThan(0)
    world.dispose()
  })

  test('preserves open inner alcove on concave L-shaped furniture', () => {
    const lShape = mergedPartsGeometry([
      { size: [2.8, 0.8, 0.6], pos: [0, 0.4, -0.9] },
      { size: [0.6, 0.8, 2.4], pos: [-1.1, 0.4, 0] },
    ])
    mountShelfMesh(lShape)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(
      new Raycaster(new Vector3(0.5, -1, 0.5), new Vector3(0, 1, 0)).intersectObject(world.mesh),
    ).toHaveLength(0)
    const backArmHit = new Raycaster(
      new Vector3(0.5, 0.4, 2),
      new Vector3(0, 0, -1),
    ).intersectObject(world.mesh)[0]
    expect(backArmHit?.point.z).toBeCloseTo(-0.6)
    world.dispose()
  })

  test('preserves hollow vertical stairwell shafts and shafts over 2.1 m mid-extent', () => {
    const shaft = mergedPartsGeometry([
      { size: [3.1, 3.5, 0.25], pos: [0, 1.75, -1.425] },
      { size: [0.25, 3.5, 3.1], pos: [-1.425, 1.75, 0] },
      { size: [0.25, 3.5, 3.1], pos: [1.425, 1.75, 0] },
      { size: [3.1, 0.4, 0.25], pos: [0, 3.3, 1.425] },
    ])
    mountShelfMesh(shaft)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(
      new Raycaster(new Vector3(0, -1, 0), new Vector3(0, 1, 0)).intersectObject(world.mesh),
    ).toHaveLength(0)
    const doorwayHit = new Raycaster(new Vector3(0, 1.2, 3), new Vector3(0, 0, -1)).intersectObject(
      world.mesh,
    )[0]
    expect(doorwayHit?.point.z).toBeCloseTo(-1.3)
    world.dispose()
  })

  test('preserves clear passage between two disjoint columns in one merged mesh', () => {
    const columns = mergedPartsGeometry([
      { size: [0.4, 2.0, 0.4], pos: [-1.3, 1.0, 0] },
      { size: [0.4, 2.0, 0.4], pos: [1.3, 1.0, 0] },
    ])
    mountShelfMesh(columns)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(
      new Raycaster(new Vector3(0, 1.0, -2), new Vector3(0, 0, 1)).intersectObject(world.mesh),
    ).toHaveLength(0)
    expect(
      new Raycaster(new Vector3(-1.3, 1.0, -2), new Vector3(0, 0, 1)).intersectObject(world.mesh)
        .length,
    ).toBeGreaterThan(0)
    world.dispose()
  })

  test('preserves the central opening of a flat planar ring panel', () => {
    const ring = new RingGeometry(1.0, 1.8, 48, 3).rotateX(-Math.PI / 2)
    mountShelfMesh(ring)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(
      new Raycaster(new Vector3(0, 2, 0), new Vector3(0, -1, 0)).intersectObject(world.mesh),
    ).toHaveLength(0)
    expect(
      new Raycaster(new Vector3(1.4, 2, 0), new Vector3(0, -1, 0)).intersectObject(world.mesh)
        .length,
    ).toBeGreaterThan(0)
    world.dispose()
  })

  test('replays a lease without rebuilding and disposes after its last owner exits', async () => {
    mountShelfMesh(new BoxGeometry())
    const first = acquireFirstPersonColliderWorld()
    const geometry = first.world!.mesh.geometry
    const disposed = new Promise<void>((resolve) =>
      geometry.addEventListener('dispose', () => resolve()),
    )
    first.release()
    const second = acquireFirstPersonColliderWorld()
    const third = acquireFirstPersonColliderWorld()
    expect(second.world).toBe(first.world)
    expect(third.world).toBe(first.world)
    second.release()
    await Bun.sleep(175)
    expect(geometry.boundsTree).toBeTruthy()
    third.release()
    await disposed
    expect(geometry.boundsTree).toBeFalsy()
  })

  test('invalidates cached worlds on dirty, document, registry and geometry changes', () => {
    const mesh = mountShelfMesh(new BoxGeometry())
    const { nodes, rootNodeIds } = useScene.getState()
    useScene.getState().clearDirty(rootNodeIds[0]!)
    const take = () => {
      const lease = acquireFirstPersonColliderWorld()
      lease.release()
      return lease.world
    }
    const first = take()
    useScene.getState().dirtyNodes.add(rootNodeIds[0]!)
    const dirty = take()
    useScene.getState().dirtyNodes.delete(rootNodeIds[0]!)
    const clean = take()
    expect(clean).not.toBe(dirty)
    expect(dirty).not.toBe(first)
    useScene.setState({ nodes: { ...nodes } })
    expect(take()).toBe(clean)
    const id = rootNodeIds[0]!
    const shelf = nodes[id]!
    useScene.setState({ nodes: { ...nodes, [id]: { ...shelf, name: 'Moved shelf' } } })
    const edited = take()
    expect(edited).not.toBe(clean)
    sceneRegistry.nodes.set(rootNodeIds[0]!, mesh.clone())
    const remounted = take()
    expect(remounted).not.toBe(edited)
    useViewer.getState().bumpGeometryRevision()
    expect(take()).not.toBe(remounted)
  })

  test('includes structure and furnish nodes discovered through the node registry', () => {
    registerColliderDefinition('column', ColumnNode, 'structure')
    registerColliderDefinition('shelf', ShelfNode, 'furnish')

    const column = ColumnNode.parse({ id: 'column_test' })
    const shelf = ShelfNode.parse({ id: 'shelf_test', position: [3, 0, 0] })
    setSceneNodes([column, shelf])
    mountNode(column, [1, 2, 1], [0, 1, 0])
    mountNode(shelf, [2, 1, 1], [3, 0.5, 0])

    const world = buildFirstPersonColliderWorldFromRegistry()

    expect(world).not.toBeNull()
    expect(world?.bounds?.min.x).toBeCloseTo(-0.5)
    expect(world?.bounds?.max.x).toBeCloseTo(4)
    world?.dispose()
  })

  test('a walk waits for the edited registry and skips an undone build, even on reload', () => {
    registerColliderDefinition('column', ColumnNode, 'structure')
    const column = ColumnNode.parse({ id: 'column_walk' })
    setSceneNodes([column])
    mountNode(column, [1, 2, 1], [0, 1, 0])
    const root = sceneRegistry.nodes.get(column.id)!
    const doc = useScene.document
    const original = doc.snapshot()
    const worlds = [buildFirstPersonColliderWorldFromRegistry()!]
    let pending = 1
    const stop = watchColliderEdits(
      () => pending,
      () => worlds.push(buildFirstPersonColliderWorldFromRegistry()!),
      () => {
        throw new Error('Unexpected walk exit')
      },
    )
    const release = holdLiveFrame()
    const draw = () => {
      flushAfterViewerFrame()
      flushAfterViewerFrame()
    }
    try {
      doc.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.updateNode(column.id, { position: [3, 0, 0] }),
      )
      expect(worlds[0]?.revision).not.toEqual(doc.revision())
      draw()
      release()
      draw()
      expect(worlds).toHaveLength(1)
      pending = 0
      root.position.x = 3
      root.updateMatrixWorld(true)
      draw()
      expect(worlds.at(-1)?.revision).toEqual(doc.revision())
      expect(worlds.at(-1)?.bounds?.min.x).toBeCloseTo(2.5)
      doc.history.undo()
      flushAfterViewerFrame()
      doc.history.redo()
      flushAfterViewerFrame()
      expect(worlds).toHaveLength(2)
      draw()
      draw()
      expect(worlds).toHaveLength(3)
      expect(worlds.at(-1)?.revision).toEqual(doc.revision())
      doc.load(original)
      root.position.x = 0
      root.updateMatrixWorld(true)
      draw()
      expect(worlds.at(-1)?.bounds?.min.x).toBeCloseTo(-0.5)
      expect(worlds.at(-1)?.revision.epoch).not.toBe(worlds[0]?.revision.epoch)
      doc.load(original)
      stop()
      draw()
      expect(worlds).toHaveLength(4)
    } finally {
      release()
      stop()
      for (const world of worlds) world.dispose()
    }
  })

  test('pre-existing dirty marks do not block a walk but a changed node cannot reuse one', () => {
    registerColliderDefinition('column', ColumnNode, 'structure')
    const a = ColumnNode.parse({ id: 'column_first' })
    const b = ColumnNode.parse({ id: 'column_other' })
    setSceneNodes([a, b])
    const { dirtyNodes } = useScene.getState()
    dirtyNodes.add(b.id)
    let rebuilds = 0
    const stop = watchColliderEdits(
      (existing) => Number(!existing.has(b.id)),
      () => {
        rebuilds++
      },
      () => {
        throw new Error('Unexpected walk exit')
      },
    )
    try {
      for (const node of [a, b]) {
        useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
          tx.updateNode(node.id, { position: [1, 0, 0] }),
        )
        flushAfterViewerFrame()
        flushAfterViewerFrame()
        expect(rebuilds).toBe(1)
      }
    } finally {
      stop()
    }
  })

  test.each(['double', 'garage-rollup', 'garage-sectional', 'pocket'] as const)(
    '%s follows the displayed pose with the same leaf BVHs through open and close',
    (doorType) => {
      const door = DoorNode.parse({ id: 'door_dynamic', doorType, width: 2, height: 2.4 })
      setSceneNodes([door])
      mountRegistryGroup(door, [2, 1.2, 3])
      const leaves = buildDoorColliderMeshes()
      const meshes = leaves.get(door.id)!
      expect(meshes.length).toBe(doorType === 'double' ? 2 : 1)
      const trees = meshes.map((leaf) => leaf.geometry.boundsTree)
      const closed = meshes.map((leaf) => leaf.matrixWorld.clone())
      try {
        for (const amount of [0.5, 1, 0]) {
          useInteractive.getState().setDoorOpenState(door.id, {
            swingAngle: (amount * Math.PI) / 2,
            operationState: amount,
          })
          syncDoorColliderMeshes(leaves, door.id)
          for (const [index, leaf] of meshes.entries()) {
            expect(leaf.geometry.boundsTree).toBe(trees[index])
            expect(leaf.visible).toBe(doorType === 'double' || amount < 1)
            if (amount === 0) expect(leaf.matrixWorld.equals(closed[index]!)).toBe(true)
            if (doorType === 'double' && amount === 1) {
              const center = new Vector3().setFromMatrixPosition(leaf.matrixWorld)
              expect(center.x).toBeCloseTo(2 + (index === 0 ? -1 : 1) * (1 - door.frameThickness))
            }
            if (doorType.startsWith('garage') && amount === 0.5) {
              expect(leaf.matrixWorld.elements[5]).toBeGreaterThan(0)
              expect(leaf.matrixWorld.elements[5]).toBeLessThan(1)
            }
          }
        }
      } finally {
        useInteractive.getState().removeDoorOpenState(door.id)
        for (const leaf of meshes) {
          leaf.geometry.disposeBoundsTree?.()
          leaf.geometry.dispose()
        }
      }
    },
  )

  test('a floor-height window keeps its settled collision surface outside the wall BVH', () => {
    const window = WindowNode.parse({ id: 'window_collision', windowType: 'casement' })
    const column = ColumnNode.parse({ id: 'column_window_host' })
    registerColliderDefinition('column', ColumnNode, 'structure')
    setSceneNodes([window, column])
    mountNode(column, [1, 2, 1], [10, 1, 0])
    mountNode(window, [1, 2, 0.1], [0, 1, 0])
    const root = sceneRegistry.nodes.get(window.id)!
    sceneRegistry.nodes.get(column.id)!.add(root)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    const ray = new Raycaster(new Vector3(0, 1, -3), new Vector3(0, 0, 1))
    expect(ray.intersectObject(world.mesh, false)).toHaveLength(0)
    const closed = buildWindowColliderMesh(window.id)!
    expect(ray.intersectObject(closed, false).length).toBeGreaterThan(0)
    root.children[0]!.position.x = 2
    const open = buildWindowColliderMesh(window.id)!
    expect(ray.intersectObject(open, false)).toHaveLength(0)
    for (const mesh of [closed, open]) {
      mesh.geometry.disposeBoundsTree?.()
      mesh.geometry.dispose()
    }
    world.dispose()
  })

  test('keeps a procedural static body but excludes moving groups', () => {
    registerColliderDefinition('shelf', ShelfNode, 'furnish')
    const shelf = ShelfNode.parse({ id: 'shelf_motion_test' })
    setSceneNodes([shelf])
    mountNode(shelf, [1, 1, 1], [0, 0.5, 0])
    const root = sceneRegistry.nodes.get(shelf.id)!
    const motion = new Group()
    motion.userData.proceduralMotion = { nodeId: shelf.id, partId: 'drawer' }
    const movingMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial())
    movingMesh.position.set(5, 0.5, 0)
    motion.add(movingMesh)
    root.add(motion)
    root.updateMatrixWorld(true)

    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(world.bounds?.min.x).toBeCloseTo(-0.5)
    expect(world.bounds?.max.x).toBeCloseTo(0.5)
    world.dispose()
  })

  test('an idle joint tree collides with its static split parts, not its merged rest pose', () => {
    registerColliderDefinition('shelf', ShelfNode, 'furnish')
    const shelf = ShelfNode.parse({ id: 'shelf_rest_test' })
    setSceneNodes([shelf])
    mountRegistryGroup(shelf)
    const root = sceneRegistry.nodes.get(shelf.id)!
    const box = (x: number) => {
      const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial())
      mesh.position.set(x, 0.5, 0)
      return mesh
    }
    // The rest pose merges the body with the gate leaf at x = 5; the hidden split draws them apart.
    const rest = new Group()
    rest.userData.pascalProceduralRest = true
    rest.add(box(0), box(5))
    const split = new Group()
    split.userData.pascalProceduralSplit = true
    split.visible = false
    const motion = new Group()
    motion.userData.proceduralMotion = { nodeId: shelf.id, partId: 'gate' }
    motion.add(box(5))
    split.add(box(0), motion)
    root.add(rest, split)
    root.updateMatrixWorld(true)

    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(world.bounds?.min.x).toBeCloseTo(-0.5)
    expect(world.bounds?.max.x).toBeCloseTo(0.5)
    world.dispose()
  })

  test('standing clearance and floor hits survive a slab source joining and leaving a batch', () => {
    registerColliderDefinition('slab', SlabNode, 'structure', 'floor')
    const slab = SlabNode.parse({ id: 'slab_clearance_batch', polygon: [] })
    setSceneNodes([slab])
    mountNode(slab, [4, 0.2, 4], [0, 2, 0])
    const source = sceneRegistry.nodes.get(slab.id)!.children[0] as Mesh
    const raycaster = new Raycaster()
    for (const batched of [false, true, false]) {
      if (batched) hideFromScene(source, 'batched')
      else showInScene(source, 'batched')
      const world = buildFirstPersonColliderWorldFromRegistry()!
      expect(world).not.toBeNull()
      try {
        raycaster.set(new Vector3(0, 3, 0), new Vector3(0, -1, 0))
        raycaster.far = STAND_CLEARANCE
        expect(raycaster.intersectObject(world.mesh, false)[0]!.point.y).toBeCloseTo(2.1)
        raycaster.set(new Vector3(0, 1, 0), new Vector3(0, 1, 0))
        expect(raycaster.intersectObjects([world.mesh], false)[0]!.point.y).toBeCloseTo(1.9)
        raycaster.set(new Vector3(0, 2.5, 0), new Vector3(0, 1, 0))
        expect(raycaster.intersectObjects([world.mesh], false)).toHaveLength(0)
      } finally {
        world.dispose()
      }
    }
    source.geometry.dispose()
    ;(source.material as MeshBasicMaterial).dispose()
  })

  test('excludes ceiling surfaces so the walkthrough player passes through them', () => {
    registerColliderDefinition('column', ColumnNode, 'structure')
    registerColliderDefinition('ceiling', CeilingNode, 'structure', 'ceiling')

    const column = ColumnNode.parse({ id: 'column_test' })
    const ceiling = CeilingNode.parse({ id: 'ceiling_test', polygon: [] })
    setSceneNodes([column, ceiling])
    mountNode(column, [1, 2, 1], [0, 1, 0])
    // A wide ceiling at head height — if it were collected, bounds would span ±5.
    mountNode(ceiling, [10, 0.1, 10], [0, 2.5, 0])

    const world = buildFirstPersonColliderWorldFromRegistry()

    expect(world).not.toBeNull()
    // Bounds reflect only the 1×1 column; the ceiling contributed no geometry.
    expect(world?.bounds?.min.x).toBeCloseTo(-0.5)
    expect(world?.bounds?.max.x).toBeCloseTo(0.5)
    world?.dispose()
  })

  test('skips meshes hidden by an invisible ancestor (stale roof segment CSG)', () => {
    registerColliderDefinition('column', ColumnNode, 'structure')

    // Mirror the roof's segments-wrapper shape: the registered mesh's own
    // visible flag stays true while a hidden wrapper hides it at render
    // time. The collider must match the render, not the own-flag.
    const column = ColumnNode.parse({ id: 'column_test' })
    const visibleColumn = ColumnNode.parse({ id: 'column_visible', position: [3, 0, 0] })
    setSceneNodes([column, visibleColumn])

    const wrapper = new Group()
    wrapper.visible = false
    const hiddenMesh = new Mesh(new BoxGeometry(10, 2, 10), new MeshBasicMaterial())
    wrapper.add(hiddenMesh)
    wrapper.updateMatrixWorld(true)
    sceneRegistry.nodes.set(column.id, hiddenMesh)
    sceneRegistry.byType[column.type]!.add(column.id)

    mountNode(visibleColumn, [1, 2, 1], [3, 1, 0])

    const world = buildFirstPersonColliderWorldFromRegistry()

    expect(world).not.toBeNull()
    // Bounds reflect only the visible 1×1 column at x = 3; the 10×10 mesh
    // under the hidden wrapper contributed no geometry.
    expect(world?.bounds?.min.x).toBeCloseTo(2.5)
    expect(world?.bounds?.max.x).toBeCloseTo(3.5)
    world?.dispose()
  })

  test('leaves elevators to their dedicated dynamic collider meshes', () => {
    registerColliderDefinition('elevator', ElevatorNode, 'structure')

    const elevator = ElevatorNode.parse({ id: 'elevator_test' })
    setSceneNodes([elevator])
    mountNode(elevator, [2, 3, 2], [0, 1.5, 0])

    const world = buildFirstPersonColliderWorldFromRegistry()

    expect(world).toBeNull()
  })

  test('a clipped elevator batch never bakes a static wall across the moving doors', () => {
    registerColliderDefinition('elevator', ElevatorNode, 'structure')
    const elevator = ElevatorNode.parse({ id: 'elevator_clipped' })
    setSceneNodes([elevator])
    mountRegistryGroup(elevator)
    const clip = new ClippingGroup()
    const door = new Mesh(new BoxGeometry(2, 3, 0.1), new MeshBasicMaterial())
    door.userData.slotId = 'doors'
    clip.add(door)
    sceneRegistry.nodes.get(elevator.id)!.add(clip)
    for (const enabled of [true, false]) {
      clip.enabled = enabled
      expect(buildFirstPersonColliderWorldFromRegistry()).toBeNull()
    }
    door.geometry.dispose()
    door.material.dispose()
  })

  test('adds a fallback floor for a visible level with no slab', () => {
    const level = LevelNode.parse({ id: 'level_test', level: 0 })
    setSceneNodes([level])
    mountRegistryGroup(level)

    const world = buildFirstPersonColliderWorldFromRegistry()

    expect(world).not.toBeNull()
    expect(world?.bounds?.min.y).toBeCloseTo(-0.08)
    expect(world?.bounds?.max.y).toBeCloseTo(0)
    world?.dispose()
  })

  test('adds a fallback floor only for the lowest slab-less level in a building', () => {
    const building = BuildingNode.parse({
      id: 'building_test',
      children: ['level_ground', 'level_upper'],
    })
    const groundLevel = LevelNode.parse({
      id: 'level_ground',
      parentId: building.id,
      level: 0,
      height: 3,
    })
    const upperLevel = LevelNode.parse({
      id: 'level_upper',
      parentId: building.id,
      level: 1,
    })
    setSceneNodes([building, groundLevel, upperLevel])
    mountRegistryGroup(groundLevel)
    mountRegistryGroup(upperLevel, [0, 3, 0])

    const world = buildFirstPersonColliderWorldFromRegistry()

    expect(world).not.toBeNull()
    expect(world?.bounds?.min.y).toBeCloseTo(-0.08)
    expect(world?.bounds?.max.y).toBeCloseTo(0)
    world?.dispose()
  })

  test('adds a site ground collider so a spawn on bare ground has a floor', () => {
    const site = SiteNode.parse({ id: 'site_test' })
    setSceneNodes([site])
    mountRegistryGroup(site)

    const world = buildFirstPersonColliderWorldFromRegistry()

    expect(world).not.toBeNull()
    // Ground slab sits just below the site ground plane (y = 0).
    expect(world?.bounds?.min.y).toBeCloseTo(-0.08)
    expect(world?.bounds?.max.y).toBeCloseTo(0)
    // The ground collider extends far past the site polygon so stepping out of
    // the site boundary never drops the player below the ground plane.
    expect(world?.bounds?.min.x).toBeCloseTo(-1000)
    expect(world?.bounds?.max.x).toBeCloseTo(1000)
    expect(world?.bounds?.min.z).toBeCloseTo(-1000)
    expect(world?.bounds?.max.z).toBeCloseTo(1000)
    world?.dispose()
  })

  test('a sculpted site walks on its terrain instead of the flat ground slab', () => {
    const base = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
    const patch = flattenPatch(base, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, 2.5)
    const field = applyHeightPatch(base, patch as never)
    const site = SiteNode.parse({ id: 'site_test', terrain: encodeTerrainField(field) })
    setSceneNodes([site])
    mountRegistryGroup(site)

    const world = buildFirstPersonColliderWorldFromRegistry()
    expect(world).not.toBeNull()
    if (!world) return

    // The hill is in the collider: a flat slab would top out at 0.
    expect(world.bounds?.max.y).toBeCloseTo(2.5)
    // And it still reaches past the site so stepping out does not drop the player.
    expect(world.bounds?.min.x).toBeCloseTo(-1008)
    expect(world.bounds?.max.x).toBeCloseTo(1008)
    expect(world.bounds?.min.z).toBeCloseTo(-1008)
    expect(world.bounds?.max.z).toBeCloseTo(1008)

    // What the player actually stands on, on the plateau and off it.
    const raycaster = new Raycaster()
    const standOn = (x: number, z: number) => {
      raycaster.set(new Vector3(x, 500, z), new Vector3(0, -1, 0))
      return raycaster.intersectObject(world.mesh, false)[0]?.point.y ?? null
    }
    expect(standOn(3, 3)).toBeCloseTo(2.5, 4)
    expect(standOn(-3, -3)).toBeCloseTo(0, 4)

    world.dispose()
  })
})

// A door built from a script is drawn by its model: the leaves are the model's own and its `open`
// clip moves them. What the player is stopped by is a stand-in leaf box at the door's frame, and
// that box has to follow the door's own open state, not the native `operationState` the clip
// never touches.
describe('a door built from a script', () => {
  const source = {
    kind: 'script' as const,
    script: 'b'.repeat(64),
    artifact: 'a'.repeat(64),
    manifest: GeometryArtifactManifest.parse({
      bounds: { min: [-0.6, 0, -0.11], max: [0.6, 2.55, 0.11] },
      triangles: 12,
      animations: [{ name: 'open', duration: 1.3 }],
    }),
  }
  // The door mechanism's open state for a script: the first control toggle of the item.
  const mechanism = {
    verb: 'open',
    icon: 'door',
    has: (node: AnyNode) => Boolean((node as { source?: unknown }).source),
    isOn: (node: AnyNode, state: ReturnType<typeof useInteractive.getState>) =>
      Boolean(state.items[node.id as never]?.controlValues[0]),
    set: () => {},
  }

  function mountScriptedDoor(language: 'three' | 'bpy' = 'three', opens = {}) {
    registerNode({
      kind: 'door',
      schema: DoorNode,
      elementBase: true,
      schemaVersion: 3,
      category: 'structure',
      capabilities: { mechanism },
      ...opens,
    } as unknown as AnyNodeDefinition)
    registerColliderDefinition('column', ColumnNode, 'structure')
    const door = DoorNode.parse({
      id: 'door_shoji',
      doorType: 'sliding',
      width: 1.2,
      height: 2.55,
      source: { ...source, language },
    })
    const column = ColumnNode.parse({ id: 'column_far' })
    setSceneNodes([door, column])
    mountNode(column, [1, 2, 1], [10, 1, 0])
    // The door's registered group, as its renderer builds it: the compiled model under it, with
    // the agent's 1 m deep `cutout` box and two leaves.
    const group = new Group()
    group.position.set(0, 1.275, 0)
    const box = (name: string, size: [number, number, number], x: number, z: number) => {
      const mesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
      mesh.name = name
      mesh.position.set(x, 0, z)
      group.add(mesh)
    }
    box('cutout', [1.2, 2.55, 1], 0, 0)
    box('leaf_0', [0.5, 2.4, 0.02], -0.255, 0.025)
    box('leaf_1', [0.5, 2.4, 0.02], 0.255, -0.025)
    group.updateMatrixWorld(true)
    sceneRegistry.nodes.set(door.id, group)
    sceneRegistry.byType.door!.add(door.id)
    return door
  }

  /** Walk straight at the doorway from the front, at hip height: where the first thing is hit. */
  function firstHitAcrossDoorway() {
    const world = buildFirstPersonColliderWorldFromRegistry()
    if (!world) return null
    const raycaster = new Raycaster(new Vector3(0, 1, -3), new Vector3(0, 0, 1))
    const leaves = Array.from(buildDoorColliderMeshes().values()).flat()
    const hit = raycaster.intersectObjects([world.mesh, ...leaves], false)[0]
    for (const leaf of leaves) {
      leaf.geometry.disposeBoundsTree?.()
      leaf.geometry.dispose()
    }
    world.dispose()
    return hit ? { z: hit.point.z } : null
  }

  afterEach(() => {
    useInteractive.setState({ items: {} } as never)
    sceneRegistry.clear()
    nodeRegistry._reset()
    useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
  })

  test('a closed one stops the player at its leaf, not at the model’s cutout box', () => {
    mountScriptedDoor()
    useInteractive.setState({ items: { door_shoji: { controlValues: [false] } } } as never)

    const hit = firstHitAcrossDoorway()
    expect(hit).not.toBeNull()
    // the stand-in leaf is 0.06 m deep at the frame; the cutout would stop the player at z = -0.5
    expect(hit!.z).toBeCloseTo(-0.03, 3)
  })

  test('an open one can be walked through, and its cutout never collides', () => {
    mountScriptedDoor()
    useInteractive.setState({ items: { door_shoji: { controlValues: [true] } } } as never)

    expect(firstHitAcrossDoorway()).toBeNull()
  })
  test.each(['three', 'bpy'] as const)(
    'the whole world of a %s door of a kind that opens holds its leaf, as its mechanism has it',
    (language) => {
      mountScriptedDoor(language, OPENS)
      const ray = new Raycaster(new Vector3(0, 1, -3), new Vector3(0, 0, 1))
      const world = buildFirstPersonColliderWorldFromRegistry()!
      expect(ray.intersectObject(world.mesh, false)[0]?.point.z).toBeCloseTo(-0.03, 3)
      const house = world.mesh.geometry
      for (const open of [true, false]) {
        useInteractive.setState({ items: { door_shoji: { controlValues: [open] } } } as never)
        world.refreshOpenings()
        expect(ray.intersectObject(world.mesh, false).length > 0).toBe(!open)
      }
      expect(world.mesh.geometry).toBe(house)
      world.dispose()
    },
  )
  test('a Blender-built door toggles in place, including when nested under a static collider root', () => {
    const door = mountScriptedDoor('bpy')
    sceneRegistry.nodes.get('column_far')!.add(sceneRegistry.nodes.get(door.id)!)
    const world = buildFirstPersonColliderWorldFromRegistry()!
    const staticTree = world.mesh.geometry.boundsTree
    const doors = buildDoorColliderMeshes()
    const leaf = doors.get(door.id)![0]!
    const tree = leaf.geometry.boundsTree
    const ray = new Raycaster(new Vector3(0, 1, -3), new Vector3(0, 0, 1))
    expect(ray.intersectObject(world.mesh, false)).toHaveLength(0)
    for (const open of [false, true, false]) {
      useInteractive.setState({ items: { door_shoji: { controlValues: [open] } } } as never)
      syncDoorColliderMeshes(doors, door.id)
      expect(leaf.visible).toBe(!open)
      expect(leaf.geometry.boundsTree).toBe(tree)
      expect(world.mesh.geometry.boundsTree).toBe(staticTree)
      if (open) expect(ray.intersectObject(leaf, false)).toHaveLength(0)
      else expect(ray.intersectObject(leaf, false)[0]?.point.z).toBeCloseTo(-0.03, 3)
    }
    leaf.geometry.disposeBoundsTree?.()
    leaf.geometry.dispose()
    world.dispose()
  })
})

// The ground is a sheet across the lot, and under a house with a basement the sheet ran across the
// stairwell: a walker going down the stair met it at grade. The ground is drawn open over what the
// house covers (`coveredBelowGradeFootprints`), and the walker's ground is cut open over the same.
describe('a basement under the house', () => {
  afterEach(() => {
    sceneRegistry.clear()
    nodeRegistry._reset()
    useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
  })

  type Box = { size: [number, number, number]; at: [number, number, number] }

  function mountBoxes(node: AnyNode, boxes: Box[]) {
    const group = new Group()
    for (const { size, at } of boxes) {
      const mesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
      mesh.position.set(...at)
      group.add(mesh)
    }
    group.updateMatrixWorld(true)
    sceneRegistry.nodes.set(node.id, group)
    sceneRegistry.byType[node.type]!.add(node.id)
  }

  const rect = (x0: number, x1: number, z0: number, z1: number): Array<[number, number]> => [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ]
  const TREADS = 14
  const RISE = 0.2
  const FLOOR_G = 0.05
  const FLOOR_B = -2.95

  /**
   * An 8 m square house on a flat site (or a flat sculpted one) over a basement whose floor lies at
   * -2.95 m, its plan 1.3..6.7 × 1.4..6.6. The ground floor is a slab with the stairwell cut out of
   * it, and a stair of 14 treads, 0.2 m each, goes down along +x from x = 2 at z 3..4.
   */
  function house(sculpted: boolean) {
    registerColliderDefinition('slab', SlabNode, 'structure', 'floor')
    registerColliderDefinition('stair', StairNode, 'structure')
    const field = createTerrainField({ cols: 21, rows: 21, spacing: 1, origin: [-6, -6] })
    const site = SiteNode.parse({
      id: 'site_test',
      children: ['building_a'],
      ...(sculpted ? { terrain: encodeTerrainField(field) } : {}),
    })
    const building = BuildingNode.parse({
      id: 'building_a',
      parentId: site.id,
      children: ['level_b', 'level_g'],
    })
    const basement = LevelNode.parse({
      id: 'level_b',
      parentId: building.id,
      level: -1,
      baseElevation: -3,
      height: 3,
      children: ['slab_b'],
    })
    const ground = LevelNode.parse({
      id: 'level_g',
      parentId: building.id,
      level: 0,
      height: 3,
      children: ['slab_g'],
    })
    const slabB = SlabNode.parse({
      id: 'slab_b',
      parentId: basement.id,
      polygon: rect(1.3, 6.7, 1.4, 6.6),
      elevation: 0.05,
    })
    const slabG = SlabNode.parse({
      id: 'slab_g',
      parentId: ground.id,
      polygon: rect(0, 8, 0, 8),
      elevation: FLOOR_G,
    })
    const stair = StairNode.parse({ id: 'stair_a', parentId: basement.id })
    setSceneNodes([site, building, basement, ground, slabB, slabG, stair])
    mountRegistryGroup(site)
    mountBoxes(slabB, [{ size: [5.4, 0.1, 5.2], at: [4, FLOOR_B - 0.05, 4] }])
    // The ground floor around the stairwell (x 2..5.4, z 3..4).
    mountBoxes(slabG, [
      { size: [2, 0.1, 8], at: [1, FLOOR_G - 0.05, 4] },
      { size: [2.6, 0.1, 8], at: [6.7, FLOOR_G - 0.05, 4] },
      { size: [3.4, 0.1, 3], at: [3.7, FLOOR_G - 0.05, 1.5] },
      { size: [3.4, 0.1, 4], at: [3.7, FLOOR_G - 0.05, 6] },
    ])
    mountBoxes(
      stair,
      Array.from({ length: TREADS }, (_, i) => ({
        size: [0.3, RISE, 1] as [number, number, number],
        at: [2.15 + 0.3 * i, FLOOR_G - RISE * (i + 1) - RISE / 2, 3.5] as [number, number, number],
      })),
    )
  }

  const UP = new Vector3(0, 1, 0)
  /** The first upward-facing surface under (x, z), looking down from `from`. */
  function floorUnder(mesh: Mesh, x: number, z: number, from: number): number | null {
    const raycaster = new Raycaster()
    raycaster.set(new Vector3(x, from, z), new Vector3(0, -1, 0))
    const hit = raycaster
      .intersectObject(mesh, false)
      .find(
        (h) => !h.face || h.face.normal.clone().transformDirection(mesh.matrixWorld).dot(UP) > 0.2,
      )
    return hit ? hit.point.y : null
  }

  for (const sculpted of [false, true]) {
    describe(sculpted ? 'on sculpted ground' : 'on flat ground', () => {
      test('a walker goes down the stair from the ground floor to the basement', () => {
        house(sculpted)
        const world = buildFirstPersonColliderWorldFromRegistry()!
        expect(world).not.toBeNull()

        // Eye-level search from half a metre over the floor the walker stands on, a step at a time
        // along the stair's run: the floor found is the next one he stands on.
        let floor = floorUnder(world.mesh, 1, 3.5, 3)!
        expect(floor).toBeCloseTo(FLOOR_G, 6)
        const floors = [floor]
        for (let x = 1.1; x < 6.5; x += 0.1) {
          floor = floorUnder(world.mesh, x, 3.5, floor + 0.5) ?? Number.NaN
          floors.push(floor)
        }
        // He never stands on the ground sheet (0 m) once past the stairwell's edge, and ends on
        // the basement's floor; no step is deeper than a tread.
        expect(Math.min(...floors)).toBeCloseTo(FLOOR_B, 6)
        for (let i = 1; i < floors.length; i += 1)
          expect(floors[i - 1]! - floors[i]!).toBeLessThanOrEqual(RISE + 1e-6)
        world.dispose()
      })

      test('the ground is open over the part of the basement the house covers, and closed past it', () => {
        house(sculpted)
        const world = buildFirstPersonColliderWorldFromRegistry()!
        // Under the ground floor's slab, looking down from just under it: the ground sheet is
        // there outside the basement's plan and gone inside it, where the basement's floor is.
        const under = (x: number, z: number) => floorUnder(world.mesh, x, z, FLOOR_G - 0.03)
        expect(under(1.2, 5)).toBeCloseTo(0, 6)
        expect(under(1.4, 5)).toBeCloseTo(FLOOR_B, 6)
        expect(under(6.6, 5)).toBeCloseTo(FLOOR_B, 6)
        expect(under(6.8, 5)).toBeCloseTo(0, 6)
        expect(under(4, 1.3)).toBeCloseTo(0, 6)
        expect(under(4, 1.5)).toBeCloseTo(FLOOR_B, 6)
        // Outside the house: the garden is walked on as before.
        expect(floorUnder(world.mesh, 12, 5, 3)).toBeCloseTo(0, 6)
        expect(floorUnder(world.mesh, -3, -3, 3)).toBeCloseTo(0, 6)
        world.dispose()
      })
    })
  }
})

test('walkthrough colliders include lazy compiled geometry at its preview position', async () => {
  const { ElementNode } = await import('@pascal-app/core')
  const { RenderCompiler } = await import('../../../engine/compiler/render-compiler')
  const { Matrix4 } = await import('three')
  const node = ElementNode.parse({
    id: 'element_collider',
    containedIn: 'level_compiled_proto',
    parentId: 'level_compiled_proto',
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  registerColliderDefinition('element', ElementNode, 'structure')
  const building = BuildingNode.parse({
    id: 'building_compiled',
    children: ['level_compiled_proto', 'level_compiled_copy'],
  })
  const proto = LevelNode.parse({
    id: 'level_compiled_proto',
    parentId: building.id,
    level: 0,
    height: 8,
    children: [node.id],
  })
  const copy = LevelNode.parse({
    id: 'level_compiled_copy',
    parentId: building.id,
    level: 1,
    instanceOf: { prototypeLevelId: proto.id, rotationDeg: 90, mirrorAxis: 'x' },
  })
  setSceneNodes([building, proto, copy, node])
  const compiler = new RenderCompiler(new Group())
  const geometry = new BoxGeometry()
  const material = new MeshBasicMaterial()
  const revision = { epoch: 'collider', sequence: 1 }
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  try {
    compiler.apply({
      revision,
      upsert: [
        {
          key: node.id,
          address: node.id,
          nodeId: node.id,
          storeyId: '',
          geometryHash: 'box',
          material,
          matrix: new Matrix4(),
          part: {
            partId: 'body',
            materialSlot: 'body',
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            positions: geometry.attributes.position!.array as Float32Array,
            normals: geometry.attributes.normal!.array as Float32Array,
            indices: geometry.index!.array as Uint16Array,
          },
        },
      ],
    })
    expect(sceneRegistry.nodes.get(node.id)!.children).toHaveLength(0)
    compiler.preview(node.id, new Matrix4().makeTranslation(4, 0, 0))
    const lease = acquireWalkColliderCells(undefined)
    const landing = new Vector3(0, 9, 4)
    const above = new Raycaster(landing, new Vector3(0, -1, 0), 0, 2)
    try {
      const streamed = lease.stream.ensurePositionReady(landing)!
      expect(above.intersectObjects(streamed.meshes!)[0]?.point.y).toBeCloseTo(8.5)
    } finally {
      lease.release()
    }
    const world = buildFirstPersonColliderWorldFromRegistry()!
    expect(world).not.toBeNull()
    try {
      expect(above.intersectObject(world.mesh)[0]?.point.y).toBeCloseTo(8.5)
      const ray = new Raycaster(new Vector3(4, 0, 5), new Vector3(0, 0, -1))
      expect(ray.intersectObject(world.mesh)[0]!.distance).toBeCloseTo(4.5)
    } finally {
      world.dispose()
    }
  } finally {
    compiler.clear()
    geometry.dispose()
    material.dispose()
  }
})

test('ignores zero-extent placeholder walls and invalidates cached world on wall and node rebuild signals', () => {
  registerColliderDefinition('wall', WallNode, 'structure', 'wall')
  registerColliderDefinition('column', ColumnNode, 'structure')
  const site = SiteNode.parse({ id: 'site_rebuild_test' })
  const level = LevelNode.parse({ id: 'level_rebuild_test', parentId: site.id })
  const wall = WallNode.parse({
    id: 'wall_rebuild_test',
    parentId: level.id,
    start: [-3, 0],
    end: [3, 0],
  })
  const col = ColumnNode.parse({
    id: 'column_rebuild_test',
    parentId: level.id,
    position: [5, 0, 5],
  })
  setSceneNodes([site, level, wall, col])
  mountRegistryGroup(site)
  mountRegistryGroup(level)

  const placeholderGeo = new BufferGeometry()
  placeholderGeo.userData.placeholder = true
  placeholderGeo.setAttribute('position', new Float32BufferAttribute(new Float32Array(9), 3))
  const wallMesh = new Mesh(placeholderGeo, new MeshBasicMaterial())
  sceneRegistry.nodes.set(wall.id, wallMesh)
  sceneRegistry.byType.wall!.add(wall.id)
  mountNode(col, [1, 2, 1], [5, 1, 5])

  const take = () => {
    const lease = acquireFirstPersonColliderWorld()
    lease.release()
    return lease.world
  }

  try {
    const initial = take()
    expect(initial).not.toBeNull()
    const originHit = new Raycaster(new Vector3(0, 5, 0), new Vector3(0, -1, 0)).intersectObject(
      initial!.mesh,
    )
    expect(originHit[0]!.point.y).toBeCloseTo(0, 4)

    wallMesh.geometry.dispose()
    wallMesh.geometry = new BoxGeometry(6, 3, 0.2).translate(0, 1.5, 0)
    expect(take()).toBe(initial)

    notifyWallRebuilt(wall.id)
    const afterWall = take()
    expect(afterWall).not.toBe(initial)
    const wallHit = new Raycaster(new Vector3(0, 1.5, 2), new Vector3(0, 0, -1)).intersectObject(
      afterWall!.mesh,
    )
    expect(wallHit.length).toBeGreaterThan(0)
    expect(wallHit[0]!.point.z).toBeCloseTo(0.1, 4)

    notifyNodeGeometryRebuilt(col.id)
    expect(take()).not.toBe(afterWall)
  } finally {
    wallMesh.geometry.dispose()
    ;(wallMesh.material as MeshBasicMaterial).dispose()
  }
})

describe('Phase 2 Round 2 collider sync & invalidation regressions', () => {
  afterEach(() => {
    sceneRegistry.clear()
    nodeRegistry._reset()
    useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
  })

  test('syncDoorColliderMeshes replaces obsolete leaves on door resize/type switch and prunes openings or hidden doors', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const site = SiteNode.parse({ id: 'site_door_sync' })
    const level = LevelNode.parse({ id: 'level_door_sync', parentId: site.id })
    const single = DoorNode.parse({
      id: 'door_sync_test',
      parentId: level.id,
      width: 1,
      height: 2.1,
      frameThickness: 0.05,
      doorType: 'hinged',
    })
    const root = new Group()
    root.position.set(0, 1.05, 0)
    root.updateMatrixWorld(true)
    const colliders = new Map<DoorNode['id'], Mesh[]>()

    try {
      setSceneNodes([site, level, single])
      mountRegistryGroup(site)
      mountRegistryGroup(level)
      sceneRegistry.nodes.set(single.id, root)
      sceneRegistry.byType.door!.add(single.id)

      expect(syncDoorColliderMeshes(colliders, single.id)).toBe(true)
      const initialLeaves = colliders.get(single.id)!
      expect(initialLeaves).toHaveLength(1)
      initialLeaves[0]!.geometry.computeBoundingBox()
      expect(initialLeaves[0]!.geometry.boundingBox!.getSize(new Vector3()).x).toBeCloseTo(0.9, 4)

      const doubleDoor = DoorNode.parse({
        ...single,
        width: 2,
        doorType: 'double',
      })
      setSceneNodes([site, level, doubleDoor])
      expect(syncDoorColliderMeshes(colliders, doubleDoor.id)).toBe(true)
      const doubleLeaves = colliders.get(doubleDoor.id)!
      expect(doubleLeaves).toHaveLength(2)
      doubleLeaves[0]!.geometry.computeBoundingBox()
      expect(doubleLeaves[0]!.geometry.boundingBox!.getSize(new Vector3()).x).toBeCloseTo(0.95, 4)

      const openPassage = DoorNode.parse({ ...doubleDoor, openingKind: 'opening' })
      setSceneNodes([site, level, openPassage])
      expect(syncDoorColliderMeshes(colliders, openPassage.id)).toBe(true)
      expect(colliders.has(openPassage.id)).toBe(false)

      setSceneNodes([site, level, doubleDoor])
      expect(syncDoorColliderMeshes(colliders, doubleDoor.id)).toBe(true)
      expect(colliders.get(doubleDoor.id)).toHaveLength(2)

      const hiddenDoor = DoorNode.parse({ ...doubleDoor, visible: false })
      setSceneNodes([site, level, hiddenDoor])
      expect(syncDoorColliderMeshes(colliders, hiddenDoor.id)).toBe(true)
      expect(colliders.has(hiddenDoor.id)).toBe(false)
    } finally {
      for (const leaves of colliders.values()) {
        for (const leaf of leaves) {
          leaf.geometry.disposeBoundsTree?.()
          leaf.geometry.dispose()
        }
      }
      restoreRegistry()
    }
  })

  test('skips static BVH invalidation for dedicated shuttered windows and notifies on registry deletion', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    registerColliderDefinition('column', ColumnNode, 'structure')
    registerColliderDefinition('window', WindowNode, 'structure')
    const site = SiteNode.parse({ id: 'site_shutter_cache' })
    const level = LevelNode.parse({ id: 'level_shutter_cache', parentId: site.id })
    const col = ColumnNode.parse({
      id: 'column_static_shutter',
      parentId: level.id,
      position: [4, 0, 4],
    })
    const win = WindowNode.parse({
      id: 'window_roller_cache',
      parentId: level.id,
      rollerShutter: 'box',
      rollerShutterOpen: 0,
      position: [0, 1.4, -2],
    })

    const notices: Array<{ nodeId?: string; kind?: string }> = []
    const unsub = subscribeFirstPersonColliderInvalidation((nodeId, kind) =>
      notices.push({ nodeId, kind }),
    )

    try {
      setSceneNodes([site, level, col, win])
      mountRegistryGroup(site)
      mountRegistryGroup(level)
      mountNode(col, [1, 2, 1], [4, 1, 4])
      mountNode(win, [1.2, 1.4, 0.2], [0, 1.4, -2])

      const take = () => {
        const lease = acquireFirstPersonColliderWorld()
        lease.release()
        return lease.world
      }

      const initial = take()
      expect(initial).not.toBeNull()
      for (let i = 0; i < 4; i++) {
        notifyNodeGeometryRebuilt(win.id, false)
        expect(take()).toBe(initial)
      }

      notices.length = 0
      sceneRegistry.nodes.delete(col.id)
      expect(notices.some((entry) => entry.kind === 'registry')).toBe(true)
      expect(take()).not.toBe(initial)
    } finally {
      unsub()
      restoreRegistry()
    }
  })

  test('baked mirrored slabs and rebuilt walls resolve embedded capsules outward through buildFirstPersonColliderWorldFromRegistry', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    registerColliderDefinition('slab', SlabNode, 'structure')
    registerColliderDefinition('wall', WallNode, 'structure')

    const slab = SlabNode.parse({ id: 'slab_mirror_test', polygon: [] })
    const makeSlabMesh = (scaleX: number) => {
      const group = new Group()
      const mesh = new Mesh(new BoxGeometry(10, 0.3, 10), new MeshBasicMaterial())
      group.add(mesh)
      group.scale.set(scaleX, 1, 1)
      group.updateMatrixWorld(true)
      return { group, mesh }
    }

    const unmirroredSlab = makeSlabMesh(1)
    const mirroredSlab = makeSlabMesh(-1)
    const wall = WallNode.parse({ id: 'wall_embed_test', start: [0, -5], end: [0, 5] })
    const makeWallMesh = (scaleX: number) => {
      const group = new Group()
      const mesh = new Mesh(new BoxGeometry(0.3, 3, 10), new MeshBasicMaterial())
      mesh.position.set(0, 1.5, 0)
      group.add(mesh)
      group.scale.set(scaleX, 1, 1)
      group.updateMatrixWorld(true)
      return { group, mesh }
    }
    const unmirroredWall = makeWallMesh(1)
    const mirroredWall = makeWallMesh(-1)

    try {
      const zeroVel = new Vector3(0, 0, 0)
      for (const [label, entry] of [
        ['unmirroredSlab', unmirroredSlab],
        ['mirroredSlab', mirroredSlab],
      ] as const) {
        sceneRegistry.clear()
        setSceneNodes([slab])
        sceneRegistry.nodes.set(slab.id, entry.group)
        sceneRegistry.byType.slab!.add(slab.id)
        const world = buildFirstPersonColliderWorldFromRegistry()
        expect(world).not.toBeNull()
        const pos = new Vector3(0, 0.14, 0)
        for (let i = 1; i <= 120; i++) {
          stepCapsuleWithBvhCollisions({
            position: pos,
            velocity: zeroVel,
            colliderMeshes: [world!.mesh],
            capsuleRadius: 0.25,
            capsuleLength: 0.8,
            delta: 1 / 60,
          })
          if (i === 1 || i === 2 || i === 120) {
            expect(pos.y, `${label} frame ${i}`).toBeCloseTo(0.8, 3)
          }
        }
        world!.dispose()
      }

      for (const [label, entry] of [
        ['unmirroredWall', unmirroredWall],
        ['mirroredWall', mirroredWall],
      ] as const) {
        sceneRegistry.clear()
        setSceneNodes([wall])
        sceneRegistry.nodes.set(wall.id, entry.group)
        sceneRegistry.byType.wall!.add(wall.id)
        const world = buildFirstPersonColliderWorldFromRegistry()
        expect(world).not.toBeNull()
        const pos = new Vector3(0.14, 1.2, 0)
        for (let i = 1; i <= 120; i++) {
          stepCapsuleWithBvhCollisions({
            position: pos,
            velocity: zeroVel,
            colliderMeshes: [world!.mesh],
            capsuleRadius: 0.25,
            capsuleLength: 0.8,
            delta: 1 / 60,
          })
          if (i === 1 || i === 2 || i === 120) {
            expect(pos.x, `${label} frame ${i}`).toBeCloseTo(0.4, 3)
          }
        }
        world!.dispose()
      }
    } finally {
      for (const { mesh } of [unmirroredSlab, mirroredSlab, unmirroredWall, mirroredWall]) {
        mesh.geometry.dispose()
        ;(mesh.material as MeshBasicMaterial).dispose()
      }
      restoreRegistry()
    }
  })
})
