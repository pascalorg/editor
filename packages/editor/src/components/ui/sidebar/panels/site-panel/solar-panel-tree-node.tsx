import { type AnyNodeId, type SolarPanelNode, useSceneNodeSelector, usePascalI18n } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import Image from 'next/image'
import { memo, useCallback, useState } from 'react'
import { SnapTargetIcon } from '../../../snap-target-badge'
import { InlineRenameInput } from './inline-rename-input'
import { focusTreeNode, handleTreeSelection, TreeNodeWrapper } from './tree-node'
import { TreeNodeActions } from './tree-node-actions'
import { nodeLabelDescriptor } from '../../../../../i18n/node-messages'

interface SolarPanelTreeNodeProps {
  nodeId: AnyNodeId
  depth: number
  isLast?: boolean
}

export const SolarPanelTreeNode = memo(function SolarPanelTreeNode({
  nodeId,
  depth,
  isLast,
}: SolarPanelTreeNodeProps) {
  const i18n = usePascalI18n()
  const [isEditing, setIsEditing] = useState(false)
  const isVisible = useSceneNodeSelector((nodes) => nodes[nodeId]?.visible !== false)
  const node = useSceneNodeSelector((nodes) => nodes[nodeId] as SolarPanelNode | undefined)
  const isSelected = useViewer((state) => state.selection.selectedIds.includes(nodeId))
  const isHovered = useViewer((state) => state.hoveredId === nodeId)
  const setSelection = useViewer((state) => state.setSelection)
  const setHoveredId = useViewer((state) => state.setHoveredId)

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

  const defaultName = node?.name || i18n._(nodeLabelDescriptor('solar-panel', 'Solar Panel'))

  return (
    <TreeNodeWrapper
      actions={<TreeNodeActions nodeId={nodeId} />}
      depth={depth}
      expanded={false}
      hasChildren={false}
      icon={
        <SnapTargetIcon target="roof">
          <Image
            alt=""
            className="object-contain opacity-60"
            height={14}
            src="/icons/roof.webp"
            width={14}
          />
        </SnapTargetIcon>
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
      onToggle={() => {}}
    />
  )
})
