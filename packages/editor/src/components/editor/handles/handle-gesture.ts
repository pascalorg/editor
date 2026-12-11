import {
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  linkPorts,
  nodeRegistry,
  resolveConnectivityUpdates,
  useScene,
  withPortPlacementLinks,
} from '@pascal-app/core'
import { nodePatchesPreview } from '../../../lib/node-patch-preview'
import { type RunningGesture, runGesture } from '../../../lib/run-gesture'
import { clearSurfacePlanSnapFeedback } from '../../../lib/surface-plan-snap'
import usePlacementPreview from '../../../store/use-placement-preview'

export type HandleGestureSession<I> = {
  /** The patch for one input; null keeps the previous preview. */
  move(input: I): Partial<AnyNode> | null
  /** Replaces the plain update of `overrideId` (composite fan-out). */
  commit?: (patch: Partial<AnyNode>) => void
  overrideId: AnyNodeId
  /** Related nodes' previews for the latest input, published beside the node's own. */
  related?: () => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  onCancel?: () => void
}

/**
 * The one handle runner both views drive: previews are transient (rigid
 * patches as transforms, the rest as overrides), release commits once in a
 * single undo step, Escape or a lifecycle cancel restores authored state.
 */
export function runHandleGesture<I>(
  session: HandleGestureSession<I>,
  options: {
    nodeId: AnyNodeId
    onEnd: () => void
    ownsScope?: Parameters<typeof runGesture>[1]['ownsScope']
    stale?: () => boolean
  },
): RunningGesture<I> {
  let lastPatch: Partial<AnyNode> | null = null
  let valid = true
  const initial = useScene.document.get(session.overrideId)
  const connectivity =
    initial && !session.commit && linkPorts(initial)?.length
      ? analyzePortConnectivity(initial, useScene.getState().nodes)
      : null
  let connected: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  return runGesture<I>(
    {
      begin: () => {},
      preview: (input) => {
        const patch = session.move(input)
        if (patch) lastPatch = patch
        const node = useScene.document.get(session.overrideId)
        const reason = node
          ? nodeRegistry
              .get(node.type)
              ?.placement?.validate?.({ ...node, ...lastPatch }, useScene.getState().nodes)
          : null
        valid = !reason
        usePlacementPreview
          .getState()
          .set(valid || !node ? null : ({ ...node, ...lastPatch } as AnyNode))
        usePlacementPreview.getState().setValidity(valid, reason)
        if (connectivity && node && lastPatch) {
          const updates = resolveConnectivityUpdates(connectivity, {
            ...node,
            ...lastPatch,
          } as AnyNode)
          valid &&= updates !== null
          connected = updates ?? []
        }
        const related = (session.related?.() ?? []).map(([id, data]) => ({ id, data }))
        return nodePatchesPreview([
          ...(lastPatch ? [{ id: session.overrideId, data: lastPatch }] : []),
          ...related,
          ...connected,
        ])
      },
      commit: (tx) => {
        if (!lastPatch || !valid) return
        if (session.commit) session.commit(lastPatch)
        else {
          const update = [...connected, { id: session.overrideId, data: lastPatch }]
          const changes = connectivity
            ? withPortPlacementLinks(useScene.getState().nodes, { update })
            : { update }
          for (const entry of changes.update) tx.updateNode(entry.id, entry.data)
        }
      },
      cancel: () => session.onCancel?.(),
    },
    {
      kind: 'handle-drag',
      gesture: options.nodeId,
      onEnd: () => {
        clearSurfacePlanSnapFeedback()
        usePlacementPreview.getState().clear()
        options.onEnd()
      },
      ownsScope: options.ownsScope,
      stale: options.stale,
    },
  )
}
