import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  emitter,
  getDisplayedDoorValue,
  isNativeDoor,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { Matrix4, type Object3D, Vector3 } from 'three'

/** Metres ahead of the car's middle at which a garage opens to it. */
export const OPENS_AT = 14
/** Milliseconds a garage takes: open while the nose of an arriving car is a metre away or more. */
export const OPENING_MS = 1800
/** Metres on both sides of the doorway where the car is still under the door. */
const UNDER = 3.5
/** Cosine of the angle past which the car drives along the wall and not at the door. */
const FACING = 0.6
/** Metres off the doorway's edge that the heading may miss it by, for each metre to go: it still turns. */
const STILL_TURNING = 0.2

type GarageDoor = Pick<DoorNode, 'width' | 'height'>
const toDoor = new Matrix4()
const [at, heading] = [new Vector3(), new Vector3()]

const isGarageDoor = (node: AnyNode | undefined): node is DoorNode =>
  !!node &&
  isNativeDoor(node) &&
  node.openingKind !== 'opening' &&
  !!node.doorType?.startsWith('garage-')

/**
 * Whether a car drives up to a door or stands in it. Both matrices are in the world: the door's
 * origin is the middle of its opening, across X, and a car's nose is at +Z.
 */
export function isComingTo(car: Matrix4, door: Matrix4, { width, height }: GarageDoor): boolean {
  toDoor.copy(door).invert()
  at.setFromMatrixPosition(car).applyMatrix4(toDoor)
  // On the storey of the door: neither on the terrace above it nor in a road below it.
  if (Math.abs(at.y + height / 2) > height / 2) return false
  if (Math.abs(at.z) < UNDER && Math.abs(at.x) < width / 2) return true
  heading.setFromMatrixColumn(car, 2).transformDirection(toDoor)
  if (Math.abs(heading.z) < FACING) return false
  const metres = -at.z / heading.z
  if (metres < 0 || metres > OPENS_AT) return false
  return Math.abs(at.x + heading.x * metres) < width / 2 + metres * STILL_TURNING
}

const opened = new Set<AnyNodeId>()

/**
 * Opens the garages that the car drives up to, and holds them open while it is in the doorway. True
 * when one starts to open.
 */
export function openGaragesFor(car: Object3D): boolean {
  let opens = false
  const { nodes } = useScene.getState()
  let pose: Matrix4 | null = null
  for (const id of sceneRegistry.byType.door ?? []) {
    const node = nodes[id as AnyNodeId]
    const door = sceneRegistry.nodes.get(id)
    if (!(door && isGarageDoor(node))) continue
    if (!pose) {
      car.updateWorldMatrix(true, false)
      pose = car.matrixWorld
    }
    door.updateWorldMatrix(true, false)
    if (!isComingTo(pose, door.matrixWorld, node)) continue
    const interactive = useInteractive.getState()
    const from = getDisplayedDoorValue(node.id, 'operationState', node.operationState)
    const moving = interactive.doorAnimations[node.id]
    if (moving ? moving.to === 1 : from >= 1) continue
    opened.add(node.id)
    opens = true
    // For this visit only: the scene keeps the door as it was left.
    const durationMs = OPENING_MS * (1 - from)
    interactive.startDoorAnimation(node.id, {
      field: 'operationState',
      from,
      to: 1,
      startedAt: null,
      durationMs,
      persist: false,
    })
    emitter.emit('interaction:sound', 'garage')
  }
  return opens
}

/** The garages that were opened for the car are again as the scene has them. */
export function giveGaragesBack() {
  const interactive = useInteractive.getState()
  for (const id of opened) {
    interactive.cancelDoorAnimation(id)
    interactive.removeDoorOpenState(id)
  }
  opened.clear()
}
