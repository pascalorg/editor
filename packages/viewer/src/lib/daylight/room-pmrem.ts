import {
  Box3,
  CubeCamera,
  DataTexture,
  FloatType,
  HalfFloatType,
  type LightShadow,
  LinearMipmapLinearFilter,
  type PerspectiveCamera,
  RenderTarget,
  RepeatWrapping,
  RGBAFormat,
  type Scene,
  Vector3,
} from 'three'
import {
  bool,
  cameraWorldMatrix,
  context,
  cubeTexture,
  equirectDirection,
  equirectUV,
  Fn,
  float,
  If,
  int,
  ivec2,
  Loop,
  max,
  min,
  positionViewDirection,
  positionWorld,
  select,
  texture,
  uniform,
  vec3,
} from 'three/tsl'
import {
  CubeRenderTarget,
  Lighting,
  type Node,
  NodeMaterial,
  QuadMesh,
  RendererUtils,
  type WebGPURenderer,
} from 'three/webgpu'
import { scenePassLayers } from '../layers'
import { readExpAbFlags } from './exp-ab-flags'
import { RoomFaceBudget, releaseCameraProbe, reserveCameraProbe } from './room-bake-budget'
import { type CaptureTopology, outsideRoomCapture, roomCaptureBounds } from './room-capture-bounds'
import { RoomCaptureMaterials } from './room-capture-materials'
import { daylightRooms } from './rooms'

const FACE_SIZE = 256
const WIDTH = FACE_SIZE * 2
const HEIGHT = FACE_SIZE
// Match r187 PMREMGenerator's roughness levels and filtered-importance sampling.
const LAST_MIP = Math.log2(FACE_SIZE) - 3
const ATLAS_TEXELS_PER_LAYER = (() => {
  let texels = 0
  for (let w = WIDTH, h = HEIGHT; w >= 1 || h >= 1; ) {
    texels += Math.max(1, w) * Math.max(1, h)
    if (w === 1 && h === 1) break
    w = Math.max(1, w >> 1)
    h = Math.max(1, h >> 1)
  }
  return texels
})()
const GGX_SAMPLES = 256
const ROUGH_LEVELS = 3
const INTEGRATION_SIZE = 16
const QUIET_SECONDS = 0.6
// For V=N the GGX importance samples depend only on mip roughness. Store the
// tangent-space direction and source LOD once instead of recomputing them per pixel.
function reflectionKernel() {
  const values = new Float32Array((LAST_MIP - ROUGH_LEVELS) * GGX_SAMPLES * 4)
  for (let mip = 1; mip <= LAST_MIP - ROUGH_LEVELS; mip++) {
    const roughness = 1 - Math.sqrt(1 - mip / LAST_MIP)
    const alpha2 = roughness ** 4
    for (let i = 0; i < GGX_SAMPLES; i++) {
      const u = i / GGX_SAMPLES
      let angle = 0
      for (let bits = i, weight = Math.PI; bits; bits >>= 1, weight *= 0.5) {
        if (bits & 1) angle += weight
      }
      const invQ = 1 / (1 - u + alpha2 * u)
      const z = Math.max(0, (1 - u - alpha2 * u) * invQ)
      const radius = Math.sqrt(Math.max(0, 1 - z * z))
      const lod =
        Math.log2(FACE_SIZE * alpha2 * invQ) + 0.5 * Math.log2(6 / (GGX_SAMPLES * alpha2)) + 0.5
      values.set(
        [radius * Math.cos(angle), radius * Math.sin(angle), z, Math.max(lod, 0)],
        ((mip - 1) * GGX_SAMPLES + i) * 4,
      )
    }
  }
  const table = new DataTexture(values, GGX_SAMPLES, LAST_MIP - ROUGH_LEVELS, RGBAFormat, FloatType)
  table.needsUpdate = true
  return table
}

// Opposite texels have the same solid angle. Store one hemisphere of the
// native 16×16 cubemap quadrature, and choose the facing texel in the shader.
function integrationKernel() {
  const values = new Float32Array(3 * INTEGRATION_SIZE ** 2 * 4)
  const ray = new Vector3()
  let offset = 0
  for (let face = 0; face < 3; face++) {
    for (let y = 0; y < INTEGRATION_SIZE; y++) {
      for (let x = 0; x < INTEGRATION_SIZE; x++) {
        const u = (2 * (x + 0.5)) / INTEGRATION_SIZE - 1
        const v = (2 * (y + 0.5)) / INTEGRATION_SIZE - 1
        if (face === 0) ray.set(1, u, v)
        else if (face === 1) ray.set(u, 1, v)
        else ray.set(u, v, 1)
        const weight = ray.length() ** -3
        ray.normalize().toArray(values, offset)
        values[offset + 3] = weight
        offset += 4
      }
    }
  }
  const table = new DataTexture(values, 3 * INTEGRATION_SIZE ** 2, 1, RGBAFormat, FloatType)
  table.needsUpdate = true
  return table
}

type Room = (typeof daylightRooms.rooms)[number]
type N = any

export function roomProbeBox(room: Room, offset: number) {
  const box = new Box3()
  const floor = room.centroid.y + offset
  const ceiling = room.ceilingY + offset
  for (const [x, z] of room.zone.polygon) {
    box.expandByPoint(new Vector3(x, floor, z))
    box.expandByPoint(new Vector3(x, ceiling, z))
  }
  if (!room.enclosed || box.isEmpty() || ceiling <= floor) return null
  const origin = room.centroid.clone().setY((floor + ceiling) * 0.5)
  return { box, origin }
}

/** Intersect the actual ray. A receiver on a dilated room-map edge can start outside the box. */
export function boxProjectedDirection(
  p: Node<'vec3'>,
  ray: Node<'vec3'>,
  lo: Node<'vec3'>,
  hi: Node<'vec3'>,
  origin: Node<'vec3'>,
) {
  function slab(axis: 'x' | 'y' | 'z') {
    const d = ray[axis]
    const parallel = d.equal(0)
    const divisor = select(parallel, 1, d)
    const a = lo[axis].sub(p[axis]).div(divisor)
    const b = hi[axis].sub(p[axis]).div(divisor)
    const outside = p[axis].lessThan(lo[axis]).or(p[axis].greaterThan(hi[axis]))
    // A parallel ray either stays in this slab forever or misses the box altogether.
    return {
      near: select(parallel, select(outside, 1e30, -1e30), min(a, b)),
      far: select(parallel, float(1e30), max(a, b)),
    }
  }
  const x = slab('x'),
    y = slab('y'),
    z = slab('z')
  const near = max(x.near, max(y.near, z.near))
  const far = min(x.far, min(y.far, z.far))
  const hit = p.add(ray.mul(select(near.greaterThan(0), near, far)))
  return select(far.greaterThanEqual(max(0, near)), hit.sub(origin).normalize(), ray)
}

function headers(count: number) {
  const map = new DataTexture(new Float32Array(12 * count), 3, count, RGBAFormat, FloatType)
  map.needsUpdate = true
  return map
}

/** Stable bindings even when the room table changes after materials have compiled. */
class ProbeBindings {
  readonly atlas = new RenderTarget(1, 1, {
    depth: 2,
    depthBuffer: false,
    type: HalfFloatType,
    minFilter: LinearMipmapLinearFilter,
    wrapS: RepeatWrapping,
    generateMipmaps: true,
    mipmapsAutoUpdate: false,
  })
  readonly samples = (texture(this.atlas.texture) as N).setUpdateMatrix(false)
  readonly probeHeaders = (texture(headers(1)) as N).setUpdateMatrix(false)
  readonly roomCount = uniform(0)
  readonly maxLod = uniform(0)

  reset(count: number, layers: number) {
    this.roomCount.value = count
    this.probeHeaders.value.dispose()
    this.probeHeaders.value = headers(Math.max(1, count))
    this.atlas.setSize(layers ? WIDTH : 1, layers ? HEIGHT : 1, Math.max(2, layers))
  }

  publish(
    index: number,
    layer: number,
    { box, origin }: NonNullable<ReturnType<typeof roomProbeBox>>,
  ) {
    const map = this.probeHeaders.value as DataTexture
    const values = map.image.data as Float32Array
    values.set(
      [...box.min.toArray(), layer + 1, ...box.max.toArray(), 0, ...origin.toArray(), 0],
      index * 12,
    )
    map.needsUpdate = true
  }

  unpublish(index: number) {
    const map = this.probeHeaders.value as DataTexture
    const values = map.image.data as Float32Array
    const offset = index * 12
    if (offset < 0 || offset + 12 > values.length) return
    values.fill(0, offset, offset + 12)
    map.needsUpdate = true
  }

  private sampleDir(lo: N, hi: N, origin: N, layer: N, normal: N, rough: N) {
    const ray = positionViewDirection.negate().reflect(normal).transformDirection(cameraWorldMatrix)
    const dir = boxProjectedDirection(positionWorld, ray, lo.xyz, hi.xyz, origin.xyz)
    const lod = rough.mul(float(2).sub(rough)).mul(this.maxLod)
    return this.samples.sample(equirectUV(dir)).setUpdateMatrix(false).depth(layer).level(lod).rgb
  }

  /**
   * Adds local indoor specular radiance directly to `radTarget` (and optionally `clearcoatTarget`),
   * guarding `probeHeaders.load` behind `If(valid)` and evaluating `fallback` at most once even on
   * clearcoat materials.
   */
  addRadiance(
    room: N,
    indoor: N,
    fallback: N,
    radTarget: N,
    clearcoatTarget: N,
    normal: N,
    rough: N,
    clearcoatNormal: N = normal,
    clearcoatRough: N = rough,
  ) {
    const localRad = vec3(0).toVar()
    const localClearcoat = clearcoatTarget ? vec3(0).toVar() : null
    const hit = bool(false).toVar()
    If(indoor, () => {
      const valid = room.greaterThanEqual(0).and(room.lessThan(this.roomCount))
      If(valid, () => {
        const row = int(room)
        const lo = this.probeHeaders.load(ivec2(0, row)).setUpdateMatrix(false).toVar()
        If(lo.w.greaterThan(0), () => {
          hit.assign(true)
          const hi = this.probeHeaders.load(ivec2(1, row)).setUpdateMatrix(false).toVar()
          const origin = this.probeHeaders.load(ivec2(2, row)).setUpdateMatrix(false).toVar()
          const layer = int(lo.w).sub(1)
          localRad.assign(this.sampleDir(lo, hi, origin, layer, normal, rough))
          if (localClearcoat) {
            localClearcoat.assign(
              this.sampleDir(lo, hi, origin, layer, clearcoatNormal, clearcoatRough),
            )
          }
        })
      })
    })
    If(hit.not(), () => {
      const fb = fallback.toVar()
      localRad.assign(fb)
      if (localClearcoat) localClearcoat.assign(fb)
    })
    radTarget.addAssign(localRad)
    if (clearcoatTarget && localClearcoat) clearcoatTarget.addAssign(localClearcoat)
  }

  radiance(room: N, indoor: N, fallback: N, normal: N, rough: N) {
    return Fn(() => {
      const result = vec3(0).toVar()
      this.addRadiance(room, indoor, fallback, result, null, normal, rough)
      return result
    })()
  }
}

const bindings = new WeakMap<object, ProbeBindings>()
export function roomProbeBindings(renderer: object) {
  let value = bindings.get(renderer)
  if (!value) {
    value = new ProbeBindings()
    bindings.set(renderer, value)
  }
  return value
}

type Probe = NonNullable<ReturnType<typeof roomProbeBox>> & { index: number }

export type RoomPmremStats = {
  cap: number | null
  totalCandidates: number
  allocatedLayers: number
  physicalLayers: number
  residentRooms: number[]
  publishedRooms: number[]
  pendingRooms: number[]
  evictions: number
  width: number
  height: number
  estimatedAtlasBytes: number
}

/** One scene face or one filter/publish step per admitted frame. */
export class RoomProbeCapture {
  private readonly bindings: ProbeBindings
  private readonly source = new CubeRenderTarget(FACE_SIZE, {
    type: HalfFloatType,
    minFilter: LinearMipmapLinearFilter,
    generateMipmaps: true,
  })
  private readonly camera = new CubeCamera(0.02, 100, this.source)
  private readonly layerLimit: number
  private readonly headerLimit: number
  private readonly context: WebGPURenderer['contextNode']
  private readonly filterMaterial = new NodeMaterial()
  private readonly integration = integrationKernel()
  private readonly alpha2 = uniform(1)
  private readonly pack = new QuadMesh(this.filterMaterial)
  private readonly kernel = reflectionKernel()
  private readonly mip = uniform(0, 'int')
  private readonly materials = new RoomCaptureMaterials()
  // RenderObjects keys include the lighting node, even for Three's implicit backside pass.
  private readonly captureLighting = new Lighting()
  private captureBounds = new Box3()
  private readonly objectBounds = new Box3()
  private revision = ''
  private rooms: Room[] | null = null
  private quiet = 0
  private probes: Probe[] | null = null
  private candidateByRoom = new Map<number, Probe>()
  private roomLayer = new Map<number, number>()
  private lruOrder: number[] = []
  private publishedRooms = new Set<number>()
  private pendingRooms = new Set<number>()
  private activeRoom: number | null = null
  private activeCap: number | null = null
  private allocatedLayers = 0
  private evictions = 0
  private cameraSlices = 0
  private face = 0
  private readonly work = new RoomFaceBudget()

  private touchLru(roomIndex: number) {
    const pos = this.lruOrder.indexOf(roomIndex)
    if (pos !== -1) this.lruOrder.splice(pos, 1)
    this.lruOrder.push(roomIndex)
  }

  private promotePriorityRooms(order: readonly number[] | undefined) {
    if (!this.probes || this.activeCap === null || !order?.length || this.allocatedLayers === 0) {
      return
    }
    const cameraRoom = order[0]
    if (cameraRoom !== undefined && this.roomLayer.has(cameraRoom)) {
      this.touchLru(cameraRoom)
    }
    const windowRooms: number[] = []
    const seen = new Set<number>()
    for (const roomIdx of order) {
      if (!this.candidateByRoom.has(roomIdx) || seen.has(roomIdx)) continue
      seen.add(roomIdx)
      windowRooms.push(roomIdx)
      if (windowRooms.length >= this.allocatedLayers) break
    }
    const hardProtected = new Set<number>()
    if (cameraRoom !== undefined) hardProtected.add(cameraRoom)
    if (this.activeRoom !== null) hardProtected.add(this.activeRoom)
    const windowSet = new Set<number>(windowRooms)
    for (const roomIdx of windowRooms) {
      if (this.roomLayer.has(roomIdx)) this.touchLru(roomIdx)
    }
    for (let rank = 0; rank < windowRooms.length; rank++) {
      const incomingIndex = windowRooms[rank]!
      hardProtected.add(incomingIndex)
      if (this.roomLayer.has(incomingIndex)) continue
      const incoming = this.candidateByRoom.get(incomingIndex)!
      // Prefer evicting residents outside the priority window so incoming resident rooms are not
      // thrashed; fall back to trailing lower-priority rooms only when an active capture pins a slot.
      let victim = this.lruOrder.find(
        (roomIdx) =>
          !hardProtected.has(roomIdx) && !windowSet.has(roomIdx) && this.roomLayer.has(roomIdx),
      )
      if (victim === undefined) {
        for (let r = windowRooms.length - 1; r > rank; r--) {
          const trailing = windowRooms[r]!
          if (!hardProtected.has(trailing) && this.roomLayer.has(trailing)) {
            victim = trailing
            break
          }
        }
      }
      if (victim === undefined) break
      const freedLayer = this.roomLayer.get(victim)!
      this.roomLayer.delete(victim)
      this.pendingRooms.delete(victim)
      this.publishedRooms.delete(victim)
      this.bindings.unpublish(victim)
      const victimIdx = this.lruOrder.indexOf(victim)
      if (victimIdx !== -1) this.lruOrder.splice(victimIdx, 1)
      this.probes[freedLayer] = incoming
      this.roomLayer.set(incomingIndex, freedLayer)
      this.pendingRooms.add(incomingIndex)
      this.lruOrder.push(incomingIndex)
      this.evictions++
    }
  }

  getStats(): RoomPmremStats {
    const atlas = this.bindings.atlas
    const hasAtlas = atlas.width > 1 && atlas.height > 1
    const physicalLayers = hasAtlas ? atlas.depth : 0
    const width = hasAtlas ? atlas.width : 0
    const height = hasAtlas ? atlas.height : 0
    return {
      cap: this.activeCap,
      totalCandidates: this.candidateByRoom.size,
      allocatedLayers: this.allocatedLayers,
      physicalLayers,
      residentRooms: [...this.roomLayer.keys()],
      publishedRooms: [...this.publishedRooms],
      pendingRooms: [...this.pendingRooms],
      evictions: this.evictions,
      width,
      height,
      estimatedAtlasBytes: physicalLayers * ATLAS_TEXELS_PER_LAYER * 8,
    }
  }

  private restartCube() {
    this.cameraSlices = 0
    this.face = 0
    this.work.reset()
  }

  constructor(
    private readonly renderer: WebGPURenderer,
    roomContext: WebGPURenderer['contextNode'],
  ) {
    const backend = renderer.backend as { device?: GPUDevice; gl?: WebGL2RenderingContext }
    const gl = backend.gl
    this.layerLimit =
      backend.device?.limits.maxTextureArrayLayers ??
      gl?.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) ??
      256
    this.headerLimit =
      backend.device?.limits.maxTextureDimension2D ?? gl?.getParameter(gl.MAX_TEXTURE_SIZE) ?? 2048
    this.bindings = roomProbeBindings(renderer)
    this.camera.layers.mask = scenePassLayers().mask
    this.camera.coordinateSystem = renderer.coordinateSystem
    this.camera.updateCoordinateSystem()
    // Capture room diffuse lighting and sky enclosure without reflecting the probes back into themselves.
    this.context = context({
      ...(renderer.contextNode.value as object),
      ...(roomContext.value as object),
      getRoomSpecular: () => null,
    })
    const envMap = cubeTexture(this.source.texture)
    const direction = equirectDirection()
    const table = texture(this.kernel)
    const glossy = Fn(() => {
      const n = direction.toVar()
      const up = select(n.z.abs().lessThan(0.999), vec3(0, 0, 1), vec3(1, 0, 0))
      const tangent = up.cross(n).normalize().toVar()
      const bitangent = n.cross(tangent).toVar()
      const color = vec3(0).toVar()
      const total = float(0).toVar()
      Loop(GGX_SAMPLES, ({ i }) => {
        const sample = table.load(ivec2(i, this.mip.sub(1))).toVar()
        const ray = tangent.mul(sample.x).add(bitangent.mul(sample.y)).add(n.mul(sample.z))
        color.addAssign(envMap.sample(ray).level(sample.w).rgb.mul(sample.z))
        total.addAssign(sample.z)
      })
      return color.div(total)
    })()
    const texels = texture(this.integration)
    const rough = Fn(() => {
      const n = direction.toVar()
      const color = vec3(0).toVar()
      const total = float(0).toVar()
      Loop(3 * INTEGRATION_SIZE ** 2, ({ i }) => {
        const sample = texels.load(ivec2(i, 0)).toVar()
        const cosine = n.dot(sample.xyz).toVar()
        const ray = select(cosine.lessThan(0), sample.xyz.negate(), sample.xyz)
        const d = this.alpha2.add(1).add(this.alpha2.sub(1).mul(cosine.abs()))
        const weight = cosine.abs().mul(sample.w).div(d.mul(d)).toVar()
        color.addAssign(
          envMap
            .sample(ray)
            .level(float(Math.log2(FACE_SIZE / INTEGRATION_SIZE)))
            .rgb.mul(weight),
        )
        total.addAssign(weight)
      })
      return color.div(total)
    })()
    this.filterMaterial.fragmentNode = Fn(() => {
      const result = vec3(0).toVar()
      If(this.mip.equal(0), () => result.assign(envMap.sample(direction).level(float(0)).rgb))
        .ElseIf(this.mip.lessThanEqual(LAST_MIP - ROUGH_LEVELS), () => result.assign(glossy))
        .Else(() => result.assign(rough))
      return result
    })()
    this.filterMaterial.depthTest = this.filterMaterial.depthWrite = false
  }

  /** Queues only the listed room indices for re-capture without resetting unaffected rooms. */
  invalidateRooms(roomIndices: Iterable<number>) {
    if (!this.probes) return
    for (const roomIndex of roomIndices) {
      if (!this.roomLayer.has(roomIndex)) continue
      this.pendingRooms.add(roomIndex)
      if (this.activeRoom === roomIndex) this.restartCube()
    }
  }

  private suspendedCount: number | null = null

  setPresented(presented: boolean) {
    if (!presented && this.suspendedCount === null) {
      this.suspendedCount = this.bindings.roomCount.value
      this.bindings.roomCount.value = 0
      releaseCameraProbe(this.renderer, this)
      this.quiet = 0
      this.restartCube()
    } else if (presented && this.suspendedCount !== null) {
      this.bindings.roomCount.value = this.suspendedCount
      this.suspendedCount = null
    }
  }

  // A compatible analytical rebuild retains the stable room indices and capture boxes.
  adoptRooms(previous: Room[], next: Room[]) {
    if (this.rooms === previous) this.rooms = next
  }

  update(
    scene: Scene,
    rooms: Room[],
    offsets: number[],
    shown: boolean[],
    revision: string,
    busy: boolean,
    dt: number,
    order?: readonly number[],
    canSubmit = true,
    topology?: CaptureTopology,
    onPublish?: (roomIndex: number) => void,
  ): boolean {
    if (this.activeRoom !== order?.[0]) releaseCameraProbe(this.renderer, this)
    if (this.rooms !== rooms || this.revision !== revision) {
      releaseCameraProbe(this.renderer, this)
      this.rooms = rooms
      this.revision = revision
      this.bindings.roomCount.value = 0
      this.quiet = 0
      this.probes = null
      this.candidateByRoom.clear()
      this.roomLayer.clear()
      this.lruOrder = []
      this.publishedRooms.clear()
      this.pendingRooms.clear()
      this.activeRoom = null
      this.activeCap = readExpAbFlags().pmremCap ?? 6
      this.allocatedLayers = 0
      this.evictions = 0
      this.restartCube()
    }
    if (busy) {
      releaseCameraProbe(this.renderer, this)
      this.quiet = 0
      this.restartCube()
      return false
    }
    this.quiet += Math.min(dt, 0.1)
    if (this.quiet < QUIET_SECONDS) return false
    // Claim the next available frame even if the global fence is still busy.
    // Otherwise an already-quiet GI grid can take the first slot on camera entry.
    if (!canSubmit) {
      const first = order?.[0]
      if (first === undefined) return false
      const room = rooms[first]
      const eligible = this.probes
        ? this.pendingRooms.has(first) ||
          (this.activeCap !== null && this.candidateByRoom.has(first) && !this.roomLayer.has(first))
        : room &&
          first < this.headerLimit &&
          shown[room.levelIndex] &&
          roomProbeBox(room, offsets[room.levelIndex] ?? 0)
      if (eligible && (this.activeRoom !== first || this.cameraSlices < 3))
        reserveCameraProbe(this.renderer, rooms, first, this)
      return false
    }
    if (!this.probes) {
      // Excess rooms use the analytical fallback on devices with smaller arrays (or bounded LRU cap).
      this.probes = []
      this.candidateByRoom.clear()
      this.lruOrder = []
      const indices: number[] = []
      if (order && order.length > 0) {
        const seen = new Set<number>()
        for (const index of order) {
          if (index >= 0 && index < rooms.length && !seen.has(index)) {
            seen.add(index)
            indices.push(index)
          }
        }
        for (let index = 0; index < rooms.length; index++) {
          if (!seen.has(index)) indices.push(index)
        }
      } else {
        for (let index = 0; index < rooms.length; index++) indices.push(index)
      }
      const effectiveLimit =
        this.activeCap !== null ? Math.min(this.layerLimit, this.activeCap) : this.layerLimit
      let maxCandidateIndex = -1
      for (const index of indices) {
        if (index >= this.headerLimit) continue
        const room = rooms[index]!
        if (!shown[room.levelIndex] || !room.enclosed) continue
        const probe = roomProbeBox(room, offsets[room.levelIndex] ?? 0)
        if (!probe) continue
        const entry: Probe = { ...probe, index }
        this.candidateByRoom.set(index, entry)
        maxCandidateIndex = Math.max(maxCandidateIndex, index)
        if (this.probes.length < effectiveLimit) {
          this.roomLayer.set(index, this.probes.length)
          this.probes.push(entry)
          this.lruOrder.push(index)
          this.pendingRooms.add(index)
        }
      }
      this.allocatedLayers = this.probes.length
      this.bindings.reset(maxCandidateIndex + 1, this.probes.length)
    }
    this.promotePriorityRooms(order)
    if (!this.pendingRooms.size) return false
    const wanted =
      order?.find((index) => this.pendingRooms.has(index)) ??
      this.pendingRooms.values().next().value
    if (wanted === undefined) return false
    const cameraRoom = order?.[0]
    if (
      cameraRoom !== undefined &&
      wanted !== cameraRoom &&
      daylightRooms.gi.prioritizes(this.renderer, rooms[cameraRoom])
    )
      return false
    if (wanted !== this.activeRoom) {
      this.activeRoom = wanted
      this.restartCube()
    }
    if (wanted === order?.[0]) {
      if (++this.cameraSlices < 3) reserveCameraProbe(this.renderer, rooms, wanted, this)
      else releaseCameraProbe(this.renderer, this)
    }
    const targetLayer = this.roomLayer.get(wanted)!
    const probe = this.probes[targetLayer]!
    const r = this.renderer
    // @ts-expect-error r187 accepts (renderer, scene); the declaration omits scene.
    const state = RendererUtils.resetRendererAndSceneState(r, scene)
    // WebGPU r187 checks the individual LightShadow flags in ShadowNode.updateBefore.
    const shadows: { shadow: LightShadow; autoUpdate: boolean; needsUpdate: boolean }[] = []
    // The common renderer has no global update flags in r187. Preserve them on
    // renderer wrappers that expose them as well.
    const shadowMap = r.shadowMap as typeof r.shadowMap & {
      autoUpdate?: boolean
      needsUpdate?: boolean
    }
    const prevShadowAutoUpdate = shadowMap.autoUpdate
    const prevShadowNeedsUpdate = shadowMap.needsUpdate
    const previousContext = r.contextNode
    const previousLighting = r.lighting
    const previousXR = r.xr.enabled
    const cameraY = daylightRooms.cameraY.value
    try {
      r.xr.enabled = false
      if (prevShadowAutoUpdate !== undefined) shadowMap.autoUpdate = false
      if (prevShadowNeedsUpdate !== undefined) shadowMap.needsUpdate = false
      if (this.face < 6) {
        scene.traverseVisible((object) => {
          const shadow = (object as typeof object & { shadow?: LightShadow }).shadow
          if (!object.castShadow || !shadow) return
          shadows.push({ shadow, autoUpdate: shadow.autoUpdate, needsUpdate: shadow.needsUpdate })
          shadow.autoUpdate = shadow.needsUpdate = false
        })
        if (this.face === 0 && !this.work.pending)
          this.captureBounds = roomCaptureBounds(rooms, wanted, topology, offsets)
        this.camera.position.copy(probe.origin)
        this.camera.updateMatrixWorld()
        const camera = this.camera.children[this.face] as PerspectiveCamera
        const forward = camera.getWorldDirection(new Vector3())
        const far = new Vector3(
          forward.x > 0 ? this.captureBounds.max.x : this.captureBounds.min.x,
          forward.y > 0 ? this.captureBounds.max.y : this.captureBounds.min.y,
          forward.z > 0 ? this.captureBounds.max.z : this.captureBounds.min.z,
        )
          .sub(probe.origin)
          .dot(forward)
        camera.far = Math.max(0.1, far + 1)
        camera.updateProjectionMatrix()
        r.lighting = this.captureLighting
        r.contextNode = this.context
        daylightRooms.cameraY.value = probe.origin.y
        r.setRenderObjectFunction((...args) => {
          // Keep the original batch and geometry so Three supplies skinning, instance
          // transforms and group ranges. Omit planar reflectors before updateBefore.
          const [object, drawScene, drawCamera, geometry, material] = args
          if (drawScene !== scene || drawCamera !== camera) {
            r.renderObject(...args)
            return
          }
          if (this.work.pending || material.userData.isWaterReflector) return
          if (outsideRoomCapture(object, geometry, material, this.captureBounds, this.objectBounds))
            return
          if (!this.work.admit(r.info.memory.programs)) {
            if (this.work.pending) this.source.texture.mipmapsAutoUpdate = false
            return
          }
          args[4] = this.materials.get(material)
          r.renderObject(...args)
        })
        r.autoClear = !this.work.pending
        this.work.begin(r.info.memory.programs)
        this.source.texture.mipmapsAutoUpdate = this.face === 5
        r.setRenderTarget(this.source, this.face)
        r.render(scene, camera)
        this.work.finish()
        if (!this.work.pending) this.face++
      } else {
        this.filter(targetLayer)
        this.bindings.publish(probe.index, targetLayer, probe)
        this.publishedRooms.add(probe.index)
        this.pendingRooms.delete(probe.index)
        onPublish?.(probe.index)
        releaseCameraProbe(this.renderer, this)
        this.activeRoom = null
        this.restartCube()
      }
    } catch (error) {
      // A failed face or partial filter write must never leave a corrupted layer published.
      console.warn('[viewer/room-pmrem] Could not capture room', probe.index, error)
      this.pendingRooms.delete(probe.index)
      if (this.face >= 6 || !this.publishedRooms.has(probe.index)) {
        this.publishedRooms.delete(probe.index)
        this.bindings.unpublish(probe.index)
      }
      releaseCameraProbe(this.renderer, this)
      this.activeRoom = null
      this.restartCube()
    } finally {
      if (prevShadowAutoUpdate !== undefined) shadowMap.autoUpdate = prevShadowAutoUpdate
      if (prevShadowNeedsUpdate !== undefined) shadowMap.needsUpdate = prevShadowNeedsUpdate
      for (const { shadow, autoUpdate, needsUpdate } of shadows) {
        shadow.autoUpdate = autoUpdate
        shadow.needsUpdate = needsUpdate
      }
      daylightRooms.cameraY.value = cameraY
      r.lighting = previousLighting
      r.contextNode = previousContext
      r.xr.enabled = previousXR
      // @ts-expect-error r187 accepts (renderer, scene, state).
      RendererUtils.restoreRendererAndSceneState(r, scene, state)
    }
    return true
  }

  private filter(targetLayer: number) {
    // Convolve into the published projection directly, eliminating an intermediate
    // cube pyramid and its six render passes per level.
    this.bindings.maxLod.value = LAST_MIP
    for (let mip = 0; mip <= LAST_MIP; mip++) {
      this.mip.value = mip
      this.alpha2.value = (1 - Math.sqrt(1 - mip / LAST_MIP)) ** 4
      this.renderer.setRenderTarget(this.bindings.atlas, targetLayer, mip)
      this.pack.render(this.renderer)
    }
  }

  hasPendingWork(
    rooms: readonly Room[],
    shown: readonly boolean[],
    order?: readonly number[],
  ): boolean {
    if (!this.probes) {
      return rooms.some(
        (room, index) =>
          index < this.headerLimit && Boolean(shown[room.levelIndex]) && room.enclosed,
      )
    }
    if (this.pendingRooms.size) return true
    let residents = 0
    for (const index of order ?? []) {
      if (residents >= this.allocatedLayers) break
      if (!this.candidateByRoom.has(index)) continue
      if (!this.roomLayer.has(index)) return true
      residents++
    }
    return false
  }

  dispose() {
    this.bindings.reset(0, 0)
    releaseCameraProbe(this.renderer, this)
    this.candidateByRoom.clear()
    this.roomLayer.clear()
    this.lruOrder = []
    this.pendingRooms.clear()
    this.allocatedLayers = 0
    this.evictions = 0
    this.source.dispose()
    this.filterMaterial.dispose()
    this.integration.dispose()
    this.kernel.dispose()
    this.materials.dispose()
    this.captureLighting.dispose()
  }
}
