import type { Box3, InstancedMesh, Mesh, Object3D } from 'three'
import {
  type Aperture,
  EXTERIOR,
  overlaps,
  type PortalGraph,
  validBounds,
  type WorldBox,
} from './portal-graph'
import type { ViewRequest } from './stream-contracts'

export const WALK_STOREY_BAND_M = 10

/**
 * Signed travel margin in metres. A sphere's projected diameter is at most
 * focalHeight * r / (depth - r) times the off-axis magnification distance/depth.
 * Bound the change of depth*(depth-r) - k*distance under translation before
 * skipping another scan. This keeps the near edge and wide-angle corners safe.
 */
export function smallFeatureMargin(
  radius: number,
  distance: number,
  depth: number,
  focalHeight: number,
  held: boolean,
): number {
  if (!(radius > 0 && focalHeight > 0) || !Number.isFinite(radius + distance + depth + focalHeight))
    return -Infinity
  const near = distance - radius - 18
  if (near <= 0) return near
  if (depth <= radius) return depth - radius
  const k = (focalHeight * radius) / (held ? 7.5 : 4.5)
  const slack = depth * (depth - radius) - k * distance
  return Math.min(near, depth - radius, slack / (2 * depth + k + distance))
}

type VisibilityProof = 'unreachable' | 'occluded' | 'frustum'

export type VisibilityView = {
  epoch: PortalGraph['epoch']
  viewKey: string
  frame: number
  pose: readonly [number, number, number]
  pass: ViewRequest['pass']
  /** Unjittered, column-major view-projection. Absent means the entire aperture is eligible. */
  viewProjection?: readonly number[]
  near?: number
  /** Cells the eye may see into although it is not in them, from inside what closes them. */
  within?: readonly string[]
  reset?: boolean
  bypass?: boolean
  traversalBudget?: number
  previous?: VisibilityPlan
  /** Current-frame certified opaque coverage only, never last frame's GPU result. */
  occluded?: ReadonlySet<number>
}
export type VisibilityRecord = {
  handle: number
  bounds: WorldBox
  /** Authoritative complete membership, including the exterior for protruding geometry. */
  cells?: readonly string[]
  envelope?: boolean
  /** Only certified enclosed Walk furnishings participate. Use the physical floor, not the template. */
  walkStorey?: { baseY: number; outsideFrustum: boolean }
}
export type VisibilityPlan = {
  epoch: number
  generation: number
  document: string
  viewKey: string
  frame: number
  pass: VisibilityView['pass']
  reachable: ReadonlySet<string>
  visible: ReadonlySet<number>
  proofs: ReadonlyMap<number, VisibilityProof>
  rejected: ReadonlyMap<number, VisibilityProof>
  incomplete: boolean
}
/** Whether glass, or a door that is not `closedOpaque`, is opaque over the entire aperture. */
export type GlassPolicy = (aperture: Aperture, view: VisibilityView) => boolean

type Rect = readonly [number, number, number, number]
const full: Rect = [-1, -1, 1, 1]

/** Any crossing of the eye/near plane widens traversal. A projected AABB encloses its opening. */
function apertureRect(b: WorldBox | undefined, view: VisibilityView): Rect {
  const m = view.viewProjection
  if (!b || !m || m.length !== 16) return full
  let l = Infinity,
    r = -Infinity,
    t = Infinity,
    bottom = -Infinity
  for (let i = 0; i < 8; i++) {
    const x = b[i & 1 ? 3 : 0],
      y = b[i & 2 ? 4 : 1],
      z = b[i & 4 ? 5 : 2]
    const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!
    if (!(w > (view.near ?? 0))) return full
    const u = (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w
    const v = (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w
    if (!Number.isFinite(u + v)) return full
    l = Math.min(l, u)
    r = Math.max(r, u)
    t = Math.min(t, v)
    bottom = Math.max(bottom, v)
  }
  const pad = 1e-5
  return [l - pad, t - pad, r + pad, bottom + pad]
}

function stamp(epoch: PortalGraph['epoch']) {
  return typeof epoch === 'number'
    ? { epoch, generation: 0, document: '' }
    : { epoch: epoch.sequence, generation: epoch.generation, document: epoch.epoch }
}

function traverse(view: VisibilityView, graph: PortalGraph, opaqueGlass?: GlassPolicy) {
  const regions = new Map<string, Rect[]>()
  const queue: { id: string; region: Rect }[] = []
  function admit(id: string, region: Rect) {
    const covered = regions.get(id) ?? []
    if (
      covered.some(
        (r) => r[0] <= region[0] && r[1] <= region[1] && r[2] >= region[2] && r[3] >= region[3],
      )
    )
      return
    covered.push(region)
    regions.set(id, covered)
    queue.push({ id, region })
  }
  const [x, y, z] = view.pose
  const eps = 1e-5
  const point: WorldBox = [x - eps, y - eps, z - eps, x + eps, y + eps, z + eps]
  let boundary = false
  for (const { id, bounds: b, loose } of graph.cells.values()) {
    if (!overlaps(point, b)) continue
    admit(id, full)
    boundary ||=
      loose === true ||
      x - eps <= b[0] ||
      y - eps <= b[1] ||
      z - eps <= b[2] ||
      x + eps >= b[3] ||
      y + eps >= b[4] ||
      z + eps >= b[5]
  }
  for (const id of view.within ?? []) {
    boundary = true
    if (graph.cells.has(id)) admit(id, full)
  }
  if (!regions.size || boundary) admit(EXTERIOR, full)
  // Parallel rays do not start at the eye.
  const m = view.viewProjection
  const radial = m?.length === 16 && Math.hypot(m[3]!, m[7]!, m[11]!) > 0
  let budget = view.traversalBudget ?? Math.max(256, graph.cells.size * 16)
  for (const { id, region } of queue) {
    for (const aperture of graph.links.get(id) ?? []) {
      if (--budget < 0) return null
      if (aperture.kind === 'door' && aperture.closedOpaque) continue
      const { outward } = aperture
      if (radial && outward && outward[0] * x + outward[1] * y + outward[2] * z < outward[3] - 1e-4)
        continue
      // Distance, "mirror" shading and 95–97% alpha never certify whole-aperture coverage.
      if (
        (aperture.kind === 'glass' || aperture.kind === 'door') &&
        opaqueGlass?.(aperture, view) === true
      )
        continue
      const a = apertureRect(aperture.bounds, view)
      const clip: Rect = [
        Math.max(a[0], region[0]),
        Math.max(a[1], region[1]),
        Math.min(a[2], region[2]),
        Math.min(a[3], region[3]),
      ]
      if (clip[0] <= clip[2] && clip[1] <= clip[3]) admit(aperture.to, clip)
    }
  }
  return new Set(regions.keys())
}

function unreachable(item: VisibilityRecord, graph: PortalGraph, reachable: ReadonlySet<string>) {
  if (item.cells)
    return (
      item.cells.length > 0 && item.cells.every((id) => graph.cells.has(id) && !reachable.has(id))
    )
  const b = item.bounds
  let contained = false
  const sorted = graph.byElevation
  let lo = 0,
    hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]!.maxTop < b[1]) lo = mid + 1
    else hi = mid
  }
  for (let i = lo; i < sorted.length; i++) {
    const { id, bounds: r } = sorted[i]!.cell
    if (r[1] > b[4]) break
    if (!overlaps(r, b)) continue
    if (reachable.has(id)) return false
    contained ||=
      r[0] < b[0] && r[1] < b[1] && r[2] < b[2] && r[3] > b[3] && r[4] > b[4] && r[5] > b[5]
  }
  return contained
}

/** Each rejection is valid only for this frame/pass. Loss of either proof reveals immediately. */
export function planVisibility(
  view: VisibilityView,
  spatial: readonly VisibilityRecord[],
  portals: PortalGraph,
  glassPolicy?: GlassPolicy,
): VisibilityPlan {
  const { frame, viewKey, pass, previous } = view
  const version = stamp(view.epoch)
  const matches = (other: ReturnType<typeof stamp>) =>
    other.epoch === version.epoch &&
    other.generation === version.generation &&
    other.document === version.document
  const bypass =
    view.bypass ||
    pass !== 'beauty' ||
    !view.pose.every(Number.isFinite) ||
    (view.viewProjection &&
      (view.viewProjection.length !== 16 || !view.viewProjection.every(Number.isFinite))) ||
    (view.near !== undefined && !(view.near >= 0 && Number.isFinite(view.near))) ||
    !matches(stamp(portals.epoch))
  const cells = !bypass && portals.complete ? traverse(view, portals, glassPolicy) : null
  const reachable = cells ?? new Set([EXTERIOR, ...portals.cells.keys()])
  const consecutive =
    !view.reset &&
    previous &&
    previous.frame + 1 === frame &&
    previous.viewKey === viewKey &&
    previous.pass === pass &&
    matches(previous)
  const visible = new Set<number>()
  const proofs = new Map<number, VisibilityProof>()
  const rejected = new Map<number, VisibilityProof>()
  for (const item of spatial) {
    const { handle } = item
    const storey = item.walkStorey
    if (
      cells &&
      !item.envelope &&
      validBounds(item.bounds) &&
      (!storey ||
        (Number.isFinite(storey.baseY) &&
          Math.abs(storey.baseY - view.pose[1]) > WALK_STOREY_BAND_M))
    ) {
      if (unreachable(item, portals, reachable)) proofs.set(handle, 'unreachable')
      else if (storey?.outsideFrustum) proofs.set(handle, 'frustum')
      else if (view.occluded?.has(handle)) proofs.set(handle, 'occluded')
    }
    const proof = proofs.get(handle)
    if (proof && consecutive && previous.proofs.get(handle) === proof) rejected.set(handle, proof)
    else visible.add(handle)
  }
  return {
    ...version,
    frame,
    viewKey,
    pass,
    reachable,
    visible,
    proofs,
    rejected,
    incomplete: !cells,
  }
}

// LayerPassIndex also reports masks and castShadow. Those cannot change the
// physical roots of room captures or the membership of the particle pass.
type Contents = {
  revision: number
  instances: Set<InstancedMesh>
  changed: WeakMap<Object3D, number>
  children: WeakMap<Object3D, number>
}
const contents = new WeakMap<Object3D, Contents>()
export function sceneContents(scene: Object3D): Contents {
  const cached = contents.get(scene)
  if (cached) return cached
  const index: Contents = {
    revision: 0,
    instances: new Set(),
    changed: new WeakMap(),
    children: new WeakMap(),
  }
  type Change = { target: Object3D; child: Object3D }
  const update = ({ target, child }: Change, mounted: boolean) => {
    if (child.userData.compilerProxy) return
    index.children.set(target, ++index.revision)
    for (let node: Object3D | null = target; node; node = node.parent)
      index.changed.set(node, index.revision)
    attach(child, mounted)
  }
  const added = (event: Change) => update(event, true)
  const removed = (event: Change) => update(event, false)
  function attach(object: Object3D, mounted: boolean) {
    if (object.userData.compilerProxy) return
    if (mounted) {
      object.addEventListener('childadded', added)
      object.addEventListener('childremoved', removed)
      if ('isInstancedMesh' in object) index.instances.add(object as InstancedMesh)
    } else {
      object.removeEventListener('childadded', added)
      object.removeEventListener('childremoved', removed)
      if ('isInstancedMesh' in object) index.instances.delete(object as InstancedMesh)
    }
    for (const child of object.children) attach(child, mounted)
  }
  attach(scene, true)
  contents.set(scene, index)
  return index
}

type Draw = { levelId: string; ids: readonly string[]; bounds: Box3; targets: Object3D[] }
type Floor = { level: Object3D; levelId: string; envelope: boolean; linked: boolean }
type Page = Floor & {
  child: Mesh
  version: number
  visible: number
  parent: Object3D | null
  ids: string[]
  packed: boolean
}
type Sources = {
  groups(levelId: string): Object3D[]
  measure(root: Object3D, levelId: string, id?: string): Draw | undefined
  packed(mesh: Mesh, levelId: string): ReadonlySet<string> | undefined
  loose(root: Object3D): boolean
  invalidate(id: string): void
}

// Physical draws can change between two publications of the same portal graph.
// Keep a reverse index so a repack only remeasures the affected loose owners.
export class VisibilityDrawIndex {
  readonly indoor = new Map<Object3D, Draw>()
  readonly batches = new Map<Mesh, Page>()
  readonly excluded = new Set<string>()
  private readonly pages = new Map<Mesh, Page>()
  private readonly owners = new Map<string, Set<Page>>()
  private readonly roots = new Map<string, { root: Object3D; levelId: string; envelope: boolean }>()
  private readonly floors: Floor[] = []
  private readonly dirty = new Set<string>()
  private readonly compiled = new Map<Floor, Object3D[]>()
  private revision: number

  constructor(
    private readonly source: Sources,
    private readonly index?: Contents,
  ) {
    this.revision = index?.revision ?? 0
  }

  floor(level: Object3D, levelId: string, envelope: boolean, linked = false) {
    const floor = { level, levelId, envelope, linked }
    this.floors.push(floor)
    this.scan(floor, true)
  }

  owner(id: string, root: Object3D, levelId: string, envelope: boolean) {
    this.roots.set(id, { root, levelId, envelope })
    this.dirty.add(id)
  }

  private remove(page: Page) {
    this.pages.delete(page.child)
    this.indoor.delete(page.child)
    this.batches.delete(page.child)
    for (const id of page.ids) {
      this.dirty.add(id)
      const pages = this.owners.get(id)!
      pages.delete(page)
      if (!pages.size) this.owners.delete(id)
    }
  }

  private add(floor: Floor, child: Mesh) {
    const { batchVersion: version, visibleSlices: visible } = child.userData
    const detail = floor.envelope ? undefined : this.source.packed(child, floor.levelId)
    const page: Page = {
      ...floor,
      child,
      version,
      visible,
      parent: child.parent,
      ids: [
        ...(detail ?? new Set<string>(child.userData.templateNodeIds ?? child.userData.nodeIds)),
      ],
      packed: !!detail,
    }
    this.pages.set(child, page)
    for (const id of page.ids) {
      let pages = this.owners.get(id)
      if (!pages) {
        pages = new Set()
        this.owners.set(id, pages)
      }
      pages.add(page)
      this.dirty.add(id)
    }
    if (!floor.envelope) this.batches.set(child, page)
    else if (
      !child.userData.nodeBatch ||
      !('instanceCount' in child) ||
      child.instanceCount === visible
    ) {
      const draw = this.source.measure(child, floor.levelId)
      if (draw) this.indoor.set(child, draw)
    }
  }

  private scan(floor: Floor, initial: boolean) {
    const { level, levelId, envelope } = floor
    const groups = envelope ? this.source.groups(levelId) : []
    const before = this.compiled.get(floor)
    if (
      !initial &&
      this.index &&
      (this.index.children.get(level) ?? 0) <= this.revision &&
      groups.length === (before?.length ?? 0) &&
      groups.every(
        (group, i) =>
          group === before?.[i] && (this.index!.changed.get(group) ?? 0) <= this.revision,
      )
    )
      return
    this.compiled.set(floor, groups)
    const mounted = new Set<Mesh>()
    const collect = (object: Object3D) => {
      const child = object as Mesh
      if (
        !child.isMesh ||
        !(
          (child.parent === level && child.userData.nodeBatch) ||
          (envelope && child.userData.compilerPage)
        )
      )
        return
      mounted.add(child)
      const previous = this.pages.get(child)
      if (previous?.level === floor.level && previous.parent === child.parent) return
      if (previous) this.remove(previous)
      this.add(floor, child)
    }
    for (const child of level.children) collect(child)
    for (const group of groups) group.traverse(collect)
    if (!initial)
      for (const page of this.pages.values())
        if (page.level === level && !mounted.has(page.child)) this.remove(page)
  }

  private stale({ child, version, visible, parent }: Page) {
    return (
      child.parent !== parent ||
      child.userData.batchVersion !== version ||
      child.userData.visibleSlices !== visible
    )
  }

  current() {
    if (this.index && this.revision !== this.index.revision) return false
    for (const page of this.pages.values()) if (this.stale(page)) return false
    return true
  }

  refresh(initial: boolean) {
    if (!initial) {
      if (!this.index || this.revision !== this.index.revision) {
        for (const floor of this.floors) this.scan(floor, false)
        for (const [id, { root }] of this.roots)
          if (!this.index || (this.index.changed.get(root) ?? 0) > this.revision) this.dirty.add(id)
      }
      for (const page of this.pages.values()) {
        if (!this.stale(page)) continue
        this.remove(page)
        if (page.child.parent === page.parent) this.add(page, page.child)
      }
    }
    this.revision = this.index?.revision ?? 0
    const changed = this.dirty.size > 0
    for (const id of this.dirty) {
      const entry = this.roots.get(id)
      if (!entry) continue
      const { root, levelId, envelope } = entry
      if (envelope) {
        const draw = this.source.measure(root, levelId, id)
        if (draw) this.indoor.set(root, draw)
        else this.indoor.delete(root)
      } else {
        this.source.invalidate(id)
        const pages = this.owners.get(id)
        if (
          pages &&
          ([...pages].some((page) => page.linked) ||
            ([...pages].every((page) => page.packed) && !this.source.loose(root)))
        )
          this.excluded.add(id)
        else this.excluded.delete(id)
      }
    }
    this.dirty.clear()
    return changed
  }
}
