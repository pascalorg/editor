import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { isCameraMoving } from '../../../engine/view-motion'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { deferNewPrograms, hurryNearPrograms } from '../../../lib/deferred-programs'
import { afterNextViewerFrame } from '../../../lib/frame-demand'
import * as Drive from './driving-physics'

type Engine = Pick<ViewerEngine, 'residency' | 'viewRequest'>
type Lease = ReturnType<Engine['residency']['prepareWalkDestination']>
type View = { position: Drive.Vec3; yaw: number; pitch: number }

/** Above this speed, in m/s, what comes next is prepared. */
const FAST = 3
/** Seconds of road prepared ahead. */
const AHEAD = 1.2
/** Seconds between two looks ahead. */
const RENEW_EVERY = 0.35
/** Frames of the walk that end the hand-over: at rest, or in any case. */
const RESTED_FRAMES = 2
const LAST_FRAME = 60

const ONE = new Vector3(1, 1, 1)
const euler = new Euler()

/** The view matrix of a camera with these eyes, as the drive aims its own. */
export function viewMatrixOf({ position, yaw, pitch }: View): number[] {
  const turn = new Quaternion().setFromEuler(euler.set(pitch, yaw, 0, 'YXZ'))
  return new Matrix4()
    .compose(new Vector3(...position), turn, ONE)
    .invert()
    .toArray()
}

/** Where the driver will be in `AHEAD` seconds, if the car goes on turning as it does. */
export function viewAhead(car: Drive.DrivingState, yawRate: number): View {
  const turn = yawRate * AHEAD
  const chord = { position: car.position, yaw: car.yaw + turn / 2 }
  const position = Drive.carPoint(chord, 0, car.speed * AHEAD, Drive.SEATED_EYE_HEIGHT)
  return { position, yaw: car.yaw + turn, pitch: car.slope }
}

/**
 * Has the viewer prepare the views a driver is about to have: the road ahead while the car is fast,
 * and the place where they will stand from the moment they get out until the walk has drawn it.
 */
export function createExitPrewarm(engine: Engine | null) {
  let ahead: Lease | null = null
  let exit: { release: () => void } | null = null
  let untilLook = 0
  let lastYaw: number | null = null

  const prepare = (view: View): Lease | null => {
    const request = engine?.viewRequest
    if (!engine || !request) return null
    return engine.residency.prepareWalkDestination({ ...request, viewMatrix: viewMatrixOf(view) })
  }
  const forgetRoad = () => {
    ahead?.release()
    ahead = null
    untilLook = 0
  }
  const release = () => {
    forgetRoad()
    exit?.release()
    exit = null
  }

  return {
    /** Call it once per frame at the wheel. */
    lookAhead(car: Drive.DrivingState, dt: number) {
      const yawRate = lastYaw === null || dt <= 0 ? 0 : Drive.wrapAngle(car.yaw - lastYaw) / dt
      lastYaw = car.yaw
      if (exit || Math.abs(car.speed) <= FAST) return forgetRoad()
      untilLook -= dt
      if (untilLook > 0) return
      untilLook = RENEW_EVERY
      const next = prepare(viewAhead(car, yawRate))
      ahead?.release()
      ahead = next
    },
    /** The driver gets out: prepares the view they will have once they stand. */
    prepareExitDestination(car: Drive.CarPose, options: Drive.ExitCarOptions) {
      release()
      const { eyePos: position, yaw, pitch } = Drive.sampleExitCarPose(1, car, options)
      const lease = prepare({ position, yaw, pitch })
      // The drive defers programs until it unmounts, which is one frame before the walk draws: what
      // is still unbuilt then would freeze that frame.
      const [calm, build] = [hurryNearPrograms(), deferNewPrograms()]
      exit = {
        release() {
          calm()
          build()
          lease?.release()
        },
      }
    },
    /** The walk takes over in this tick. It releases the view after its first frames. */
    handOver() {
      forgetRoad()
      const handed = exit
      if (!handed) return
      let [frames, rested] = [0, 0]
      const watch = () => {
        frames++
        rested = isCameraMoving() ? 0 : rested + 1
        if (rested >= RESTED_FRAMES || frames >= LAST_FRAME) handed.release()
        else afterNextViewerFrame(watch, 'exit-prewarm')
      }
      exit = null
      afterNextViewerFrame(watch, 'exit-prewarm')
    },
    release,
  }
}
