import {
  type AnyNode,
  type AnyNodeId,
  type DocumentCommit,
  onSceneDirty,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { Object3D } from 'three'
import { afterNextViewerFrame } from '../../../lib/frame-demand'
import { isLiveFrameHeld } from '../../../lib/live-frame-hold'
import { isOpening, openingIds } from '../../../lib/opening-nodes'

// A commit precedes the registry update. Even a synchronous replacement can
// have zero queued builds before its first render. Wait through that frame.
export function watchColliderEdits(
  pending: (existing: ReadonlySet<AnyNodeId>) => number,
  rebuild: () => void,
  exit: () => void,
  edit?: (commit: DocumentCommit) => void,
) {
  let cancel: (() => void) | undefined
  let closed = false
  // The walk may have started with dirty marks that no builder consumes.
  // Only exempt those original marks. A new mark, changed node, changed
  // host or epoch replacement must wait again. Compiler queues always count.
  const existing = new Set(useScene.getState().dirtyNodes)
  const unwatch = onSceneDirty((id) => existing.delete(id))
  const stop = useScene.document.subscribe((commit) => {
    edit?.(commit)
    const { base, revision, changedIds, patch } = commit
    if (base.epoch !== revision.epoch) existing.clear()
    for (const { parentId } of patch.orderChanges ?? []) {
      if (parentId) existing.delete(parentId)
    }
    for (const id of changedIds) {
      if (!existing.size) break
      existing.delete(id)
      const parent = useScene.document.get(id)?.parentId
      if (parent) existing.delete(parent as AnyNodeId)
    }
    cancel?.()
    let settled = false
    let blocked = 0
    let last = performance.now()
    function afterFrame() {
      // A frame callback can already be in the flush list when undo arrives.
      if (closed || useScene.document.revision() !== revision) return
      const held = isLiveFrameHeld()
      const ready = !held && pending(existing) === 0
      // An unresolved build must neither freeze the controls forever nor let
      // the walker through a placeholder. Leave the walk with the edit intact.
      const now = performance.now()
      if (held || ready) blocked = 0
      else {
        // Do not count time spent in a background tab.
        blocked += Math.min(100, now - last)
        if (blocked > 12_000) {
          exit()
          return
        }
      }
      last = now
      if (ready && settled) {
        cancel = undefined
        rebuild()
        return
      }
      settled = ready
      cancel = afterNextViewerFrame(afterFrame, 'walk-collision')
    }
    cancel = afterNextViewerFrame(afterFrame, 'walk-collision')
  })
  return () => {
    closed = true
    stop()
    unwatch()
    cancel?.()
  }
}

type Nodes = ReturnType<typeof useScene.getState>['nodes']

const POSE_FIELDS = new Set(['swingAngle', 'operationState'])

function onlyPosed(before: AnyNode, after: AnyNode): boolean {
  if (!isOpening(before) || !isOpening(after)) return false
  const [a, b] = [before, after] as unknown as Record<string, unknown>[]
  for (const field of new Set([...Object.keys(a!), ...Object.keys(b!)]))
    if (a![field] !== b![field] && !POSE_FIELDS.has(field)) return false
  return true
}

/**
 * Whether an edit asks for the house to be read again. One of a door or a window does too, since it
 * is a hole in its wall, unless it only opens or closes it.
 */
function editsHouse(before: Nodes, after: Nodes): boolean {
  for (const id in after) {
    const [a, b] = [before[id as AnyNodeId], after[id as AnyNodeId]]
    if (a !== b && (!a || !b || !onlyPosed(a, b))) return true
  }
  for (const id in before) if (!after[id as AnyNodeId]) return true
  return false
}

function mountedOpenings(nodes: Nodes): Map<string, Object3D> {
  const mounted = new Map<string, Object3D>()
  for (const id of openingIds) {
    const [node, object] = [nodes[id as AnyNodeId], sceneRegistry.nodes.get(id)]
    if (node && object && isOpening(node)) mounted.set(id, object)
  }
  return mounted
}

/** What a scene has changed for a walk since the last look at it. */
export class ColliderEdits {
  private openings: Map<string, Object3D>
  private revision = sceneRegistry.revision

  constructor(private nodes: Nodes) {
    this.openings = mountedOpenings(nodes)
  }

  lookOpenings(nodes: Nodes): boolean {
    const before = this.nodes
    const edited = nodes !== before
    if (!edited && this.revision === sceneRegistry.revision) return false
    const last = this.openings
    this.nodes = nodes
    this.revision = sceneRegistry.revision
    this.openings = mountedOpenings(nodes)
    if (last.size !== this.openings.size) return true
    for (const [id, object] of this.openings)
      if (last.get(id) !== object || before[id as AnyNodeId] !== nodes[id as AnyNodeId]) return true
    return false
  }

  look(nodes: Nodes): { house: boolean; openings: boolean } {
    const before = this.nodes
    const edited = nodes !== before
    const openings = this.lookOpenings(nodes)
    return { house: edited && editsHouse(before, nodes), openings }
  }
}
