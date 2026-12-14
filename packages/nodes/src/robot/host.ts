import type { RobotNode } from './schema'

/**
 * What a host's own robot surface (a catalog, a list of the robots in the project) shares with
 * the kind: which robot the tool places, how each placed robot's load stands, and whether the
 * host inspects robots itself. Plain module state with subscriptions, no React or three.js.
 */

type Listener = () => void

function createSignal() {
  const listeners = new Set<Listener>()
  return {
    emit: () => {
      for (const listener of listeners) listener()
    },
    subscribe: (listener: Listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

// --- The robot the tool places ---

/**
 * What a catalog entry puts on the node it places. `jointValues` is the pose it stands in (a
 * quadruped's legs folded under it, not straight), and `height` how high its root link is above
 * the floor in that pose, metres: a robot whose root is its trunk is placed that high, so its
 * feet meet the floor.
 */
export type RobotToPlace = Pick<RobotNode, 'embodiment' | 'description'> & {
  height?: number
  jointValues?: RobotNode['jointValues']
  name?: string
}

let toPlace: RobotToPlace | null = null
const toPlaceSignal = createSignal()

/** Choose the robot the placement tool places; null goes back to the default one. */
export function setRobotToPlace(next: RobotToPlace | null): void {
  if (toPlace === next) return
  toPlace = next
  toPlaceSignal.emit()
}

export function robotToPlace(): RobotToPlace | null {
  return toPlace
}

export const subscribeRobotToPlace = toPlaceSignal.subscribe

// --- How each placed robot's load stands ---

/**
 * A placed robot's model: still loading, loaded, or failed with what stopped it. `deadline` is a
 * load that did not end in time, `empty` a description with nothing to draw, `unreadable` one that
 * could not be resolved or read.
 */
export type RobotLoadStatus =
  | { state: 'loading' }
  | { state: 'loaded' }
  | { state: 'failed'; reason: 'deadline' | 'empty' | 'unreadable' }

const LOADING: RobotLoadStatus = { state: 'loading' }
const statuses = new Map<string, RobotLoadStatus>()
const statusSignal = createSignal()

/** Written by the renderer for the robots it draws; cleared when one is taken down. */
export function publishRobotLoadStatus(nodeId: string, status: RobotLoadStatus | null): void {
  const previous = statuses.get(nodeId)
  if (status === null) {
    if (!statuses.delete(nodeId)) return
  } else {
    if (
      previous?.state === status.state &&
      (previous as { reason?: string }).reason === (status as { reason?: string }).reason
    )
      return
    statuses.set(nodeId, status)
  }
  statusSignal.emit()
}

/** A robot nothing draws yet reads as loading. */
export function robotLoadStatus(nodeId: string): RobotLoadStatus {
  return statuses.get(nodeId) ?? LOADING
}

export const subscribeRobotLoadStatus = statusSignal.subscribe

// --- What a robot occupies, when its catalog measured it ---

type Vec3 = [number, number, number]

/** A robot's bounds in its own frame at the pose it stands in, metres. */
export type RobotStatedExtent = { min: Vec3; max: Vec3 }

type RobotExtentLookup = (
  node: Pick<RobotNode, 'embodiment' | 'description'>,
) => RobotStatedExtent | null | undefined

let statedExtent: RobotExtentLookup | null = null

/**
 * A host whose catalog measured its robots says what each occupies; null removes it. Set at boot,
 * before a robot is drawn: the footprint and the plan symbol read it where the description alone
 * cannot tell (a robot of meshes), in place of the fallback box.
 */
export function configureRobotExtents(lookup: RobotExtentLookup | null): void {
  statedExtent = lookup
}

export function robotStatedExtent(
  node: Pick<RobotNode, 'embodiment' | 'description'>,
): RobotStatedExtent | null {
  return statedExtent?.(node) ?? null
}

// --- Who inspects a selected robot ---

let hostInspects = false
const inspectorSignal = createSignal()

/**
 * A host with its own surface for a selected robot (its place, pose and source) says so here, and
 * the kind's inspector stays out of the way.
 */
export function setRobotHostInspector(claimed: boolean): void {
  if (hostInspects === claimed) return
  hostInspects = claimed
  inspectorSignal.emit()
}

export function robotHostInspects(): boolean {
  return hostInspects
}

export const subscribeRobotHostInspector = inspectorSignal.subscribe
