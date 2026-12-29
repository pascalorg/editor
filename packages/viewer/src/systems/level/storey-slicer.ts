import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  type InterleavedBufferAttribute,
  Matrix4,
  Mesh,
  type Object3D,
  Sphere,
  Vector3,
} from 'three'
import { requestViewerFrame } from '../../lib/frame-demand'
import { SCENE_LAYER } from '../../lib/layers'
import {
  effectiveHeldReasons,
  hideFromScene,
  modelLayerMask,
  showInScene,
} from '../../lib/scene-visibility'
import {
  clipStoreyBands,
  type SliceBuffers,
  type SliceInput,
  type SliceRequest,
  type SliceResponse,
} from './storey-slicer.worker'

export type Storey = {
  id: string
  ordinal: number
  baseY: number
  height: number
  roof: boolean
}

type Band = { lo: number; hi: number; owner: Storey }

const top = (level: Storey) => (level.roof ? Infinity : level.baseY + level.height)

/** A datum can belong to both an occupied storey and the roof. Motion has exactly one
 * owner, whereas solo membership is the entire selected interval, open above a roof. */
export function storeyBands(levels: readonly Storey[]) {
  const sorted = [...levels].sort((a, b) => a.baseY - b.baseY || a.ordinal - b.ordinal)
  const ordinary = sorted.filter((level) => !level.roof)
  const roof = sorted.find((level) => level.roof)
  if (
    !ordinary.length ||
    sorted.length - ordinary.length > 1 ||
    sorted.some((level) => !(level.height > 0) || !Number.isFinite(level.baseY + level.height))
  )
    return null
  const cuts = [
    ...new Set(sorted.flatMap((level) => (level.roof ? [level.baseY] : [level.baseY, top(level)]))),
  ].sort((a, b) => a - b)
  const lastTop = Math.max(...ordinary.map(top))
  const bands = [-Infinity, ...cuts].map((lo, i) => {
    const owner =
      roof && lo >= lastTop && lo >= roof.baseY
        ? roof
        : (ordinary.filter((level) => level.baseY <= lo && lo < top(level)).at(-1) ??
          ordinary.filter((level) => level.baseY <= lo).at(-1) ??
          ordinary[0]!)
    return { lo, hi: cuts[i] ?? Infinity, owner }
  })
  return {
    cuts,
    bands,
    key: JSON.stringify(sorted),
    highest: Math.max(...sorted.map((l) => l.ordinal)),
  }
}

export type StoreyBands = NonNullable<ReturnType<typeof storeyBands>>

type Slice = { geometry: BufferGeometry; band: Band }

function sliceInput(
  source: BufferGeometry,
  transform: Matrix4,
  plan: StoreyBands,
  grouped: boolean,
  trackFaces: boolean,
  copy: boolean,
): SliceInput {
  const count = source.getAttribute('position').count
  if (!Number.isSafeInteger(count * count * 2) || Object.keys(source.morphAttributes).length)
    throw new Error('Expected static triangles')
  const fields = Object.entries(source.attributes).map(([name, attribute]) => {
    const size = attribute.itemSize
    if (
      attribute.count !== count ||
      size > 4 ||
      size < 1 ||
      (name === 'tangent' && size !== 4) ||
      ((name === 'position' || name === 'normal') && size !== 3)
    )
      throw new Error('Invalid attribute layout')
    if (attribute.array instanceof Float32Array && !('isInterleavedBufferAttribute' in attribute))
      return { name, size, data: copy ? attribute.array.slice() : attribute.array }
    if (!attribute.normalized && !(attribute.array instanceof Float32Array))
      throw new Error('Unsupported integer attribute')
    const data = new Float32Array(count * size)
    for (let i = 0; i < data.length; i++)
      data[i] = attribute.getComponent(Math.floor(i / size), i % size)
    return { name, size, data }
  })
  const index = source.index?.array
  return {
    fields,
    index: copy ? index?.slice() : index,
    draw: { ...source.drawRange },
    groups: grouped ? source.groups.map((group) => ({ ...group })) : undefined,
    worldMatrix: transform.toArray(),
    cuts: plan.cuts,
    bands: plan.bands,
    trackFaces,
  }
}

function assemble(slices: SliceBuffers[], plan: StoreyBands): Slice[] {
  return slices.map(({ fields, index, faces, groups, bandIndex, min, max, radius }) => {
    const geometry = new BufferGeometry()
    for (const { name, size, data } of fields)
      geometry.setAttribute(name, new BufferAttribute(data, size))
    geometry.setIndex(new BufferAttribute(index, 1))
    for (const group of groups) geometry.addGroup(group.start, group.count, group.materialIndex)
    if (faces) geometry.userData.storeySourceFaces = faces
    geometry.boundingBox = new Box3(new Vector3().fromArray(min), new Vector3().fromArray(max))
    geometry.boundingSphere = new Sphere(geometry.boundingBox.getCenter(new Vector3()), radius)
    return { geometry, band: plan.bands[bandIndex]! }
  })
}

/** Compile once in source space. Only the local-to-building Y row determines the cuts. */
export function sliceTransversalByLevels(
  source: BufferGeometry,
  transform: Matrix4,
  plan: StoreyBands,
  grouped = source.groups.length > 0,
  trackFaces = false,
): Slice[] {
  return assemble(
    clipStoreyBands(sliceInput(source, transform, plan, grouped, trackFaces, false)),
    plan,
  )
}

type SliceJob = {
  id: number
  seen: boolean
  input: () => SliceInput
  slices?: SliceBuffers[] | null
}

export type StoreyWorkerFactory = () => Pick<
  Worker,
  'onmessage' | 'onerror' | 'onmessageerror' | 'postMessage' | 'terminate'
>

function createStoreyWorker() {
  return new Worker(new URL('./storey-slicer.worker.js', import.meta.url), { type: 'module' })
}

/** One worker per live presentation. Only pack the next primitive when the worker is
 * free, so a cold click never copies a whole building. No worker callback mutates the
 * graph: the next frame rechecks the source revision, placement and current masks. */
export class StoreyJobs {
  private worker?: ReturnType<StoreyWorkerFactory>
  private running?: SliceJob
  private readonly jobs = new Map<string, SliceJob>()
  private serial = 0

  constructor(
    private factory: StoreyWorkerFactory | null = typeof Worker === 'undefined' ||
    typeof document === 'undefined'
      ? null
      : createStoreyWorker,
  ) {}

  get available() {
    return !!this.factory
  }

  read(key: string, source: Mesh, matrix: Matrix4, plan: StoreyBands, trackFaces: boolean) {
    const revision = plan.key + key
    let job = this.jobs.get(revision)
    if (!job) {
      const transform = matrix.clone()
      const { geometry, material } = source
      job = {
        id: ++this.serial,
        seen: true,
        input: () =>
          sliceInput(geometry, transform, plan, Array.isArray(material), trackFaces, true),
      }
      this.jobs.set(revision, job)
    }
    job.seen = true
    if (job.slices === null) throw new Error('Unsupported storey geometry')
    return job.slices
  }

  finishFrame() {
    for (const [key, job] of this.jobs) {
      if (!job.seen) {
        this.jobs.delete(key)
        if (job === this.running) this.stop()
      }
      job.seen = false
    }
    this.dispatch()
  }

  private dispatch() {
    if (this.running || !this.factory) return
    for (const job of this.jobs.values()) {
      if (job.slices !== undefined) continue
      let input: SliceInput
      try {
        input = job.input()
      } catch {
        job.slices = null
        requestViewerFrame('storey-slicer')
        continue
      }
      try {
        if (!this.worker) {
          const worker = this.factory()
          this.worker = worker
          worker.onmessage = ({ data }: MessageEvent<SliceResponse>) => {
            if (worker !== this.worker || this.running?.id !== data.id) return
            this.running.slices = data.slices
            this.running = undefined
            this.dispatch()
            requestViewerFrame('storey-slicer')
          }
          worker.onerror = worker.onmessageerror = (event: Event) => {
            if (worker !== this.worker) return
            event.preventDefault()
            this.fallback()
          }
        }
        this.running = job
        // Structured-clone scratch arrays only. The source stays drawable while we wait.
        this.worker.postMessage({ kind: 'storey-slice', id: job.id, input } satisfies SliceRequest)
      } catch {
        this.fallback()
      }
      return
    }
  }

  private fallback() {
    this.factory = null
    this.dispose()
    requestViewerFrame('storey-slicer')
  }

  private stop() {
    this.running = undefined
    this.worker?.terminate()
    this.worker = undefined
  }

  dispose() {
    this.stop()
    this.jobs.clear()
  }
}

type Attribute = BufferAttribute | InterleavedBufferAttribute
let serial = 0
const attributeIds = new WeakMap<Attribute, number>()
function revision(attribute: Attribute) {
  let id = attributeIds.get(attribute)
  if (id === undefined) {
    id = ++serial
    attributeIds.set(attribute, id)
  }
  const version = 'data' in attribute ? attribute.data.version : attribute.version
  return `${id}:${version}:${attribute.count}:${attribute.itemSize}`
}

function geometryKey(mesh: Mesh, matrix: Matrix4) {
  const { geometry: g } = mesh
  const e = matrix.elements
  let key = `${g.uuid}/${e[1]},${e[5]},${e[9]},${e[13]}/${g.drawRange.start},${g.drawRange.count}/${g.index ? revision(g.index) : '-'}`
  for (const name in g.attributes) key += `/${name}:${revision(g.attributes[name]!)}`
  if (Array.isArray(mesh.material)) key += JSON.stringify(g.groups)
  return key
}

type Part = { mesh: Mesh; band: Band }
type Shape = { key: string; stack: string; slices: Slice[]; users: number }
type Compiled = { shape: Shape; parts: Part[]; vertical: Vector3 }
const derived = new WeakSet<Object3D>()
// Nested captures own different display meshes but can borrow the live draw buffers.
const shapes = new WeakMap<BufferGeometry, WeakRef<Shape>>()

/** Keep the last CPU cut with its mounted primitive. Copies of the same asset can
 * share a cut even when their X scale or yaw differs. A loader retaining the source
 * geometry alone must not pin any of the derived buffers after unmount. */
export type StoreyCache = WeakMap<Mesh, Compiled>

function compile(
  source: Mesh,
  matrix: Matrix4,
  plan: StoreyBands,
  cache: StoreyCache,
  jobs?: StoreyJobs,
) {
  const trackFaces = !!source.userData.elevatorButtonBatch
  const key = geometryKey(source, matrix) + (trackFaces ? '/pick' : '')
  const hit = cache.get(source)
  if (hit?.shape.stack === plan.key && hit.shape.key === key) return hit
  const shape = shapes.get(source.geometry)?.deref()
  if (shape?.stack === plan.key && shape.key === key) return makeParts(source, shape, cache)
  if (jobs?.available) {
    const buffers = jobs.read(key, source, matrix, plan, trackFaces)
    if (!buffers) return
    // Do not create disposable geometries until every primitive in the root is ready.
    return () => {
      const shared = shapes.get(source.geometry)?.deref()
      if (shared?.stack === plan.key && shared.key === key) return makeParts(source, shared, cache)
      return makeParts(
        source,
        { key, stack: plan.key, users: 0, slices: assemble(buffers, plan) },
        cache,
      )
    }
  }
  const slices = sliceTransversalByLevels(
    source.geometry,
    matrix,
    plan,
    Array.isArray(source.material),
    trackFaces,
  )
  return makeParts(source, { key, stack: plan.key, users: 0, slices }, cache)
}

function makeParts(source: Mesh, shape: Shape, cache: StoreyCache) {
  shapes.set(source.geometry, new WeakRef(shape))
  const parts = shape.slices.map(({ geometry, band }) => {
    const mesh = new Mesh(geometry, source.material)
    mesh.name = `slice_L${String(band.owner.ordinal).padStart(2, '0')}`
    mesh.userData = { ...source.userData, storeyId: band.owner.id, pascalExport: 'strip' }
    derived.add(mesh)
    return { mesh, band }
  })
  const vertical = new Vector3()
  const result = { shape, parts, vertical }
  cache.set(source, result)
  return result
}

export type StoreyPose = { offset: number; visible: boolean; revealing: boolean }
export type StoreyView = {
  plan: StoreyBands
  poses: ReadonlyMap<string, StoreyPose>
  minY: number
  maxY: number
  originY: number
}

function attach(source: Mesh, compiled: Compiled, resume = false) {
  if (!resume) compiled.shape.users++
  const reasons = effectiveHeldReasons(source)
  for (const { mesh } of compiled.parts) {
    if (!resume) {
      mesh.layers.mask = modelLayerMask(source)
      if (reasons) for (const reason of reasons) hideFromScene(mesh, reason)
    }
    source.add(mesh)
  }
  hideFromScene(source, 'unmerged')
}

function detach(source: Mesh, compiled: Compiled, dispose: boolean) {
  if (dispose) compiled.shape.users--
  for (const { mesh } of compiled.parts) {
    mesh.removeFromParent()
    if (!dispose) continue
    const reasons = effectiveHeldReasons(mesh)
    if (reasons) for (const reason of reasons) showInScene(mesh, reason)
    if (compiled.shape.users === 0) {
      mesh.geometry.disposeBoundsTree?.()
      mesh.geometry.dispose()
    }
  }
  showInScene(source, 'unmerged')
}

/** Children retain the primitive's complete authored transform, semantic ancestry and
 * visibility. Translating by the inverse Y column gives a vertical displacement even on
 * a pitched, non-uniformly scaled or mirrored asset. No storey clipping material is used. */
export class StoreyDisplay {
  private active = new Map<Mesh, Compiled>()
  private readonly matrices: Matrix4[] = []
  private readonly origin = new Matrix4()
  private readonly inverse = new Matrix4()

  constructor(private readonly cache: StoreyCache = new WeakMap()) {}

  update(root: Object3D, view: StoreyView, jobs?: StoreyJobs) {
    let pending = false
    const ready: (() => void)[] = []
    const next = new Map<Mesh, Compiled>()
    const visit = (object: Object3D, parent: Matrix4, depth: number) => {
      if (derived.has(object)) return
      if (object.matrixAutoUpdate) object.updateMatrix()
      this.matrices[depth] ??= new Matrix4()
      const matrix = this.matrices[depth]
      matrix.multiplyMatrices(parent, object.matrix)
      if ((object as Mesh).isMesh && (modelLayerMask(object) & (1 << SCENE_LAYER)) !== 0) {
        const mesh = object as Mesh
        if (
          'isSkinnedMesh' in mesh ||
          'isInstancedMesh' in mesh ||
          'isBatchedMesh' in mesh ||
          !mesh.geometry.getAttribute('position') ||
          matrix.determinant() === 0
        )
          throw new Error('Unsupported storey mesh')
        const compiled = compile(mesh, matrix, view.plan, this.cache, jobs)
        if (!compiled) pending = true
        else if (typeof compiled === 'function') {
          const vertical = new Vector3().setFromMatrixColumn(this.inverse.copy(matrix).invert(), 1)
          ready.push(() => {
            const result = compiled()
            result.vertical.copy(vertical)
            next.set(mesh, result)
          })
        } else {
          compiled.vertical.setFromMatrixColumn(this.inverse.copy(matrix).invert(), 1)
          next.set(mesh, compiled)
        }
      }
      for (const child of object.children) visit(child, matrix, depth + 1)
    }
    try {
      visit(root, this.origin.makeTranslation(0, view.originY, 0), 0)
      if (pending) {
        this.dispose()
        return 'pending'
      }
      for (const build of ready) build()
    } catch {
      // A dynamic or unsupported primitive falls back as a whole, never a partial shell.
      this.dispose()
      return false
    }
    for (const [mesh, compiled] of this.active)
      if (next.get(mesh) !== compiled) detach(mesh, compiled, true)
    for (const [source, compiled] of next) {
      if (this.active.get(source) !== compiled) attach(source, compiled)
      for (const { mesh, band } of compiled.parts) {
        const pose = view.poses.get(band.owner.id)!
        const shown = pose.revealing || (band.lo >= view.minY && band.hi <= view.maxY)
        mesh.position.copy(compiled.vertical).multiplyScalar(pose.offset)
        mesh.raycast = source.raycast
        mesh.material = source.material
        mesh.castShadow = source.castShadow
        mesh.receiveShadow = source.receiveShadow
        mesh.renderOrder = source.renderOrder
        mesh.visible = pose.visible && (shown || source.castShadow)
        if (shown && pose.visible) showInScene(mesh, 'shadow-only')
        else hideFromScene(mesh, 'shadow-only')
      }
    }
    this.active = next
    return next.size > 0
  }

  suspend() {
    for (const [mesh, compiled] of this.active) detach(mesh, compiled, false)
    return () => {
      for (const [mesh, compiled] of this.active) attach(mesh, compiled, true)
    }
  }

  dispose() {
    for (const [mesh, compiled] of this.active) detach(mesh, compiled, true)
    this.active.clear()
  }
}
