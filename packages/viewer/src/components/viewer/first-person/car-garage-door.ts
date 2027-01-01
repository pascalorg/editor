import {
  type AnyNode,
  emitter,
  getRegistryVersion,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Matrix4, type Object3D, Vector3 } from 'three'
import type { Garage } from '../../../lib/viewer-contribution'
import { contributingNodes } from './contributing-nodes'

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

type Doorway = Pick<Garage, 'width' | 'height'>
const toDoor = new Matrix4()
const [at, heading] = [new Vector3(), new Vector3()]

/**
 * Whether a car drives up to a door or stands in it. Both matrices are in the world: the door's
 * origin is the middle of its opening, across X, and a car's nose is at +Z.
 */
export function isComingTo(car: Matrix4, door: Matrix4, { width, height }: Doorway): boolean {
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

type Garages = { nodes: unknown; plugins: unknown; registry: number; list: [string, Garage][] }
let known: Garages | undefined

/** The garages of the scene. Asked on each frame of a drive, and read again when the scene changes. */
function garages() {
  const { nodes, installedPlugins: plugins } = useScene.getState()
  const registry = getRegistryVersion()
  if (known?.nodes === nodes && known.plugins === plugins && known.registry === registry)
    return known.list
  const list: [string, Garage][] = []
  for (const [node, garageOf] of contributingNodes(nodes as Record<string, AnyNode>, 'garage')) {
    const garage = garageOf(node)
    if (garage) list.push([node.id, garage])
  }
  known = { nodes, plugins, registry, list }
  return list
}

const opened = new Map<string, Garage>()

/**
 * Opens the garages that the car drives up to, and holds them open while it is in the doorway. True
 * when one starts to open.
 */
export function openGaragesFor(car: Object3D): boolean {
  let opens = false
  let pose: Matrix4 | null = null
  for (const [id, garage] of garages()) {
    const door = sceneRegistry.nodes.get(id)
    if (!door) continue
    if (!pose) {
      car.updateWorldMatrix(true, false)
      pose = car.matrixWorld
    }
    door.updateWorldMatrix(true, false)
    if (!isComingTo(pose, door.matrixWorld, garage)) continue
    const from = garage.opened()
    if (from >= 1) continue
    opened.set(id, garage)
    opens = true
    garage.open(OPENING_MS * (1 - from))
    emitter.emit('interaction:sound', 'garage')
  }
  return opens
}

/** The garages that were opened for the car are again as the scene has them, and it is let go of. */
export function giveGaragesBack() {
  for (const garage of opened.values()) garage.giveBack()
  opened.clear()
  known = undefined
}
