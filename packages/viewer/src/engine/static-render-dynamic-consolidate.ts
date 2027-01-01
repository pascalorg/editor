import {
  Box3,
  type BufferGeometry,
  DynamicDrawUsage,
  InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  type Object3D,
  StaticDrawUsage,
} from 'three'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { bindSurfaceDepth } from '../lib/surface-depth'
import { classifyMaterial, displacementPad } from './static-render-merge'
import { nativeDrawCount } from './static-render-mesh-classify'
import {
  COLOR_LAYERS,
  type CullableMesh,
  dispatchObjectDispose,
  POSE_ROTATION_FRAMES,
  versionOf,
} from './static-render-types'

const SHADOW_ONLY_MASK = 1 << SHADOW_ONLY_LAYER
const MIN_POOLED_SOURCES = 2
/** Frames a source must stay unchanged before it is pooled, so loading visuals never churn. */
const SETTLE_FRAMES = 1
/** Frames before a source that could not be pooled as it stood is looked at again. */
const RETRY_FRAMES = 30
/**
 * The first draw of an instanced mesh can compile a pipeline, so a moving view gets a few per
 * frame. At rest and while a motion starts, everything is built before the frames that count.
 */
const STEADY_BUDGET = { adoptMs: 1.5, laneBuilds: 4 }
const RAMP_BUDGET = { adoptMs: 6, laneBuilds: 24 }
const MAX_INSTANCES_PER_SOURCE = 1024
const MIN_LANE_CAPACITY = 16
const IDLE_FRAMES = 120
/** A source that changed this often moves on its own, so no frame waits for it to settle. */
const RESTLESS_CHANGES = 8
const LIVE_FLAGS = [
  'dynamicPart',
  'itemHasAnimations',
  'selected',
  'hovered',
  'editing',
  'compilerProxy',
  'excludeFromCapture',
  'ringDitherFade',
  'preview',
] as const
const _mirror = new Matrix4().makeScale(-1, 1, 1)

export type PoolTarget = {
  active: Object3D[]
  clippedActive: Object3D[]
  cullables: { mesh: Object3D; worldBounds: CullableMesh['worldBounds'] }[]
  sectionClipActive: boolean
  shadowsRendering: boolean
}

/** One authored mesh and what it looked like when its instances were copied. Never mutated. */
type Member = {
  mesh: Mesh
  geometry: BufferGeometry
  material: Material | Material[]
  castShadow: boolean
  receiveShadow: boolean
  layerMask: number
  renderOrder: number
  world: Matrix4
  /** A baked mesh is never compared with its vertices again, so new ones need a new pool. */
  vertices: number
  instances: { matrix: InstancedMesh['instanceMatrix']; version: number; count: number } | null
  /** What the pool draws, already mirrored when the pool is. */
  matrices: Matrix4[]
  bounds: Box3
  pool: Pool
  mark: number
}

type Lane = {
  mesh: InstancedMesh | null
  offered: Member[]
  /** Members in GPU order. Kept in place while they last, so their motion vectors stay valid. */
  packed: Member[]
  bounds: Box3
}

/** Everything a draw of the pool reads besides its instances. Its members agree on all of it. */
type Look = Pick<
  Member,
  'geometry' | 'material' | 'castShadow' | 'receiveShadow' | 'layerMask' | 'renderOrder'
>

type Pool = {
  look: Look
  materials: Material[]
  mirrored: boolean
  clipped: boolean
  color: Lane
  shadow: Lane
  lastOffered: number
  disposed: boolean
}

/** The part of `LinkedVisual` that names the content it shows. */
type VisualState = { installedVersion?: number; appliedHash?: string | null }

type SourceRecord = {
  root: Object3D | null
  installedVersion: number | undefined
  appliedHash: string | null | undefined
  world: Matrix4
  clipped: boolean
  since: number
  /** Times it was read again because it had changed. */
  changes: number
  /** Null until the source is adopted. */
  members: Member[] | null
  /** Subtrees the pools cannot draw, such as glass panes. */
  residual: Object3D[]
  shape: {
    node: Object3D
    parent: Object3D | null
    children: number
    visible: boolean
  }[]
}

const emptyLane = (): Lane => ({ mesh: null, offered: [], packed: [], bounds: new Box3() })

/** Whether something under `node` moves, or reads state that only a native draw keeps. */
export function isLiveSubtree(node: Object3D): boolean {
  const { userData } = node
  return (
    node.animations.length > 0 ||
    userData.itemModelSettled === false ||
    LIVE_FLAGS.some((flag) => userData[flag]) ||
    'isLOD' in node ||
    'isClippingGroup' in node ||
    'isBundleGroup' in node ||
    ('isGroup' in node && node.renderOrder !== 0)
  )
}

function isPoolable(mesh: Mesh): boolean {
  const { geometry, material, userData } = mesh
  if (mesh.children.length > 0 || 'isBatchedMesh' in mesh || nativeDrawCount(mesh)) return false
  if (Array.isArray(userData.slotId) && userData.slotId.includes('glass')) return false
  // Three transforms instanced normals but not instanced tangents.
  if ('isInstancedBufferGeometry' in geometry || geometry.attributes.tangent) return false
  if ([material].flat().some((entry) => classifyMaterial(entry, true) !== 'ok')) return false
  if (!('isInstancedMesh' in mesh)) return true
  const { count, instanceColor, instanceMatrix, morphTexture } = mesh as InstancedMesh
  return (
    count > 0 &&
    count <= MAX_INSTANCES_PER_SOURCE &&
    !instanceColor &&
    !morphTexture &&
    instanceMatrix.usage !== DynamicDrawUsage
  )
}

/** The part of `holds` that no pose or layout check covers. */
function looksSame(member: Member): boolean {
  const { mesh, instances } = member
  if (mesh.geometry !== member.geometry || mesh.material !== member.material) return false
  if (!instances) return true
  const { count, instanceMatrix } = mesh as InstancedMesh
  return (
    instanceMatrix === instances.matrix &&
    instanceMatrix.version === instances.version &&
    count === instances.count
  )
}

/** Compares everything an owner can rewrite in place. */
function holds(member: Member): boolean {
  const { mesh } = member
  const { mask } = mesh.layers
  return (
    !member.pool.disposed &&
    looksSame(member) &&
    versionOf(mesh.geometry.attributes.position!) === member.vertices &&
    mesh.castShadow === member.castShadow &&
    mesh.receiveShadow === member.receiveShadow &&
    mesh.renderOrder === member.renderOrder &&
    (mask === member.layerMask || mask === SHADOW_ONLY_MASK) &&
    nativeDrawCount(mesh) === null &&
    mesh.matrixWorld.equals(member.world) &&
    !(mesh as InstancedMesh).instanceColor
  )
}

const isExact = ({ materials }: Pool) =>
  materials.every((material) => classifyMaterial(material, true) === 'ok')

const showsSame = (record: SourceRecord, source: Object3D) =>
  record.installedVersion === (source as VisualState).installedVersion &&
  record.appliedHash === (source as VisualState).appliedHash

function isUnchanged(record: SourceRecord, source: Object3D, clipped: boolean): boolean {
  return (
    record.root === (source.children[0] ?? null) &&
    showsSame(record, source) &&
    record.clipped === clipped &&
    record.world.equals(source.matrixWorld) &&
    record.shape.every(
      ({ node, parent, children, visible }) =>
        node.visible === visible &&
        node.children.length === children &&
        // Set on a part before it starts to move.
        node.userData.dynamicPart !== true &&
        (node === source || node.parent === parent),
    ) &&
    (record.members === null || record.members.every(holds))
  )
}

/**
 * Draws the repeated opaque meshes of `LinkedVisual`s and static instanced batches through shared
 * `InstancedMesh`es that borrow their geometry and material. A source that no longer matches what
 * was copied draws natively in the same frame, so a stale instance never shows.
 */
export class DynamicLinkedVisualPool {
  readonly stats = { livePools: 0, livePooledSources: 0 }
  private readonly pools = new Map<string, Pool>()
  private readonly records = new WeakMap<Object3D, SourceRecord>()
  private target!: PoolTarget
  private frame = 0
  private mark = 0
  private adoptMs = 0
  private laneBuilds = 0
  private budget = STEADY_BUDGET
  /** Sources this sync drew natively that a later one can still pool. */
  waiting = 0
  private readonly drawn: { source: Object3D; record: SourceRecord }[] = []
  private members: Member[] = []
  private used: Pool[] = []

  begin(target: PoolTarget, fastRamp = false): void {
    this.target = target
    this.waiting = 0
    this.drawn.length = 0
    this.budget = fastRamp ? RAMP_BUDGET : STEADY_BUDGET
    this.frame++
    this.adoptMs = 0
    this.laneBuilds = 0
    this.stats.livePools = 0
    this.stats.livePooledSources = 0
    for (const { color, shadow } of this.pools.values()) {
      color.offered.length = 0
      shadow.offered.length = 0
    }
  }

  /**
   * Takes over every draw of `source` this frame, or returns false when the caller must submit it
   * as it is. World matrices must be current.
   */
  draw(source: Object3D, clipped: boolean): boolean {
    let record = this.records.get(source)
    if (!record || !isUnchanged(record, source, clipped)) {
      const { installedVersion, appliedHash } = source as VisualState
      record = {
        root: source.children[0] ?? null,
        installedVersion,
        appliedHash,
        world: source.matrixWorld.clone(),
        clipped,
        since: this.frame,
        changes: record ? record.changes + 1 : 0,
        members: null,
        residual: [],
        shape: [],
      }
      this.records.set(source, record)
    }
    if (!record.members && !this.adopt(record, source)) {
      if (record.since <= this.frame && record.changes < RESTLESS_CHANGES) this.waiting++
      return false
    }
    this.drawn.push({ source, record })
    for (const member of record.members!) this.offer(member)
    for (const node of record.residual) this.submit(node, clipped)
    return true
  }

  /** Whether the last sync would pool the same sources again. The rest is compared in rotation. */
  holds(turn: number): boolean {
    this.frame++
    const { drawn, members, used } = this
    for (const { source, record } of drawn) if (!showsSame(record, source)) return false
    for (const member of members) if (!member.mesh.visible || !looksSame(member)) return false
    for (let i = turn; i < drawn.length; i += POSE_ROTATION_FRAMES) {
      const { source, record } = drawn[i]!
      if (!isUnchanged(record, source, record.clipped)) return false
    }
    for (let i = turn; i < used.length; i += POSE_ROTATION_FRAMES) {
      if (!isExact(used[i]!)) return false
    }
    return true
  }

  /** Prepares `holds`, and visits the nodes whose visibility and pose the last sync relied on. */
  watch(visit: (node: Object3D) => void): void {
    this.members = this.drawn.flatMap(({ record }) => record.members!)
    this.used = [...new Set(this.members.map(({ pool }) => pool))]
    for (const { record } of this.drawn) {
      for (const { node } of record.shape) visit(node)
      for (const node of record.residual) node.traverse(visit)
    }
  }

  private submit(object: Object3D, clipped: boolean): void {
    const { active, clippedActive, sectionClipActive } = this.target
    ;(sectionClipActive && clipped ? clippedActive : active).push(object)
  }

  private offer(member: Member): void {
    const { mesh, pool, layerMask } = member
    if (mesh.layers.mask === layerMask) pool.color.offered.push(member)
    else if (this.target.shadowsRendering && mesh.castShadow) pool.shadow.offered.push(member)
  }

  private adopt(record: SourceRecord, source: Object3D): boolean {
    const settled = this.frame - record.since >= SETTLE_FRAMES
    if (!settled || this.adoptMs >= this.budget.adoptMs) return false
    const start = performance.now()
    const members: Member[] = []
    if (this.split(source, record, members) && members.length > 0) record.members = members
    else {
      record.since = this.frame + RETRY_FRAMES
      record.residual = []
      record.shape = []
    }
    this.adoptMs += performance.now() - start
    return record.members !== null
  }

  /** Sorts a subtree into members and residual. Returns false when it must be drawn as a whole. */
  private split(node: Object3D, record: SourceRecord, members: Member[]): boolean {
    if (isLiveSubtree(node)) return false
    const { parent, children, visible } = node
    record.shape.push({ node, parent, children: children.length, visible })
    if (!visible) return true
    if ('isMesh' in node) {
      // The mask to pool a held mesh under is only known once it is revealed.
      if (node.layers.mask === SHADOW_ONLY_MASK) return false
      if ((node.layers.mask & COLOR_LAYERS) !== 0 && isPoolable(node as Mesh)) {
        members.push(this.join(node as Mesh, record.clipped))
      } else {
        record.residual.push(node)
        return true
      }
    } else if ('isLine' in node || 'isPoints' in node || 'isSprite' in node || 'isLight' in node) {
      record.residual.push(node)
      return true
    }
    return children.every((child) => this.split(child, record, members))
  }

  private join(mesh: Mesh, clipped: boolean): Member {
    const { geometry, material, castShadow, receiveShadow, renderOrder } = mesh
    const layerMask = mesh.layers.mask
    const look: Look = { geometry, material, castShadow, receiveShadow, layerMask, renderOrder }
    const materials = [material].flat()
    const vertices = versionOf(geometry.attributes.position!)
    const mirrored = mesh.matrixWorld.determinant() < 0
    const key = [
      geometry.id,
      vertices,
      materials.map(({ id }) => id).join(','),
      Array.isArray(material),
      castShadow,
      receiveShadow,
      clipped,
      layerMask,
      renderOrder,
      mirrored,
    ].join('|')
    let pool = this.pools.get(key)
    if (!pool) {
      pool = {
        look,
        materials,
        mirrored,
        clipped,
        color: emptyLane(),
        shadow: emptyLane(),
        lastOffered: this.frame,
        disposed: false,
      }
      this.pools.set(key, pool)
    }

    const world = mesh.matrixWorld.clone()
    const base = mirrored ? new Matrix4().multiplyMatrices(_mirror, world) : world
    const inst = 'isInstancedMesh' in mesh ? (mesh as InstancedMesh) : null
    const matrices = inst
      ? Array.from({ length: inst.count }, (_, i) => {
          const matrix = new Matrix4()
          inst.getMatrixAt(i, matrix)
          return matrix.premultiply(base)
        })
      : [base]
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    const bounds = new Box3()
    for (const matrix of matrices) {
      bounds.union(new Box3().copy(geometry.boundingBox!).applyMatrix4(matrix))
    }
    if (mirrored) bounds.applyMatrix4(_mirror)
    bounds.expandByScalar(Math.max(...materials.map(displacementPad)))
    return {
      ...look,
      mesh,
      world,
      vertices,
      instances: inst && {
        matrix: inst.instanceMatrix,
        version: inst.instanceMatrix.version,
        count: inst.count,
      },
      matrices,
      bounds,
      pool,
      mark: 0,
    }
  }

  /** Submits every pool, and natively the members whose pool is too small or not built yet. */
  flush(): void {
    for (const [key, pool] of this.pools) {
      const { color, shadow } = pool
      if (color.offered.length + shadow.offered.length === 0) {
        if (this.frame - pool.lastOffered > IDLE_FRAMES) {
          this.disposePool(pool)
          this.pools.delete(key)
        }
        continue
      }
      pool.lastOffered = this.frame
      const exact = isExact(pool)
      this.flushLane(pool, color, exact)
      this.flushLane(pool, shadow, exact)
    }
  }

  private flushLane(pool: Pool, lane: Lane, exact: boolean): void {
    const { offered } = lane
    if (offered.length === 0) return
    if (offered.length < MIN_POOLED_SOURCES || !exact || !this.reserve(pool, lane)) {
      for (const { mesh } of offered) this.submit(mesh, pool.clipped)
      return
    }
    this.pack(pool, lane)
    this.submit(lane.mesh!, pool.clipped)
    if (lane === pool.color) {
      this.target.cullables.push({ mesh: lane.mesh!, worldBounds: lane.bounds })
    }
    this.stats.livePools++
    this.stats.livePooledSources += lane.packed.length
  }

  /** Builds or grows the lane when this frame still may. A full lane keeps drawing what it holds. */
  private reserve(pool: Pool, lane: Lane): boolean {
    let total = 0
    for (const { matrices } of lane.offered) total += matrices.length
    if (lane.mesh && lane.mesh.instanceMatrix.count >= total) return true
    if (this.laneBuilds >= this.budget.laneBuilds) {
      this.waiting++
      return lane.mesh !== null
    }
    this.laneBuilds++
    this.disposeLane(lane)
    const { look, mirrored } = pool
    const isShadow = lane === pool.shadow
    const capacity = Math.max(MIN_LANE_CAPACITY, total * 2)
    const mesh = new InstancedMesh(look.geometry, look.material, capacity)
    mesh.name = isShadow ? 'static-scene-live-pool-shadow' : 'static-scene-live-pool'
    mesh.instanceMatrix.setUsage(StaticDrawUsage)
    if (mirrored) mesh.matrixWorld.copy(mesh.matrix.copy(_mirror))
    mesh.matrixAutoUpdate = false
    mesh.matrixWorldAutoUpdate = false
    mesh.castShadow = look.castShadow
    mesh.receiveShadow = !isShadow && look.receiveShadow
    mesh.layers.mask = isShadow ? SHADOW_ONLY_MASK : look.layerMask
    mesh.renderOrder = look.renderOrder
    // Culled as one box by the baked pass instead.
    mesh.frustumCulled = false
    mesh.userData.pascalExport = 'strip'
    mesh.userData.staticBakedMesh = true
    bindSurfaceDepth(mesh, look.material)
    lane.mesh = mesh
    return true
  }

  /** Writes only the instances from the first one that moved to the last. */
  private pack(pool: Pool, lane: Lane): void {
    const { offered, packed } = lane
    const mesh = lane.mesh!
    const { instanceMatrix } = mesh
    const wanted = ++this.mark
    for (const member of offered) member.mark = wanted
    const before = packed.length
    let length = 0
    let total = 0
    let from = Infinity
    const place = (member: Member) => {
      member.mark = 0
      if (packed[length] !== member) {
        packed[length] = member
        from = Math.min(from, total)
      }
      length++
      total += member.matrices.length
    }
    for (let i = 0; i < before; i++) if (packed[i]!.mark === wanted) place(packed[i]!)
    for (const member of offered) {
      if (member.mark !== wanted) continue
      if (total + member.matrices.length <= instanceMatrix.count) place(member)
      else this.submit(member.mesh, pool.clipped)
    }
    packed.length = length
    mesh.count = total
    if (from === Infinity && length === before) return

    let slot = 0
    lane.bounds.makeEmpty()
    for (const { matrices, bounds } of packed) {
      lane.bounds.union(bounds)
      for (const matrix of matrices) {
        if (slot >= from) mesh.setMatrixAt(slot, matrix)
        slot++
      }
    }
    if (from === Infinity) return
    // One range covers what an earlier frame may have left waiting.
    const [pending] = instanceMatrix.updateRanges
    const start = Math.min(from * 16, pending?.start ?? Infinity)
    const end = Math.max(total * 16, pending ? pending.start + pending.count : 0)
    instanceMatrix.clearUpdateRanges()
    instanceMatrix.addUpdateRange(start, end - start)
    instanceMatrix.needsUpdate = true
  }

  private disposeLane(lane: Lane): void {
    lane.packed.length = 0
    if (!lane.mesh) return
    dispatchObjectDispose(lane.mesh)
    lane.mesh.dispose()
    lane.mesh = null
  }

  private disposePool(pool: Pool): void {
    pool.disposed = true
    this.disposeLane(pool.color)
    this.disposeLane(pool.shadow)
  }

  dispose(): void {
    for (const pool of this.pools.values()) this.disposePool(pool)
    this.pools.clear()
  }
}
