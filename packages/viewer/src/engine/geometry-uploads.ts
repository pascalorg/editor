import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
  Material,
  Mesh,
  Object3D,
  Scene,
} from 'three'
import { AttributeType } from 'three/src/renderers/common/Constants.js'
import { requestViewerFrame } from '../lib/frame-demand'
import { frameWorkBudget } from '../lib/frame-work'
import { isSupportedThreeRevision } from '../lib/three-internals'
import { FrameWorkBudget } from './frame-work-budget'

const MIB = 1024 ** 2
/** What a frame may copy for draws it does not submit, together with every other producer. */
const RESTING_BYTES = 2 * MIB
const MOVING_BYTES = MIB
/** A bake whose copies never find room is drawn all the same. */
const MAX_HELD_FRAMES = 120

type Part = { attribute: BufferAttribute; type: number }
type Internals = {
  _attributes: {
    has(attribute: BufferAttribute): boolean
    update(attribute: BufferAttribute, type: number): void
  }
  _geometries: {
    has(geometry: BufferGeometry): boolean
    initGeometry(geometry: BufferGeometry): void
  }
}

function internals(renderer: unknown): Internals | undefined {
  const r = renderer as Partial<Internals> | null | undefined
  if (
    isSupportedThreeRevision('geometry-uploads') &&
    typeof r?._attributes?.has === 'function' &&
    typeof r._attributes.update === 'function' &&
    typeof r._geometries?.has === 'function' &&
    typeof r._geometries.initGeometry === 'function'
  )
    return r as Internals
}

const readsUv = (material: Material) =>
  Object.values(material).some((value) => value?.isTexture === true)

/** The buffers every pass of `mesh` reads. Any other is left to its first draw. */
function partsOf({ geometry, material }: Mesh): Part[] {
  const parts: Part[] = []
  const add = (
    attribute: BufferAttribute | InterleavedBufferAttribute | null | undefined,
    type: number,
  ) => {
    if (!attribute || !('isBufferAttribute' in attribute)) return
    if ('isStorageBufferAttribute' in attribute) return
    parts.push({ attribute, type })
  }
  add(geometry.index, AttributeType.INDEX)
  add(geometry.attributes.position, AttributeType.VERTEX)
  add(geometry.attributes.normal, AttributeType.VERTEX)
  if ([material].flat().some(readsUv)) add(geometry.attributes.uv, AttributeType.VERTEX)
  return parts
}

/**
 * Three creates the buffers of a geometry at its first draw. Geometry that was built out of view,
 * or that replaces many drawn meshes at once, would then be copied whole in the one frame that
 * shows it. This copies it beforehand, a share per frame.
 */
export class GeometryUploads {
  private renderer?: Internals
  private readonly waiting = new Map<BufferGeometry, Mesh>()
  /** The chunks of a new bake, copied before anything else. */
  private readonly baked = new Map<BufferGeometry, Mesh>()
  private heldFrames = 0
  /** What publications have copied since the last draw. */
  private published = 0

  constructor(private readonly scene: Scene) {}

  get pending(): number {
    return this.baked.size + this.waiting.size
  }

  attach(renderer: unknown): void {
    if (this.renderer !== renderer) this.renderer = internals(renderer)
  }

  /** Copies `mesh` over the coming frames, unless a draw needs it first. */
  offer(mesh: Mesh): void {
    this.queue(this.waiting, mesh)
  }

  offerBake(mesh: Mesh): void {
    this.heldFrames = 0
    this.queue(this.baked, mesh)
  }

  /** Whether this frame should still draw the live scene, which the last one drew. */
  holdsBake(): boolean {
    return this.baked.size > 0 && ++this.heldFrames <= MAX_HELD_FRAMES
  }

  /** Copies `mesh` now. For a producer that spreads its own work over frames. */
  upload(mesh: Mesh): void {
    this.published += this.copy(mesh, Number.POSITIVE_INFINITY).bytes
  }

  /** Runs last before the draw, so it only takes what the frame's producers have left. */
  drain(moving: boolean): void {
    const { published } = this
    this.published = 0
    if (!this.pending) return
    const budget = frameWorkBudget(this.scene)
    if (!(budget instanceof FrameWorkBudget)) return
    const share = moving && !this.baked.size ? MOVING_BYTES : RESTING_BYTES
    let room = share - budget.spentBytes - published
    for (const [geometry, mesh] of [...this.baked, ...this.waiting]) {
      if (room <= 0) break
      const { bytes, done } = this.copy(mesh, room, !budget.spentBytes && !published)
      budget.chargeBytes(bytes)
      room -= bytes
      if (!done) break
      this.drop(geometry)
    }
    if (this.pending) requestViewerFrame('geometry-uploads')
  }

  private queue(list: Map<BufferGeometry, Mesh>, mesh: Mesh): void {
    const { geometry } = mesh
    if (!this.renderer || this.baked.has(geometry) || this.waiting.has(geometry)) return
    list.set(geometry, mesh)
    geometry.addEventListener('dispose', this.forget)
  }

  /** `oversized` lets one buffer that exceeds every share go alone. */
  private copy(mesh: Mesh, room: number, oversized = false) {
    const { renderer } = this
    const { geometry } = mesh
    let bytes = 0
    if (!renderer) return { bytes, done: true }
    for (const { attribute, type } of partsOf(mesh)) {
      if (renderer._attributes.has(attribute)) continue
      const size = attribute.array.byteLength
      if (bytes + size > room && !(oversized && !bytes)) return { bytes, done: false }
      // Three frees the buffers of a disposed geometry only once it knows the geometry.
      if (!renderer._geometries.has(geometry)) renderer._geometries.initGeometry(geometry)
      renderer._attributes.update(attribute, type)
      bytes += size
    }
    return { bytes, done: true }
  }

  private readonly forget = ({ target }: { target: BufferGeometry }) => this.drop(target)

  private drop(geometry: BufferGeometry): void {
    geometry.removeEventListener('dispose', this.forget)
    this.baked.delete(geometry)
    this.waiting.delete(geometry)
  }
}

const uploads = new WeakMap<Object3D, GeometryUploads>()

/** Lets the producers of `scene` copy geometry to `renderer` ahead of its first draw. */
export function attachGeometryUploads(scene: Scene | undefined, renderer: unknown): void {
  if (!scene) return
  const entry = uploads.get(scene) ?? new GeometryUploads(scene)
  uploads.set(scene, entry)
  entry.attach(renderer)
}

/** The uploads of the scene that holds `object`, once a renderer is attached to it. */
export function geometryUploads(object: Object3D): GeometryUploads | undefined {
  let root = object
  while (root.parent) root = root.parent
  return uploads.get(root)
}
