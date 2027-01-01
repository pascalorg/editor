import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  getFloorStackedPosition,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { carryNode, putDownNode } from '../../../lib/carried-node'
import { canCompileNode } from '../../../lib/compiler-ownership'
import { requestShadowUpdate } from '../../../lib/shadow-cache'
import type { Vehicle } from '../../../lib/viewer-contribution'
import { worldBounds } from '../../../lib/world-bounds'
import useViewer from '../../../store/use-viewer'
import { giveGaragesBack, openGaragesFor } from './car-garage-door'
import { contributingNodes } from './contributing-nodes'
import { arrivalOf, driveableCars } from './driveable-car'
import * as Drive from './driving-physics'
import { leaveCarCollider } from './walk-ahead'

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
export const hud = () => Drive.useDrivingHudStore.getState()
const euler = new THREE.Euler()
const IDENTITY = new THREE.Matrix4()

export type DriveableCar = { node: AnyNode; vehicle: Vehicle; pose: Drive.CarPose }

function poseOf(world: THREE.Matrix4): Drive.CarPose {
  const [x, , z] = V().setFromMatrixColumn(world, 2).toArray()
  return {
    position: V().setFromMatrixPosition(world).toArray(),
    yaw: Math.atan2(-x, -z),
  }
}

/** World matrix of what a node is placed in. */
function frameOf(node: { parentId: string | null }) {
  const parent = sceneRegistry.nodes.get(node.parentId ?? '')
  parent?.updateWorldMatrix(true, false)
  return parent?.matrixWorld ?? IDENTITY
}

/** The start that the scene has for its car, in world space with the waypoints it carries. */
export function locateArrival(): Drive.ArrivalStart | undefined {
  const { nodes } = useScene.getState()
  const starts = [...contributingNodes(nodes, 'carArrival')].flatMap(([node]) => {
    const arrival = arrivalOf(node)
    return arrival ? [{ node, ...arrival }] : []
  })
  const start = starts.sort((a, b) => a.node.id.localeCompare(b.node.id))[0]
  if (!start) return
  const frame = frameOf(start.node)
  const position = getFloorStackedPosition({
    node: start.node,
    nodes,
    position: [...start.position],
  })
  // A start looks along -Z and a car's nose is at +Z.
  const local = new THREE.Matrix4().makeRotationY(start.rotation + Math.PI)
  const waypoints = start.waypoints.map(([x, z]): Drive.Point => {
    const world = V(x, position[1], z).applyMatrix4(frame)
    return [world.x, world.z]
  })
  const drawnAt = V(...start.position).applyMatrix4(frame).y
  return { ...poseOf(local.setPosition(...position).premultiply(frame)), waypoints, drawnAt }
}

/** The best parked car of the scene: outside, on the ground, car-sized. */
export function locateDriveableCar(): DriveableCar | null {
  const { nodes } = useScene.getState()
  let best: { node: AnyNode; vehicle: Vehicle; score: number } | null = null
  for (const [node, vehicle] of driveableCars(nodes)) {
    if (!sceneRegistry.nodes.has(node.id)) continue
    const level = nodes[findLevelAncestorId(node.id, nodes) as AnyNodeId]
    const outside = level?.type !== 'level' || level.level === 0
    const score = (outside ? 2 : 0) + (vehicle.filed ? 1 : 0)
    if (!best || score > best.score) best = { node, vehicle, score }
  }
  if (!best) return null
  const { node, vehicle } = best
  const local = new THREE.Matrix4().makeRotationFromEuler(euler.set(...vehicle.rotation, 'XYZ'))
  const pose = poseOf(local.setPosition(...vehicle.position).premultiply(frameOf(node)))
  // Its floor lift is only on the drawn object.
  const floor = worldBounds(sceneRegistry.nodes.get(node.id)!).min.y
  if (Number.isFinite(floor)) pose.position[1] = floor
  const arrival = locateArrival()
  if (arrival) pose.arrival = arrival
  return { node, vehicle, pose }
}

/** Lets the walkthrough offer the car before it was ever driven. */
export function publishParkedCar() {
  if (hud().parkedCar) return
  const car = locateDriveableCar()
  if (!car) return
  const { position, yaw } = car.pose
  hud().setParkedCar({ nodeId: car.node.id, position, yaw, groundY: position[1] })
}

/**
 * Has the next drive start with the arrival at the gates, wherever the car was left. False without a
 * car to drive: the caller then stays where it is.
 */
export function prepareArrivalDrive(): boolean {
  if (!locateDriveableCar()) return false
  hud().setParkedCar(null)
  return true
}

/**
 * The car taken out of the compiled scene: `compiler` is the one that drew it. A live transform makes
 * the batches give an item up, and the compiler has to be told, so that it has an object of its own
 * to move. It is held from the first drive until the walkthrough ends, or the car would jump home as
 * soon as its driver gets out.
 */
type Claim = DriveableCar & {
  home?: { position: THREE.Vector3; quaternion: THREE.Quaternion }
  compiler?: ViewerEngine
}
let claim: Claim | null = null
let drivers = 0
let unwatch = () => {}

export const objectOf = (id: string) => {
  const object = sceneRegistry.nodes.get(id)
  return object && !(object instanceof CompilerStandIn) ? object : null
}

/** Has React draw the car from now on, where the compiler did. */
function takeFromCompiler(held: Claim, engine: ViewerEngine | null) {
  if (!engine || held.compiler === engine || !canCompileNode(held.node, engine)) return
  held.compiler = engine
  engine.compiler.setIslandNode(held.node.id)
  engine.documentCompiler?.invalidateNode(held.node.id)
}

function giveToCompiler({ node, compiler: engine }: Claim) {
  if (!engine?.compiler.islandNodes.delete(node.id)) return
  engine.compiler.notifyOwnership()
  engine.documentCompiler?.invalidateNode(node.id)
}

export function claimCar(engine: ViewerEngine | null): Claim | null {
  if (!claim || !useScene.getState().nodes[claim.node.id]) {
    if (claim) giveToCompiler(claim)
    claim = locateDriveableCar()
    if (!claim) return null
    const { position, rotation } = claim.vehicle
    useLiveTransforms
      .getState()
      .set(claim.node.id, { position: [...position], rotation: rotation[1] })
  }
  takeFromCompiler(claim, engine)
  return claim
}

/**
 * On every frame of a drive, once the scene has handed the object over: notes the exact pose it has
 * there, floor lift included, and has the garage it comes to open, with the headlights on it.
 */
export function settleClaim(object: THREE.Object3D) {
  if (!claim) return
  carryNode(claim.node.id, object)
  const opens = openGaragesFor(object)
  if (opens && hud().active && !hud().headlightsOn) hud().requestToggleHeadlights()
  if (claim.home) return
  claim.home = { position: object.position.clone(), quaternion: object.quaternion.clone() }
  object.updateWorldMatrix(true, false)
  Object.assign(claim.pose, poseOf(object.matrixWorld))
}

/** Puts the car back where the scene has it. */
export function releaseDrivenCar() {
  unwatch()
  leaveCarCollider(null)
  giveGaragesBack()
  if (!claim) return
  const { node, home } = claim
  putDownNode()
  const object = objectOf(node.id)
  if (object && home) {
    object.position.copy(home.position)
    object.quaternion.copy(home.quaternion)
  }
  useLiveTransforms.getState().clear(node.id)
  giveToCompiler(claim)
  claim = null
  hud().setParkedCar(null)
  requestShadowUpdate('pose')
}

export function parkCar(object: THREE.Object3D | null, state: Drive.DrivingState) {
  if (!claim) return
  const { node } = claim
  if (object) {
    leaveCarCollider(object)
    const { nodes } = useScene.getState()
    const position = object.position.toArray()
    // The floor system lifts the item by the slab under it, and that lift is in the pose already.
    const onLevel = nodes[node.parentId as AnyNodeId]?.type === 'level'
    if (onLevel) position[1] -= getFloorStackedPosition({ node, nodes, position })[1] - position[1]
    euler.setFromQuaternion(object.quaternion, 'YXZ')
    useLiveTransforms.getState().set(node.id, { position, rotation: euler.y })
  }
  const position: Drive.Vec3 = [...state.position]
  hud().setParkedCar({ nodeId: node.id, position, yaw: state.yaw, groundY: position[1] })
  unwatch()
  // Walking and driving may swap through a frame without either.
  const ended = () => !drivers && !useViewer.getState().walkthroughMode && releaseDrivenCar()
  unwatch = useViewer.subscribe((viewer) => void (viewer.walkthroughMode || setTimeout(ended, 250)))
}

/**
 * Counts the mounted sessions. One that ends without parking sends the car home, a tick later: an
 * effect that is only run again (StrictMode, a new engine) has the next session mounted by then.
 */
export function holdDriver() {
  drivers++
  return (parked: boolean) => {
    drivers--
    if (!parked) setTimeout(() => drivers || releaseDrivenCar())
  }
}
