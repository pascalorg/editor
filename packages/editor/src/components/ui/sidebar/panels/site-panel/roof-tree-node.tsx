import { type AnyNodeId, type RoofNode, type RoofSegmentNode, roofFaceOf, useRegistryVersion, useScene, useSceneNodeSelector, usePascalI18n, isNativeRoofSegment } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { AnimatePresence } from 'motion/react'
import Image from 'next/image'
import { memo, useCallback, useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import useEditor from '../../../../../store/use-editor'
import { InlineRenameInput } from './inline-rename-input'
import { focusTreeNode, handleTreeSelection, TreeNode, TreeNodeWrapper } from './tree-node'
import { TreeNodeActions } from './tree-node-actions'
import { DropIndicatorLine, useTreeNodeDrag } from './tree-node-drag'
import { roofDefaultName, roofSegmentDefaultName } from './default-names'
import { nodeLabelDescriptor } from '../../../../../i18n/node-messages'

interface RoofTreeNodeProps {
  nodeId: AnyNodeId
  depth: number
  isLast?: boolean
}

export const RoofTreeNode = memo(function RoofTreeNode({
  nodeId,
  depth,
  isLast,
}: RoofTreeNodeProps) {
  const i18n = usePascalI18n()
  const [isEditing, setIsEditing] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const isVisible = useSceneNodeSelector((nodes) => nodes[nodeId]?.visible !== false)
  const isSelected = useViewer((state) => state.selection.selectedIds.includes(nodeId))
  const isHovered = useViewer((state) => state.hoveredId === nodeId)
  const setSelection = useViewer((state) => state.setSelection)
  const setHoveredId = useViewer((state) => state.setHoveredId)
  const setRoofHostDragArmedId = useEditor((state) => state.setRoofHostDragArmedId)
  const { drag, dropTarget } = useTreeNodeDrag()

  const segments = useSceneNodeSelector(
    useShallow((nodes) => {
      const n = nodes[nodeId] as RoofNode | undefined
      if (!n) return [] as RoofSegmentNode[]
      return (n.children ?? [])
        .map((childId) => nodes[childId as AnyNodeId] as RoofSegmentNode | undefined)
        .filter((n): n is RoofSegmentNode => isNativeRoofSegment(n))
    }),
  )
  // Its faces of other kinds (`capabilities.roofs`: a plugin's roof planes), listed after its
  // segments as the rows their kinds draw. A plugin registers its kinds after the first mount.
  useRegistryVersion()
  const faceIds = useScene(
    useShallow(
      (s) =>
        ((s.nodes[nodeId] as RoofNode | undefined)?.children ?? []).filter((childId) =>
          roofFaceOf(s.nodes[childId as AnyNodeId]),
        ) as AnyNodeId[],
    ),
  )

  // Targeted selector — only re-renders when a segment or face of THIS roof is selected/deselected
  const hasSelectedChild = useViewer(
    (state) =>
      segments.some((seg) => state.selection.selectedIds.includes(seg.id)) ||
      faceIds.some((id) => state.selection.selectedIds.includes(id)),
  )

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      handleTreeSelection(
        e,
        nodeId,
        useViewer.getState().selection.selectedIds,
        setSelection,
      )
      if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
        setRoofHostDragArmedId(nodeId)
      }
    },
    [nodeId, setRoofHostDragArmedId, setSelection],
  )

  const handleDoubleClick = useCallback(() => focusTreeNode(nodeId), [nodeId])
  const handleMouseEnter = useCallback(() => setHoveredId(nodeId), [nodeId, setHoveredId])
  const handleMouseLeave = useCallback(() => setHoveredId(null), [setHoveredId])
  const handleToggle = useCallback(() => setExpanded((prev) => !prev), [])
  const handleStartEditing = useCallback(() => setIsEditing(true), [])
  const handleStopEditing = useCallback(() => setIsEditing(false), [])

  useEffect(() => {
    if (isSelected || hasSelectedChild) {
      setExpanded(true)
    }
  }, [isSelected, hasSelectedChild])

  // Auto-expand when a segment is being dragged over this roof
  const isDropTarget = drag !== null && dropTarget?.parentId === nodeId
  useEffect(() => {
    if (isDropTarget && !expanded) {
      setExpanded(true)
    }
  }, [isDropTarget, expanded])

  const segmentCount = segments.length
  // A roof of faces alone reads as a roof, not as one of no segments.
  const defaultName =
    segmentCount === 0 && faceIds.length > 0
      ? i18n._(nodeLabelDescriptor('roof', 'Roof'))
      : roofDefaultName(i18n, segmentCount)

  // Hide the dragged segment from every roof while dragging
  const visibleSegments = drag ? segments.filter((seg) => seg.id !== drag.nodeId) : segments

  const isValidDropTarget = drag !== null && drag.nodeId !== nodeId

  return (
    <div data-drop-target={nodeId}>
      <TreeNodeWrapper
        actions={<TreeNodeActions nodeId={nodeId} />}
        depth={depth}
        expanded={expanded}
        hasChildren={segments.length + faceIds.length > 0}
        icon={
          <Image alt="" className="object-contain" height={14} src="/icons/roof.webp" width={14} />
        }
        isDropTarget={isValidDropTarget && isDropTarget}
        isHovered={isHovered || isDropTarget}
        isLast={isLast && !expanded}
        isSelected={isSelected}
        isVisible={isVisible}
        label={
          <InlineRenameInput
            defaultName={defaultName}
            isEditing={isEditing}
            nodeId={nodeId}
            onStartEditing={handleStartEditing}
            onStopEditing={handleStopEditing}
          />
        }
        nodeId={nodeId}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onToggle={handleToggle}
      >
        {visibleSegments.map((seg, i) => {
          const showIndicatorBefore = isDropTarget && dropTarget?.insertIndex === i
          const showIndicatorAfter =
            isDropTarget &&
            i === visibleSegments.length - 1 &&
            dropTarget?.insertIndex !== undefined &&
            dropTarget.insertIndex > i

          return (
            <div key={seg.id}>
              <AnimatePresence>
                {showIndicatorBefore && <DropIndicatorLine key="indicator-before" />}
              </AnimatePresence>
              <RoofSegmentTreeNode
                depth={depth + 1}
                isLast={
                  isLast &&
                  faceIds.length === 0 &&
                  i === visibleSegments.length - 1 &&
                  !showIndicatorAfter
                }
                node={seg}
              />
              <AnimatePresence>
                {showIndicatorAfter && <DropIndicatorLine key="indicator-after" />}
              </AnimatePresence>
            </div>
          )
        })}
        <AnimatePresence>
          {isDropTarget && visibleSegments.length === 0 && <DropIndicatorLine />}
        </AnimatePresence>
        {faceIds.map((faceId, index) => (
          <TreeNode
            depth={depth + 1}
            isLast={isLast && index === faceIds.length - 1}
            key={faceId}
            nodeId={faceId}
          />
        ))}
      </TreeNodeWrapper>
    </div>
  )
})

function RoofSegmentTreeNode({
  node,
  depth,
  isLast,
}: {
  node: RoofSegmentNode
  depth: number
  isLast?: boolean
}) {
  const i18n = usePascalI18n()
  const [isEditing, setIsEditing] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const accessoryIds = useScene(
    useShallow(
      (s) => (s.nodes[node.id] as RoofSegmentNode | undefined)?.children ?? ([] as string[]),
    ),
  )
  const isSelected = useViewer((state) => state.selection.selectedIds.includes(node.id))
  const isHovered = useViewer((state) => state.hoveredId === node.id)
  const setSelection = useViewer((state) => state.setSelection)
  const setHoveredId = useViewer((state) => state.setHoveredId)
  const { startDrag, isDragging } = useTreeNodeDrag()

  useEffect(() => {
    return useViewer.subscribe((state) => {
      const { selectedIds } = state.selection
      if (selectedIds.length === 0) return
      const nodes = useScene.getState().nodes
      for (const id of selectedIds) {
        let current = nodes[id as AnyNodeId]
        while (current?.parentId) {
          if (current.parentId === node.id) {
            setExpanded(true)
            return
          }
          current = nodes[current.parentId as AnyNodeId]
        }
      }
    })
  }, [node.id])

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      if (isDragging) return
      e.stopPropagation()
      handleTreeSelection(e, node.id, useViewer.getState().selection.selectedIds, setSelection)
    },
    [node.id, isDragging, setSelection],
  )

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return
      const label = roofSegmentDefaultName(i18n, node.roofType, node.width, node.depth)
      startDrag(node.id, node.type, node.parentId as string, label, e.clientX, e.clientY)
    },
    [node.id, node.type, node.parentId, node.roofType, node.width, node.depth, startDrag, i18n],
  )

  const handleStartEditing = useCallback(() => setIsEditing(true), [])
  const handleStopEditing = useCallback(() => setIsEditing(false), [])

  const defaultName = roofSegmentDefaultName(i18n, node.roofType, node.width, node.depth)

  const hasAccessories = accessoryIds.length > 0

  return (
    <div data-drop-child={node.id}>
      <TreeNodeWrapper
        actions={<TreeNodeActions nodeId={node.id} />}
        depth={depth}
        expanded={expanded}
        hasChildren={hasAccessories}
        icon={
          <Image
            alt=""
            className="object-contain opacity-60"
            height={14}
            src="/icons/roof.webp"
            width={14}
          />
        }
        isDraggable
        isHovered={isHovered}
        isLast={isLast}
        isSelected={isSelected}
        isVisible={node.visible !== false}
        label={
          <InlineRenameInput
            defaultName={defaultName}
            isEditing={isEditing}
            nodeId={node.id}
            onStartEditing={handleStartEditing}
            onStopEditing={handleStopEditing}
          />
        }
        nodeId={node.id}
        onClick={handleClick}
        onDoubleClick={() => focusTreeNode(node.id)}
        onMouseEnter={() => setHoveredId(node.id)}
        onMouseLeave={() => setHoveredId(null)}
        onPointerDown={handlePointerDown}
        onToggle={() => setExpanded((prev) => !prev)}
      >
        {hasAccessories &&
          accessoryIds.map((childId, index) => (
            <TreeNode
              depth={depth + 1}
              isLast={index === accessoryIds.length - 1}
              key={childId}
              nodeId={childId as AnyNodeId}
            />
          ))}
      </TreeNodeWrapper>
    </div>
  )
}
