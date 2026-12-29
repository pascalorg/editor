import {
  Box3,
  CubeCamera,
  HalfFloatType,
  LinearMipmapLinearFilter,
  type PerspectiveCamera,
  RenderTarget,
  RepeatWrapping,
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
import { bumpRenderImmutabilityEpoch } from '../../engine/static-render-immutability'
import { withRoomCapture } from '../../systems/level/interior-cull/suspension'
import { setGpuCaptureActive } from '../gpu-pipeline-diagnostics'
import { scenePassLayers } from '../layers'
import { withFrozenSceneMatrices } from '../scene-matrices'
import { disableTextureMatrix } from '../three-internals'
import { calibrateCaptureLight } from './capture-light'
import { daylightTable } from './daylight-lut'
import { resolvePmremCap } from './exp-ab-flags'
import {
  FACE_SIZE,
  GGX_SAMPLES,
  INTEGRATION_SIZE,
  integrationKernel,
  LAST_MIP,
  ROUGH_LEVELS,
  reflectionKernel,
} from './pmrem-kernels'
import { ProbeFill } from './probe-fill'
import {
  type RoomBakeBudget,
  RoomBakeView,
  RoomCaptureInstances,
  RoomFaceBudget,
  releaseCameraProbe,
  reserveCameraProbe,
} from './room-bake-budget'
import { type CaptureTopology, outsideRoomCapture, roomCaptureBounds } from './room-capture-bounds'
import { RoomCaptureMaterials } from './room-capture-materials'
import { RoomCapturePipelines } from './room-capture-pipelines'
import { withFrozenShadows } from './room-capture-shadows'
import { RoomPresentation } from './room-presentation'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'

const WIDTH = FACE_SIZE * 2
const HEIGHT = FACE_SIZE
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
const QUIET_SECONDS = 0.35

type Room = (typeof daylightRooms.rooms)[number]
type N = any

export function roomProbeBox(room: Room, offset: number) {
  const floor = room.centroid.y + offset
  const ceiling = room.ceilingY + offset
  if (!room.enclosed || !room.zone?.polygon?.length || ceiling <= floor) return null
  const box = new Box3()
  for (const [x, z] of room.zone.polygon) {
    box.expandByPoint(new Vector3(x, floor, z))
    box.expandByPoint(new Vector3(x, ceiling, z))
  }
  const origin = room.centroid.clone().setY((floor + ceiling) * 0.5)
  return box.isEmpty() ? null : { box, origin }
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
  readonly samples = disableTextureMatrix(texture(this.atlas.texture) as N)
  readonly metadata
  private readonly lut

  constructor(renderer: object) {
    this.lut = daylightRooms.map.lut.forRenderer(renderer)
    this.metadata = this.lut.probes
  }

  readonly roomCount = uniform(0)
  readonly maxLod = uniform(0)

  reset(count: number, layers: number) {
    this.roomCount.value = count
    this.metadata.value = daylightTable(new Float32Array(12 * Math.max(1, count)), 3)
    this.atlas.setSize(layers ? WIDTH : 1, layers ? HEIGHT : 1, Math.max(2, layers))
    bumpRenderImmutabilityEpoch('pmrem')
  }

  publish(
    index: number,
    layer: number,
    { box, origin }: NonNullable<ReturnType<typeof roomProbeBox>>,
  ) {
    const { data: values } = this.metadata.value.image
    const offset = index * 12
    box.min.toArray(values, offset)
    values[offset + 3] = layer + 1
    box.max.toArray(values, offset + 4)
    origin.toArray(values, offset + 8)
    this.metadata.value.version++
    bumpRenderImmutabilityEpoch('pmrem')
  }

  unpublish(index: number) {
    const { data: values } = this.metadata.value.image
    const offset = index * 12
    if (offset < 0 || offset + 12 > values.length) return
    values.fill(0, offset, offset + 12)
    this.metadata.value.version++
    bumpRenderImmutabilityEpoch('pmrem')
  }

  private sampleDir(lo: N, hi: N, origin: N, layer: N, normal: N, rough: N) {
    const ray = positionViewDirection.negate().reflect(normal).transformDirection(cameraWorldMatrix)
    const dir = boxProjectedDirection(positionWorld, ray, lo.xyz, hi.xyz, origin.xyz)
    const lod = rough.mul(float(2).sub(rough)).mul(this.maxLod)
    return disableTextureMatrix(this.samples.sample(equirectUV(dir)))
      .depth(layer)
      .level(lod).rgb
  }

  /**
   * Adds local indoor specular radiance directly to `radTarget` (and optionally `clearcoatTarget`),
   * guarding `metadata.load` behind `If(valid)` and evaluating `fallback` at most once even on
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
        const row = int(room).mul(3)
        const lo = this.lut.load('probes', row).toVar()
        If(lo.w.greaterThan(0), () => {
          hit.assign(true)
          const hi = this.lut.load('probes', row.add(1)).toVar()
          const origin = this.lut.load('probes', row.add(2)).toVar()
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
    value = new ProbeBindings(renderer)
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

/** One bounded capture slice or one filter/publish step per admitted frame. */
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
  /** Brightness of the lamps in the captures, × display white. */
  private emitters = 0
  private readonly fill = new ProbeFill()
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
  private promotionPending = false
  private readonly presentation = new RoomPresentation()
  private readonly instances = new RoomCaptureInstances()
  private readonly view = new RoomBakeView()
  private cameraSlices = 0
  private face = 0
  private readonly work = new RoomFaceBudget()
  private readonly pipelines = new RoomCapturePipelines()

  private touchLru(roomIndex: number) {
    const pos = this.lruOrder.indexOf(roomIndex)
    if (pos !== -1) this.lruOrder.splice(pos, 1)
    this.lruOrder.push(roomIndex)
  }

  private promotePriorityRooms(order: readonly number[] | undefined, canStart: boolean) {
    this.promotionPending = false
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
    // A settled on-demand view still needs another frame after moving to an
    // uncached room, even while the quiet gate or a GPU fence blocks capture.
    if (!canStart) {
      this.promotionPending = windowRooms.some((index) => !this.roomLayer.has(index))
      return
    }
    const hardProtected = new Set<number>()
    if (cameraRoom !== undefined) hardProtected.add(cameraRoom)
    // With only one layer, a teleport must be able to displace an unfinished cube.
    if (this.activeRoom !== null && this.allocatedLayers > 1) hardProtected.add(this.activeRoom)
    const windowSet = new Set<number>(windowRooms)
    for (const roomIdx of windowRooms) {
      if (this.roomLayer.has(roomIdx)) this.touchLru(roomIdx)
    }
    for (let rank = 0; rank < windowRooms.length; rank++) {
      const incomingIndex = windowRooms[rank]!
      hardProtected.add(incomingIndex)
      if (this.roomLayer.has(incomingIndex)) {
        // Keep useful published layers until we can actually start the next cube.
        if (this.pendingRooms.has(incomingIndex)) break
        continue
      }
      if (
        cameraRoom !== undefined &&
        incomingIndex !== cameraRoom &&
        daylightRooms.gi.prioritizes(this.renderer, this.rooms?.[cameraRoom])
      )
        break
      const incoming = this.candidateByRoom.get(incomingIndex)!
      // Prefer evicting residents outside the priority window so incoming resident rooms are not
      // thrashed; fall back to trailing lower-priority rooms only when an active capture pins a slot.
      const replaceable = (index: number) =>
        !hardProtected.has(index) && !windowSet.has(index) && this.roomLayer.has(index)
      // An allocated but unfinished background layer has no reflection to lose.
      let victim =
        this.lruOrder.find((index) => !this.publishedRooms.has(index) && replaceable(index)) ??
        this.lruOrder.find(replaceable)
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
      break
    }
    this.promotionPending = windowRooms.some((index) => !this.roomLayer.has(index))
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

  private enclosedRooms = 0
  private headerRooms = 0

  // Hidden rooms count towards the atlas size, so showing them never reallocates it.
  private discover(rooms: Room[], offsets: number[], shown: boolean[]) {
    this.candidateByRoom.clear()
    this.enclosedRooms = this.headerRooms = 0
    for (let index = 0; index < Math.min(rooms.length, this.headerLimit); index++) {
      const { levelIndex } = rooms[index]!
      const probe = roomProbeBox(rooms[index]!, offsets[levelIndex] ?? 0)
      if (!probe) continue
      this.enclosedRooms++
      this.headerRooms = index + 1
      if (!shown[levelIndex]) continue
      const entry = { ...probe, index }
      this.candidateByRoom.set(index, entry)
      const layer = this.roomLayer.get(index)
      if (layer !== undefined) this.probes![layer] = entry
    }
  }

  private assignLayers(order: readonly number[] = []) {
    for (const index of new Set([...order, ...this.candidateByRoom.keys()])) {
      if (this.roomLayer.size >= this.allocatedLayers) break
      const entry = this.candidateByRoom.get(index)
      if (!entry || this.roomLayer.has(index)) continue
      this.probes![this.roomLayer.size] = entry
      this.roomLayer.set(index, this.roomLayer.size)
      this.lruOrder.push(index)
      this.pendingRooms.add(index)
    }
  }

  private restartCube() {
    this.cameraSlices = 0
    this.face = 0
    this.work.reset()
    this.pipelines.reset()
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
      If(this.mip.equal(0), () => {
        result.assign(envMap.sample(direction).level(float(0)).rgb)
      })
        .ElseIf(this.mip.lessThanEqual(LAST_MIP - ROUGH_LEVELS), () => {
          result.assign(glossy)
        })
        .Else(() => {
          result.assign(rough)
        })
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
    schedule?: {
      budget: RoomBakeBudget
      cameraMotionOnly?: boolean
      onPublish?: (roomIndex: number) => void
    },
  ): boolean {
    this.view.update(scene, rooms, topology, offsets)
    const allowed = (index: number) => !!rooms[index] && this.view.allows(rooms[index]!)
    if (order && !order.every(allowed)) order = order.filter(allowed)
    if (this.activeRoom !== null && !allowed(this.activeRoom)) {
      this.activeRoom = null
      this.restartCube()
    }
    if (this.activeRoom !== order?.[0]) releaseCameraProbe(this.renderer, this)
    const levelsChanged = this.presentation.update(offsets, shown)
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
      this.activeCap = resolvePmremCap()
      this.allocatedLayers = 0
      this.evictions = 0
      this.presentation.clear()
      this.restartCube()
    } else if (levelsChanged) {
      this.quiet = 0
      this.discover(rooms, offsets, shown)
      if (this.probes) this.assignLayers(order)
      const { moved, stale } = this.presentation.affected(this.roomLayer.keys(), rooms, topology)
      // A moved box projects wrongly at once. Other reflections stay up until recaptured.
      for (const index of moved)
        if (this.publishedRooms.delete(index)) this.bindings.unpublish(index)
      this.invalidateRooms([...moved, ...stale])
      if (this.activeRoom !== null && !this.candidateByRoom.has(this.activeRoom)) {
        this.activeRoom = null
        this.restartCube()
      }
    }
    const emitters = daylightUniforms.emitterDisplay.value
    if (this.emitters !== emitters) {
      this.emitters = emitters
      this.invalidateRooms([...this.roomLayer.keys()])
    }
    this.fill.update()
    if (this.fill.easing) {
      releaseCameraProbe(this.renderer, this)
      this.restartCube()
    }
    if (rooms.length && !rooms.some((room) => this.view.allows(room))) {
      this.promotionPending = false
      this.quiet = 0
      return false
    }
    // Discover the CPU candidates independently of capture admission. A busy
    // queue must not delay discovery or cause a stale order to allocate layers.
    if (!this.probes && !this.candidateByRoom.size) this.discover(rooms, offsets, shown)
    const cameraRoom = order?.[0]
    const initial = !!schedule && cameraRoom !== undefined && !this.publishedRooms.has(cameraRoom)
    if (cameraRoom !== undefined && this.publishedRooms.has(cameraRoom))
      if (this.fill.isStale(cameraRoom)) this.pendingRooms.add(cameraRoom)
    this.quiet = busy || this.fill.easing ? 0 : this.quiet + Math.min(dt, initial ? 0.125 : 0.1)
    if (!canSubmit || this.quiet < QUIET_SECONDS) this.promotePriorityRooms(order, false)
    if (busy) {
      releaseCameraProbe(this.renderer, this)
      // A navigation-only pause leaves the fixed probe camera and finished
      // faces unchanged. Never reuse a partially drawn list after motion.
      if (schedule?.cameraMotionOnly && this.activeRoom === cameraRoom) this.work.reset()
      else this.restartCube()
      return false
    }
    if (this.quiet < QUIET_SECONDS) return false
    if (!canSubmit) {
      if (
        cameraRoom !== undefined &&
        this.candidateByRoom.has(cameraRoom) &&
        (!this.probes ||
          this.pendingRooms.has(cameraRoom) ||
          (this.activeCap !== null && !this.roomLayer.has(cameraRoom))) &&
        (initial || this.activeRoom !== cameraRoom || this.cameraSlices < 3)
      )
        reserveCameraProbe(this.renderer, rooms, cameraRoom, this)
      return false
    }
    if (!this.probes) {
      this.probes = []
      const limit = Math.min(this.layerLimit, this.activeCap ?? this.layerLimit)
      this.allocatedLayers = Math.min(limit, this.enclosedRooms)
      this.assignLayers(order)
      this.bindings.reset(this.headerRooms, this.allocatedLayers)
    }
    this.promotePriorityRooms(order, true)
    if (!this.pendingRooms.size) return false
    const wanted =
      order?.find((index) => this.pendingRooms.has(index) && this.candidateByRoom.has(index)) ??
      Array.from(this.pendingRooms).find((i) => allowed(i) && this.candidateByRoom.has(i))
    if (wanted === undefined) return false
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
    if (this.pipelines.building) return false
    const cameraSlice = initial && wanted === cameraRoom
    const cameraMs = cameraSlice ? schedule.budget.prioritizeCamera() : 0
    const sliceMs = cameraMs || (this.face < 6 ? (schedule?.budget.prioritizeBackground() ?? 0) : 0)
    if (wanted === cameraRoom) {
      if (cameraSlice || ++this.cameraSlices < 3)
        reserveCameraProbe(this.renderer, rooms, wanted, this)
      else releaseCameraProbe(this.renderer, this)
    }
    const targetLayer = this.roomLayer.get(wanted)!
    const probe = this.probes[targetLayer]!
    const r = this.renderer
    // @ts-expect-error r187 accepts (renderer, scene); the declaration omits scene.
    const state = RendererUtils.resetRendererAndSceneState(r, scene)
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
    const restoreLight = calibrateCaptureLight()
    // A reflection adds no diffuse light, so it shows the lamps and the walls as bright as they are.
    daylightUniforms.emitterDisplay.value = this.emitters
    daylightUniforms.ultraRoomFill.value = this.fill.drawn
    setGpuCaptureActive(true)
    try {
      r.xr.enabled = false
      if (prevShadowAutoUpdate !== undefined) shadowMap.autoUpdate = false
      if (prevShadowNeedsUpdate !== undefined) shadowMap.needsUpdate = false
      if (this.face < 6) {
        if (this.face === 0 && !this.work.pending) {
          this.pipelines.begin()
          this.captureBounds = roomCaptureBounds(rooms, wanted, topology, offsets)
          this.presentation.capturing(wanted, this.captureBounds)
        }
        this.camera.position.copy(probe.origin)
        this.camera.updateMatrixWorld()
        r.lighting = this.captureLighting
        r.contextNode = this.context
        daylightRooms.cameraY.value = probe.origin.y
        // A sparse wall or ceiling can finish in under a millisecond. Share
        // the deadline and fence across these faces, leaving the filter for
        // its own submission. A cheap background capture still draws one face.
        const programs = r.info.memory.programs
        withFrozenShadows(scene, () =>
          withRoomCapture(scene, this.captureBounds, () =>
            withFrozenSceneMatrices(scene, () => {
              // Start after the scene is suspended: that cost is paid once per slice.
              const deadline = performance.now() + sliceMs
              let remaining = sliceMs
              do {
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
                r.setRenderObjectFunction((...args) => {
                  // Keep the original batch and geometry so Three supplies skinning, instance
                  // transforms and group ranges. Omit planar reflectors before updateBefore.
                  const [object, drawScene, drawCamera, geometry, material] = args
                  if (drawScene !== scene || drawCamera !== camera) {
                    r.renderObject(...args)
                    return
                  }
                  if (
                    this.work.pending ||
                    material.userData.isWaterReflector ||
                    material.userData.isPlanarMirror ||
                    material.userData.isLampGlow
                  )
                    return
                  // Refitting a linked batch to the beauty prefix here would discard
                  // the bounds of all temporarily hidden storeys.
                  if (
                    !object.userData.linkedTemplate &&
                    outsideRoomCapture(
                      object,
                      geometry,
                      material,
                      this.captureBounds,
                      this.objectBounds,
                    )
                  )
                    return
                  const selected = this.instances.select(object, this.captureBounds)
                  if (!selected) return
                  args[0] = selected
                  if (!this.work.admit(r.info.memory.programs)) {
                    if (this.work.pending) this.source.texture.mipmapsAutoUpdate = false
                    return
                  }
                  args[4] = this.materials.get(material)
                  r.renderObject(...args)
                })
                r.autoClear = !this.work.pending
                this.work.begin(r.info.memory.programs, cameraMs && remaining, remaining)
                this.source.texture.mipmapsAutoUpdate = this.face === 5
                r.setRenderTarget(this.source, this.face)
                this.pipelines.draw(r, () => r.render(scene, camera))
                this.work.finish()
                if (this.work.pending) break
                this.face++
                remaining = deadline - performance.now()
              } while (
                this.face < 6 &&
                sliceMs > 0 &&
                (schedule?.budget.lastGpuQueueMs ?? 0) < 45 &&
                remaining > sliceMs / 2 &&
                r.info.memory.programs - programs < (cameraSlice ? 8 : 1)
              )
            }),
          ),
        )
        if (this.face === 6 && this.pipelines.incomplete) {
          this.pipelines.finish()
          this.face = 0
        }
      } else {
        this.filter(targetLayer)
        this.bindings.publish(probe.index, targetLayer, probe)
        this.publishedRooms.add(probe.index)
        this.fill.record(probe.index)
        this.pendingRooms.delete(probe.index)
        schedule?.onPublish?.(probe.index)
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
      daylightRooms.cameraY.value = cameraY
      restoreLight()
      r.lighting = previousLighting
      r.contextNode = previousContext
      r.xr.enabled = previousXR
      // @ts-expect-error r187 accepts (renderer, scene, state).
      RendererUtils.restoreRendererAndSceneState(r, scene, state)
      setGpuCaptureActive(false)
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

  hasPendingWork(rooms: readonly Room[], shown: readonly boolean[]): boolean {
    if (!this.probes) {
      return rooms.some(
        (room, index) =>
          index < this.headerLimit &&
          Boolean(shown[room.levelIndex]) &&
          room.enclosed &&
          this.view.allows(room),
      )
    }
    // The room of the camera is checked once its fill has settled, a frame after it last moved.
    if (this.promotionPending || this.fill.easing) return true
    for (const index of this.pendingRooms) {
      if (this.candidateByRoom.has(index) && rooms[index] && this.view.allows(rooms[index]!))
        return true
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
    this.instances.dispose()
    this.materials.dispose()
    this.captureLighting.dispose()
  }
}
