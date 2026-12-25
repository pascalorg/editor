'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type BuildingNode,
  type CeilingNode,
  type ChimneyNode,
  type ColumnNode,
  type DoorNode,
  type DormerNode,
  type ElevatorNode,
  type FenceNode,
  isMoveLocked,
  isNodeDuplicable,
  type ItemNode,
  type RoofNode,
  type RoofSegmentNode,
  type SlabNode,
  type StairNode,
  type StairSegmentNode,
  useScene,
  type WallNode,
  type WindowNode, usePascalI18n,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSelectedRoom, useZoneRoom } from '../../../hooks/use-selected-room'
import { deleteByHand } from '../../../lib/edit-consent'
import { plateRoom } from '../../../lib/floor-footprints'
import { FloorFoundationPanel } from './floor-foundation-panel'
import { FloorOpeningPanel } from './floor-opening-panel'
import { OpenRoomPanel, RoomPanel } from './room-panel'
import { useIsMobile } from '@pascal-app/viewer/ui'
import { shouldShowEditingControls } from '../../../lib/interaction/overlay-policy'
import { captureElementActionOrigin, completeElementAction } from '../../../lib/room-zone-routing'
import { sfxEmitter } from '../../../lib/sfx-bus'
import useEditor from '../../../store/use-editor'
import { duplicateNodeAndPickUp } from '../../editor/duplicate-node'
import { deleteSelection, duplicateSelectionAndPickUp, startGroupPickUp } from '../../editor/group-actions'
import { resolveHomogeneousSelection } from './homogeneous-selection'
import { MobilePanelSheet } from './mobile-panel-sheet'
import { MobileSelectionBar } from './mobile-selection-bar'
import { MultiParametricInspector } from './multi-parametric-inspector'
import { MultiSelectionPanel } from './multi-selection-panel'
import { getNodeDisplay, getTypeDisplay } from './node-display'
import { InspectedNodesContext, InspectorFooterContext } from './panel-wrapper'
import { ParametricInspector } from './parametric-inspector'
import { ReferencePanel } from './reference-panel'
import { formatSelectionBreakdown } from './selection-breakdown'

type MovableNode =
  | ItemNode
  | WindowNode
  | DoorNode
  | ElevatorNode
  | CeilingNode
  | ChimneyNode
  | ColumnNode
  | DormerNode
  | SlabNode
  | WallNode
  | FenceNode
  | RoofNode
  | RoofSegmentNode
  | StairNode
  | StairSegmentNode
  | BuildingNode

const MOVABLE_TYPES = new Set<string>([
  'item',
  'window',
  'door',
  'elevator',
  'ceiling',
  'chimney',
  'column',
  'dormer',
  'slab',
  'wall',
  'fence',
  'roof',
  'roof-segment',
  'stair',
  'stair-segment',
  'building',
])

function isMovableNode(node: AnyNode | null): node is MovableNode {
  return !!node && MOVABLE_TYPES.has(node.type)
}

function panelForNode(node: AnyNode | null, footer?: React.ReactNode) {
  if (!node) return null
  // A footprint's floor is edited as Floor & foundation: its changes move the building on it, are
  // refused with a reason and can be offered to every footprint under one storey, which no
  // generated field expresses. Its holes are the slab's generated rows, shown under it.
  if ('plateRole' in node && node.plateRole==='base')
    return (
      <InspectorFooterContext.Provider value={footer}>
        <FloorFoundationPanel
          node={node}
          onClose={() => useViewer.getState().setSelection({ selectedIds: [] })}
        >
          <ParametricInspector embedded nodeId={node.id} />
        </FloorFoundationPanel>
      </InspectorFooterContext.Provider>
    )
  // Every kind now renders through `<ParametricInspector>`, which either
  // composes auto-derived editors from `parametrics.groups` or lazy-
  // loads the kind-owned panel via `parametrics.customPanel`. The
  // hardcoded switch is gone — all per-kind panel layout lives in
  // `nodes/src/<kind>/panel.tsx`.
  return <ParametricInspector footer={footer} />
}

function MobilePanelLayer({
  node,
  panel,
  isReference,
}: {
  node: AnyNode | null
  panel: React.ReactNode
  isReference: boolean
}) {
  const i18n = usePascalI18n()
  const setSelection = useViewer((s) => s.setSelection)
  const setSelectedReferenceId = useEditor((s) => s.setSelectedReferenceId)
  const setMovingNode = useEditor((s) => s.setMovingNode)
  const [isSheetOpen, setIsSheetOpen] = useState(false)

  // Reset sheet open state when the selection changes / clears
  const selectionKey = node?.id ?? (isReference ? 'reference' : null)
  useEffect(() => {
    setIsSheetOpen(false)
  }, [selectionKey])

  const clearSelection = useCallback(() => {
    setSelection({ selectedIds: [] })
    setSelectedReferenceId(null)
  }, [setSelection, setSelectedReferenceId])

  const handleMove = useCallback(() => {
    if (!isMovableNode(node)) return
    sfxEmitter.emit('sfx:item-pick')
    setMovingNode(node)
    clearSelection()
  }, [node, setMovingNode, clearSelection])

  const handleDuplicate = useCallback(() => {
    if (isMovableNode(node)) duplicateNodeAndPickUp(node)
  }, [node])

  const handleDelete = useCallback(() => {
    if (!node) return
    const origin = captureElementActionOrigin([node.id])
    sfxEmitter.emit('sfx:item-delete')
    deleteByHand([node.id])
    clearSelection()
    completeElementAction(origin)
  }, [node, clearSelection])

  if (!(node || isReference)) return null

  const display = getNodeDisplay(node, i18n)

  return (
    <>
      {node && (
        <MobileSelectionBar
          node={node}
          onDelete={handleDelete}
          onDuplicate={isNodeDuplicable(node) ? handleDuplicate : undefined}
          onEdit={() => setIsSheetOpen((v) => !v)}
          onMove={isMoveLocked(node) ? undefined : handleMove}
        />
      )}
      <MobilePanelSheet
        icon={display.icon}
        onClose={() => setIsSheetOpen(false)}
        open={isSheetOpen}
        title={display.label}
      >
        {panel}
      </MobilePanelSheet>
    </>
  )
}

function MobileMultiPanelLayer({
  breakdown,
  panel,
  type,
}: {
  breakdown: string
  panel: React.ReactNode
  type: string | null
}) {
  const i18n = usePascalI18n()
  const [isSheetOpen, setIsSheetOpen] = useState(false)
  const display = type ? getTypeDisplay(type, i18n) : { icon: '/icons/select.webp', label: i18n._({ id: 'editor.panels.panelManager.selection', message: 'Selection' }) }
  const title = breakdown || display.label

  useEffect(() => {
    setIsSheetOpen(false)
  }, [breakdown])

  return (
    <>
      <MobileSelectionBar
        icon={display.icon}
        label={title}
        node={null}
        onDelete={() => deleteSelection()}
        onDuplicate={() => duplicateSelectionAndPickUp()}
        onEdit={() => setIsSheetOpen((v) => !v)}
        onMove={() => startGroupPickUp()}
      />
      <MobilePanelSheet
        icon={display.icon}
        onClose={() => setIsSheetOpen(false)}
        open={isSheetOpen}
        title={title}
      >
        {panel}
      </MobilePanelSheet>
    </>
  )
}

export function PanelManager({
  inspectorFooter,
  multiSelectionFooter,
}: {
  inspectorFooter?: React.ReactNode
  multiSelectionFooter?: React.ReactNode
}) {
  const isMobile = useIsMobile()
  const room = useSelectedRoom()
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const selectedZoneId = useViewer((s) => s.selection.zoneId)
  const setSelection = useViewer((s) => s.setSelection)
  const selectedReferenceId = useEditor((s) => s.selectedReferenceId)
  const readOnly = useScene((s) => s.readOnly)
  // Only subscribe to the *type* of the single-selected node — string primitive
  // so we don't re-render on unrelated scene mutations.
  const selectedNodeType = useScene((s) => {
    if (selectedIds.length !== 1) return null
    const id = selectedIds[0]
    return id ? (s.nodes[id as AnyNodeId]?.type ?? null) : null
  })
  const selectedNode = useScene((s) => {
    if (selectedIds.length !== 1) return null
    const id = selectedIds[0]
    return id ? (s.nodes[id as AnyNodeId] ?? null) : null
  })
  const homogeneousType = useScene((s) =>
    selectedIds.length > 1 ? resolveHomogeneousSelection(selectedIds, s.nodes) : null,
  )
  const multiBreakdown = useScene((s) =>
    selectedIds.length > 1
      ? formatSelectionBreakdown(selectedIds.map((id) => s.nodes[id as AnyNodeId]?.type))
      : '',
  )

  // A room reached as a zone (a unit's member, a zone kept by a route that is not
  // room-first) still gets the room panel.
  const panelZoneId =
    selectedIds.length === 0
      ? selectedZoneId
      : selectedNodeType === 'zone'
        ? (selectedIds[0] ?? null)
        : null
  const zoneRoom = useZoneRoom(panelZoneId)

  // Node and reference selection are mutually exclusive: selecting a guide
  // clears the node selection (handleGuideSelect), but node selection never
  // cleared a lingering reference — so clicking a wall with a floorplan
  // selected kept showing the reference panel. Clear the stale reference the
  // moment a scene selection appears.
  const setSelectedReferenceId = useEditor((s) => s.setSelectedReferenceId)
  useEffect(() => {
    if (selectedIds.length > 0 || selectedZoneId || room) {
      setSelectedReferenceId(null)
    }
  }, [selectedIds, selectedZoneId, room, setSelectedReferenceId])

  // A raised, sunken or mezzanine room's plate is that room's floor: selecting it selects the room.
  const plateRoomKey = useScene((s) => {
    const node = selectedIds.length === 1 ? s.nodes[selectedIds[0] as AnyNodeId] : null
    const plate = plateRoom(node && 'plateRole' in node ? node : null)
    return plate ? `${plate.levelId} ${plate.zoneId}` : ''
  })
  useEffect(() => {
    if (!plateRoomKey) return
    const [levelId, zoneId] = plateRoomKey.split(' ') as [string, string]
    setSelection({ selectedIds: [] })
    useEditor.getState().selectRoom({ levelId, zoneId })
  }, [plateRoomKey, setSelection])

  // What the card shows, for its Collections section: a room is its zone.
  const inspectedKey =
    room && selectedIds.length === 0
      ? room.zoneId
      : panelZoneId && zoneRoom
        ? panelZoneId
        : selectedReferenceId
          ? ''
          : selectedIds.length === 0
            ? (selectedZoneId ?? '')
            : selectedIds.join(',')
  const inspectedIds = useMemo(
    () => (inspectedKey ? (inspectedKey.split(',') as AnyNodeId[]) : []),
    [inspectedKey],
  )

  if (!shouldShowEditingControls(readOnly)) return null

  return (
    <InspectedNodesContext.Provider value={inspectedIds}>
      {renderPanel()}
    </InspectedNodesContext.Provider>
  )

  function renderPanel() {
    if (room && selectedIds.length === 0) return <RoomPanel room={room} />
    if (selectedNodeType === 'floor-opening' && selectedIds[0])
      return <FloorOpeningPanel key={selectedIds[0]} openingId={selectedIds[0]} />
    if (zoneRoom && panelZoneId) {
      const closeZone = () => setSelection({ selectedIds: [], zoneId: null })
      return zoneRoom.record ? (
        <RoomPanel onClose={closeZone} room={zoneRoom.record} />
      ) : (
        <OpenRoomPanel key={panelZoneId} onClose={closeZone} zoneId={panelZoneId} />
      )
    }

    if (isMobile) {
      if (selectedReferenceId) {
        return <MobilePanelLayer isReference={true} node={null} panel={<ReferencePanel />} />
      }
      if (selectedIds.length > 1) {
        return (
          <MobileMultiPanelLayer
            breakdown={multiBreakdown}
            panel={
              homogeneousType ? (
                <MultiParametricInspector footer={multiSelectionFooter} />
              ) : (
                <MultiSelectionPanel footer={multiSelectionFooter} />
              )
            }
            type={homogeneousType}
          />
        )
      }
      return (
        <MobilePanelLayer
          isReference={false}
          node={selectedNode}
          panel={panelForNode(selectedNode)}
        />
      )
    }

    // Show reference panel if a reference is selected
    if (selectedReferenceId) {
      return <ReferencePanel />
    }

    if (selectedZoneId && selectedIds.length === 0) {
      return (
        <ParametricInspector
          footer={inspectorFooter}
          key={selectedZoneId}
          nodeId={selectedZoneId as AnyNodeId}
          onClose={() => setSelection({ zoneId: null })}
        />
      )
    }

    // Multi-selection: parametric inspector when every resolved id shares a type,
    // otherwise the actions-only panel. Mobile uses the same panels in a sheet.
    if (selectedIds.length > 1) {
      if (homogeneousType) {
        return <MultiParametricInspector footer={multiSelectionFooter} />
      }
      return <MultiSelectionPanel footer={multiSelectionFooter} />
    }

    return panelForNode(selectedNode, inspectorFooter)
  }
}
