import type { Object3D } from 'three'
import { managedLinkedProxyVersions } from '../systems/level/linked-proxy-versions'
import { SCENE_LAYER } from './layers'

const SHADOW_BIT = 2
const COLOR_MASK_BIT = 1 << SCENE_LAYER

export type FastLinkedGate = (visible: boolean) => void

export type FastMemoLike<Row = unknown> = {
  object: Object3D
  staticStamp: number
  idleStart: number
  idleEnd: number
  gateStart: number
  gateEnd: number
  holds: number
  colorAside?: boolean
  managedProxyVersion?: number
  row?: Row
}

export type FastWalkLike<Memo extends FastMemoLike = FastMemoLike> = {
  stamp: number
  revision: number
  framesSinceFull: number
  skipIdle: boolean
  checkLayout: boolean
  shadowPending: boolean
  shadowCheckPending?: boolean
  rendering: boolean
  staticIdle: Memo[]
  staticGateOwners: Object3D[]
  shadowIdle: Object3D[]
  colorIdle: Object3D[]
  activeGates: Set<FastLinkedGate>
  sweep?: { linkedGates?: WeakMap<Object3D, FastLinkedGate> }
}

/**
 * Returns `true` when `object` is a viewer-managed linked-level proxy whose folded
 * children should be skipped via {@link canSkipSubtreeScan} rather than merged into
 * an ancestor's flat `staticNodes` scan.
 */
export function isFoldBoundary(object: Object3D): boolean {
  return managedLinkedProxyVersions.has(object)
}

/**
 * Checks whether a viewer-managed proxy subtree can safely skip its flat child scan on this frame.
 */
export function canSkipSubtreeScan<Row>(
  object: Object3D,
  memo: FastMemoLike<Row>,
  walk: FastWalkLike<FastMemoLike<Row>>,
  rowMatches: (row: Row) => boolean,
): boolean {
  if (
    walk.checkLayout ||
    walk.shadowPending ||
    walk.shadowCheckPending ||
    (walk.framesSinceFull & 31) === 0 ||
    memo.staticStamp !== walk.stamp ||
    !memo.row
  ) {
    return false
  }
  const managedVer = managedLinkedProxyVersions.get(object)
  if (managedVer === undefined || managedVer !== memo.managedProxyVersion) return false
  if (!rowMatches(memo.row)) return false
  if (object.matrixWorldNeedsUpdate) object.matrixWorldNeedsUpdate = false
  return true
}

/** Re-emits idle branches and dynamic linked caster gates from a skipped folded boundary. */
export function emitSkippedStaticRanges(
  memo: Pick<FastMemoLike, 'idleStart' | 'idleEnd' | 'gateStart' | 'gateEnd'>,
  walk: FastWalkLike,
): void {
  for (let i = memo.idleStart; i < memo.idleEnd; i++) {
    const idle = walk.staticIdle[i]!
    if (!(idle.holds & SHADOW_BIT)) walk.shadowIdle.push(idle.object)
    if (idle.colorAside) walk.colorIdle.push(idle.object)
  }
  const gates = walk.sweep?.linkedGates
  if (gates) {
    for (let i = memo.gateStart; i < memo.gateEnd; i++) {
      const gate = gates.get(walk.staticGateOwners[i]!)
      if (gate) walk.activeGates.add(gate)
    }
  }
}

/**
 * Runs an offscreen/probe render against synchronized world transforms (`matrixWorldAutoUpdate = false`)
 * while temporarily hiding purely off-scene idle leaves.
 */
export function runWithFrozenSceneMatrices<T>(
  scene: Object3D,
  walk: Pick<FastWalkLike, 'stamp' | 'rendering' | 'revision' | 'colorIdle'> | undefined,
  currentLayoutRevision: number,
  getMemo: (obj: Object3D) => Pick<FastMemoLike, 'holds'> | undefined,
  syncWorldMatrices: (() => void) | undefined,
  fn: () => T,
): T {
  if (walk?.rendering) return fn()

  const useWalk = Boolean(
    walk && walk.stamp !== 0 && walk.revision === currentLayoutRevision && syncWorldMatrices,
  )
  if (useWalk) syncWorldMatrices!()
  else scene.updateMatrixWorld()

  const auto = scene.matrixWorldAutoUpdate
  scene.matrixWorldAutoUpdate = false
  const hidden: Object3D[] = []
  if (useWalk && walk) {
    for (const obj of walk.colorIdle) {
      if (!obj.visible) continue
      const m = getMemo(obj)
      if (m && m.holds === 0 && (obj.layers.mask & COLOR_MASK_BIT) === 0) {
        obj.visible = false
        hidden.push(obj)
      }
    }
  }
  try {
    return fn()
  } finally {
    scene.matrixWorldAutoUpdate = auto
    for (let i = 0; i < hidden.length; i++) {
      hidden[i]!.visible = true
    }
  }
}
