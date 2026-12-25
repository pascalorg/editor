import { isNativeSlab } from '@pascal-app/core'
import { type AnyNodeId, type SlabNode, usePascalI18n, useSceneNodeSelector } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import Image from 'next/image'
import { memo, useCallback, useState } from 'react'
import { formatAreaLabel } from '@pascal-app/core'
import { InlineRenameInput } from './inline-rename-input'
import { focusTreeNode, handleTreeSelection, TreeNodeWrapper } from './tree-node'
import { TreeNodeActions } from './tree-node-actions'
import { localizedFloorFootprintName } from '../../../../../i18n/floor-footprint-name'
import { slabDefaultName } from './default-names'

interface SlabTreeNodeProps {
  nodeId: AnyNodeId
  depth: number
  isLast?: boolean
}

export const SlabTreeNode = memo(function SlabTreeNode({
  nodeId,
  depth,
  isLast,
}: SlabTreeNodeProps) {
  const i18n = usePascalI18n()
  const [isEditing, setIsEditing] = useState(false)
  const isVisible = useSceneNodeSelector((nodes) => nodes[nodeId]?.visible !== false)
  const polygon = useSceneNodeSelector((nodes) => (nodes[nodeId] as SlabNode | undefined)?.polygon ?? [])
  const isSelected = useViewer((state) => state.selection.selectedIds.includes(nodeId))
  const isHovered = useViewer((state) => state.hoveredId === nodeId)
  const setSelection = useViewer((state) => state.setSelection)
  const setHoveredId = useViewer((state) => state.setHoveredId)
  const unit = useViewer((state) => state.unit)
  // A base plate is one footprint's "Floor & foundation": listed by the
  // footprint's name ("Shared floor", "Lanai floor"), opening that panel.
  const footprint = useSceneNodeSelector((nodes) => {
    const node = nodes[nodeId]
    return isNativeSlab(node) && node.plateRole === 'base'
      ? localizedFloorFootprintName(nodes, node, i18n)
      : null
  })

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

  const handleStartEditing = useCallback(() => setIsEditing(true), [])
  const handleStopEditing = useCallback(() => setIsEditing(false), [])

  const defaultName = slabDefaultName(i18n, formatAreaLabel(calculatePolygonArea(polygon), unit))

  return (
    <TreeNodeWrapper
      actions={<TreeNodeActions nodeId={nodeId} />}
      depth={depth}
      expanded={false}
      hasChildren={false}
      icon={
        <Image alt="" className="object-contain" height={14} src="/icons/floor.webp" width={14} />
      }
      isHovered={isHovered}
      isLast={isLast}
      isSelected={isSelected}
      isVisible={isVisible}
      label={
        footprint ? (
          <span className="truncate" data-footprint-entry={nodeId}>
            {footprint}
          </span>
        ) : (
          <InlineRenameInput
            defaultName={defaultName}
            isEditing={isEditing}
            nodeId={nodeId}
            onStartEditing={handleStartEditing}
            onStopEditing={handleStopEditing}
          />
        )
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

/**
 * Calculate the area of a polygon using the shoelace formula
 */
function calculatePolygonArea(polygon: Array<[number, number]>): number {
  if (polygon.length < 3) return 0

  let area = 0
  const n = polygon.length

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    const pi = polygon[i]
    const pj = polygon[j]
    if (!(pi && pj)) continue
    area += pi[0] * pj[1]
    area -= pj[0] * pi[1]
  }

  return Math.abs(area) / 2
}
