import { LightProbeGrid } from 'three/addons/lighting/LightProbeGrid.js'
import {
  array,
  Fn,
  float,
  getShIrradianceAt,
  If,
  instanceIndex,
  int,
  ivec2,
  ivec3,
  Loop,
  renderGroup,
  storageTexture3D,
  texture,
  texture3D,
  textureStore,
  uniform,
  vec3,
  vec4,
} from 'three/tsl'
import {
  ArrayCamera,
  Box3,
  Data3DTexture,
  HalfFloatType,
  type Light,
  Lighting,
  type LightShadow,
  LinearFilter,
  type Node,
  type Object3D,
  RendererUtils,
  RenderTarget,
  RenderTarget3D,
  type Scene,
  Storage3DTexture,
  type Texture,
  Vector3,
  type WebGPURenderer,
} from 'three/webgpu'
import { cameraProbePending, RoomFaceBudget } from './room-bake-budget'
import {
  type CaptureRoom,
  type CaptureTopology,
  outsideRoomCapture,
  roomCaptureBounds,
} from './room-capture-bounds'
import { RoomCaptureMaterials } from './room-capture-materials'

const NX = 4
const NY = 3
const NZ = 4
const PROBES = NX * NY * NZ
// LightProbeGrid stores seven RGBA sub-volumes with one padding slice on either side.
const DEPTH = 7 * (NZ + 2)
const FACE_SIZE = 8
const SLICE_MS = 3
const region = new Box3(new Vector3(), new Vector3(NX, NY, DEPTH))

export function roomGridBounds(polygon: [number, number][], floor: number, ceiling: number) {
  const box = new Box3()
  for (const [x, z] of polygon) box.expandByPoint(new Vector3(x, floor, z))
  box.max.y = ceiling
  return box
}

type Volume = CaptureRoom & { skyVisibility: number; centroid: Vector3 }

// r187 projects each SH coefficient into 24 columns (six faces × four row
// blocks). One invocation per probe packs all seven bands and both Z borders.
function roomCoefficientPack(projected: Texture, count: number) {
  const sums = texture(projected)
  const start = uniform(0, 'int')
  const atlas = new Storage3DTexture(NX, NY, DEPTH)
  atlas.type = HalfFloatType
  const output = storageTexture3D(atlas)
  const dispatch = Fn(() => {
    const probe = start.add(int(instanceIndex)).toVar()
    const coefficients = Array.from({ length: 9 }, () => vec3(0).toVar())
    Loop(24, ({ i }) => {
      for (const [k, sum] of coefficients.entries()) {
        sum.addAssign(sums.load(ivec2(i.add(24 * k), probe)).rgb)
      }
    })
    const bands = [
      vec4(coefficients[0]!, coefficients[1]!.x),
      vec4(coefficients[1]!.yz, coefficients[2]!.xy),
      vec4(coefficients[2]!.z, coefficients[3]!),
      vec4(coefficients[4]!, coefficients[5]!.x),
      vec4(coefficients[5]!.yz, coefficients[6]!.xy),
      vec4(coefficients[6]!.z, coefficients[7]!),
      vec4(coefficients[8]!, 0),
    ]
    const x = probe.mod(NX),
      y = probe.div(NX * NZ),
      z = probe.div(NX).mod(NZ)
    for (const [band, rgba] of bands.entries()) {
      const slice = z.add(1 + band * (NZ + 2))
      textureStore(output, ivec3(x, y, slice), rgba)
      If(z.equal(0), () => {
        textureStore(output, ivec3(x, y, slice.sub(1)), rgba)
      })
      If(z.equal(NZ - 1), () => {
        textureStore(output, ivec3(x, y, slice.add(1)), rgba)
      })
    }
  })().compute(count)
  return { sums, start, atlas, dispatch }
}

// A probe whose cell center falls in a courtyard or across a concave wall must capture
// from this room. Extend the nearest valid column into those cells before filtering.
class RoomCapture extends LightProbeGrid {
  private columns: Vector3[] = []
  // Private to this grid: other views can bake into Three's pooled atlas between ticks.
  private readonly faces: RenderTarget
  private readonly views = Array.from({ length: 6 }, () => new ArrayCamera())
  private pack: ReturnType<typeof roomCoefficientPack> | null = null
  private nextFace = 0
  private readonly work = new RoomFaceBudget()

  isFaceTarget(renderer: WebGPURenderer) {
    return renderer.getRenderTarget() === this.faces
  }

  get facePaused() {
    return this.work.pending
  }

  admitDraw(programs: number) {
    return this.work.admit(programs)
  }

  restart() {
    this.work.reset()
    this.nextFace = 0
  }

  get probeComplete() {
    return this.nextFace === 0 && !this.work.pending
  }

  override dispose() {
    this.faces.dispose()
    this.pack?.atlas.dispose()
    this.pack?.dispatch.dispose()
    super.dispose()
  }

  // r187 exposes ranged probes but no face-level API. Adapt only its synchronous
  // bake calls. Scene hooks, nested renders and the beauty pass keep the real renderer.
  // Three still owns the cameras, bounce snapshot and exact solid-angle SH projection.
  capture(renderer: WebGPURenderer, scene: Scene, options: Parameters<LightProbeGrid['bake']>[2]) {
    const deadline = performance.now() + SLICE_MS
    const programs = renderer.info.memory.programs
    const render: WebGPURenderer['render'] = (object, camera) => {
      if (object !== scene) {
        const target = renderer.getRenderTarget()
        // The addon first projects into a 2D batch, then issues per-band 3D draws.
        // Only the projection is needed. Publish a full atlas at each pass boundary
        // before the addon snapshots it for the next bounce.
        if (this.probeComplete && target && target.texture !== this.texture) {
          renderer.render(object, camera)
          if (!this.pack) this.pack = roomCoefficientPack(target.texture, this.batchSize)
          const pack = this.pack
          pack.sums.value = target.texture
          pack.start.value = options?.start ?? 0
          renderer.compute(pack.dispatch)
          if (pack.start.value + this.batchSize === PROBES)
            renderer.copyTextureToTexture(pack.atlas, this.texture!, region)
        }
        return
      }
      const batch = camera as ArrayCamera
      if (!batch.isArrayCamera || batch.cameras.length < 6)
        throw new Error('Unexpected LightProbeGrid capture camera')
      const target = renderer.getRenderTarget()!
      renderer.setRenderTarget(this.faces)
      // A color background forces a full attachment clear on every render.
      // Clear all six tiles once, then retain color and depth across slices.
      do {
        const face = this.nextFace
        this.faces.viewport.set(face * FACE_SIZE, 0, FACE_SIZE, FACE_SIZE)
        renderer.autoClear = face === 0 && !this.work.pending
        this.work.begin(renderer.info.memory.programs)
        if (this.batchSize === 1) {
          renderer.render(scene, batch.cameras[face]!)
        } else {
          // A column of the addon's atlas contains the same face at eight probe origins.
          // One scene traversal fills that column. Three applies each sub-camera viewport.
          const views = this.views[face]!
          for (let slot = 0; slot < this.batchSize; slot++) {
            views.cameras[slot] = batch.cameras[slot * 6 + face]!
          }
          this.faces.viewport.set(0, 0, this.faces.width, this.faces.height)
          // Object and batch transparency sorting use the parent camera's view axis.
          const first = views.cameras[0]!
          views.position.copy(first.position)
          views.quaternion.copy(first.quaternion)
          views.fov = first.fov
          views.near = first.near
          views.far = first.far
          views.updateProjectionMatrix()
          renderer.render(scene, views)
        }
        this.work.finish()
        if (this.work.pending) break
        this.nextFace = (face + 1) % 6
      } while (
        !this.probeComplete &&
        renderer.info.memory.programs === programs &&
        performance.now() < deadline
      )
      renderer.setRenderTarget(target)
      if (this.probeComplete) {
        // Projection reads complete rows from the beginning of the pooled face atlas.
        renderer.initRenderTarget(target)
        renderer.copyTextureToTexture(this.faces.texture, target.texture)
      }
    }
    // The addon snapshots direct lighting on every pass-1/start-0 bake call.
    // The snapshot is already complete when resuming this same range.
    const resumeBounce = options?.pass === 1 && options.start === 0 && !this.probeComplete
    const copy: WebGPURenderer['copyTextureToTexture'] = (...args) => {
      if (args[0] !== this.texture) renderer.copyTextureToTexture(...args)
    }
    const captureRenderer = new Proxy(renderer, {
      get(target, key) {
        if (key === 'render') return render
        if (key === 'copyTextureToTexture' && resumeBounce) return copy
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    this.bake(captureRenderer, scene, options)
  }

  constructor(private readonly batchSize: 1 | 8) {
    super(1, 1, 1, NX, NY, NZ)
    this.faces = new RenderTarget(6 * FACE_SIZE, batchSize * FACE_SIZE, { type: HalfFloatType })
    for (const views of this.views) views.perCameraFrustumCulled = true
  }
  configure(room: Volume, contains: (p: Vector3) => boolean) {
    this.restart()
    const size = room.bounds.getSize(new Vector3())
    this.width = size.x
    this.height = size.y
    this.depth = size.z
    room.bounds.getCenter(this.position)
    const columns = Array.from({ length: NX * NZ }, (_, i) =>
      super.getProbePosition(i % NX, 0, Math.floor(i / NX), new Vector3()),
    )
    const interior = columns.filter(contains)
    this.columns = columns.map((p) =>
      contains(p)
        ? p
        : interior.reduce<Vector3>(
            (best, other) =>
              other.distanceToSquared(p) < best.distanceToSquared(p) ? other : best,
            interior[0] ?? room.centroid.clone().setY(p.y),
          ),
    )
  }
  override getProbePosition(x: number, y: number, z: number, target: Vector3) {
    const column = this.columns[x + NX * z]!
    return super.getProbePosition(x, y, z, target).setX(column.x).setZ(column.z)
  }
}

// r187 assigns needsUpdate inside bake(), even on hidden lights. Keep pending
// beauty updates intact and catch temporary DirectionalLights added for SunLights.
function withFrozenShadows(scene: Scene, bake: () => void) {
  const saved = new Map<LightShadow, { auto: boolean; descriptor: PropertyDescriptor }>()
  const freeze = (object: Object3D) => {
    const light = object as Light & { shadow?: LightShadow }
    const shadow = light.shadow
    if (!light.isLight || !light.castShadow || !shadow || saved.has(shadow)) return
    const descriptor = Object.getOwnPropertyDescriptor(shadow, 'needsUpdate')!
    Object.defineProperty(shadow, 'needsUpdate', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: () => false,
      set: () => {},
    })
    saved.set(shadow, { auto: shadow.autoUpdate, descriptor })
    shadow.autoUpdate = false
  }
  const added = ({ child }: { child: Object3D }) => freeze(child)
  scene.addEventListener('childadded', added)
  try {
    scene.traverse(freeze)
    bake()
  } finally {
    scene.removeEventListener('childadded', added)
    for (const [shadow, { auto, descriptor }] of saved) {
      Object.defineProperty(shadow, 'needsUpdate', descriptor)
      shadow.autoUpdate = auto
    }
  }
}

export class RoomGIGrid {
  private readonly empty = new Data3DTexture(new Uint8Array(4), 1, 1, 1)
  private readonly atlas = texture3D(this.empty)
  private readonly side = uniform(1)
  readonly published = uniform(0, 'int').setGroup(renderGroup)
  readonly presented = uniform(1).setGroup(renderGroup)
  readonly lastPublished = uniform(-1, 'int').setGroup(renderGroup)
  readonly capturing = uniform(0).setGroup(renderGroup)
  private target: RenderTarget3D | null = null
  private grid: RoomCapture | null = null
  private room = 0
  private activeRoom: number | null = null
  private priority: { renderer: WebGPURenderer; room: CaptureRoom } | null = null
  private validTiles = new Set<number>()
  private skipped = new Set<number>()
  private baked = new Set<number>()
  private captureLighting: Lighting | null = null
  private epoch = 0
  private captureBounds = new Box3()
  private readonly objectBounds = new Box3()
  private step = 0
  private quiet = 0
  private failed = false
  private inFlight: Promise<void> | null = null
  readonly blend = uniform(1)

  private readonly materials = new RoomCaptureMaterials()

  constructor(private readonly batchSize: 1 | 8 = 1) {
    this.empty.magFilter = this.empty.minFilter = LinearFilter
    this.empty.needsUpdate = true
  }

  get completion() {
    return this.inFlight
  }

  prioritizes(renderer: WebGPURenderer, room: CaptureRoom | undefined) {
    return this.priority?.renderer === renderer && this.priority.room === room
  }

  pause() {
    this.priority = null
    this.grid?.restart()
    this.quiet = 0
  }

  reset() {
    this.priority = null
    this.epoch++
    this.inFlight = null
    this.materials.dispose()
    this.captureLighting?.dispose()
    this.captureLighting = null
    this.published.value = 0
    this.lastPublished.value = -1
    this.atlas.value = this.empty
    this.target?.dispose()
    this.target = null
    this.grid?.dispose()
    this.grid = null
    this.room = 0
    this.activeRoom = null
    this.baked.clear()
    this.skipped.clear()
    this.validTiles.clear()
    this.step = 0
    this.quiet = 0
    this.failed = false
  }

  /** Invalidates only the listed rooms so they re-bake without discarding other rooms' GI tiles. */
  invalidateRooms(roomIndices: Iterable<number>) {
    let any = false
    for (const index of roomIndices) {
      if (this.baked.delete(index) || this.skipped.delete(index)) {
        this.room = Math.min(this.room, index)
        any = true
      }
      if (this.activeRoom === index) {
        this.priority = null
        this.activeRoom = null
        this.step = 0
        any = true
      }
      if (this.lastPublished.value === index) {
        this.lastPublished.value = -1
      }
    }
    if (any) this.quiet = 0
  }

  // Each tick advances a bounded slice of the current probe range.
  // Return true only when capture work was actually submitted.
  tick(
    renderer: WebGPURenderer,
    scene: Scene,
    rooms: Volume[],
    roomAt: (p: Vector3) => number,
    delta: number,
    captureContext: WebGPURenderer['contextNode'],
    options?: {
      topology?: CaptureTopology
      canSubmit?: boolean
      order?: readonly number[]
      onPublish?: (roomIndex: number) => void
    },
  ): boolean {
    this.blend.value = Math.min(1, this.blend.value + delta * 3)
    const order = options?.order
    if (this.failed || this.baked.size + this.skipped.size >= rooms.length) return false
    for (const [index, room] of rooms.entries()) {
      if (this.baked.has(index) || this.skipped.has(index)) continue
      const { min, max } = room.bounds
      if (
        !room.enclosed ||
        room.skyVisibility <= 0 ||
        min.x >= max.x ||
        min.y >= max.y ||
        min.z >= max.z
      ) {
        this.skipped.add(index)
        if (index === this.activeRoom) {
          this.activeRoom = null
          this.step = 0
          this.priority = null
        }
      }
    }
    if (this.inFlight) return false
    const eligible = (i: number) => !this.baked.has(i) && !this.skipped.has(i)
    this.quiet += Math.min(delta, 0.1)
    if (this.quiet < 0.75) return false

    let roomIndex: number
    if (order) {
      const next =
        order.find((i) => i >= 0 && i < rooms.length && eligible(i)) ??
        rooms.findIndex((_, i) => eligible(i))
      if (next < 0) return false
      roomIndex = next
      if (this.activeRoom !== null && this.activeRoom !== next) {
        // Only a completed tile is copied to the shared atlas. Restart displaced
        // scratch work at pass zero, after its queue fence, to bound GPU memory.
        this.step = 0
        this.activeRoom = null
      }
    } else {
      while (!eligible(this.room)) this.room++
      if (this.room >= rooms.length) return false
      roomIndex = this.activeRoom ?? this.room
    }

    const room = rooms[roomIndex]!
    const size = room.bounds.getSize(new Vector3())
    if (options?.canSubmit === false || cameraProbePending(renderer, rooms, order?.[0]))
      return false
    const previousContext = renderer.contextNode
    const previousRenderObject = renderer.getRenderObjectFunction?.() ?? null
    const previousLighting = renderer.lighting
    const device = (renderer.backend as { device?: GPUDevice }).device
    if (!device) return false
    // @ts-expect-error r187 takes (renderer, scene).
    const state = RendererUtils.resetRendererAndSceneState(renderer, scene)
    let submitted = false
    try {
      renderer.setScissorTest(false)
      renderer.lighting = this.captureLighting ??= new Lighting()
      if (!this.target) {
        const side = Math.ceil(Math.sqrt(rooms.length))
        if (side * NX > device.limits.maxTextureDimension3D) {
          this.failed = true
          return false
        }
        this.side.value = side
        this.target = new RenderTarget3D(side * NX, side * NY, DEPTH, {
          type: HalfFloatType,
          minFilter: LinearFilter,
          magFilter: LinearFilter,
          depthBuffer: false,
        })
        renderer.initRenderTarget(this.target)
        this.atlas.value = this.target.texture as Data3DTexture
      }
      this.grid ??= new RoomCapture(this.batchSize)
      if (this.activeRoom !== roomIndex) {
        this.captureBounds = roomCaptureBounds(rooms, roomIndex, options?.topology)
        this.grid.configure(room, (p) => roomAt(p) === roomIndex)
        this.activeRoom = roomIndex
      }
      this.capturing.value = 1
      // Direct portal and sky illumination are already shaded in the viewer. Capture
      // reflected radiance from surfaces, with black for rays that miss the room.
      renderer.contextNode = captureContext
      renderer.setRenderObjectFunction?.((...args) => {
        const material = args[4] as { userData?: { isWaterReflector?: boolean } } | undefined
        if (material?.userData?.isWaterReflector) return
        const face = args[1] === scene && this.grid!.isFaceTarget(renderer)
        if (face && this.grid!.facePaused) return
        // The addon also draws a fullscreen projection quad.
        if (
          args[1] === scene &&
          outsideRoomCapture(args[0], args[3], args[4], this.captureBounds, this.objectBounds)
        )
          return
        if (face) {
          if (!this.grid!.admitDraw(renderer.info.memory.programs)) return
          args[4] = this.materials.get(args[4])
        }
        if (previousRenderObject) previousRenderObject(...args)
        else renderer.renderObject(...args)
      })
      scene.background = null
      scene.backgroundNode = null
      withFrozenShadows(scene, () =>
        this.grid!.capture(renderer, scene, {
          start: this.step % PROBES,
          count: this.batchSize,
          pass: Math.floor(this.step / PROBES),
          cubemapSize: FACE_SIZE,
          near: 0.05,
          far: Math.max(size.length() + 2, this.captureBounds.getSize(new Vector3()).length() + 1),
        }),
      )
      submitted = true
      if (order?.[0] === roomIndex) {
        if (!this.prioritizes(renderer, room)) this.priority = { renderer, room }
      } else {
        this.priority = null
      }
      if (this.grid.probeComplete) this.step += this.batchSize
      if (this.step === PROBES * 2) {
        const side = this.side.value
        const destination = new Vector3(
          (roomIndex % side) * NX,
          Math.floor(roomIndex / side) * NY,
          0,
        )
        renderer.copyTextureToTexture(this.grid.texture!, this.target.texture, region, destination)
        this.baked.add(roomIndex)
        this.lastPublished.value = roomIndex
        if (order) {
          this.published.value = this.baked.size
        } else {
          if (this.room === roomIndex) this.room++
          this.published.value = Math.max(this.published.value, roomIndex + 1)
        }
        options?.onPublish?.(roomIndex)
        this.blend.value = this.validTiles.has(roomIndex) ? 1 : 0
        this.priority = null
        this.validTiles.add(roomIndex)
        this.activeRoom = null
        this.step = 0
      }
      // A slow GPU can span several UI frames. Never enqueue another probe behind it.
      const epoch = this.epoch
      this.inFlight = device.queue.onSubmittedWorkDone().then(
        () => {
          if (epoch === this.epoch) this.inFlight = null
        },
        () => {
          if (epoch !== this.epoch) return
          this.reset()
          this.failed = true
        },
      )
    } catch (error) {
      this.priority = null
      // A capture failure affects staging only. Keep completed tiles available.
      this.grid?.dispose()
      this.grid = null
      this.activeRoom = null
      this.step = 0
      this.failed = true
      console.warn('Room GI capture failed', error)
    } finally {
      renderer.contextNode = previousContext
      renderer.lighting = previousLighting
      // @ts-expect-error r187 takes (renderer, scene, state).
      RendererUtils.restoreRendererAndSceneState(renderer, scene, state)
      this.capturing.value = 0
    }
    return submitted
  }

  // The Three.js addon evaluates one atlas per light. Tile its exact packed layout by
  // room ID so a large building still needs just one sampler and one room lookup.
  irradiance(
    room: Node<'int'>,
    p: Node<'vec3'>,
    normal: Node<'vec3'>,
    min: Node<'vec3'>,
    size: Node<'vec3'>,
    shNormal: Node<'vec3'> = normal,
  ) {
    const res = vec3(NX, NY, NZ)
    const edge = vec3(0.5).div(res)
    const uvw = p.sub(min).div(size).add(normal.mul(edge)).clamp(edge, edge.oneMinus()).toVar()
    const tile = vec3(room.mod(this.side.toInt()), room.div(this.side.toInt()), 0)
    const xy = uvw.xy.add(tile.xy).div(this.side)
    const slice = (i: number) =>
      this.atlas
        .sample(
          vec3(
            xy,
            uvw.z
              .mul(NZ)
              .add(1 + i * (NZ + 2))
              .div(DEPTH),
          ),
        )
        .level(float(0))
        .toVar()
    const a = slice(0),
      b = slice(1),
      c = slice(2),
      d = slice(3),
      e = slice(4),
      f = slice(5),
      g = slice(6)
    return (
      getShIrradianceAt(
        shNormal,
        array([
          a.xyz,
          vec3(a.w, b.xy),
          vec3(b.zw, c.x),
          c.yzw,
          d.xyz,
          vec3(d.w, e.xy),
          vec3(e.zw, f.x),
          f.yzw,
          g.xyz,
        ]),
      ) as Node<'vec3'>
    ).max(0)
  }

  hasPendingWork(roomCount: number): boolean {
    if (roomCount <= 0) return false
    if (this.published.value > 0 && this.blend.value < 0.999) return true
    if (this.failed) return false
    return this.activeRoom !== null || this.baked.size + this.skipped.size < roomCount
  }
}
