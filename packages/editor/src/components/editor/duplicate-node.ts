import {
  type AnyNode,
  type AnyNodeId,
  type CollectionId,
  collectionIdsOf,
  freshCopyId,
  hasNativeTrait,
  isNativeRoof,
  isNodeDuplicable,
  isRegistryMovable,
  nodeRegistry,
  positionCopiedNode,
  runSceneHistoryDraftWrite,
  useScene,
} from '@pascal-app/core'
import { parseStoredNode } from '@pascal-app/core/scene-migrations'
import { useViewer } from '@pascal-app/viewer'
import {
  createFreshPlacementSubtree,
  duplicatesAsFreshSubtree,
  prepareFreshPlacementRootDuplicate,
} from '../../lib/fresh-planar-placement'
import { putAway } from '../../lib/in-hand'
import { duplicateWithoutMove, registryMoveDisabled } from '../../lib/node-action-movement'
import { duplicateRoofSubtree } from '../../lib/roof-duplication'
import { sfxEmitter } from '../../lib/sfx-bus'
import useEditor from '../../store/use-editor'
import { getMovingNode } from '../../store/use-interaction-scope'
import { visibleScene } from '../../store/view-layout'
import { startZoneRoomTransform } from './room-controls'

/** The collections of a copy being placed: those of what it copies, from its draft on. */
export const copyCollectionIds = (copy: AnyNode): CollectionId[] =>
  collectionIdsOf(useScene.getState().collections, copy.id as AnyNodeId)

/** Whether a copy goes in the hand: one with nothing to pick it up would lie unseen on its source. */
export const canPickUpCopy = (node: AnyNode) =>
  !!node.parentId &&
  isNodeDuplicable(node) &&
  (!!nodeRegistry.forNode(node)?.placement || isRegistryMovable(node))

/**
 * Duplicate one node and hand the copy to its move tool: the menus', the keyboard's and
 * every inspector's Duplicate. The copy is in the collections its source is in.
 */
export function duplicateNodeAndPickUp(node: AnyNode) {
  if (!(node.parentId && isNodeDuplicable(node))) return
  const editor = useEditor.getState()
  const inPlan = editor.isFloorplanHovered || visibleScene(editor) === '2d'
  pickUpCopy(node, inPlan)
  // The plan's own mover runs the whole gesture; the 3D one leaves it alone.
  if (inPlan && getMovingNode()) editor.setMovingNodeOrigin('2d')
}

function pickUpCopy(node: AnyNode, inPlan: boolean) {
  putAway()
  if (startZoneRoomTransform(node, 'duplicate')) return
  sfxEmitter.emit('sfx:item-pick')
  const { setMovingNode } = useEditor.getState()
  const { setSelection } = useViewer.getState()

  // With nothing to pick it up, the copy stays where it is, selected.
  const def = nodeRegistry.forNode(node)
  if (registryMoveDisabled(node) || (def && !def.placement && !isRegistryMovable(node))) {
    try {
      const id = duplicateWithoutMove(node)
      if (id) setSelection({ selectedIds: [id] })
    } catch (error) {
      console.error('Failed to duplicate node', error)
    }
    return
  }

  if (isNativeRoof(node)) {
    try {
      duplicateRoofSubtree(node.id as AnyNodeId, { mode: 'move' })
    } catch (error) {
      console.error('Failed to duplicate roof', error)
    }
    return
  }

  runSceneHistoryDraftWrite(() => {
    if (duplicatesAsFreshSubtree(node)) {
      let draftId: AnyNodeId | null = null
      try {
        draftId = createFreshPlacementSubtree(node.id as AnyNodeId)
        const draft = draftId ? useScene.getState().nodes[draftId] : null
        if (draft) {
          setMovingNode(draft)
          setSelection({ selectedIds: [] })
          return
        }
      } catch (error) {
        if (draftId && useScene.getState().nodes[draftId]) {
          useScene.getState().deleteNode(draftId)
        }
        console.error('Failed to duplicate node subtree', error)
      }
      return
    }

    const duplicateInfo = prepareFreshPlacementRootDuplicate(node) as any

    let duplicate: AnyNode | null = null
    try {
      duplicateInfo.id ??= freshCopyId(node)
      duplicate = (parseStoredNode(duplicateInfo, (id) => useScene.getState().nodes[id]) ??
        nodeRegistry.forNode(node)?.schema.parse(duplicateInfo)) as AnyNode
    } catch (error) {
      console.error('Failed to parse duplicate', error)
      return
    }

    if (!duplicate) {
      return
    }

    const copy = duplicate
    // Aside, so that the copy shows; one that fills an opening stays where it fits.
    if (
      !inPlan &&
      'position' in copy &&
      Array.isArray(copy.position) &&
      !hasNativeTrait(copy, 'wallCut')
    ) {
      const [x, y, z] = copy.position as [number, number, number]
      const lies = 'surfaceBinding' in copy ? copy.surfaceBinding?.offset : undefined
      positionCopiedNode(copy, [x + 1, y, z + 1], (id) => useScene.getState().nodes[id])
      // Aside along the surface it lies on: at the same height it would leave a slope.
      if (lies !== undefined && 'surfaceBinding' in copy && copy.surfaceBinding)
        copy.surfaceBinding = { ...copy.surfaceBinding, offset: lies }
    }
    // The copy is in the collections its source is in, from its draft on.
    useScene.getState().createNodes([
      {
        node: copy,
        parentId: copy.parentId as AnyNodeId,
        collectionIds: collectionIdsOf(useScene.getState().collections, node.id),
      },
    ])
    setMovingNode(copy)
    setSelection({ selectedIds: [] })
  })
}
