import { Icon as IconifyIcon } from '@iconify/react'
import { type AnyNodeId, nodeRegistry, useScene, useSceneNodeSelector, usePascalI18n} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import Image from 'next/image'
import { memo, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { editorHostTreeChildrenRegistry } from '../../../../../lib/host-tree-children'
import { resolveNodeSnapTarget, SnapTargetIcon } from '../../../snap-target-badge'
import { InlineRenameInput } from './inline-rename-input'
import {
  focusTreeNode,
  handleTreeSelection,
  TreeNode,
  TreeNodeWrapper,
} from './tree-node'
import { TreeNodeActions } from './tree-node-actions'
import { resolveTreeChildIds, treeContainsDescendant } from './tree-structure'
import { nodeSubjectDescriptor } from '../../../../../lib/node-subject'

export interface RegistryTreeNodeProps {
  nodeId: AnyNodeId
  depth: number
  isLast?: boolean
  /** Drawn instead of the kind's own icon. */
  iconSrc?: string
  /** Full-strength icon; rows are dimmed by default. */
  strongIcon?: boolean
  startCollapsed?: boolean
}

/**
 * Generic, registry-driven tree-node row powered by `def.presentation` and
 * `def.tree`: every kind's row unless `treeNodeByType` names a different one.
 */
export const RegistryTreeNode = memo(function RegistryTreeNode({
  nodeId,
  depth,
  isLast,
  iconSrc,
  strongIcon,
  startCollapsed,
}: RegistryTreeNodeProps) {
  const i18n = usePascalI18n()
  const [isEditing, setIsEditing] = useState(false)
  const [expanded, setExpanded] = useState(!startCollapsed)
  const isVisible = useSceneNodeSelector((nodes) => nodes[nodeId]?.visible !== false)
  const node = useSceneNodeSelector((nodes) => nodes[nodeId])
  const children = useSceneNodeSelector(useShallow((nodes) => resolveTreeChildIds(nodeId, nodes)))
  const isSelected = useViewer((state) => state.selection.selectedIds.includes(nodeId))
  const isHovered = useViewer((state) => state.hoveredId === nodeId)
  const setSelection = useViewer((state) => state.setSelection)
  const setHoveredId = useViewer((state) => state.setHoveredId)
  useSyncExternalStore(
    editorHostTreeChildrenRegistry.subscribe,
    editorHostTreeChildrenRegistry.getSnapshot,
    editorHostTreeChildrenRegistry.getSnapshot,
  )

  const presentation = node ? nodeRegistry.forNode(node)?.presentation : undefined
  const tree = node ? nodeRegistry.forNode(node)?.tree : undefined
  const hostChildren = node
    ? editorHostTreeChildrenRegistry.childrenForKind(node.type)
    : undefined
  const hasHostChildren = Boolean(node && hostChildren?.hasChildren(node))
  const HostChildren = hasHostChildren ? hostChildren?.component : undefined
  const icon = presentation?.icon
  const iconElement =
    icon?.kind === 'iconify' && !iconSrc ? (
      <IconifyIcon className="opacity-60" height={14} icon={icon.name} width={14} />
    ) : (
      <Image
        alt=""
        className={strongIcon ? 'object-contain' : 'object-contain opacity-60'}
        height={14}
        src={iconSrc ?? (icon?.kind === 'url' ? icon.src : '/icons/roof.webp')}
        width={14}
      />
    )
  const snapTarget = resolveNodeSnapTarget(node)
  const subject = node ? nodeSubjectDescriptor(node, useScene.getState().nodes) : undefined
  const defaultName =
    (node &&
      (tree?.label?.(node, useScene.getState().nodes) ||
        node.name ||
        (subject && i18n._(subject)))) ||
    i18n._({ id: 'editor.layers.defaultName.node', message: 'Node' })
  const hasChildren = children.length > 0 || hasHostChildren

  useEffect(() => {
    return useViewer.subscribe((state, before) => {
      const { selectedIds } = state.selection
      if (selectedIds === before.selection.selectedIds || selectedIds.length === 0) return
      const nodes = useScene.getState().nodes
      for (const id of selectedIds) {
        if (treeContainsDescendant(nodeId, id as AnyNodeId, nodes)) {
          setExpanded(true)
          return
        }
      }
    })
  }, [nodeId])

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      handleTreeSelection(
        e,
        nodeId,
        useViewer.getState().selection.selectedIds,
        setSelection,
      )
    },
    [nodeId, setSelection],
  )

  return (
    <TreeNodeWrapper
      actions={<TreeNodeActions nodeId={nodeId} />}
      depth={depth}
      expanded={expanded}
      hasChildren={hasChildren}
      icon={
        snapTarget ? (
          <SnapTargetIcon target={snapTarget}>{iconElement}</SnapTargetIcon>
        ) : (
          iconElement
        )
      }
      isHovered={isHovered}
      isLast={isLast}
      isSelected={isSelected}
      isVisible={isVisible}
      label={
        <InlineRenameInput
          defaultName={defaultName}
          isEditing={isEditing}
          nodeId={nodeId}
          onStartEditing={() => setIsEditing(true)}
          onStopEditing={() => setIsEditing(false)}
        />
      }
      nodeId={nodeId}
      onClick={handleClick}
      onDoubleClick={() => focusTreeNode(nodeId)}
      onMouseEnter={() => setHoveredId(nodeId)}
      onMouseLeave={() => setHoveredId(null)}
      onToggle={() => setExpanded((prev) => !prev)}
    >
      {hasChildren && (
        <>
          {children.map((childId, index) => (
            <TreeNode
              depth={depth + 1}
              isLast={!hasHostChildren && index === children.length - 1}
              key={childId}
              nodeId={childId as AnyNodeId}
            />
          ))}
          {HostChildren ? (
            <HostChildren depth={depth + 1} nodeId={nodeId} parentVisible={isVisible} />
          ) : null}
        </>
      )}
    </TreeNodeWrapper>
  )
})
