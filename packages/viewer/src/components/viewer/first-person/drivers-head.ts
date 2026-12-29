import { MathUtils, Vector3 } from 'three'
import { wrapAngle } from './driving-physics'
import { headMotion } from './walk-embodiment'

const { clamp, smoothstep } = MathUtils

/**
 * The driver's head gives a little to what the car does: back as it pulls away, forward as it brakes,
 * outward in a bend, and a faint tremble from the road. In the cabin's frame, and still at rest.
 */
export function createDriversHead() {
  const offset = new Vector3()
  const head = { offset, pitch: 0, roll: 0 }
  const springs = { ahead: { at: 0, by: 0 }, side: { at: 0, by: 0 } }
  let [road, facing] = [0, Number.NaN]

  function pull(spring: { at: number; by: number }, to: number, dt: number) {
    spring.by = (spring.by + 49 * (to - spring.at) * dt) / (1 + 7 * dt) ** 2
    spring.at += spring.by * dt
    if (!to && Math.abs(spring.at) < 1e-4 && Math.abs(spring.by) < 1e-3) spring.at = spring.by = 0
    return spring.at
  }

  return {
    head,
    /** `load` is the car's own acceleration [-1..1]. */
    step({ speed, yaw }: { speed: number; yaw: number }, load: number, dt: number) {
      const turned = wrapAngle(yaw - facing)
      facing = yaw
      // To the left is positive; a car that was put elsewhere did not turn.
      const bend = Math.abs(turned) < 0.2 && dt > 0 ? (speed * turned) / dt / 9.5 : 0
      const ahead = pull(springs.ahead, load, dt)
      const side = pull(springs.side, clamp(bend, -1, 1), dt)
      road += speed * dt
      const rough = smoothstep(Math.abs(speed), 0.5, 25)
      const tremble = rough * (Math.sin(road * 2.1) + 0.6 * Math.sin(road * 3.7 + 1))
      offset.set(0.022 * side, 0.0009 * tremble - 0.004 * Math.abs(side), 0.026 * ahead)
      head.pitch = 0.009 * ahead + 0.0004 * tremble
      head.roll = -0.012 * side
      const much = headMotion()
      offset.multiplyScalar(much)
      head.pitch *= much
      head.roll *= much
      return head
    },
  }
}
