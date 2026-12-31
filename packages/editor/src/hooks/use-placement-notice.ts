import {
  type AnyNode,
  type AnyNodeId,
  editRecord,
  getEffectiveNode,
  type LiveTransformLike,
  nodeRegistry,
  type PlacementNotice,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import usePlacementPreview from '../store/use-placement-preview'

/** The notice `nodeId`'s kind gives for where it stands (`placementNotice`), if it declares one. */
export function placementNoticeOf(
  nodes: Readonly<Record<string, AnyNode>>,
  nodeId: string,
  live?: LiveTransformLike,
  sceneNodes: Readonly<Record<string, AnyNode>> = nodes,
): PlacementNotice | null {
  const node = nodes[nodeId as AnyNodeId]
  const notice = node ? nodeRegistry.forNode(node)?.placementNotice : undefined
  if (!(node && notice)) return null
  return notice(node as never, { nodes, live, sceneNodes })
}

export function previewPlacementNoticeOf(
  nodes: Readonly<Record<string, AnyNode>>,
  draft: Pick<
    ReturnType<typeof usePlacementPreview.getState>,
    'node' | 'parentNode' | 'contextNodes'
  >,
): PlacementNotice | null {
  if (!draft.node) return null
  const context = editRecord(nodes as Record<string, AnyNode>)
  for (const node of draft.contextNodes) context[node.id] = node
  if (draft.parentNode) context[draft.parentNode.id] = draft.parentNode
  context[draft.node.id] = draft.node
  return placementNoticeOf(context, draft.node.id, undefined, nodes)
}

/**
 * What the node in hand, or the selected node, says about where it stands, read as it is shown
 * while it is placed, moved or resized. Subscribes to the scene only while a node is given, so an
 * always-mounted caller doesn't re-render on every write.
 */
export function usePlacementNotice(
  nodeId: string | null | undefined,
  preview = false,
): PlacementNotice | null {
  // The notice is read as text, so a draft sliding under the cursor re-renders the caller only
  // when the words change.
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stops = [usePlacementPreview.subscribe(onChange)]
      if (nodeId)
        for (const store of [useScene, useLiveTransforms, useLiveNodeOverrides])
          stops.push(store.subscribe(onChange))
      else if (preview) stops.push(useScene.subscribe(onChange))
      return () => {
        for (const stop of stops) stop()
      }
    },
    [nodeId, preview],
  )
  const read = useCallback(() => {
    const draft = usePlacementPreview.getState()
    if (draft.reason) return JSON.stringify({ line: draft.reason })
    const nodes = useScene.getState().nodes
    // What is in hand is read as it would be put down, with what comes with it.
    const notice =
      draft.node && (nodeId ? draft.node.id === nodeId : preview)
        ? previewPlacementNoticeOf(nodes, draft)
        : nodeId
          ? placementNoticeOf(
              shownNodes(nodes, nodeId),
              nodeId,
              useLiveTransforms.getState().get(nodeId),
              nodes,
            )
          : null
    return notice ? JSON.stringify(notice) : null
  }, [nodeId, preview])
  const text = useSyncExternalStore(subscribe, read, read)
  return useMemo(() => (text ? (JSON.parse(text) as PlacementNotice) : null), [text])
}

/** The scene with a node as it is previewed. */
function shownNodes(nodes: Readonly<Record<string, AnyNode>>, nodeId: string) {
  const node = nodes[nodeId]
  const shown = node && getEffectiveNode(node)
  if (shown === node) return nodes
  const edited = editRecord(nodes as Record<string, AnyNode>)
  edited[nodeId] = shown!
  return edited
}

/** The node a construction tool is placing: its transient draft. */
export const transientDraftId = (nodes: Readonly<Record<string, AnyNode>>) =>
  Object.values(nodes).find(
    (node) => !!(node.metadata as { isTransient?: boolean } | null)?.isTransient,
  )?.id ?? null
