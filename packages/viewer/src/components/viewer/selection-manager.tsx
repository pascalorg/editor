'use client'
import {
  type AnyNode,
  type AnyNodeId,
  type BuildingNode,
  type ColumnNode,
  emitter,
  getSelectableKinds,
  type ItemNode,
  isNativeColumn,
  isNativeSlab,
  isNativeWall,
  type LevelNode,
  type NodeEvent,
  nodeCrossesLevel,
  pointInPolygon,
  resolveSelectionProxyId,
  sceneRegistry,
  useNodes,
  useRegistryVersion,
  type WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import { Vector3 } from 'three'
import { liveFrameNodes } from '../../lib/element-group-transform'
import { selectionClickAllowed } from '../../lib/pointer-gesture'
import useViewer from '../../store/use-viewer'
import { useViewerEngine } from './viewer-island'

const tempWorldPos = new Vector3()

// Tolerance for edge detection (in meters)
const EDGE_TOLERANCE = 0.5

// Hardcoded kinds the viewer's selection manager knows about. Registry kinds
// (any NodeDefinition with `capabilities.selectable`) are merged in at
// runtime via getSelectableKinds() — Phase 6 collapses this into a single
// registry-driven list.
type SelectableNodeType =
  | 'building'
  | 'level'
  | 'zone'
  | 'wall'
  | 'fence'
  | 'window'
  | 'door'
  | 'column'
  | 'item'
  | 'slab'
  | 'ceiling'
  | 'roof'
  | 'roof-segment'
  | (string & {})

// Expand polygon outward by a small amount to include items on edges
const expandPolygon = (polygon: [number, number][], tolerance: number): [number, number][] => {
  if (polygon.length < 3) return polygon

  // Calculate centroid
  let cx = 0,
    cz = 0
  for (const [x, z] of polygon) {
    cx += x
    cz += z
  }
  cx /= polygon.length
  cz /= polygon.length

  // Expand each point outward from centroid
  return polygon.map(([x, z]) => {
    const dx = x - cx
    const dz = z - cz
    const len = Math.sqrt(dx * dx + dz * dz)
    if (len === 0) return [x, z] as [number, number]
    const scale = (len + tolerance) / len
    return [cx + dx * scale, cz + dz * scale] as [number, number]
  })
}

// Check if point is in polygon with tolerance for edges
const pointInPolygonWithTolerance = (
  x: number,
  z: number,
  polygon: [number, number][],
): boolean => {
  // First try exact check
  if (pointInPolygon(x, z, polygon)) return true
  // Then try with expanded polygon for edge tolerance
  const expanded = expandPolygon(polygon, EDGE_TOLERANCE)
  return pointInPolygon(x, z, expanded)
}

interface SelectionStrategy {
  types: SelectableNodeType[]
  handleClick: (node: AnyNode, nativeEvent?: MouseEvent) => void
  handleDeselect: () => void
  isValid: (node: AnyNode) => boolean
}

const isNodeOnLevel = (node: AnyNode, levelId: string): boolean => {
  const nodes = liveFrameNodes()
  if (nodeCrossesLevel(node, levelId, nodes)) return true
  const seen = new Set<string>()
  let parentId = node.parentId
  while (parentId && !seen.has(parentId)) {
    if (parentId === levelId) return true
    seen.add(parentId)
    parentId = nodes[parentId as AnyNodeId]?.parentId ?? null
  }
  return false
}

// Check if a node is on the selected level and within the selected zone's polygon
const isNodeInZone = (node: AnyNode, levelId: string, zoneId: string): boolean => {
  const nodes = liveFrameNodes()
  const zone = nodes[zoneId as keyof typeof nodes] as ZoneNode | undefined
  if (!zone?.polygon?.length) return false

  // First check: node must be on the same level (directly or via wall)
  if (!isNodeOnLevel(node, levelId)) return false

  // Use world position from scene registry for accurate polygon check
  const object3D = sceneRegistry.nodes.get(node.id)
  if (object3D) {
    object3D.getWorldPosition(tempWorldPos)
    return pointInPolygonWithTolerance(tempWorldPos.x, tempWorldPos.z, zone.polygon)
  }

  // Fallback to node data if 3D object not available
  if (node.type === 'item') {
    const item = node as ItemNode
    return pointInPolygonWithTolerance(item.position[0], item.position[2], zone.polygon)
  }

  if (isNativeColumn(node)) {
    const column = node as ColumnNode
    return pointInPolygonWithTolerance(column.position[0], column.position[2], zone.polygon)
  }

  if (isNativeWall(node)) {
    const wall = node as WallNode
    const startIn = pointInPolygonWithTolerance(wall.start[0], wall.start[1], zone.polygon)
    const endIn = pointInPolygonWithTolerance(wall.end[0], wall.end[1], zone.polygon)
    return startIn || endIn
  }

  if (node.type === 'fence') {
    const fence = node as { start: [number, number]; end: [number, number] }
    const startIn = pointInPolygonWithTolerance(fence.start[0], fence.start[1], zone.polygon)
    const endIn = pointInPolygonWithTolerance(fence.end[0], fence.end[1], zone.polygon)
    return startIn || endIn
  }

  if (isNativeSlab(node) || node.type === 'ceiling') {
    const poly = (node as { polygon: [number, number][] }).polygon
    if (!poly?.length) return false
    // Check if any point of the node's polygon is in the zone (with tolerance)
    for (const [px, pz] of poly) {
      if (pointInPolygonWithTolerance(px, pz, zone.polygon)) return true
    }
    // Check if any point of the zone is in the node's polygon
    for (const [zx, zz] of zone.polygon) {
      if (pointInPolygon(zx, zz, poly)) return true
    }
    return false
  }

  if (node.type === 'roof' || node.type === 'roof-segment') {
    // Roofs on the same level are valid when zone is selected
    return true
  }

  return false
}

const getStrategy = (): SelectionStrategy | null => {
  const { buildingId, levelId, zoneId } = useViewer.getState().selection

  const computeNextIds = (nodeId: string, selectedIds: string[], event?: any): string[] => {
    const isMeta = event?.metaKey || event?.nativeEvent?.metaKey
    const isCtrl = event?.ctrlKey || event?.nativeEvent?.ctrlKey
    // Shift toggles membership like Cmd/Ctrl.
    const isShift = event?.shiftKey || event?.nativeEvent?.shiftKey

    if (isMeta || isCtrl || isShift) {
      if (selectedIds.includes(nodeId)) {
        return selectedIds.filter((id) => id !== nodeId)
      }
      return [...selectedIds, nodeId]
    }

    return [nodeId]
  }

  // No building selected -> can select buildings
  if (!buildingId) {
    return {
      types: ['building'],
      handleClick: (node) => {
        useViewer.getState().setSelection({ buildingId: (node as BuildingNode).id })
      },
      handleDeselect: () => {
        // Nothing to deselect at root level
      },
      isValid: (node) => node.type === 'building',
    }
  }

  // Building selected, no level -> can select levels
  if (!levelId) {
    return {
      types: ['level'],
      handleClick: (node) => {
        useViewer.getState().setSelection({ levelId: (node as LevelNode).id })
      },
      handleDeselect: () => {
        useViewer.getState().setSelection({ buildingId: null })
      },
      isValid: (node) => node.type === 'level',
    }
  }

  // Level selected, no zone -> can select zones (only zones on the selected level)
  if (!zoneId) {
    return {
      types: ['zone'],
      handleClick: (node) => {
        useViewer.getState().setSelection({ zoneId: (node as ZoneNode).id })
      },
      handleDeselect: () => {
        useViewer.getState().setSelection({ levelId: null })
      },
      isValid: (node) => node.type === 'zone' && node.parentId === levelId,
    }
  }

  // Zone selected -> can select/hover contents (walls, items, columns, slabs, ceilings, roofs, windows, doors)
  return {
    types: [
      'wall',
      'fence',
      'item',
      'column',
      'slab',
      'ceiling',
      'roof',
      'roof-segment',
      'window',
      'door',
      ...getSelectableKinds(),
    ],
    handleClick: (node, nativeEvent) => {
      let nodeToSelect = node
      if (node.type === 'roof-segment' && node.parentId) {
        const parentNode = liveFrameNodes()[node.parentId as AnyNodeId]
        if (parentNode && parentNode.type === 'roof') {
          nodeToSelect = parentNode
        }
      }

      const { selectedIds } = useViewer.getState().selection
      const proxyId = resolveSelectionProxyId(
        nodeToSelect,
        liveFrameNodes() as Record<string, AnyNode | undefined>,
      )
      useViewer
        .getState()
        .setSelection({ selectedIds: computeNextIds(proxyId, selectedIds, nativeEvent) })
    },
    handleDeselect: () => {
      const { selectedIds } = useViewer.getState().selection
      // If items are selected, deselect them first; otherwise go back to level
      if (selectedIds.length > 0) {
        useViewer.getState().setSelection({ selectedIds: [] })
      } else {
        useViewer.getState().setSelection({ zoneId: null })
      }
    },
    isValid: (node) => {
      const validTypes = [
        'wall',
        'fence',
        'item',
        'column',
        'slab',
        'ceiling',
        'roof',
        'roof-segment',
        'window',
        'door',
        ...getSelectableKinds(),
      ]
      if (!validTypes.includes(node.type)) return false
      return isNodeInZone(node, levelId, zoneId)
    },
  }
}

export const SelectionManager = () => {
  const _selection = useViewer((s) => s.selection)
  const clickHandledRef = useRef(false)
  // Plugin kinds register AFTER mount (async dynamic-import discovery) —
  // re-derive the `getSelectableKinds()` subscription list when they land.
  const registryVersion = useRegistryVersion()

  useEffect(() => {
    // re-subscribe when plugin kinds register after mount (async plugin load)
    void registryVersion
    const onEnter = (event: NodeEvent) => {
      // Walkthrough is camera-only: first-person controls own hover for the
      // interactable target, and pointer lock keeps raycasting from a frozen cursor.
      if (useViewer.getState().walkthroughMode) return
      const strategy = getStrategy()
      if (!strategy) return
      // Ceilings are selected via their floor-plan helper and the
      // boundary-editor vertex handles, never via a direct 3D click on
      // the polygon. Skipping selection routing here means a click on a
      // ceiling falls through to the item / wall / floor below it.
      if (event.node.type === 'ceiling') return
      if (strategy.isValid(event.node)) {
        event.stopPropagation()
        if (isNativeSlab(event.node)) {
          useViewer.getState().setHoveredId(null)
          return
        }
        useViewer
          .getState()
          .setHoveredId(
            resolveSelectionProxyId(
              event.node,
              liveFrameNodes() as Record<string, AnyNode | undefined>,
            ),
            event.subId,
          )
      }
    }

    const onLeave = (event: NodeEvent) => {
      if (useViewer.getState().walkthroughMode) return
      const strategy = getStrategy()
      if (!strategy) return
      if (event.node.type === 'ceiling') return
      if (strategy.isValid(event.node)) {
        event.stopPropagation()
        const targetId = resolveSelectionProxyId(
          event.node,
          liveFrameNodes() as Record<string, AnyNode | undefined>,
        )
        if (useViewer.getState().hoveredId === targetId) {
          useViewer.getState().setHoveredId(null)
        }
      }
    }

    const onClick = (event: NodeEvent) => {
      if (useViewer.getState().walkthroughMode) return
      const strategy = getStrategy()
      if (!strategy) return
      if (event.node.type === 'ceiling') return
      if (!strategy.isValid(event.node)) return

      event.stopPropagation()
      clickHandledRef.current = true
      strategy.handleClick(event.node, event.nativeEvent as unknown as MouseEvent)
      // Clear hover immediately after clicking on building/level/zone
      useViewer.getState().setHoveredId(null)
    }

    // Subscribe to all node types. Hardcoded kinds + registry-supplied kinds
    // (any NodeDefinition declaring `capabilities.selectable`). Phase 6
    // collapses these into a single registry-driven list.
    const allTypes: SelectableNodeType[] = [
      'building',
      'level',
      'zone',
      'wall',
      'fence',
      'item',
      'column',
      'slab',
      'ceiling',
      'roof',
      'roof-segment',
      'window',
      'door',
    ]
    const registryKinds = getSelectableKinds().filter(
      (k) => !(allTypes as readonly string[]).includes(k),
    ) as SelectableNodeType[]
    const subscribedKinds = [...allTypes, ...registryKinds]

    for (const type of subscribedKinds) {
      emitter.on(`${type}:enter` as any, onEnter as any)
      emitter.on(`${type}:leave` as any, onLeave as any)
      emitter.on(`${type}:click` as any, onClick as any)
    }

    return () => {
      for (const type of subscribedKinds) {
        emitter.off(`${type}:enter` as any, onEnter as any)
        emitter.off(`${type}:leave` as any, onLeave as any)
        emitter.off(`${type}:click` as any, onClick as any)
      }
    }
  }, [registryVersion])

  return (
    <>
      <PointerMissedHandler clickHandledRef={clickHandledRef} />
      <OutlinerSync />
    </>
  )
}

const PointerMissedHandler = ({
  clickHandledRef,
}: {
  clickHandledRef: React.MutableRefObject<boolean>
}) => {
  const gl = useThree((s) => s.gl)

  useEffect(() => {
    const handleClick = (event: MouseEvent) => {
      // Only handle left clicks
      const viewerState = useViewer.getState()
      if (!selectionClickAllowed(viewerState.cameraDragging, viewerState.inputDragging)) return
      if (viewerState.walkthroughMode) return
      if (event.button !== 0) return

      // Use requestAnimationFrame to check after R3F event handlers
      requestAnimationFrame(() => {
        if (clickHandledRef.current) {
          clickHandledRef.current = false
          return
        }

        // Click was not handled by any 3D object -> deselect
        const strategy = getStrategy()
        if (strategy) {
          strategy.handleDeselect()
          useViewer.getState().setHoveredId(null)
        }
      })
    }

    const canvas = gl.domElement
    canvas.addEventListener('click', handleClick)

    return () => {
      canvas.removeEventListener('click', handleClick)
    }
  }, [gl, clickHandledRef])

  return null
}

/** Fills the outline's object lists; reruns only when the outlined ids or their nodes change. */
export const OutlinerSync = () => {
  const engine = useViewerEngine()
  const selectedSubId = useViewer((s) => s.selectedSubId)
  const hoveredSubId = useViewer((s) => s.hoveredSubId)
  const selection = useViewer((s) => s.selection)
  const externalSelectedIds = useViewer((s) => s.externalSelectedIds)
  const hoveredId = useViewer((s) => s.hoveredId)
  const pointedIds = useViewer((s) => s.pointedIds)
  const outliner = useViewer((s) => s.outliner)
  const geometryRevision = useViewer((s) => s.geometryRevision)
  const ids = useMemo(
    () => [
      ...new Set([
        ...selection.selectedIds,
        ...externalSelectedIds,
        ...pointedIds,
        ...(hoveredId ? [hoveredId] : []),
      ]),
    ],
    [selection, externalSelectedIds, pointedIds, hoveredId],
  )
  const outlinedNodes = useNodes(ids)
  const nodes = useMemo(
    () => Object.fromEntries(ids.map((id, index) => [id, outlinedNodes[index]])),
    [ids, outlinedNodes],
  )

  useEffect(() => {
    void geometryRevision
    // Sync selected objects
    outliner.selectedObjects.length = 0
    for (const id of new Set([...selection.selectedIds, ...externalSelectedIds])) {
      const node = nodes[id as AnyNodeId]
      if (isNativeSlab(node)) continue
      const part = selectedSubId?.startsWith(id)
        ? engine?.compiler.outline(selectedSubId)
        : undefined
      // A part that is not drawn on its own (a curtain wall's panel) leaves the whole outlined.
      const compiled = part?.length ? part : (engine?.compiler.outline(id) ?? [])
      if (compiled.length) outliner.selectedObjects.push(...compiled)
      else {
        const obj = sceneRegistry.nodes.get(id)
        if (obj) outliner.selectedObjects.push(obj)
      }
    }

    // Sync hovered objects, then the ones a chat chip points at (Point and ask).
    outliner.hoveredObjects.length = 0
    if (hoveredId) {
      const hoveredNode = nodes[hoveredId as AnyNodeId]
      if (!isNativeSlab(hoveredNode)) {
        const compiled = engine?.compiler.outline(hoveredSubId ?? hoveredId) ?? []
        if (compiled.length) outliner.hoveredObjects.push(...compiled)
        else {
          const obj = sceneRegistry.nodes.get(hoveredId)
          if (obj) outliner.hoveredObjects.push(obj)
        }
      }
    }
    for (const id of new Set(pointedIds)) {
      if (nodes[id as AnyNodeId]?.type === 'slab') continue
      const obj = sceneRegistry.nodes.get(id)
      if (obj && !outliner.hoveredObjects.includes(obj)) outliner.hoveredObjects.push(obj)
    }
  }, [
    engine,
    selectedSubId,
    hoveredSubId,
    selection,
    externalSelectedIds,
    hoveredId,
    pointedIds,
    outliner,
    nodes,
    geometryRevision,
  ])

  return null
}
