import { structureChangeBatch } from '../commands/structure/shared'
import {
  type SpatialGridManager,
  supportIndexOf,
  withSpatialGrid,
} from '../hooks/spatial-grid/spatial-grid-manager'
import { resolveLevelId } from '../lib/node-ancestry'
import { structureLevelsForChange } from '../lib/space-detection'
import { applyStructureReconciliation } from '../lib/structure-commit'
import type { SceneNodes } from '../lib/structure-kernel'
import { changedNodeKeys, onlyChildListChanged } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId } from '../schema'
import { hasNativeTrait, isNativeSlab, isNativeStair } from '../schema/element-base-kinds'
import { pauseSceneHistory, resumeSceneHistory } from '../store/history-control'
import { withoutLivePreviews } from '../store/live-previews'
import type { SceneStore } from '../store/use-scene'
import { planOwnedFloorOpenings } from './owned-floor-openings'
import { reconcileOwnedFloorOpeningChanges } from './reconcile-owned-floor-openings'
import { roofElevationsAfter } from './roof/roof-elevation-rule'
import { changedStairOpeningOwners } from './stair/stair-opening-sync'
import { syncStairRises } from './stair/stair-rise-query'

/** Kinds whose change re-sizes a straight stair's flights or re-cuts its floor openings. */
export function isStairOpeningInput(node: AnyNode | undefined): boolean {
  return (
    node?.type === 'building' ||
    node?.type === 'ceiling' ||
    node?.type === 'level' ||
    isNativeSlab(node) ||
    (node && 'ownerId' in node && 'source' in node && node.source === 'stair') ||
    isNativeStair(node) ||
    node?.type === 'stair-segment'
  )
}

/** Kinds whose change re-cuts an elevator's (only its own) floor openings. */
export function isElevatorOpeningInput(node: AnyNode | undefined): boolean {
  return (
    node?.type === 'building' ||
    node?.type === 'ceiling' ||
    node?.type === 'elevator' ||
    node?.type === 'level' ||
    isNativeSlab(node)
  )
}

/** Whether any node of an input kind differs between two versions of a scene. */
export function changedInputs(
  before: SceneNodes,
  after: SceneNodes,
  isInput: (node: AnyNode | undefined) => boolean,
  options: { ignoreChildLists?: boolean; changedIds?: Iterable<string> } = {},
): boolean {
  if (before === after) return false
  const differs = (previous: AnyNode | undefined, next: AnyNode | undefined) =>
    previous !== next &&
    (isInput(previous) || isInput(next)) &&
    !(
      options.ignoreChildLists &&
      !hasNativeTrait(next, 'assembly') &&
      onlyChildListChanged(previous, next)
    )
  for (const id of options.changedIds ?? changedNodeKeys(before, after)) {
    if (differs(before[id], after[id])) return true
  }
  return false
}

/** Run the same owner-scoped cut plans in a store and in a detached writer.
 * Flight height changes must be visible before the stair cut is planned. */
export function reconcileCirculationOpenings(
  stairsFrom: SceneNodes,
  elevatorsFrom: SceneNodes,
  nodes: () => SceneNodes,
  view: () => SceneNodes,
  applyRises: (updates: ReturnType<typeof syncStairRises>) => void,
  applyOpenings: (changes: ReturnType<typeof planOwnedFloorOpenings>) => void,
): { stairsFrom: SceneNodes; elevatorsFrom: SceneNodes } {
  const settled = { ignoreChildLists: true }
  if (changedInputs(stairsFrom, nodes(), isStairOpeningInput, settled)) {
    const rises = syncStairRises(view() as Record<string, AnyNode>)
    if (rises.length) applyRises(rises)
    const owners = changedStairOpeningOwners(
      stairsFrom as Record<string, AnyNode>,
      nodes() as Record<string, AnyNode>,
    )
    applyOpenings(
      planOwnedFloorOpenings(view() as Record<string, AnyNode>, {
        source: 'stair',
        ownerIds: owners,
        previous: stairsFrom as Record<string, AnyNode>,
      }),
    )
    stairsFrom = nodes()
  }
  if (changedInputs(elevatorsFrom, nodes(), isElevatorOpeningInput, settled)) {
    applyOpenings(
      planOwnedFloorOpenings(view() as Record<string, AnyNode>, {
        source: 'elevator',
        previous: elevatorsFrom as Record<string, AnyNode>,
      }),
    )
    elevatorsFrom = nodes()
  }
  return { stairsFrom, elevatorsFrom }
}

export type DocumentReconcileOptions = {
  /**
   * The view the passes read a version of the nodes through: a detached scene's tracked view, so
   * their reads are recorded. Applied to every version a pass compares, so identity holds between.
   */
  read?: (nodes: SceneNodes) => SceneNodes
  /** Re-derive every level's structure, not only the levels whose structure changed since `before`. */
  allLevels?: boolean
  /** The support index the passes query; by default one built from the store's own nodes. */
  grid?: () => SpatialGridManager
}

/**
 * Every derived write the document owes after an edit, in one synchronous pass, so a patch taken
 * afterwards is complete and applying it to the editor leaves its systems nothing to write:
 *
 * - room structure (zones, auto ceilings, floor plates) for the levels whose structure changed,
 *   as space detection derives it for a batch;
 * - stair rises and the floor openings stairs and elevators own, as the opening systems do;
 * - the elevation of wall-supported roofs, and of a roof kept over the storey it covers when its
 *   level moves, as the edit rule does (`roofElevationRule`): a stair's opening here can move one.
 *
 * The opening systems still run in the editor (on a microtask, for edits made by hand); they plan
 * with the same functions, so after this pass they find nothing to do. Writes are
 * history-paused: they join the triggering edit's undo step. Support queries read an index built
 * from the store's nodes, never the editor's previews.
 */
export function reconcileDocument(
  store: SceneStore,
  before: SceneNodes,
  options: DocumentReconcileOptions = {},
): void {
  store.document.flushRelations()
  const read = options.read ?? ((nodes: SceneNodes) => nodes)
  const nodes = () => store.getState().nodes as SceneNodes
  const view = () => read(nodes())
  const grid = options.grid ?? (() => supportIndexOf(store, resolveLevelId))
  // The kernel and opening planners read the store's nodes through `read`; their writes go to it.
  const readingStore = {
    getState: () => ({ ...store.getState(), nodes: view() as Record<AnyNodeId, AnyNode> }),
  }
  const write = (apply: () => void) => {
    pauseSceneHistory(store)
    try {
      store.document.settling(apply)
    } finally {
      resumeSceneHistory(store)
    }
  }
  const applyOpenings = (changes: ReturnType<typeof planOwnedFloorOpenings>) => {
    if (!changes.length) return
    const previous = nodes()
    write(() => {
      store.getState().applyNodeChanges(structureChangeBatch(changes))
      reconcileOwnedFloorOpeningChanges(readingStore, read(previous), changes)
    })
  }

  withoutLivePreviews(() =>
    withSpatialGrid(grid, () => {
      const levelIds = options.allLevels ? undefined : structureLevelsForChange(before, nodes())
      if (!levelIds || levelIds.length)
        write(() =>
          applyStructureReconciliation(readingStore, {
            levelIds,
            previousNodes: options.allLevels ? undefined : read(before),
          }),
        )

      // A parent's child list is bookkeeping: what was added or removed is an input of its own.
      let stairsFrom = before
      let elevatorsFrom = before
      let roofsFrom = before
      // Each pass can feed another (a stair's openings change slabs, slabs carry roofs); a pass runs
      // again only on a change to its own inputs, so this settles in a few rounds.
      for (let round = 0; round < 8; round++) {
        const start = nodes()
        const inputs = reconcileCirculationOpenings(
          stairsFrom,
          elevatorsFrom,
          nodes,
          view,
          (rises) => write(() => store.getState().updateNodes(rises)),
          applyOpenings,
        )
        stairsFrom = inputs.stairsFrom
        elevatorsFrom = inputs.elevatorsFrom
        const roofs = roofElevationsAfter(
          roofsFrom,
          nodes(),
          changedNodeKeys(roofsFrom, nodes()),
          view(),
        )
        if (roofs.length) write(() => store.getState().updateNodes(roofs))
        roofsFrom = nodes()
        if (nodes() === start) break
      }
    }),
  )
}
