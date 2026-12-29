import {
  type ElevatorLevelEntry,
  type ElevatorNode,
  getElevatorCabCenterZ,
  getElevatorCabDepth,
  getElevatorCabWidth,
  getElevatorShaftWallThickness,
  getLevelDisplayName,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { MathUtils, type Object3D, Vector3 } from 'three'
import type { MovementInput } from '../bvh-ecctrl'

const { clamp, lerp, smootherstep, smoothstep } = MathUtils

/** Seconds for one door motion, and for the travel between two stops. */
export function cabRideTimes(distance: number, doorDurationMs: number, totalMs?: number) {
  const door = clamp(doorDurationMs / 1000, 0.35, 0.65)
  // A tower ride stays under four seconds, doors included; one storey takes a bit over two.
  const travel = Math.min(2.6, 1 + 0.115 * Math.sqrt(Math.abs(distance)))
  const scale = totalMs === undefined ? 1 : Math.max(totalMs, 1) / 1000 / (2 * door + travel)
  return { door: door * scale, travel: travel * scale }
}

export type CabRide = ReturnType<typeof createCabRide>

/**
 * Drives the real cab and its leaves from one stop to another. It never touches the camera: whoever
 * stands in the cab goes along through `carryCabRider`. The doors open only on a floor that is ready.
 */
export function createCabRide(
  elevator: ElevatorNode,
  departure: ElevatorLevelEntry,
  destination: ElevatorLevelEntry,
  totalMs?: number,
) {
  const interactive = useInteractive.getState()
  const level = useScene.getState().nodes[destination.id]
  const transitTargetLabel =
    level?.type === 'level' ? getLevelDisplayName(level) : destination.label
  const times = cabRideTimes(destination.baseY - departure.baseY, elevator.doorDurationMs, totalMs)
  const opened = interactive.elevators[elevator.id]?.doorOpen ?? 0
  const travelling = { targetLevelId: destination.id, queue: [destination.id], requestedStops: [] }
  const stopped = { targetLevelId: null, queue: [], requestedStops: [] }
  let stage: 'closing' | 'moving' | 'waiting' | 'opening' | 'open' = 'closing'
  let clock = 0

  // Fields the elevator runtime would advance on its own are written whole, every frame.
  const show = (
    phase: 'closing' | 'moving' | 'idle' | 'opening' | 'open',
    carY: number,
    doorOpen: number,
  ) => {
    const there = phase !== 'closing' && phase !== 'moving'
    interactive.setElevatorState(elevator.id, {
      ...(there ? stopped : travelling),
      currentLevelId: there ? destination.id : departure.id,
      phase,
      phaseStartedAt: null,
      carY,
      doorOpen,
      transitPrivacy: 1 - doorOpen,
      transitTargetLabel: phase === 'open' ? null : transitTargetLabel,
    })
  }

  return {
    get arrived() {
      return stage === 'opening' || stage === 'open'
    },
    /** 'arrived' comes once, with the doors still shut: the time to swap the floor behind them. */
    step(delta: number, ready: boolean): 'riding' | 'waiting' | 'arrived' | 'open' {
      clock += delta
      if (stage === 'closing') {
        const doorOpen = opened * (1 - smoothstep(clock, 0, times.door))
        if (doorOpen > 0) {
          show('closing', departure.baseY, doorOpen)
          return 'riding'
        }
        stage = 'moving'
        clock = Math.max(0, clock - times.door)
      }
      if (stage === 'moving') {
        const way = smootherstep(clock, 0, times.travel)
        if (way < 1) {
          show('moving', lerp(departure.baseY, destination.baseY, way), 0)
          return 'riding'
        }
        stage = 'waiting'
        show('idle', destination.baseY, 0)
        return 'waiting'
      }
      if (stage === 'waiting') {
        show('idle', destination.baseY, 0)
        if (!ready) return 'waiting'
        stage = 'opening'
        clock = 0
        return 'arrived'
      }
      const doorOpen = smoothstep(clock, 0, times.door)
      if (doorOpen >= 1) stage = 'open'
      show(stage === 'open' ? 'open' : 'opening', destination.baseY, doorOpen)
      return stage === 'open' ? 'open' : 'riding'
    },
    /**
     * Ends the ride early. Behind closed doors every floor looks the same, so the cab is simply back
     * where it left; past the arrival it stays there. Either way the doors open.
     */
    stop() {
      const stop = this.arrived ? destination : departure
      interactive.setElevatorState(elevator.id, {
        ...stopped,
        currentLevelId: stop.id,
        carY: stop.baseY,
        phase: 'opening',
        phaseStartedAt: null,
        transitTargetLabel: null,
      })
    },
  }
}

/** Where a carried walker stands, relative to the cab floor's own height. */
export type CabRider = { elevatorId: ElevatorNode['id']; at: Vector3 | null; pace: Vector3 }

/** Metres from the middle of the walker to what they lean on, and a stroll in a small room. */
const [BODY, STROLL] = [0.27, 1.1]
/** Top of the cab's floor over its origin, drawn and stood on. */
export const CAB_FLOOR = 0.08
const wish = new Vector3()
const UP = new Vector3(0, 1, 0)

/**
 * Keeps the walker on the floor of a moving cab. The capsule solver rests meanwhile: the steps they
 * take are along the cab, and end at its walls and doors however fast it goes.
 */
export function carryCabRider(
  rider: CabRider,
  node: ElevatorNode,
  root: Object3D,
  carY: number,
  body: Object3D,
  walk: { input: MovementInput; yaw: number; rest: number; delta: number },
) {
  if (!rider.at) {
    rider.at = root.worldToLocal(body.position.clone())
    rider.at.y -= carY
    rider.pace.set(0, 0, 0)
  }
  const { at } = rider
  const { input, yaw, rest, delta } = walk
  const right = Number(!!input.rightward) - Number(!!input.leftward) + (input.joystick?.x ?? 0)
  const ahead = Number(!!input.forward) - Number(!!input.backward) + (input.joystick?.y ?? 0)
  wish.set(right, 0, -ahead).clampLength(0, 1).multiplyScalar(STROLL)
  const e = root.matrixWorld.elements
  wish.applyAxisAngle(UP, yaw - Math.atan2(e[8]!, e[10]!))
  const caught = 1 - Math.exp(-12 * delta)
  rider.pace.lerp(wish, caught)
  at.addScaledVector(rider.pace, delta)

  const wall = getElevatorShaftWallThickness(node) + BODY
  const [halfX, halfZ] = [
    Math.max(0, getElevatorCabWidth(node) / 2 - wall),
    Math.max(0, getElevatorCabDepth(node) / 2 - wall),
  ]
  const middle = getElevatorCabCenterZ(node)
  // Caught halfway through the door they are drawn in, not placed.
  const inside = (value: number, half: number) => {
    const held = clamp(value, -half, half)
    return Math.abs(value - held) < 0.03 ? held : lerp(value, held, caught)
  }
  at.x = inside(at.x, halfX)
  at.z = middle + inside(at.z - middle, halfZ)
  at.y = lerp(at.y, CAB_FLOOR + rest, caught)
  body.position.set(at.x, carY + at.y, at.z)
  root.localToWorld(body.position)
}
