import { getRootState } from '@react-three/fiber'
import { Box3, Frustum, InstancedMesh, Matrix4, type Object3D, type Scene, Vector3 } from 'three'
import { EXTERIOR_GLASS_CULL_HULL_ENTER_M } from './material-hooks'
import { QueueFaces } from './room-bake-queue'
import type { CaptureRoom, CaptureTopology } from './room-capture-bounds'

// Spans a floor slab and its ceiling void, but not a whole storey.
const STOREY_REACH_M = 1

type PresentedRoom = Pick<CaptureRoom, 'levelIndex' | 'bounds'> & { enclosed?: boolean }

// The priority list is a hint, not a visibility mask. Both producers also
// search beyond its end. Check those fallbacks and the idle-frame requests.
export class RoomBakeView {
  private readonly eye = new Vector3()
  private readonly projection = new Matrix4()
  private readonly frustum = new Frustum()
  private readonly bounds = new Map<number, Box3>()
  private readonly byLevel: Box3[] = []
  private readonly visible = new Set<Box3>()
  private readonly box = new Box3()
  private readonly offsets: number[] = []
  private unrestricted = true
  private storey: { hull: Box3; min: number; max: number } | null = null

  update(
    scene: Scene,
    rooms: readonly PresentedRoom[],
    topology?: CaptureTopology & { roomAt?(point: Vector3): number },
    offsets?: readonly number[],
  ) {
    // The mounted root owns the beauty camera, including swaps during Walk.
    // Standalone/offline bakers without a viewer keep their explicit work list.
    const camera = getRootState(scene)?.camera
    this.unrestricted = !camera
    if (!camera) return
    camera.getWorldPosition(this.eye)
    this.frustum.setFromProjectionMatrix(
      this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    )
    for (const box of this.bounds.values()) box.makeEmpty()
    this.byLevel.length = 0
    const levels = topology?.levels
    for (const room of rooms) {
      const i = room.levelIndex
      const building = levels?.[i]?.building ?? i
      let hull = this.bounds.get(building)
      if (!hull) {
        hull = new Box3()
        this.bounds.set(building, hull)
      }
      this.byLevel[i] = hull
      const offset = offsets?.[i] ?? 0
      this.offsets[i] = offset
      this.box.copy(room.bounds)
      this.box.min.y += offset
      this.box.max.y += offset
      hull.union(this.box)
    }
    // Room lookup alone can return the top floor even above the roof.
    // Keep the indoor search radius only for an eye inside a presented hull.
    let indoor = false
    this.storey = null
    for (const hull of this.bounds.values()) {
      if (!hull.containsPoint(this.eye)) continue
      const index = topology?.roomAt?.(this.eye)
      indoor = index === undefined || index >= 0
      const room = index === undefined ? undefined : rooms[index]
      // Floors hide the rest of the building from an enclosed room. Keep the storeys
      // its own height reaches, including every one beside an atrium or a tall hall.
      if (room?.enclosed) {
        const offset = offsets?.[room.levelIndex] ?? 0
        this.storey = {
          hull: this.byLevel[room.levelIndex]!,
          min: room.bounds.min.y + offset - STOREY_REACH_M,
          max: room.bounds.max.y + offset + STOREY_REACH_M,
        }
      }
      break
    }
    const limit = indoor ? 120 : EXTERIOR_GLASS_CULL_HULL_ENTER_M
    this.visible.clear()
    for (const hull of this.bounds.values()) {
      if (
        !hull.isEmpty() &&
        hull.distanceToPoint(this.eye) <= limit &&
        this.frustum.intersectsBox(hull)
      )
        this.visible.add(hull)
    }
  }

  allows(room: PresentedRoom) {
    if (this.unrestricted) return true
    const hull = this.byLevel[room.levelIndex]!
    if (!this.visible.has(hull)) return false
    if (this.storey?.hull !== hull) return true
    const offset = this.offsets[room.levelIndex] ?? 0
    return (
      room.bounds.max.y + offset > this.storey.min && room.bounds.min.y + offset < this.storey.max
    )
  }
}

// TemplateSlots keeps *all* physical matrices, including the hidden suffix.
// Compact into private capture buffers so no probe rewrites the beauty prefix,
// its logical hit IDs, or the upload Three may reuse later in the same frame.
export class RoomCaptureInstances {
  private readonly copies = new Map<
    InstancedMesh,
    {
      copy: InstancedMesh
      bounds: Box3
      version: number
      live: number
      release: () => void
    }
  >()
  private readonly local = new Matrix4()
  private readonly world = new Matrix4()
  private readonly box = new Box3()

  select(object: Object3D, bounds: Box3) {
    if (!(object instanceof InstancedMesh) || object.instanceColor || object.morphTexture)
      return object
    // A linked template keeps the copies of hidden storeys behind its count.
    const live = object.userData.linkedTemplate ? object.instanceMatrix.count : object.count
    const geometry = object.geometry
    if (
      object.boundingBox &&
      !object.boundingBox.isEmpty() &&
      !this.box.copy(object.boundingBox).applyMatrix4(object.matrixWorld).intersectsBox(bounds)
    )
      return null
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    if (!geometry.boundingBox || geometry.boundingBox.isEmpty()) return object
    let entry = this.copies.get(object)
    if (!entry) {
      const copy = new InstancedMesh(geometry, object.material, object.instanceMatrix.count)
      const release = () => {
        object.removeEventListener('dispose', release)
        this.copies.delete(object)
        copy.dispose()
      }
      object.addEventListener('dispose', release)
      entry = { copy, release, version: -1, live: 0, bounds: new Box3() }
      this.copies.set(object, entry)
    }
    const { copy } = entry
    // All six faces and both bounces can reuse the same instance prefix.
    copy.receiveShadow = object.receiveShadow
    if (
      entry.version === object.instanceMatrix.version &&
      entry.live === live &&
      copy.geometry === geometry &&
      entry.bounds.equals(bounds) &&
      copy.matrixWorld.equals(object.matrixWorld)
    )
      return copy.count ? copy : null
    entry.version = object.instanceMatrix.version
    entry.live = live
    entry.bounds.copy(bounds)
    copy.geometry = geometry
    copy.matrixWorld.copy(object.matrixWorld)
    copy.count = 0
    for (let i = 0; i < live; i++) {
      object.getMatrixAt(i, this.local)
      this.world.multiplyMatrices(object.matrixWorld, this.local)
      if (this.box.copy(geometry.boundingBox).applyMatrix4(this.world).intersectsBox(bounds))
        copy.setMatrixAt(copy.count++, this.local)
    }
    if (!copy.count) return null
    copy.instanceMatrix.needsUpdate = true
    return copy
  }

  dispose() {
    for (const entry of this.copies.values()) entry.release()
  }
}

const frameBudget = 1000 / 30
const maxCadence = 1000 / 20
const maxCameraCadence = 125 // Never learn a long tab suspension as a scene baseline.
const maxCooldown = 150
const motionCooldown = 250
const faceBudget = 3
const maxBackgroundMs = 12
const slowQueueMs = 55
const congestedQueueMs = 35

export class RoomBakeBudget {
  private debt = 0
  private lastStart: number | undefined
  private cadence = 0
  private submitted = false
  private cameraMs = 0
  private backgroundMs = 0
  private fixedMs = 0
  private gpuBusy = false
  private queueMs: number | undefined
  private atlasRecovery = 0
  private resumeAt = -Infinity
  private readonly queue = new QueueFaces()

  /** Faces the next slice may draw behind the last fence. Unbounded on a healthy queue. */
  get queueFaces() {
    return (this.queueMs ?? 0) > congestedQueueMs ? this.queue.faces : Number.POSITIVE_INFINITY
  }

  get lastGpuQueueMs() {
    return this.queueMs
  }

  get atlasReady() {
    return this.queueMs !== undefined && this.atlasRecovery === 0
  }

  // Only the producer actually submitting the first camera result can claim this allowance.
  prioritizeCamera() {
    // Spend at most a fifth of a slow frame, with bounded draw time on both ends.
    this.cameraMs =
      (this.queueMs ?? 0) > slowQueueMs ? 6 : Math.max(8, Math.min(10, this.cadence / 5))
    return this.cameraMs
  }

  // Suspending and projecting a tower costs far more than one face budget. Draw
  // for as long as the last capture spent outside its draws, so that fixed cost
  // is paid fewer times. A slow queue also admits few slices, so each may do more.
  // Zero keeps the ordinary slice on a cheap scene.
  prioritizeBackground() {
    const wantedMs =
      this.atRest || (this.queueMs ?? 0) > slowQueueMs ? maxBackgroundMs : this.fixedMs
    this.backgroundMs = Math.max(faceBudget, Math.min(maxBackgroundMs, wantedMs))
    return this.backgroundMs > faceBudget ? this.backgroundMs : 0
  }

  /** No frame is drawn between the slices, so there is none to keep smooth. */
  atRest = false

  beginFrame(now: number, atRest = false) {
    this.atRest = atRest
    if (this.lastStart !== undefined) {
      const interval = Math.max(0, now - this.lastStart)
      if (this.submitted) {
        // Only charge the excess over the scene's own clean frame cadence.
        // Never learn a slower baseline from a capture or a cold compile.
        const baseline = this.cameraMs ? this.cadence : Math.min(this.cadence, maxCadence)
        const slack = this.cameraMs || 1
        const overrun = Math.max(0, interval - Math.max(frameBudget, baseline) - slack)
        this.debt = Math.min(this.cameraMs ? frameBudget : maxCooldown, this.debt + overrun)
      } else {
        this.debt = Math.max(0, this.debt - interval)
        this.cadence = Math.min(interval, maxCameraCadence)
      }
    }
    this.lastStart = now
    this.submitted = false
    this.cameraMs = 0
    this.backgroundMs = 0
  }

  canSubmit(now: number, moving = false) {
    if (moving) this.resumeAt = now + motionCooldown
    // Defer a late first frame until we have a cadence sample. Once stationary,
    // the face slice, completion fence and debt bound work even on a slow scene.
    return (
      now >= this.resumeAt &&
      !this.submitted &&
      !this.gpuBusy &&
      this.debt === 0 &&
      this.lastStart !== undefined &&
      (this.cadence > 0 || now - this.lastStart < frameBudget / 2)
    )
  }

  charge(cpuMs: number, done?: Promise<void>) {
    // Leave room for bookkeeping around the draw deadline. Keep the CPU
    // penalty bounded even for a synchronous first-use pipeline compile.
    const allowance = this.cameraMs ? this.cameraMs + 1 : (this.backgroundMs || faceBudget) + 2
    const sliceMs = this.cameraMs || this.backgroundMs
    if (sliceMs) this.fixedMs = Math.max(0, cpuMs - sliceMs)
    this.debt = Math.min(
      this.cameraMs ? frameBudget : maxCooldown,
      2 * Math.max(0, cpuMs - allowance),
    )
    this.submitted = true
    if (done) {
      this.gpuBusy = true
      const start = performance.now()
      const release = () => {
        this.gpuBusy = false
        // This is wall time to the queue fence, including any earlier work.
        // Charge on retirement so frames spent waiting cannot pay it off.
        const end = performance.now()
        this.queueMs = end - start
        this.queue.retired(this.queueMs, congestedQueueMs)
        // One cheap filter fence can sit between two expensive captures. Wait
        // for two healthy completions before restoring the 48-view layout.
        if (this.queueMs > congestedQueueMs) this.atlasRecovery = 2
        else if (this.atlasRecovery > 0)
          this.atlasRecovery = this.queueMs <= 20 ? this.atlasRecovery - 1 : 2
        if (this.queueMs > slowQueueMs)
          this.resumeAt = Math.max(
            this.resumeAt,
            end + Math.min(maxCooldown, this.queueMs - slowQueueMs),
          )
      }
      void done.then(release, release)
    }
  }
}

// Hold the camera slot across queue waits until the reflection can be sampled.
const cameraProbes = new WeakMap<object, { rooms: object; index: number; owner: object }>()

export function reserveCameraProbe(renderer: object, rooms: object, index: number, owner: object) {
  cameraProbes.set(renderer, { rooms, index, owner })
}

export function releaseCameraProbe(renderer: object, owner: object) {
  if (cameraProbes.get(renderer)?.owner === owner) cameraProbes.delete(renderer)
}

export function cameraProbePending(renderer: object, rooms: object, index: number | undefined) {
  const probe = cameraProbes.get(renderer)
  return probe !== undefined && probe.rooms === rooms && probe.index === index
}

// A stationary camera and an unchanged scene yield the same sorted render list.
// Resume its opaque and transparent draws in order, loading the previous color/depth.
export class RoomFaceBudget {
  private submitted = 0
  private index = 0
  private deadline = 0
  private programs = 0
  private first = true
  private cameraMs = 0
  private sliceMs = faceBudget
  pending = false

  begin(programs = 0, cameraMs = 0, sliceMs = cameraMs) {
    this.cameraMs = cameraMs
    this.sliceMs = sliceMs || faceBudget
    this.index = 0
    this.deadline = 0
    this.programs = programs
    this.first = true
    this.pending = false
  }

  admit(programs = 0) {
    if (this.index++ < this.submitted || this.pending) return false
    // A new shader can enqueue expensive driver work even if encoding was cheap.
    // Start timing at the first new draw, after projection and replay of the prefix.
    if (this.first) {
      this.deadline = performance.now() + this.sliceMs
      this.programs = programs
    }
    // Three can add a vertex/fragment pair in a single draw. Allow a few new
    // variants for the first reflection/grid, but still yield on a compile burst.
    const compiling = this.cameraMs ? programs - this.programs >= 8 : programs !== this.programs
    if (!this.first && (compiling || performance.now() >= this.deadline)) {
      this.pending = true
      return false
    }
    this.first = false
    this.submitted++
    return true
  }

  finish() {
    if (!this.pending) this.reset()
  }

  reset() {
    this.submitted = 0
    this.pending = false
  }
}
