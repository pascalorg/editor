import { useScene } from '@pascal-app/core'
import * as THREE from 'three'
import type { SerializedBVH } from 'three-mesh-bvh'
import type { RenderCompiler } from '../../../engine/compiler/render-compiler'
import { createLease } from '../../../engine/residency'
import type {
  FrameWorkBudget,
  Lease,
  SceneEpoch,
  SupportBounds,
} from '../../../engine/stream-contracts'
import {
  COLLIDER_MATERIAL,
  cloneWorldGeometry,
  createColliderMesh,
  extractTriangles,
  VERTICES_PER_SLICE,
} from './collider-geometry'
import { type ColliderSource, indexColliderSources, queryColliderSources } from './collider-sources'
import { CollisionIndex, walkColliderRaycast } from './collision-index'
import { furnishColliderGeometry } from './furnish-proxy'
import { LEVEL_FALLBACK_FLOOR_THICKNESS } from './ground-colliders'
import {
  DOWN,
  isSpawnFloorHit,
  RAYCAST_CLEARANCE,
  SPAWN_EYE_HEIGHT,
  type WalkWorld,
  withinWalkCoverage,
} from './walk-world'

type Shape = {
  extraction?: Generator<boolean, THREE.BufferGeometry | null>
  mesh?: THREE.Mesh | null
  pending?: THREE.BufferGeometry
  asked?: number
  result?: { tree?: SerializedBVH }
}

const supportSize = new THREE.Vector3(32, 12, 32)
/** What the first step needs. Smaller than `innerSize`, so that the rest is asked for right after. */
const entrySize = new THREE.Vector3(14, 12, 14)
/** Milliseconds a walker waits for a worker: a scene that streams in has them busy for half a minute. */
const PATIENCE = 200
const guard = new THREE.Box3()
const innerSize = new THREE.Vector3(16, 6, 16)
const supportBox = (position: THREE.Vector3, size = supportSize) =>
  new THREE.Box3().setFromCenterAndSize(position, size)

/** Only shapes intersecting a requested region are extracted. A snapshot is
 * published after every hit in that region has a complete collision BVH. */
export function createColliderStream(workers: RenderCompiler['workers']) {
  const index = new CollisionIndex<ColliderSource>()
  const owned = new Set<THREE.BufferGeometry>()
  const sources = indexColliderSources(useScene.getState().nodes, index, owned)
  const shapes = new Map<THREE.BufferGeometry | ColliderSource, Map<string, Shape>>()
  const entryFocus = new THREE.Vector3()
  let [disposed, indexed, takeover, answered, busy] = [false, false, false, false, false]
  let pumped = Infinity
  let snapshot: WalkWorld | null = null
  let active: ReturnType<typeof request> | undefined
  const requests = new Set<ReturnType<typeof request>>()
  const pins = new Set<Lease>()

  function publish(shape: Shape, geometry: THREE.BufferGeometry, tree?: SerializedBVH) {
    owned.add(geometry)
    shape.mesh = createColliderMesh(geometry, tree)
    shape.pending = undefined
    shape.result = undefined
  }

  function* placement(
    source: ColliderSource,
    matrix: THREE.Matrix4,
    onFoot: boolean,
  ): Generator<boolean, THREE.Mesh | null> {
    const key = source.geometry ?? source
    let variants = shapes.get(key)
    if (!variants) {
      variants = new Map()
      shapes.set(key, variants)
    }
    // The float sensor needs a positive rigid frame. Bake only the exceptional
    // linear transform, leaving translation (including every storey offset) out.
    const e = matrix.elements
    const rigid =
      Math.abs(matrix.determinant() - 1) < 1e-8 &&
      [0, 4, 8].every((i) => Math.abs(Math.hypot(e[i]!, e[i + 1]!, e[i + 2]!) - 1) < 1e-8)
    const linear = rigid ? new THREE.Matrix4() : matrix.clone().setPosition(0, 0, 0)
    const variant = (source.furnish ? 'f' : 's') + (rigid ? '' : linear.elements.join(','))
    let shape = variants.get(variant)
    if (!shape) {
      shape = {}
      variants.set(variant, shape)
      const sourceGeometry = source.geometry
      if (
        sourceGeometry &&
        (sourceGeometry.index?.count ?? sourceGeometry.getAttribute('position').count) >
          4 * VERTICES_PER_SLICE
      )
        shape.extraction = extractTriangles(sourceGeometry, linear)
      else shape.extraction = source.extract?.()
    }
    // A request that has been cancelled may have left the shape half extracted.
    while (shape.mesh === undefined && !shape.pending) {
      let geometry: THREE.BufferGeometry | null
      if (shape.extraction) {
        const part = shape.extraction.next()
        if (!part.done) {
          yield true
          continue
        }
        geometry = part.value
        shape.extraction = undefined
      } else if (source.geometry) {
        const input = new THREE.Mesh(source.geometry, COLLIDER_MATERIAL)
        input.matrixWorld.copy(linear)
        geometry = source.furnish ? furnishColliderGeometry(input) : cloneWorldGeometry(input)
      } else geometry = source.build!()
      if (!geometry) shape.mesh = null
      else {
        geometry.userData.openTerrainSurface = !!source.terrain
        const positions = geometry.getAttribute('position').array as Float32Array
        const here = takeover || (onFoot && (busy || !snapshot))
        if (!workers || workers.available === false || (here && positions.length <= 18_432)) {
          publish(shape, geometry)
        } else {
          if (!geometry.boundingBox) geometry.computeBoundingBox()
          const { min, max } = geometry.boundingBox!
          owned.add(geometry)
          shape.pending = geometry
          shape.asked = performance.now()
          const job = shape
          const finish = (tree?: SerializedBVH) => {
            if (disposed) return
            if (job.pending === geometry) job.result = { tree }
            else if (owned.delete(geometry)) geometry.dispose()
          }
          void workers
            .run({
              kind: 'bvh',
              part: {
                partId: 'walk-shape',
                materialSlot: '',
                bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
                positions,
                normals: geometry.getAttribute('normal').array as Float32Array,
              },
            })
            .then(
              (result) => finish(result.bvh),
              () => finish(),
            )
        }
      }
    }
    while (shape.pending) {
      if (shape.result) publish(shape, shape.pending, shape.result.tree)
      else if (takeover && shape.pending.getAttribute('position').count <= 6144)
        publish(shape, shape.pending.clone())
      else if (onFoot && performance.now() - shape.asked! > PATIENCE) {
        busy = true
        publish(shape, shape.pending.clone())
      } else yield false
    }
    if (!shape.mesh) return null
    const mesh = new THREE.Mesh(shape.mesh.geometry, COLLIDER_MATERIAL)
    mesh.userData = { ...shape.mesh.userData }
    mesh.raycast = walkColliderRaycast
    mesh.matrixAutoUpdate = false
    if (rigid) mesh.matrix.copy(matrix)
    else mesh.matrix.copyPosition(matrix)
    mesh.updateMatrixWorld(true)
    return mesh
  }

  function* prepare(
    box: THREE.Box3,
    spawnColumn: boolean,
    landing: boolean,
    onFoot: boolean,
  ): Generator<boolean, WalkWorld | null> {
    const focus = box.getCenter(new THREE.Vector3())
    if (spawnColumn && !index.bounds.isEmpty()) {
      const ray = new THREE.Raycaster()
      const column = new THREE.Box3()
      for (const point of [focus, index.bounds.getCenter(new THREE.Vector3())]) {
        column.min.set(point.x, index.bounds.min.y, point.z)
        column.max.set(point.x, index.bounds.max.y, point.z)
        let floor = -Infinity
        for (const hit of queryColliderSources(index, column)) {
          yield true
          if (!hit) continue
          const mesh = yield* placement(hit.source, hit.matrix, onFoot)
          if (!mesh) continue
          const top = mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld).max.y
          ray.set(new THREE.Vector3(point.x, top + RAYCAST_CLEARANCE, point.z), DOWN)
          const surface = ray.intersectObject(mesh, false).find(isSpawnFloorHit)
          if (surface && surface.point.y > floor) {
            floor = surface.point.y
            column.min.y = floor
          }
        }
        if (Number.isFinite(floor)) {
          focus.set(point.x, floor + SPAWN_EYE_HEIGHT, point.z)
          box.setFromCenterAndSize(focus, supportSize)
          break
        }
      }
    }
    const meshes: THREE.Mesh[] = []
    const bounds = new THREE.Box3()
    const floorRay = landing
      ? new THREE.Raycaster(focus, DOWN, 0, SPAWN_EYE_HEIGHT + LEVEL_FALLBACK_FLOOR_THICKNESS)
      : null
    let supported = !floorRay
    const add = (mesh: THREE.Mesh | null) => {
      if (!mesh) return
      meshes.push(mesh)
      bounds.union(mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld))
      if (floorRay && !supported)
        supported = floorRay.intersectObject(mesh, false).some(isSpawnFloorHit)
    }
    // Start several independent worker jobs before waiting for a reply.
    // Limit outstanding reads and check the frame budget between hits.
    const waiting: ReturnType<typeof placement>[] = []
    for (const hit of queryColliderSources(index, box)) {
      yield true
      if (!hit) continue
      const task = placement(hit.source, hit.matrix, onFoot)
      // A dense shape yields in its extraction as well. Go on until it waits on the worker.
      let result = task.next()
      while (!result.done && result.value) {
        yield true
        result = task.next()
      }
      if (result.done) add(result.value)
      else waiting.push(task)
      if (waiting.length >= 8) add(yield* waiting.shift()!)
    }
    for (const task of waiting) {
      yield true
      add(yield* task)
    }
    if (!meshes.length || !supported) return null
    bounds.min.x = index.bounds.min.x
    bounds.max.x = index.bounds.max.x
    bounds.min.z = index.bounds.min.z
    bounds.max.z = index.bounds.max.z
    return { mesh: meshes[0]!, meshes, bounds, coverage: box, dispose }
  }

  function request(
    box: THREE.Box3,
    generation: number,
    { spawnColumn = false, landing = false, onFoot = false },
  ) {
    const lease = createLease(generation, () => {
      requests.delete(ticket)
      pins.delete(ticket)
    })
    const ticket = Object.assign(lease, {
      work: prepare(box, spawnColumn, landing, onFoot),
      box,
      world: null as WalkWorld | null,
    })
    if (disposed) ticket.cancel()
    else {
      pins.add(ticket)
      requests.add(ticket)
    }
    return ticket
  }

  function acquireSupport(bounds: SupportBounds | THREE.Vector3, epoch: SceneEpoch) {
    const box =
      bounds instanceof THREE.Vector3
        ? supportBox(bounds)
        : new THREE.Box3(new THREE.Vector3(...bounds.min), new THREE.Vector3(...bounds.max))
    const ticket = request(box, epoch.generation, { landing: bounds instanceof THREE.Vector3 })
    return Object.assign(ticket, {
      prepare(budget?: FrameWorkBudget) {
        if (requests.has(ticket)) pump(budget)
      },
      activate() {
        if (disposed || !ticket.isReady || !ticket.world) return null
        active?.cancel()
        active = undefined
        snapshot = ticket.world
        box.getCenter(entryFocus)
        return snapshot
      },
    })
  }

  function pump(budget?: FrameWorkBudget, now = performance.now()) {
    // Nobody can take a step before the first snapshot: it has its share of the frame, budget or not.
    const share = snapshot ? 4 : Math.min(100, Math.max(8, (now - pumped) / 4))
    const deadline = now + share
    const opening = pumped === Infinity
    // Steps are cheap: past the first call, it is the share that ends them.
    let remaining = budget || !opening ? 512 * Math.max(8, share) : 512
    pumped = now
    const shared = !budget || (!snapshot && !opening)
    const admit = () =>
      --remaining >= 0 && ((shared && performance.now() < deadline) || !!budget?.tryStart('walk'))
    while (!indexed && admit()) indexed = !!sources.next().done
    if (!indexed) return
    for (const ticket of requests) {
      while (admit()) {
        const next = ticket.work.next()
        if (!next.done) {
          if (!next.value) break
          continue
        }
        requests.delete(ticket)
        answered = true
        ticket.world = next.value
        if (ticket.world) ticket.resolve()
        else ticket.fail(new Error('No collision geometry at destination'))
        break
      }
    }
  }

  function needsUpdate(position: THREE.Vector3) {
    return !snapshot?.coverage?.containsBox(guard.setFromCenterAndSize(position, innerSize))
  }

  function advance(
    position: THREE.Vector3,
    spawnColumn: boolean,
    budget?: FrameWorkBudget,
    requireLanding = false,
  ) {
    if (disposed) return null
    const first = snapshot || spawnColumn || !requireLanding ? supportSize : entrySize
    if (!active && needsUpdate(position))
      active = request(supportBox(position, first), 0, {
        spawnColumn,
        landing: requireLanding,
        onFoot: requireLanding || !!snapshot,
      })
    // Its shapes are looked up once all are indexed: by then the walker may be elsewhere.
    else if (active && !indexed) active.box.copy(supportBox(position, first))
    if (requests.size) pump(budget)
    if (active) {
      // What there is holds whoever has just landed on it, until more of it is there.
      if (!active.isReady && !active.signal.aborted)
        return snapshot && withinWalkCoverage(snapshot, position) ? snapshot : null
      if (active.world || !snapshot) snapshot = active.world
      active.box.getCenter(entryFocus)
      active.release()
      active = undefined
    }
    return snapshot
  }

  /** Small standalone hosts can finish a bounded slice during their input event.
   * The engine's destinations never take a pending worker's shape over synchronously. */
  function ensurePositionReady(position: THREE.Vector3) {
    takeover = true
    try {
      if (active && !active.box.containsPoint(position)) {
        active.cancel()
        active = undefined
      }
      const world = advance(position, false, undefined, true)
      if (!world || !withinWalkCoverage(world, position)) return null
      // An existing snapshot can cover both stops while the new landing is
      // a void. Coverage alone only proves that extraction finished.
      const support = new THREE.Raycaster(
        position,
        DOWN,
        0,
        SPAWN_EYE_HEIGHT + LEVEL_FALLBACK_FLOOR_THICKNESS,
      )
      if (!support.intersectObjects(world.meshes ?? [world.mesh], false).some(isSpawnFloorHit))
        return null
      return world
    } finally {
      takeover = false
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    sources.return(undefined)
    for (const ticket of pins) ticket.cancel()
    for (const geometry of owned) {
      geometry.disposeBoundsTree?.()
      geometry.dispose()
    }
    owned.clear()
    shapes.clear()
  }
  return {
    advance,
    ensurePositionReady,
    acquireSupport,
    needsUpdate,
    dispose,
    entryFocus,
    get pending() {
      return !indexed || requests.size > 0
    },
    /** Nothing asked of it has been answered yet. */
    get building() {
      return !answered
    },
    /** The last answer was that there is nothing here to collide with. */
    get empty() {
      return answered && !snapshot && !active
    },
    /** There is ground here for someone to stand on. */
    get standing() {
      return !!snapshot
    },
  }
}
