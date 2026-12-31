import {
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  linkPorts,
  nodeRegistry,
  placementRefusal,
  resolveConnectivityUpdates,
  useScene,
  withPortPlacementLinks,
} from '@pascal-app/core'
import { commitOrSay } from '../../../lib/commit-or-say'
import { isTheirs, rebasePatch, same } from '../../../lib/gesture-changes'
import { nodePatchesPreview } from '../../../lib/node-patch-preview'
import { nodeWith } from '../../../lib/node-with'
import { outlineIn, outlineRefusal, withOutline } from '../../../lib/outline-refusal'
import { pointOnLevel } from '../../../lib/point-on-level'
import { type RunningGesture, runGesture } from '../../../lib/run-gesture'
import { sayChanged } from '../../../lib/say-changed'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { dragNotice } from '../../../lib/shown-edit'
import { writeSurfaceEdit } from '../../../lib/surface-edit'
import { clearSurfacePlanSnapFeedback } from '../../../lib/surface-plan-snap'
import { clearHandleReadout, useHandleReadout } from '../../../store/use-handle-readout'
import usePlacementPreview from '../../../store/use-placement-preview'
import type { DraggedOutline, ShownPlan } from './descriptor-drag'

export type HandleGestureSession<I> = {
  /** The patch for one input; null keeps the previous preview. */
  move(input: I): Partial<AnyNode> | null
  /** Replaces the plain update of `overrideId` (composite fan-out). */
  commit?: (patch: Partial<AnyNode>) => void
  overrideId: AnyNodeId
  /** Related nodes' previews for the latest input, published beside the node's own. */
  related?: () => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  /** The edit the latest input planned, for a node whose drag changes more than itself. */
  plan?: () => ShownPlan | null
  /** The closed outline the drag shapes. One that is not taken is shown by the handles alone. */
  outline?: DraggedOutline
  /** Whether someone else changed what is in hand since the press: the drag ends, and writes nothing. */
  changed?: () => boolean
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
    /** The view the handle was pressed in: closing it ends the drag. */
    view?: string
  },
): RunningGesture<I> {
  // The drag's own patch, and what of it changes the node as it stands now.
  let drawn: Partial<AnyNode> | null = null
  let lastPatch: Partial<AnyNode> | null = null
  const notice = dragNotice()
  let valid = true
  const initial = useScene.document.get(session.overrideId)
  const linked = !!initial && !session.commit && !!linkPorts(initial)?.length
  let connectivity: ReturnType<typeof analyzePortConnectivity> | null = null
  let connected: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  // The scene the last preview was made from: someone else can edit it during the drag.
  let seen: Readonly<Record<string, AnyNode>> | null = null
  let latest: { input: I } | null = null
  const follow = (): boolean => {
    const node = useScene.document.get(session.overrideId)
    const { nodes } = useScene.getState()
    if (drawn) lastPatch = initial && node ? rebasePatch(initial, drawn, node) : drawn
    // Of a field that holds several outlines only the one in hand is written.
    const field = session.outline?.field
    if (field && lastPatch && node !== initial && node)
      lastPatch = withOutline(node, lastPatch, field)
    if (linked && node && seen !== nodes) connectivity = analyzePortConnectivity(node, nodes)
    seen = nodes
    if (!connectivity || !node || !lastPatch) return true
    const updates = resolveConnectivityUpdates(connectivity, nodeWith(node, lastPatch))
    connected = updates ?? []
    return updates !== null
  }
  /** Why the node as it would now be is not one: its outline first, then its kind's own rule. */
  const refusal = (): string | null => {
    const node = useScene.document.get(session.overrideId)
    if (!node) return null
    const next = nodeWith(node, lastPatch)
    const field = session.outline?.field
    return (
      (field && outlineRefusal(outlineIn(next, field), initial && outlineIn(initial, field))) ||
      placementRefusal(nodeRegistry.forNode(node)?.placement, next, useScene.getState().nodes) ||
      null
    )
  }
  /** Whether someone else changed what a release would write; of several outlines, the one in hand. */
  const isTaken = (node: AnyNode): boolean => {
    const field = session.outline?.field
    if (!initial || !drawn) return false
    if (!field) return isTheirs(initial, drawn, node)
    const [was, now, ours] = [initial, node, drawn].map((data) => outlineIn(data, field))
    return !same(was, now) && !same(now, ours)
  }
  const gesture = runGesture<I>(
    {
      begin: () => {},
      preview: (input) => {
        latest = { input }
        const patch = session.move(input)
        if (patch) drawn = patch
        const followed = follow()
        const node = useScene.document.get(session.overrideId)
        const { stop, refused: wasRefused } = useHandleReadout.getState()
        const reason = refusal()
        const plan = session.plan?.()
        notice.show(plan?.refused ? null : plan?.notice)
        const { outline } = session
        // No builder sees an outline that is not taken: what stands is drawn, and the outline in
        // hand by its own handles.
        if (outline && node && lastPatch && (reason || plan?.refused)) {
          valid = false
          useHandleReadout.setState({
            nodeId: options.nodeId,
            refused: { field: outline.field, patch: lastPatch },
          })
          usePlacementPreview.getState().set(null)
          usePlacementPreview
            .getState()
            .setValidity(false, reason ?? stop?.reason, pointOnLevel(node.parentId, outline.at()))
          return nodePatchesPreview([])
        }
        if (wasRefused) useHandleReadout.setState({ refused: null })
        valid = !reason
        usePlacementPreview.getState().set(valid || !node ? null : nodeWith(node, lastPatch))
        usePlacementPreview
          .getState()
          .setValidity(
            valid && (!stop || stop.notice),
            reason ?? stop?.reason,
            reason ? null : stop?.at,
          )
        valid &&= followed && !plan?.refused
        const related = (session.related?.() ?? []).map(([id, data]) => ({ id, data }))
        return nodePatchesPreview([
          ...(lastPatch ? [{ id: session.overrideId, data: lastPatch }] : []),
          ...related,
          ...connected,
        ])
      },
      commit: (tx) => {
        if (!lastPatch) return
        // However often the hand has moved after that, theirs stands.
        const node = useScene.document.get(session.overrideId)
        if (node && isTaken(node)) return sayChanged()
        if (!valid) return
        if (seen !== useScene.getState().nodes) {
          if (!follow()) return
          // What someone else made of it meanwhile and this edit together can be no shape.
          const reason = refusal()
          if (reason) return sayChanged(reason)
        }
        if (session.commit) session.commit(drawn!)
        else {
          const update = [...connected, { id: session.overrideId, data: lastPatch }]
          const changes = connectivity
            ? withPortPlacementLinks(useScene.getState().nodes, { update })
            : { update }
          for (const entry of changes.update)
            writeSurfaceEdit(entry.id, entry.data, (data) => tx.updateNode(entry.id, data))
        }
      },
      cancel: () => session.onCancel?.(),
    },
    {
      kind: 'handle-drag',
      gesture: options.nodeId,
      holds: initial && session.overrideId,
      onEnd: () => {
        notice.show()
        clearSurfacePlanSnapFeedback()
        usePlacementPreview.getState().clear()
        clearHandleReadout()
        options.onEnd()
      },
      ownsScope: options.ownsScope,
      stale: () => !!options.stale?.() || !!session.changed?.(),
      view: options.view,
    },
  )
  const { commit, preview } = gesture
  /** The edit the hand itself last led to: one planned again since is not yet agreed to. */
  let agreed: ShownPlan | null = null
  gesture.preview = (input, snap) => {
    preview(input, snap)
    agreed = session.plan?.() ?? null
  }
  gesture.commit = () => {
    const { nodes } = useScene.getState()
    try {
      const done = commitOrSay(() => {
        // The scene was written since the last preview: a release still writes only what was shown.
        // An edit that comes out otherwise now is not made, and that is said.
        if (session.plan && latest && gesture.active) {
          if (seen !== nodes) preview(latest.input)
          if (!gesture.active) return
          const plan = session.plan()
          if (plan !== agreed && plan?.key !== agreed?.key) {
            // What it would now lead to is not said as if it had been done; why it cannot be, is.
            const { stop } = useHandleReadout.getState()
            sayChanged(stop?.notice ? undefined : stop?.reason)
            return
          }
        }
        if (notice.unseen) return sayChanged(notice.unseen)
        commit()
      })
      if (done && nodes !== useScene.getState().nodes) sfxEmitter.emit('sfx:item-place')
    } finally {
      // Whatever came of it, the button is up: nothing stays in hand or on screen.
      gesture.cancel()
    }
  }
  return gesture
}
