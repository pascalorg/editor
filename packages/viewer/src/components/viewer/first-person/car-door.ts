import {
  type BufferGeometry,
  MathUtils,
  Matrix4,
  type Mesh,
  type Object3D,
  Quaternion,
  Triangle,
  Vector3,
} from 'three'
import type { DrivingState } from './driving-physics'

const { smoothstep } = MathUtils
/** Radians between shut and as wide as it goes. */
const WIDE = 1.0123
/**
 * The hinge of the Roadster, in the frame of its door: up, and ten degrees inward, so that the
 * window clears the roof. The door opens by a negative turn about it.
 */
const HINGE = [-0.17365, 0.98481, 0] as const

/** The hinge of a door in the frame of its car: a point of it, and the way along it. */
export type DoorHinge = {
  at: Vector3
  axis: Vector3
  /** For water on the outside of its window to be seen from the driver's side as well. */
  clearGlass?: (clear: boolean) => void
}

/** The turn of a door that is `open` that far, 0 to 1, about the `axis` of its hinge. */
export const doorTurn = (turn: Quaternion, axis: Vector3, open: number) =>
  turn.setFromAxisAngle(axis, -WIDE * open)

/** How far the driver's door is open, 0 to 1: it swings first, and shuts once nobody is in its way. */
export function doorOpenAt({ phase, sequence }: Pick<DrivingState, 'phase' | 'sequence'>) {
  if (phase !== 'exiting' && phase !== 'entering') return 0
  const opened = phase === 'exiting' ? 0.28 : 0.25
  return smoothstep(sequence, 0, opened) * (1 - smoothstep(sequence, 0.72, 1))
}

/** What of the glass of the driver's door faces out of the car, once `toCar` has it in there. */
function outerFace(glass: BufferGeometry, toCar: Matrix4) {
  const at = glass.getAttribute('position')
  const corners = Array.from(glass.index?.array ?? Array.from({ length: at.count }, (_, i) => i))
  const face = new Triangle()
  const normal = new Vector3()
  const kept: number[] = []
  for (let i = 0; i < corners.length; i += 3) {
    face.setFromAttributeAndIndices(at, corners[i]!, corners[i + 1]!, corners[i + 2]!)
    if (face.getNormal(normal).transformDirection(toCar).x > 0) continue
    kept.push(corners[i]!, corners[i + 1]!, corners[i + 2]!)
  }
  return glass.clone().setIndex(kept)
}

/**
 * The window of the door is solid, where the other glass of the car is a shell that nobody sees from
 * inside. Its inner face is nearer to the driver than the water on the outer one, and hides it.
 */
function clearable(door: Object3D, frame: Object3D) {
  const panes: { mesh: Mesh; toCar: Matrix4 }[] = []
  const toFrame = frame.matrixWorld.clone().invert()
  door.traverse((object) => {
    const mesh = object as Mesh
    if (mesh.isMesh && mesh.userData.slotId === 'glass')
      panes.push({ mesh, toCar: toFrame.clone().multiply(mesh.matrixWorld) })
  })
  let restore: (() => void)[] = []
  let cleared = false
  return (clear: boolean) => {
    if (clear === cleared) return
    cleared = clear
    for (const put of restore) put()
    restore = !clear
      ? []
      : panes.map(({ mesh, toCar }) => {
          const whole = mesh.geometry
          const outer = outerFace(whole, toCar)
          mesh.geometry = outer
          return () => {
            if (mesh.geometry === outer) mesh.geometry = whole
            outer.dispose()
          }
        })
  }
}

/**
 * The driver's door of a car whose model has it as a part of its own, or null. `riding` are things in
 * the car's `frame` that belong to the door and are not in the model: they swing along with it.
 */
export function findCarDoor(car: Object3D, frame: Object3D, riding: readonly Object3D[] = []) {
  let door: Object3D | undefined
  car.traverse((object) => {
    if (object.userData.pascal?.part === 'door_left') door ??= object
  })
  if (!door) return null
  const part = door
  const axis = new Vector3(...(part.userData.pascal.hingeAxis ?? HINGE)).normalize()
  const [rest, turn, swing] = [part.quaternion.clone(), new Quaternion(), new Matrix4()]
  // From the frame of the car to the door's own, while it is shut.
  const toDoor = part.matrixWorld.clone().invert().multiply(frame.matrixWorld)
  const fromDoor = toDoor.clone().invert()
  const places = riding.map((object) => {
    object.updateMatrix()
    return { object, at: object.matrix.clone() }
  })
  const hinge: DoorHinge = {
    at: new Vector3().setFromMatrixPosition(fromDoor),
    axis: axis.clone().transformDirection(fromDoor),
    clearGlass: clearable(part, frame),
  }
  let shown = 0
  return {
    hinge,
    set(open: number) {
      if (open === shown) return
      shown = open
      doorTurn(turn, axis, open)
      part.quaternion.copy(rest).multiply(turn)
      part.updateMatrix()
      part.updateMatrixWorld(true)
      swing.makeRotationFromQuaternion(turn).premultiply(fromDoor).multiply(toDoor)
      for (const { object, at } of places) {
        object.matrix.multiplyMatrices(swing, at)
        object.matrix.decompose(object.position, object.quaternion, object.scale)
      }
    },
  }
}
