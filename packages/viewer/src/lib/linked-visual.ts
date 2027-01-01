import type { ManifestLodsV1 } from '@pascal-app/core/schema'
import { Box3, type BufferGeometry, InstancedMesh, type Mesh, Object3D } from 'three'
import type { MeshPhysicalNodeMaterial } from 'three/webgpu'
import { shadowDepthVersion } from './shadow-cache'
import type { VisualLevel } from './visual-lod'

// Direct mutations need synchronous checks even without a document revision.
export function localPose(object: Object3D) {
  const { position, quaternion, scale, matrix, matrixAutoUpdate, pivot } = object
  const pos = position.clone()
  const rot = quaternion.clone()
  const size = scale.clone()
  const local = matrixAutoUpdate ? null : matrix.clone()
  const origin = pivot?.clone()
  const world = object.matrixWorldAutoUpdate ? null : object.matrixWorld.clone()
  return () =>
    object.matrixAutoUpdate !== matrixAutoUpdate ||
    object.matrixWorldAutoUpdate !== (world === null) ||
    (world !== null && !world.equals(object.matrixWorld)) ||
    (local
      ? !local.equals(object.matrix)
      : !object.position.equals(pos) ||
        !object.quaternion.equals(rot) ||
        !object.scale.equals(size) ||
        (origin ? !object.pivot || !origin.equals(object.pivot) : !!object.pivot))
}

// A storey can move through its building, reparenting or a manual matrix
// without changing the document. Refresh ancestors once, in parent-first order.
export function watchWorldPose(source: Object3D) {
  const chain: { node: Object3D; moved: () => boolean }[] = []
  const world = source.matrixWorld.clone()
  let first = true
  return () => {
    let node: Object3D | null = source
    let dirty = !world.equals(source.matrixWorld)
    let i = 0
    while (node) {
      const row = chain[i]
      if (!row || row.node !== node || row.moved()) {
        chain[i] = { node, moved: localPose(node) }
        dirty = true
      }
      if (node.updateMatrix !== Object3D.prototype.updateMatrix) dirty = true
      node = node.parent
      i++
    }
    if (!dirty && i === chain.length) return false
    chain.length = i
    while (i) chain[--i]!.node.updateWorldMatrix(false, false, true)
    if (!first && world.equals(source.matrixWorld)) return false
    first = false
    world.copy(source.matrixWorld)
    return true
  }
}

export type LinkedVisualSource = {
  viewer?: () => {
    gl: object
    clock: { elapsedTime: number }
    invalidate(): void
  }
  templateNodeId?: string
  bounds: Box3
  lods?: ManifestLodsV1
  /** Opaque load key, including a catalog URL or a content-addressed artifact. */
  hash: (level: VisualLevel) => string | null
  load: (hash: string) => Promise<{ root: Object3D; release: () => void } | null>
}
export const linkedVisualSources = new WeakMap<Object3D, LinkedVisualSource>()

const sourceVersions = new WeakMap<LinkedVisualSource, number>()
let nextVersion = 0
export function linkedSourceVersion(source: LinkedVisualSource) {
  let version = sourceVersions.get(source)
  if (version === undefined) {
    version = ++nextVersion
    sourceVersions.set(source, version)
  }
  return version
}
// An explicit null tier is a display state. An arbitrary removal from a
// mounted model, a new asset or an initial load still changes caster content.
/** What the engine reads of a `LinkedVisual`, whose own module needs React's root. */
type LinkedCopy = Object3D & { installedVersion?: number; emptyTier: boolean }
export type VisualTier = { version?: number; child?: number | null; culledAt?: number }
export function visualTierChanged(object: Object3D, memo: { tier?: VisualTier }) {
  const prior = memo.tier
  const source = linkedVisualSources.get(object)
  const root = object.children.length === 1 ? object.children[0] : undefined
  const copy = 'emptyTier' in object ? (object as LinkedCopy) : undefined
  const version = copy ? copy.installedVersion : source && linkedSourceVersion(source)
  let child: number | null | undefined =
    source && root?.children.length === 1 ? root.children[0]!.id : root?.id
  if (!object.children.length && (copy?.emptyTier || source?.hash(2) === null)) child = null
  const swap =
    prior &&
    prior.version === version &&
    prior.child !== undefined &&
    child !== undefined &&
    child !== prior.child &&
    (prior.child !== null || prior.culledAt === shadowDepthVersion())
  memo.tier ??= {}
  // A first load has no cached silhouette. A returning leaf can reuse its
  // silhouette only if depth was never rebuilt during the empty tier.
  if (child !== null || prior?.version !== version) memo.tier.culledAt = undefined
  else if (swap) memo.tier.culledAt = shadowDepthVersion()
  memo.tier.version = version
  memo.tier.child = child
  return swap
}

// Spatial grouping of linked draws. The engine owns the projected items and GPU recordings.
// StandardDrawingPipeline.project recursively visits borrowed meshes. Helpers
// are harmless, but a second draw (or light) would also enter the bundle.
export function hasVisibleRenderableChild(object: Object3D): boolean {
  for (const child of object.children) {
    if (!child.visible) continue
    if (
      'isMesh' in child ||
      'isLine' in child ||
      'isPoints' in child ||
      'isSprite' in child ||
      'isLight' in child ||
      'isLOD' in child ||
      'isBundleGroup' in child ||
      hasVisibleRenderableChild(child)
    )
      return true
  }
  return false
}

export function interactive(object: Object3D) {
  const data = object.userData
  return (
    object.animations.length ||
    data.dynamicPart ||
    data.itemHasAnimations ||
    data.itemModelSettled === false ||
    data.selected ||
    data.hovered ||
    data.editing ||
    data.compilerProxy ||
    data.excludeFromCapture ||
    data.ringDitherFade ||
    data.preview
  )
}

// Cache only within this projection. A parent veto above a building applies to
// every descendant, including leaves in linked proxies and shared level batches.
export function ownerOf(
  node: Object3D | null,
  owners: Map<Object3D, Object3D | null>,
): Object3D | null {
  if (!node) return null
  const cached = owners.get(node)
  if (cached !== undefined) return cached
  let owner = interactive(node) ? null : ownerOf(node.parent, owners)
  if (owner) {
    const data = node.userData
    const kind = data.kind ?? data.nodeType ?? data.type
    if (
      kind === 'building' ||
      kind === 'site' ||
      /^(building|site)(?:_|$)/.test(data.nodeId ?? node.name)
    )
      owner = node
  }
  owners.set(node, owner)
  return owner
}

const prefixes = new WeakMap<InstancedMesh, TemplatePrefix>()
export function instanceVersion(mesh: InstancedMesh) {
  const upload = mesh.instanceMatrix.version
  if (!instancePage(mesh)) return upload
  let prefix = prefixes.get(mesh)
  if (!prefix) {
    prefix = new TemplatePrefix()
    prefixes.set(mesh, prefix)
  }
  return prefix.read(mesh)
}

class TemplatePrefix {
  private attribute?: InstancedMesh['instanceMatrix']
  private prefix?: Float32Array
  private upload = -1
  private revision = 0
  // Opening a page for a shadow/probe and restoring the eye prefix
  // can bump the upload version twice without changing a single command.
  read(mesh: InstancedMesh) {
    const { version, array } = mesh.instanceMatrix
    const length = mesh.count * 16
    if (
      this.attribute === mesh.instanceMatrix &&
      this.upload === version &&
      this.prefix?.length === length
    )
      return this.revision
    this.attribute = mesh.instanceMatrix
    this.upload = version
    if (this.prefix?.length !== length) this.prefix = new Float32Array(length)
    else {
      let i = 0
      while (i < length && this.prefix[i] === array[i]) i++
      if (i === length) return this.revision
    }
    this.prefix.set(array.subarray(0, length))
    return ++this.revision
  }
}

export const MIN_DRAWS = 4
export const CELL_SIZE = 32
const BAND_HEIGHT = 24
export function cellFor<T extends { object: Mesh }>(
  mesh: Mesh,
  owner: Object3D,
  context: { id: number },
  prior?: LinkedDrawCell<T>,
  cells?: Map<string, LinkedDrawCell<T>>,
) {
  // Three already has the projected bounds, including world-space batch vertices.
  const sphere = (mesh as InstancedMesh).boundingSphere ?? mesh.geometry.boundingSphere
  const e = mesh.matrixWorld.elements
  let x = e[12]
  let y = e[13]
  let z = e[14]
  if (sphere) {
    const c = sphere.center
    x += e[0] * c.x + e[4] * c.y + e[8] * c.z
    y += e[1] * c.x + e[5] * c.y + e[9] * c.z
    z += e[2] * c.x + e[6] * c.y + e[10] * c.z
  }
  x = Math.round(x / CELL_SIZE)
  y = Math.floor(y / BAND_HEIGHT)
  z = Math.round(z / CELL_SIZE)
  // Recheck in-place bound changes before reusing the cell.
  if (
    prior &&
    prior.owner === owner.id &&
    prior.context === context.id &&
    prior.x === x &&
    prior.y === y &&
    prior.z === z
  )
    return prior
  if (!cells) return
  const key = `${owner.id}:${context.id}:${x}:${y}:${z}`
  let cell = cells.get(key)
  if (!cell) {
    cell = new LinkedDrawCell<T>(key, owner.id, context.id, x, y, z)
    cells.set(key, cell)
  }
  return cell
}

// Keep paired surfaces sortable while sharing an AO anchor for heterogeneous cells.
export class LinkedDrawCell<T extends { object: Mesh }> {
  readonly items: T[] = []
  readonly pending: T[] = []
  readonly keys = new Map<BufferGeometry, string>()
  seen = 0
  remainder = 0
  destination: string
  readonly mixed: string
  readonly micro: string
  readonly band: string
  constructor(
    readonly key: string,
    readonly owner: number,
    readonly context: number,
    readonly x: number,
    readonly y: number,
    readonly z: number,
  ) {
    const area = `${owner}:${context}`
    this.band = `${area}:sparse:${y}`
    this.mixed = `${area}:mixed:${Math.round(x / 4)}:${y}:${Math.round(z / 4)}`
    this.micro = `${area}:micro:${Math.floor(x / 2)}:${y}:${Math.floor(z / 2)}`
    this.destination = key
  }

  sparseKey(mesh: Mesh) {
    // A linked run across storeys only has its building and elevation band.
    for (let node: Object3D | null = mesh; node; node = node.parent) {
      const data = node.userData
      if (data.storeyId || data.levelId) return `${this.band}:${data.storeyId ?? data.levelId}`
      if (
        data.kind === 'level' ||
        node.name.startsWith('compiled-storey:') ||
        node.name.startsWith('level_')
      )
        return `${this.band}:${node.id}`
    }
    return this.band
  }

  partition() {
    const { items, keys, key } = this
    const growingMicro = this.destination === this.micro && this.pending.length < items.length
    this.destination = key
    this.remainder = items.length
    keys.clear()
    if (items.length < MIN_DRAWS) return
    if (items.length < MIN_DRAWS * 2) {
      this.destination = items.every((i) => i.object.geometry === items[0]!.object.geometry)
        ? this.micro
        : this.mixed
      return
    }
    const counts = new Map<BufferGeometry, number>()
    for (const { object } of items) {
      const geometry = object.geometry
      counts.set(geometry, (counts.get(geometry) ?? 0) + 1)
    }
    if (counts.size === 1) {
      // Crossing the small-cell threshold must not strand the eighth draw
      // in an empty recording while the first seven keep their assignment.
      if (growingMicro) this.destination = this.micro
      return
    }
    if (counts.size > 2) {
      this.destination = this.mixed
      return
    }
    for (const [geometry, count] of counts) {
      if (count >= MIN_DRAWS) {
        keys.set(geometry, `${key}:${geometry.id}`)
        this.remainder -= count
      }
    }
    // Keep touching surfaces behind their existing depth-order anchor.
    if (keys.size !== 1 || this.remainder >= MIN_DRAWS) return
    const repeated = new Box3()
    const trim = new Box3()
    const bounds = new Box3()
    for (const { object } of items) {
      const sphere = object.geometry.boundingSphere
      if (
        !sphere ||
        object instanceof InstancedMesh ||
        (object.material as MeshPhysicalNodeMaterial).displacementMap
      )
        return
      sphere.getBoundingBox(bounds).applyMatrix4(object.matrixWorld)
      const group = keys.has(object.geometry) ? repeated : trim
      group.union(bounds)
    }
    if (repeated.intersectsBox(trim)) return
    this.remainder = items.length
    keys.clear()
  }
}

// Use the bounds Three already projected. An absent instance box cannot be
// replaced by the geometry box, which covers only the untransformed prototype.
export function drawBounds(mesh: Mesh, target: Box3) {
  const bounds = mesh instanceof InstancedMesh ? mesh : mesh.geometry
  // Only scan small primitives for a missing box.
  if (
    !bounds.boundingBox &&
    !(mesh instanceof InstancedMesh) &&
    mesh.geometry.attributes.position!.count <= 128
  )
    mesh.geometry.computeBoundingBox()
  if (bounds.boundingBox) target.copy(bounds.boundingBox)
  else {
    target.makeEmpty()
    bounds.boundingSphere?.getBoundingBox(target)
  }
  const surface = mesh.material as MeshPhysicalNodeMaterial
  if (surface.displacementMap) {
    target.expandByScalar(Math.abs(surface.displacementScale) + Math.abs(surface.displacementBias))
  }
  target.applyMatrix4(mesh.matrixWorld)
}

// Compaction can only reverse a depth tie at contact. Treat unknown bounds
// conservatively and allow for rounding in the world-space page transforms.
export function instancePage(mesh: Mesh): mesh is InstancedMesh {
  return mesh instanceof InstancedMesh && !!(mesh.userData.compilerPage || mesh.userData.nodeBatch)
}

type PageRun = {
  location: string
  items: { object: Mesh }[]
  members: ReadonlyMap<Mesh, { bounds: Box3 }>
}
export class PendingPages {
  private readonly locations = new Map<string, Box3[]>()
  add(location: string, compacting: Box3[]) {
    const pages = this.locations.get(location)
    if (pages) pages.push(...compacting)
    else this.locations.set(location, compacting.slice())
  }
  touches({ location, items, members }: PageRun) {
    const pages = this.locations.get(location)
    if (!pages) return false
    for (const { object } of items) {
      if (!instancePage(object)) continue
      const box = members.get(object)!.bounds
      if (box.isEmpty() || pages.some((page) => page.isEmpty() || box.intersectsBox(page)))
        return true
    }
    return false
  }
}
