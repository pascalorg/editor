import * as THREE from 'three'
import type { StoreyPlan } from './storey-plan-frame'

/** Per-frame share of the storey visits once nothing but the eye moves. */
const VISIT_SLICE_MS = 0.2
/** Storeys visited however slow they are: the pass always advances. */
const MIN_LEVELS_PER_SLICE = 2

export type VisitedLevel = {
  levelId: string
  proxyRoot: THREE.Object3D
  /** The view it was last measured from. */
  view: number
  tier?: number
  /** Its last visit hid details against the view frustum, so a turn alone brings them back. */
  hidesDetails: boolean
}

const position = new THREE.Vector3()

/**
 * Visit the storeys measured from an older view. Nearest first, but a pass is finished before the
 * next one starts, or a steady walk would never reach the far ones. A storey the eye entered or
 * left is never kept waiting, nor one whose details a turn can reveal. Furniture hidden by distance
 * has metres of hysteresis and waits for its turn. Returns whether every storey is current.
 */
export function visitDueLevels<T extends VisitedLevel>(
  { levels, view, queue }: { levels: ReadonlyMap<string, T>; view: number; queue: string[] },
  eye: THREE.Vector3,
  tiers: StoreyPlan | undefined,
  sliced: boolean,
  visit: (entry: T) => void,
): boolean {
  if (!sliced) {
    queue.length = 0
    for (const entry of levels.values()) visit(entry)
    return true
  }
  const deadline = performance.now() + VISIT_SLICE_MS
  for (const entry of levels.values())
    if (entry.view < 0 || entry.tier !== tiers?.get(entry.levelId) || entry.hidesDetails)
      visit(entry)
  if (!queue.length) {
    const distance = ({ proxyRoot }: T) =>
      position.setFromMatrixPosition(proxyRoot.matrixWorld).distanceToSquared(eye)
    queue.push(
      ...[...levels.values()]
        .filter((entry) => entry.view !== view)
        .map((entry) => ({ id: entry.levelId, distance: distance(entry) }))
        .sort((a, b) => a.distance - b.distance)
        .map(({ id }) => id),
    )
  }
  let visited = 0
  while (queue.length && (visited < MIN_LEVELS_PER_SLICE || performance.now() < deadline)) {
    const entry = levels.get(queue.shift()!)
    if (!entry || entry.view === view) continue
    visit(entry)
    visited++
  }
  if (queue.length) return false
  for (const entry of levels.values()) if (entry.view !== view) return false
  return true
}
