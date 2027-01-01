import { LightProbeGrid } from 'three/addons/lighting/LightProbeGrid.js'
import { array, float, getShIrradianceAt, renderGroup, texture3D, uniform, vec3 } from 'three/tsl'
import {
  ArrayCamera,
  Box3,
  Data3DTexture,
  HalfFloatType,
  Lighting,
  LinearFilter,
  type Node,
  type PerspectiveCamera,
  RendererUtils,
  RenderTarget,
  RenderTarget3D,
  type Scene,
  Vector3,
  type WebGPURenderer,
} from 'three/webgpu'
import { bumpRenderImmutabilityEpoch } from '../../engine/static-render-immutability'
import { withRoomCapture } from '../../systems/level/interior-cull/suspension'
import { setGpuCaptureActive } from '../gpu-pipeline-diagnostics'
import { withSuppressedLayoutRevision } from '../layer-pass'
import { withFrozenSceneMatrices } from '../scene-matrices'
import { calibrateCaptureLight } from './capture-light'
import {
  cameraProbePending,
  type RoomBakeBudget,
  RoomBakeView,
  RoomCaptureInstances,
  RoomFaceBudget,
} from './room-bake-budget'
import { withBakeScene } from './room-bake-scene'
import { litRoom, roomWindow } from './room-bake-window'
import {
  type CaptureRoom,
  type CaptureTopology,
  outsideRoomCapture,
  roomCaptureBounds,
} from './room-capture-bounds'
import { RoomCaptureMaterials } from './room-capture-materials'
import { RoomCapturePipelines } from './room-capture-pipelines'
import { withFrozenShadows } from './room-capture-shadows'
import { DEPTH, NX, NY, NZ, PROBES, roomCoefficientPack } from './room-gi-pack'

const FACE_SIZE = 8
const SLICE_MS = 3
const QUIET_SECONDS = 0.45
const region = new Box3(new Vector3(), new Vector3(NX, NY, DEPTH))

export function roomGridBounds(polygon: [number, number][], floor: number, ceiling: number) {
  const box = new Box3()
  for (const [x, z] of polygon) box.expandByPoint(new Vector3(x, floor, z))
  box.max.y = ceiling
  return box
}

type Volume = CaptureRoom & { skyVisibility: number; centroid: Vector3 }

// A probe whose cell center falls in a courtyard or across a concave wall must capture
// from this room. Extend the nearest valid column into those cells before filtering.
class RoomCapture extends LightProbeGrid {
  private columns: Vector3[] = []
  // Private to this grid: other views can bake into Three's pooled atlas between ticks.
  private readonly faces: RenderTarget
  private readonly views = Array.from({ length: 6 }, () => new ArrayCamera())
  private pack: ReturnType<typeof roomCoefficientPack> | null = null
  private nextFace = 0
  private fullAtlas = false
  private readonly work = new RoomFaceBudget()
  private readonly pipelines = new RoomCapturePipelines()
  // r187 rebuilds a cached draw whose view count changed. Its cache is keyed by the
  // lights node, so a second one keeps both layouts across a change of camera room.
  private readonly atlasLighting = new Lighting()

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
    this.pipelines.reset()
    this.nextFace = 0
  }

  private get drawn() {
    return this.nextFace === 0 && !this.work.pending
  }

  get probeComplete() {
    return this.drawn && !this.pipelines.incomplete
  }

  /** The last pass over the faces lacked pipelines, which are still being built. */
  get waiting() {
    return this.pipelines.building
  }

  override dispose() {
    this.atlasLighting.dispose()
    this.faces.dispose()
    this.pack?.atlas.dispose()
    this.pack?.dispatch.dispose()
    super.dispose()
  }

  // r187 exposes ranged probes but no face-level API. Adapt only its synchronous
  // bake calls. Scene hooks, nested renders and the beauty pass keep the real renderer.
  // Three still owns the cameras, bounce snapshot and exact solid-angle SH projection.
  capture(
    renderer: WebGPURenderer,
    scene: Scene,
    options: Parameters<LightProbeGrid['bake']>[2],
    cameraMs: number,
    sliceMs: number,
    fullAtlas: boolean,
    queueFaces: number,
  ) {
    const slowQueue = Number.isFinite(queueFaces)
    // A stalled atlas may have only a prefix of each face. Discard that
    // unfinished range before changing draw order, never any completed probes.
    if (slowQueue && this.fullAtlas && !this.probeComplete) this.restart()
    // Finish partial columns even if the queue recovers or the room is promoted.
    const resumed = !this.probeComplete
    if (this.drawn) {
      this.fullAtlas = fullAtlas
      this.pipelines.begin()
    }
    if (this.fullAtlas) renderer.lighting = this.atlasLighting
    const programs = renderer.info.memory.programs
    const render: WebGPURenderer['render'] = (object, camera) => {
      // The addon draws the view it was given. Everything else sees the real scene.
      if (!(object as Scene).isScene) {
        const target = renderer.getRenderTarget()
        // The addon first projects into a 2D batch, then issues per-band 3D draws.
        // Only the projection is needed. Publish a full atlas at each pass boundary
        // before the addon snapshots it for the next bounce.
        if (this.probeComplete && target && target.texture !== this.texture) {
          renderer.render(object, camera)
          this.pack ??= roomCoefficientPack(target.texture, this.batchSize)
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
      setGpuCaptureActive(true)
      try {
        renderer.setRenderTarget(this.faces)
        // A color background forces a full attachment clear on every render.
        // Clear all six tiles once, then retain color and depth across slices.
        withFrozenSceneMatrices(scene, () => {
          // Start after the scene is suspended: that cost is paid once per slice.
          const deadline = performance.now() + (sliceMs || SLICE_MS)
          let faces = 0
          const draw = (view: ArrayCamera | PerspectiveCamera) =>
            this.pipelines.draw(renderer, () => renderer.render(scene, view))
          do {
            const face = this.nextFace
            this.faces.viewport.set(face * FACE_SIZE, 0, FACE_SIZE, FACE_SIZE)
            renderer.autoClear = face === 0 && !this.work.pending
            this.work.begin(renderer.info.memory.programs, cameraMs, sliceMs)
            if (this.batchSize === 1) {
              draw(batch.cameras[face]!)
            } else if (this.fullAtlas) {
              // r187 already supplies all 48 viewports and per-camera culling. Project
              // the scene once per range, retaining the same resumable draw budget.
              this.faces.viewport.set(0, 0, this.faces.width, this.faces.height)
              draw(batch)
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
              draw(views)
            }
            this.work.finish()
            if (this.work.pending) break
            this.nextFace = this.fullAtlas ? 0 : (face + 1) % 6
          } while (
            !this.drawn &&
            ++faces < queueFaces &&
            renderer.info.memory.programs === programs &&
            performance.now() < deadline
          )
        })
        renderer.setRenderTarget(target)
        if (this.drawn) this.pipelines.finish()
        if (this.probeComplete) {
          // Projection reads complete rows from the beginning of the pooled face atlas.
          renderer.initRenderTarget(target)
          renderer.copyTextureToTexture(this.faces.texture, target.texture)
        }
      } finally {
        setGpuCaptureActive(false)
      }
    }
    // The addon snapshots direct lighting on every pass-1/start-0 bake call.
    // The snapshot is already complete when resuming this same range.
    const resumeBounce = options?.pass === 1 && options.start === 0 && resumed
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
    // The addon adds and removes its temporary bounce light on every bake.
    // These balanced events must not invalidate the beauty layout or room bounds.
    withSuppressedLayoutRevision(() =>
      withBakeScene(scene, (view) => this.bake(captureRenderer, view, options)),
    )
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

  private readonly instances = new RoomCaptureInstances()
  private readonly view = new RoomBakeView()
  private deferred = false
  private readonly materials = new RoomCaptureMaterials()

  constructor(
    private readonly batchSize: 1 | 8 = 1,
    private readonly layout: 'column' | 'atlas' = 'column',
  ) {
    this.empty.magFilter = this.empty.minFilter = LinearFilter
    this.empty.needsUpdate = true
  }

  // The sequential shader uniform can include skipped indices. Count completed tiles only.
  get publishedRoomCount() {
    return this.baked.size
  }

  get completion() {
    return this.inFlight
  }

  prioritizes(renderer: WebGPURenderer, room: CaptureRoom | undefined) {
    return this.priority?.renderer === renderer && this.priority.room === room
  }

  pause() {
    this.priority = null
    // The view may settle on rooms deferred before it moved. Keep demand for one still frame.
    this.deferred = false
    this.grid?.restart()
    this.quiet = 0
  }

  reset() {
    this.deferred = false
    this.priority = null
    this.epoch++
    this.inFlight = null
    this.instances.dispose()
    this.materials.dispose()
    this.captureLighting?.dispose()
    this.captureLighting = null
    this.published.value = 0
    this.lastPublished.value = -1
    this.atlas.value = this.empty
    bumpRenderImmutabilityEpoch('gi')
    this.target?.dispose()
    this.target = null
    this.grid?.dispose()
    this.grid = null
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
    if (any) {
      this.quiet = 0
      this.deferred = false
    }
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
      budget?: RoomBakeBudget
      order?: readonly number[]
      onPublish?: (roomIndex: number) => void
    },
  ): boolean {
    this.blend.value = Math.min(1, this.blend.value + delta * 3)
    if (this.failed || this.baked.size + this.skipped.size >= rooms.length) return false
    for (const [index, room] of rooms.entries()) {
      if (this.baked.has(index) || this.skipped.has(index)) continue
      if (!litRoom(room)) {
        this.skipped.add(index)
        if (index === this.activeRoom) {
          this.activeRoom = null
          this.step = 0
          this.priority = null
        }
      }
    }
    this.view.update(scene, rooms, options?.topology)
    const order = options?.order
    const allowed = (i: number) => !!rooms[i] && this.view.allows(rooms[i])
    const lit = (i: number) => allowed(i) && !this.skipped.has(i)
    const window = order && roomWindow(rooms.length - this.skipped.size, order, lit)
    // A published tile that an edit made stale is refreshed wherever its room is.
    const eligible = (i: number) =>
      lit(i) && !this.baked.has(i) && (!window || window.has(i) || this.validTiles.has(i))
    const first = order?.find(allowed)
    const roomIndex =
      !order && this.activeRoom !== null && eligible(this.activeRoom)
        ? this.activeRoom
        : (order?.find(eligible) ?? rooms.findIndex((_, i) => eligible(i)))
    this.deferred = roomIndex < 0
    if (this.deferred) {
      this.priority = null
      return false
    }
    if (this.inFlight || this.grid?.waiting) return false
    this.quiet += Math.min(delta, 0.1)
    if (this.quiet < QUIET_SECONDS) return false
    if (this.activeRoom !== null && this.activeRoom !== roomIndex) {
      // Only a completed tile is copied to the shared atlas. Restart displaced
      // scratch work at pass zero, after its queue fence, to bound GPU memory.
      this.priority = null
      this.step = 0
      this.activeRoom = null
    }

    const room = rooms[roomIndex]!
    const size = room.bounds.getSize(new Vector3())
    if (options?.canSubmit === false || cameraProbePending(renderer, rooms, first)) return false
    const previousContext = renderer.contextNode
    const previousRenderObject = renderer.getRenderObjectFunction?.() ?? null
    const previousLighting = renderer.lighting
    const device = (renderer.backend as { device?: GPUDevice }).device
    if (!device) return false
    // @ts-expect-error r187 takes (renderer, scene).
    const state = RendererUtils.resetRendererAndSceneState(renderer, scene)
    const restoreLight = calibrateCaptureLight()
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
      const cameraBudget =
        first === roomIndex && !this.validTiles.has(roomIndex) ? options?.budget : undefined
      const cameraMs = cameraBudget?.prioritizeCamera() ?? 0
      const sliceMs = cameraMs || (options?.budget?.prioritizeBackground() ?? 0)
      this.grid ??= new RoomCapture(this.batchSize)
      if (this.activeRoom !== roomIndex) {
        this.captureBounds = roomCaptureBounds(rooms, roomIndex, options?.topology)
        this.grid.configure(room, (p) => roomAt(p) === roomIndex)
        this.activeRoom = roomIndex
      }
      // r187 binds a separate mat4 array for each kind of camera matrix.
      // A first camera range needs evidence of a healthy queue, normally
      // supplied by the preceding PMREM filter's shared fence.
      const atlas =
        this.batchSize === 8 &&
        (options?.budget?.atlasReady ?? true) &&
        (this.layout === 'atlas' ||
          ((cameraMs > 0 || options?.budget?.atRest === true) &&
            device.limits.maxUniformBufferBindingSize >= 6 * this.batchSize * 64))
      this.capturing.value = 1
      // Direct portal and sky illumination are already shaded in the viewer. Capture
      // reflected radiance from surfaces, with black for rays that miss the room.
      renderer.contextNode = captureContext
      renderer.setRenderObjectFunction?.((...args) => {
        const material = args[4]
        const { isWaterReflector, isPlanarMirror, isLampGlow } = material?.userData ?? {}
        if (isWaterReflector || isPlanarMirror || isLampGlow) return
        const face = args[1] === scene && this.grid!.isFaceTarget(renderer)
        if (face && this.grid!.facePaused) return
        // The addon also draws a fullscreen projection quad.
        if (
          args[1] === scene &&
          !args[0].userData.linkedTemplate &&
          outsideRoomCapture(args[0], args[3], args[4], this.captureBounds, this.objectBounds)
        )
          return
        if (face) {
          const selected = this.instances.select(args[0], this.captureBounds)
          if (!selected || !this.grid!.admitDraw(renderer.info.memory.programs)) return
          args[0] = selected
          args[4] = this.materials.get(args[4])
        }
        if (previousRenderObject) previousRenderObject(...args)
        else renderer.renderObject(...args)
      })
      scene.background = null
      scene.backgroundNode = null
      withFrozenShadows(scene, () =>
        withRoomCapture(scene, this.captureBounds, () => {
          const far = Math.max(
            size.length() + 2,
            this.captureBounds.getSize(new Vector3()).length() + 1,
          )
          this.grid!.capture(
            renderer,
            scene,
            {
              start: this.step % PROBES,
              count: this.batchSize,
              pass: Math.floor(this.step / PROBES),
              cubemapSize: FACE_SIZE,
              near: 0.05,
              far,
            },
            cameraMs,
            sliceMs,
            atlas,
            options?.budget?.queueFaces ?? Number.POSITIVE_INFINITY,
          )
          if (this.grid!.probeComplete) this.step += this.batchSize
        }),
      )
      submitted = true
      if (first === roomIndex) {
        if (!this.prioritizes(renderer, room)) this.priority = { renderer, room }
      } else {
        this.priority = null
      }
      if (this.step === PROBES * 2) {
        const side = this.side.value
        const destination = new Vector3(
          (roomIndex % side) * NX,
          Math.floor(roomIndex / side) * NY,
          0,
        )
        renderer.copyTextureToTexture(this.grid.texture!, this.target.texture, region, destination)
        this.baked.add(roomIndex)
        bumpRenderImmutabilityEpoch('gi')
        this.lastPublished.value = roomIndex
        if (order) {
          this.published.value = this.baked.size
        } else {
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
      restoreLight()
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
    if (this.failed || this.deferred) return false
    return this.activeRoom !== null || this.baked.size + this.skipped.size < roomCount
  }
}
