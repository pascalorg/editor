import {
  type AnyNodeId,
  type ElevatorDoorSide,
  type ElevatorInteractiveState,
  type ElevatorLevelEntry,
  type ElevatorNode,
  getElevatorCabCenterZ,
  getElevatorCabDepth,
  getElevatorCabWidth,
  getElevatorDoorLeafSides,
  getElevatorDoorLeafWidth,
  getElevatorShaftDepth,
  getElevatorShaftWallThickness,
  getElevatorShaftWidth,
  getResolvedElevatorDoorStyle,
  openElevatorDoor,
  requestElevatorLevel,
  resolveElevatorLevels,
  type useScene,
} from '@pascal-app/core'
import { BoxGeometry, Mesh, MeshBasicMaterial, type Vector3 } from 'three'
import { computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh'
import type { WalkthroughElevatorPickerState } from '../../../store/use-first-person-hud'
import { walkColliderRaycast } from './collision-index'
import { CAB_FLOOR } from './elevator-transit'

type Nodes = ReturnType<typeof useScene.getState>['nodes']
type Runtime = ElevatorInteractiveState

/** From here on nothing of the doors is in the way of who walks through. */
export const CAB_DOORS_CLEAR = 0.72
/** Metres around the doorway in which the doors wait for a walker. */
const DOORWAY = 1.6
/** How far off E calls a cab (`DOOR_INTERACTION_DISTANCE` in the controller). */
const CALL_REACH = 2.5
/** Cabs called by a walker who has neither stepped in nor walked off since. */
const called = new Set<AnyNodeId>()
/** The eye passes the cab's front edge by this much before the walker counts as inside. */
const ABOARD = 0.12
const EYE = 1.65
/** Seconds a called cab may still be travelling when nobody is in it. */
const LONGEST_WAIT = 1.5

const atCabHeight = (node: ElevatorNode, runtime: Runtime, eye: Vector3) =>
  eye.y >= runtime.carY + 0.35 && eye.y <= runtime.carY + Math.max(node.cabHeight, 1.4) + 0.7

/** `eye` is in the elevator's own frame, here and below. */
export function isInsideElevatorCab(node: ElevatorNode, runtime: Runtime, eye: Vector3) {
  return (
    Math.abs(eye.x) <= getElevatorCabWidth(node) / 2 - ABOARD &&
    Math.abs(eye.z - getElevatorCabCenterZ(node)) <= getElevatorCabDepth(node) / 2 - ABOARD &&
    atCabHeight(node, runtime, eye)
  )
}

/** The stop whose floor the walker is on, or nearest to. */
export function stopAtEye(entries: readonly ElevatorLevelEntry[], eye: Vector3) {
  let nearest: ElevatorLevelEntry | undefined
  for (const entry of entries)
    if (!nearest || Math.abs(eye.y - EYE - entry.baseY) < Math.abs(eye.y - EYE - nearest.baseY))
      nearest = entry
  return nearest
}

/** The eye of somebody who has just stepped out on the floor at `baseY`. */
export const landingEye = (node: ElevatorNode, baseY: number, into: Vector3) =>
  into.set(
    0,
    baseY + EYE,
    -(getElevatorShaftDepth(node) / 2 + Math.max(getElevatorShaftWallThickness(node), 0.13) + 0.95),
  )

/**
 * How far ahead the doorway of the walker's own floor is, along `gaze`, a unit vector. The leaves do
 * not answer for it: a crosshair in the middle passes between them.
 */
export function doorwayAhead(
  node: ElevatorNode,
  entries: readonly ElevatorLevelEntry[],
  eye: Vector3,
  gaze: Vector3,
): number | null {
  const stop = stopAtEye(entries, eye)
  const distance = (-getElevatorShaftDepth(node) / 2 - eye.z) / gaze.z
  if (!stop || !(distance > 0) || gaze.z <= 0) return null
  const height = eye.y + gaze.y * distance - stop.baseY
  return Math.abs(eye.x + gaze.x * distance) <= node.doorWidth / 2 &&
    height >= 0 &&
    height <= node.doorHeight
    ? distance
    : null
}

/** What E does for somebody on a landing. Nothing while the cab is on its way, or stands open. */
export function landingAction(
  node: ElevatorNode,
  entries: readonly ElevatorLevelEntry[],
  runtime: Runtime | undefined,
  eye: Vector3,
): { action: 'call' | 'open'; levelId: AnyNodeId } | null {
  const stop = stopAtEye(entries, eye)
  // The doors are on the shaft's front, and only there.
  if (!stop || node.disabledLevelIds.includes(stop.id) || eye.z > -getElevatorShaftDepth(node) / 2)
    return null
  const levelId = stop.id as AnyNodeId
  if (!runtime) return { action: 'call', levelId }
  if (runtime.currentLevelId === levelId && runtime.phase !== 'moving') {
    if (runtime.phase === 'open' || runtime.phase === 'opening') return null
    return runtime.phase === 'idle' && runtime.queue.length ? null : { action: 'open', levelId }
  }
  return runtime.targetLevelId === levelId || runtime.queue.includes(levelId)
    ? null
    : { action: 'call', levelId }
}

/** Brings the cab to a landing, or opens the doors when it is there. */
export function callElevator(id: AnyNodeId, levelId: AnyNodeId, runtime: Runtime | undefined) {
  called.add(id)
  if (runtime?.currentLevelId === levelId && runtime.phase !== 'moving') openElevatorDoor(id)
  else requestElevatorLevel(id, levelId)
}

/**
 * What a walker near the cab changes about it, once a frame. The doors wait for whoever is in the
 * doorway or the cab, and open again rather than close on them. Whoever called is waited for from where
 * they called, and like anybody else once they have been in; `now` is the runtime's clock in ms.
 */
export function attendWalker(
  node: ElevatorNode,
  entries: readonly ElevatorLevelEntry[],
  runtime: Runtime,
  eye: Vector3,
  now: number,
): Partial<Runtime> | null {
  // What is left of a ride that ended early clears with the doors.
  const frost = Math.min(runtime.transitPrivacy ?? 0, 1 - runtime.doorOpen)
  const clearing = frost === (runtime.transitPrivacy ?? 0) ? null : { transitPrivacy: frost }
  if (runtime.phase === 'moving') {
    const target = entries.find((entry) => entry.id === runtime.targetLevelId)
    if (!target || target !== stopAtEye(entries, eye) || isInsideElevatorCab(node, runtime, eye))
      return clearing
    // Nobody rides an empty cab: it need not cross a whole tower while somebody waits for it.
    const reach = Math.max(node.speed, 0.1) * LONGEST_WAIT
    const left = target.baseY - runtime.carY
    return Math.abs(left) > reach
      ? { ...clearing, carY: target.baseY - Math.sign(left) * reach }
      : clearing
  }
  const aboard = isInsideElevatorCab(node, runtime, eye)
  // E is measured to where the crosshair meets the doorway, which may be its edge.
  const reach = called.has(node.id) ? CALL_REACH + node.doorWidth / 2 : DOORWAY
  const sameFloor = atCabHeight(node, runtime, eye)
  const near =
    aboard || (sameFloor && Math.hypot(eye.x, eye.z + getElevatorShaftDepth(node) / 2) <= reach)
  // A cab still open on another floor is on its way, not left behind.
  if (aboard || (runtime.phase === 'open' && sameFloor && !near)) called.delete(node.id)
  const waited = !node.disabledLevelIds.includes(runtime.currentLevelId ?? '') && near
  if (runtime.phase === 'open') {
    if (waited)
      return runtime.phaseStartedAt === null ? clearing : { ...clearing, phaseStartedAt: null }
    return runtime.phaseStartedAt === null ? { ...clearing, phaseStartedAt: now } : clearing
  }
  // Nobody is shut in, either.
  if (waited && (runtime.phase === 'closing' || (aboard && runtime.phase === 'idle')))
    return { ...clearing, phase: 'opening', phaseStartedAt: null, targetLevelId: null, queue: [] }
  return clearing
}

/** The menu of floors, as the cab at `runtime` offers it. */
export function elevatorFloors(
  node: ElevatorNode,
  nodes: Nodes,
  runtime: Runtime | undefined,
): WalkthroughElevatorPickerState {
  const { entries, defaultEntry } = resolveElevatorLevels(node, nodes)
  const currentLevelId = (runtime?.currentLevelId ?? defaultEntry?.id ?? null) as AnyNodeId | null
  return {
    elevatorId: node.id,
    elevatorName: node.name || 'Elevator',
    currentLevelId,
    floors: entries.map((entry) => ({
      ...entry,
      name: nodes[entry.id]?.name || entry.label,
      isCurrent: entry.id === currentLevelId,
      disabled: node.disabledLevelIds.includes(entry.id),
      serviceOnly: node.serviceOnlyLevelIds.includes(entry.id),
    })),
  }
}

const HORIZONTAL_PADDING = 0.14
const DOOR_DEPTH = 0.12
/** A floor's cutout reaches this far past the shaft's walls; the sill lies on its edge. */
const [CUTOUT, SILL_LAP] = [0.08, 0.12]
const elevatorColliderMaterial = new MeshBasicMaterial({ visible: false })

type ElevatorColliderKind =
  | 'cab-back'
  | 'cab-ceiling'
  | 'cab-door-left'
  | 'cab-door-right'
  | 'cab-door-gate'
  | 'cab-floor'
  | 'cab-left'
  | 'cab-right'
  | 'landing-door-gate'
  | 'landing-door-left'
  | 'landing-door-right'
  | 'landing-sill'
  | 'shaft-back'
  | 'shaft-front-header'
  | 'shaft-front-left'
  | 'shaft-front-right'
  | 'shaft-left'
  | 'shaft-right'
  | 'shaft-top'

type ElevatorColliderUserData = {
  doorWidth?: number
  dynamic?: boolean
  elevatorId: AnyNodeId
  kind: ElevatorColliderKind
  levelId?: AnyNodeId
  localPosition: [number, number, number]
  side?: ElevatorDoorSide
}

export type ElevatorColliderMesh = Mesh & {
  userData: Mesh['userData'] & ElevatorColliderUserData
}

function isDynamicElevatorCollider(kind: ElevatorColliderKind) {
  return kind.startsWith('cab-') || kind.startsWith('landing-door')
}

function createElevatorColliderMesh(
  elevatorId: AnyNodeId,
  kind: ElevatorColliderKind,
  size: [number, number, number],
  localPosition: [number, number, number],
  userData: Partial<ElevatorColliderUserData> = {},
) {
  const geometry = new BoxGeometry(size[0], size[1], size[2])

  const bvhGeometry = geometry as typeof geometry & {
    computeBoundsTree?: typeof computeBoundsTree
    disposeBoundsTree?: typeof disposeBoundsTree
  }
  ;(bvhGeometry as any).computeBoundsTree = computeBoundsTree
  ;(bvhGeometry as any).disposeBoundsTree = disposeBoundsTree
  bvhGeometry.computeBoundsTree?.({
    targetLeafSize: 12,
    strategy: 0,
  } as never)
  bvhGeometry.computeBoundingBox()

  const mesh = new Mesh(bvhGeometry, elevatorColliderMaterial) as unknown as ElevatorColliderMesh
  mesh.raycast = walkColliderRaycast
  mesh.matrixAutoUpdate = false
  mesh.visible = true
  mesh.userData = {
    ...userData,
    dynamic: isDynamicElevatorCollider(kind),
    elevatorId,
    excludeCollisionCheck: false,
    excludeFloatHit: false,
    friction: 0.8,
    kind,
    localPosition,
    restitution: 0.03,
    type: 'ELEVATOR_COLLIDER',
  }
  return mesh
}

function resolveElevatorColliderLayout(node: ElevatorNode, nodes: Nodes) {
  const { entries, shaftBaseY, shaftTopY, totalHeight } = resolveElevatorLevels(node, nodes)
  const cabWidth = getElevatorCabWidth(node)
  const cabDepth = getElevatorCabDepth(node)
  const shaftWidth = getElevatorShaftWidth(node, cabWidth)
  const shaftDepth = getElevatorShaftDepth(node, cabDepth)
  const cabHeight = Math.max(node.cabHeight, 1.4)
  const doorWidth = Math.min(Math.max(node.doorWidth, 0.45), cabWidth - 0.18, shaftWidth - 0.18)
  const doorHeight = Math.min(Math.max(node.doorHeight, 1.2), cabHeight - 0.1)
  const doorStyle = getResolvedElevatorDoorStyle(node.doorStyle)
  const shaftHeight = Math.max(totalHeight, cabHeight + 0.3)
  const wallThickness = getElevatorShaftWallThickness(node)
  return {
    entries,
    shaftBaseY,
    shaftTopY,
    totalHeight,
    cabWidth,
    cabDepth,
    shaftWidth,
    shaftDepth,
    cabHeight,
    doorWidth,
    doorHeight,
    doorStyle,
    shaftHeight,
    wallThickness,
  }
}

export function getElevatorColliderSignature(node: ElevatorNode, nodes: Nodes): string {
  const layout = resolveElevatorColliderLayout(node, nodes)
  return JSON.stringify([
    layout.cabWidth,
    layout.cabDepth,
    layout.shaftWidth,
    layout.shaftDepth,
    layout.cabHeight,
    layout.doorWidth,
    layout.doorHeight,
    layout.doorStyle,
    layout.wallThickness,
    layout.shaftBaseY,
    layout.shaftTopY,
    layout.totalHeight,
    layout.entries.map((entry) => [entry.id, entry.baseY]),
  ])
}

export function buildElevatorColliderMeshesForNode(
  typedElevatorId: AnyNodeId,
  node: ElevatorNode,
  nodes: Nodes,
): ElevatorColliderMesh[] {
  const meshes: ElevatorColliderMesh[] = []
  const {
    entries,
    shaftBaseY,
    shaftTopY,
    cabWidth,
    cabDepth,
    shaftWidth,
    shaftDepth,
    cabHeight,
    doorWidth,
    doorHeight,
    doorStyle,
    shaftHeight,
    wallThickness,
  } = resolveElevatorColliderLayout(node, nodes)
  const cabFloorWidth = Math.max(cabWidth - HORIZONTAL_PADDING * 2, 0.48)
  const cabFloorDepth = Math.max(cabDepth - HORIZONTAL_PADDING * 2, 0.48)
  const frontWallZ = -shaftDepth / 2 - wallThickness / 2
  const frontZ = frontWallZ - wallThickness / 2 - 0.018
  const cabCenterZ = -shaftDepth / 2 + cabDepth / 2
  const leafWidth = getElevatorDoorLeafWidth(doorWidth, doorStyle)
  const doorLeafSides = getElevatorDoorLeafSides(doorStyle)
  const resolvedShaftTopY = Math.max(shaftTopY, shaftBaseY + shaftHeight)

  meshes.push(
    createElevatorColliderMesh(
      typedElevatorId,
      'shaft-back',
      [shaftWidth + wallThickness * 2, shaftHeight, wallThickness],
      [0, shaftBaseY + shaftHeight / 2, shaftDepth / 2 + wallThickness / 2],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'shaft-left',
      [wallThickness, shaftHeight, shaftDepth + wallThickness * 2],
      [-shaftWidth / 2 - wallThickness / 2, shaftBaseY + shaftHeight / 2, 0],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'shaft-right',
      [wallThickness, shaftHeight, shaftDepth + wallThickness * 2],
      [shaftWidth / 2 + wallThickness / 2, shaftBaseY + shaftHeight / 2, 0],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'shaft-top',
      [shaftWidth + wallThickness * 2, wallThickness, shaftDepth + wallThickness * 2],
      [0, shaftBaseY + shaftHeight - wallThickness / 2, 0],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'cab-floor',
      [cabFloorWidth, CAB_FLOOR, cabFloorDepth],
      [0, CAB_FLOOR / 2, cabCenterZ],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'cab-ceiling',
      [cabWidth, wallThickness, cabDepth],
      [0, cabHeight - wallThickness / 2, cabCenterZ],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'cab-back',
      [cabWidth, cabHeight, wallThickness],
      [0, cabHeight / 2, cabCenterZ + cabDepth / 2 - wallThickness / 2],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'cab-left',
      [wallThickness, cabHeight, cabDepth],
      [-cabWidth / 2 + wallThickness / 2, cabHeight / 2, cabCenterZ],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'cab-right',
      [wallThickness, cabHeight, cabDepth],
      [cabWidth / 2 - wallThickness / 2, cabHeight / 2, cabCenterZ],
    ),
    createElevatorColliderMesh(
      typedElevatorId,
      'cab-door-gate',
      [doorWidth, doorHeight, DOOR_DEPTH],
      [0, doorHeight / 2, frontZ],
      { doorWidth },
    ),
    ...doorLeafSides.map((side) =>
      createElevatorColliderMesh(
        typedElevatorId,
        side === 'left' ? 'cab-door-left' : 'cab-door-right',
        [leafWidth, doorHeight, DOOR_DEPTH],
        [0, doorHeight / 2, frontZ],
        { doorWidth, side },
      ),
    ),
  )

  const entrySpans = entries.map((entry, index) => {
    const nextEntry = entries[index + 1]
    return {
      entry,
      levelTopY: Math.max(nextEntry?.baseY ?? resolvedShaftTopY, entry.baseY + doorHeight + 0.24),
    }
  })

  // The cab's own floor stops short of the doors, and the building's floor short of the shaft: the
  // sill closes the gap, or whoever stops in the doorway drops down the shaft.
  const sillBack = -shaftDepth / 2 + HORIZONTAL_PADDING + SILL_LAP
  const sillFront = -shaftDepth / 2 - wallThickness - CUTOUT - SILL_LAP

  for (const { entry, levelTopY } of entrySpans) {
    const wallDepth = wallThickness
    const levelHeight = Math.max(levelTopY - entry.baseY, doorHeight + 0.24)
    const jambWidth = Math.max((shaftWidth - doorWidth) / 2, 0.08)
    const jambCenterOffset = doorWidth / 2 + jambWidth / 2
    const headerHeight = Math.max(levelHeight - doorHeight, 0.14)

    meshes.push(
      createElevatorColliderMesh(
        typedElevatorId,
        'shaft-front-left',
        [jambWidth, levelHeight, wallDepth],
        [-jambCenterOffset, entry.baseY + levelHeight / 2, frontWallZ],
      ),
      createElevatorColliderMesh(
        typedElevatorId,
        'shaft-front-right',
        [jambWidth, levelHeight, wallDepth],
        [jambCenterOffset, entry.baseY + levelHeight / 2, frontWallZ],
      ),
      createElevatorColliderMesh(
        typedElevatorId,
        'shaft-front-header',
        [shaftWidth, headerHeight, wallDepth],
        [0, entry.baseY + doorHeight + headerHeight / 2, frontWallZ],
      ),
      createElevatorColliderMesh(
        typedElevatorId,
        'landing-sill',
        [shaftWidth, CAB_FLOOR, sillBack - sillFront],
        [0, entry.baseY + CAB_FLOOR / 2, (sillBack + sillFront) / 2],
      ),
      createElevatorColliderMesh(
        typedElevatorId,
        'landing-door-gate',
        [doorWidth, doorHeight, DOOR_DEPTH],
        [0, entry.baseY + doorHeight / 2, frontZ - 0.02],
        { doorWidth, levelId: entry.id },
      ),
      ...doorLeafSides.map((side) =>
        createElevatorColliderMesh(
          typedElevatorId,
          side === 'left' ? 'landing-door-left' : 'landing-door-right',
          [leafWidth, doorHeight, DOOR_DEPTH],
          [0, entry.baseY + doorHeight / 2, frontZ - 0.02],
          { doorWidth, levelId: entry.id, side },
        ),
      ),
    )
  }

  return meshes
}
