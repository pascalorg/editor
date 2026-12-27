import { type BuildingNode, useSceneNodeSelector, usePascalI18n, nodeAt } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Building2, Plus } from 'lucide-react'
import { memo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { addStoreyOnTop } from './../../../../../lib/add-storey'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@pascal-app/viewer/ui'
import { focusTreeNode, TreeNode, TreeNodeWrapper } from './tree-node'
import { TreeNodeActions } from './tree-node-actions'

interface BuildingTreeNodeProps {
  nodeId: BuildingNode['id']
  depth: number
  isLast?: boolean
}

export const BuildingTreeNode = memo(function BuildingTreeNode({
  nodeId,
  depth,
  isLast,
}: BuildingTreeNodeProps) {
  const i18n = usePascalI18n()
  const [expanded, setExpanded] = useState(true)
  const isVisible = useSceneNodeSelector((nodes) => nodes[nodeId]?.visible !== false)
  const name = useSceneNodeSelector((nodes) => nodes[nodeId]?.name)
  // Levels and elevators first, units after, so the units read as one group.
  const children = useSceneNodeSelector(
    useShallow((nodes) => {
      const ids = (nodes[nodeId] as BuildingNode | undefined)?.children ?? []
      return [
        ...ids.filter((id) => !nodeAt(nodes, id, 'unit')),
        ...ids.filter((id) => nodeAt(nodes, id, 'unit')),
      ]
    }),
  )
  const isSelected = useViewer((state) => state.selection.buildingId === nodeId)
  const isHovered = useViewer((state) => state.hoveredId === nodeId)
  const setSelection = useViewer((state) => state.setSelection)

  const handleClick = () => {
    setSelection({ buildingId: nodeId })
  }

  const handleAddLevel = (e: React.MouseEvent) => {
    e.stopPropagation()
    addStoreyOnTop(nodeId)
  }

  return (
    <TreeNodeWrapper
      actions={
        <div className="flex items-center gap-0.5">
          <TreeNodeActions nodeId={nodeId} />
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                className="flex h-5 w-5 items-center justify-center rounded hover:bg-primary-foreground/20"
                onClick={handleAddLevel}
              >
                <Plus className="h-3 w-3" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">{i18n._({ id: 'editor.sidebar.panels.sitePanel.buildingTreeNode.addNewLevel', message: 'Add new level' })}</TooltipContent>
          </Tooltip>
        </div>
      }
      depth={depth}
      expanded={expanded}
      hasChildren={children.length > 0}
      icon={<Building2 className="h-3.5 w-3.5" />}
      isHovered={isHovered}
      isLast={isLast}
      isSelected={isSelected}
      isVisible={isVisible}
      label={name || i18n._({ id: 'editor.sidebar.panels.sitePanel.buildingTreeNode.building', message: 'Building' })}
      onClick={handleClick}
      onDoubleClick={() => focusTreeNode(nodeId)}
      onToggle={() => setExpanded(!expanded)}
    >
      {children.map((childId, index) => (
        <TreeNode
          depth={depth + 1}
          isLast={index === children.length - 1}
          key={childId}
          nodeId={childId}
        />
      ))}
    </TreeNodeWrapper>
  )
})
