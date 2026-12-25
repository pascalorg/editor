'use client'

import {
  type AnyNode,
  type AnyNodeId,
  collectionIdsOf,
  getWallMidpointHandlePoint,
  isNodeDuplicable,
  nodeRegistry,
  useLiveNodeOverrides,
  usePascalI18n,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useReducedMotion } from '../../hooks/use-reduced-motion'
import { resolveMoveActionNode } from '../../lib/direct-manipulation'
import { deleteByHand } from '../../lib/edit-consent'
import { getFloorplanNodeExtension } from '../../lib/floorplan/floorplan-extension'
import {
  createFreshPlacementSubtree,
  duplicatesAsFreshSubtree,
  prepareFreshPlacementRootDuplicate,
} from '../../lib/fresh-planar-placement'
import { putAway } from '../../lib/in-hand'
import { resolveOverlayPolicy } from '../../lib/interaction/overlay-policy'
import { curveReshapeScope } from '../../lib/interaction/scope'
import { duplicateWithoutMove, registryMoveDisabled } from '../../lib/node-action-movement'
import { subjectInSentence, useNodeSubject } from '../../lib/node-subject'
import { sfxEmitter } from '../../lib/sfx-bus'
import useEditor from '../../store/use-editor'
import useInteractionScope from '../../store/use-interaction-scope'
import { NodeActionMenu } from '../editor/node-action-menu'
import { QuickActionRow } from '../editor/quick-action-row'
import { startZoneRoomTransform } from '../editor/room-controls'

/** How far the menu stands above its anchor, and how close to it a handle can still be grabbed. */
const MENU_GAP = 32
const HANDLE_CLEARANCE = 14

/**
 * Floating Move / Duplicate / Delete buttons that appear above the
 * selected registered kind in the floor plan view.
 *
 * Lives outside the floorplan-panel.tsx monolith. Reads selection from
 * `useViewer`, finds the rendered `[data-node-id]` <g> inside the floor
 * plan scene, polls its bounding rect via rAF while open, and portals
 * an HTML overlay positioned at the top of the bounding box.
 *
 * Buttons:
 *  - Move: sets `movingNode` in useEditor. Enabled when the kind has
 *    `capabilities.movable`, `def.floorplanMoveTarget`, OR
 *    `def.affordanceTools.move` (slab / ceiling). The
 *    `<FloorplanRegistryMoveOverlay>` / dispatcher picks the right path.
 *    Walls are excluded — their move is reached via the side-arrow
 *    handles emitted from `def.floorplan`, not via a menu button.
 *  - Curve (wall only): enters curve reshape mode. The selected wall's
 *    midpoint curve handle remains visible so it can be dragged in plan.
 *  - Hole and cut actions of a slab or ceiling come from its `quickActions`, as in 3D.
 *  - Duplicate: creates a fresh subtree when the kind opts in, otherwise a
 *    root-only copy, then hands that real draft to the placement cursor.
 *  - Delete: calls `deleteNode(id)`. Cascade is handled by the registry's
 *    `relations.cascadeDelete` if declared on the def.
 *
 */
export function FloorplanRegistryActionMenu() {
  const reducedMotion = useReducedMotion()
  // Sole selection only — a multi-selection gets the group menu
  // (`FloorplanGroupActionMenu`), whose actions target the whole selection.
  const selectedId = useViewer((s) =>
    s.selection.selectedIds.length === 1 ? s.selection.selectedIds[0] : undefined,
  ) as AnyNodeId | undefined
  const i18n = usePascalI18n()
  const subject = useNodeSubject(selectedId)
  // As over the 3D view: gone during any gesture, whose own labels it would cover.
  const idle = useInteractionScope(
    (s) => resolveOverlayPolicy(s.scope).conflictingControls === 'shown',
  )
  const setMovingNode = useEditor((s) => s.setMovingNode)
  const setMovingNodeOrigin = useEditor((s) => s.setMovingNodeOrigin)
  // Gate on floorplan hover so this 2D menu never coexists with the 3D
  // FloatingActionMenu in split view — that menu hides while the floorplan
  // is hovered, so this one must only show then. Mirrors the legacy
  // FloorplanActionMenuLayer guard. Without it a registry kind (e.g. a
  // duct) shows two Duplicate buttons whenever the pointer is outside the
  // 2D panel.
  const isFloorplanHovered = useEditor((s) => s.isFloorplanHovered)

  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)

  // Only show for registered kinds (skip legacy kinds — they have their
  // own FloorplanActionMenuLayer entries).
  const selectedKind = useScene((s) => (selectedId ? (s.nodes[selectedId]?.type ?? null) : null))
  const canCurve = useScene((s) => {
    if (!selectedId) return false
    const selectedNode = s.nodes[selectedId]
    if (!selectedNode) return false
    const definition = nodeRegistry.forNode(selectedNode)
    const canCurveNode = getFloorplanNodeExtension(definition)?.actionMenu?.canCurve
    return (
      !!definition?.floorplanAffordances?.curve &&
      !!canCurveNode?.({
        node: selectedNode as never,
        nodes: s.nodes,
      })
    )
  })
  const def =
    useScene((s) =>
      selectedId ? nodeRegistry.forNode(s.nodes[selectedId] ?? { type: '' }) : null,
    ) ?? null
  const isRegistryKind = !!def
  const isVisible =
    isRegistryKind && def?.presentation?.actionMenu !== false && idle && isFloorplanHovered
  const isWall = selectedKind === 'wall'
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!(isVisible && selectedId)) {
      setPosition(null)
      return
    }
    let raf = 0
    const tick = () => {
      raf = requestAnimationFrame(tick)
      const sceneEl = document.querySelector('[data-floorplan-scene]') as SVGGElement | null
      const svgEl = sceneEl?.ownerSVGElement ?? null
      const ctm = sceneEl?.getScreenCTM() ?? null
      if (!(sceneEl && svgEl && ctm)) {
        setPosition(null)
        return
      }

      // Walls: anchor at the wall midpoint in screen space so the menu
      // sits over the centre of the wall (not the top of its screen-axis
      // bounding box). Menu itself stays horizontal. Read live overrides
      // too so the anchor tracks the wall during side-arrow / endpoint
      // drags. For curved walls `getWallMidpointHandlePoint` returns the
      // apex point on the arc at t=0.5, matching what the renderer draws.
      if (isWall) {
        const sceneNode = useScene.getState().nodes[selectedId] as WallNode | undefined
        if (!sceneNode) {
          setPosition(null)
          return
        }
        const overrides = useLiveNodeOverrides.getState().get(selectedId) as
          | Partial<WallNode>
          | undefined
        const wall = (overrides ? { ...sceneNode, ...overrides } : sceneNode) as WallNode
        const planMid = getWallMidpointHandlePoint(wall)
        const toScreen = (x: number, y: number) => {
          const point = svgEl.createSVGPoint()
          point.x = x
          point.y = y
          return point.matrixTransform(ctm)
        }
        const { x: left, y: middle } = toScreen(planMid.x, planMid.y)
        // On a short steep wall the menu over the middle would cover the upper end's handle: it
        // goes above that end instead.
        const menu = menuRef.current?.getBoundingClientRect()
        let top = middle
        for (const end of [wall.start, wall.end]) {
          const { x, y } = toScreen(end[0], end[1])
          if (
            menu &&
            Math.abs(x - left) < menu.width / 2 + HANDLE_CLEARANCE &&
            y < middle - MENU_GAP + HANDLE_CLEARANCE &&
            y > middle - MENU_GAP - menu.height - HANDLE_CLEARANCE
          )
            top = y
        }
        setPosition({ left, top })
        return
      }

      const el = sceneEl.querySelector(`[data-node-id="${selectedId}"]`) as SVGGElement | null
      if (el) {
        const rect = el.getBoundingClientRect()
        setPosition({ left: rect.left + rect.width / 2, top: rect.top })
      } else {
        setPosition(null)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [isVisible, selectedId, isWall])

  if (!(isVisible && selectedId && position && def)) return null

  const node = useScene.getState().nodes[selectedId]
  if (!node) return null

  // Move button is enabled when any of:
  //   - `capabilities.movable` (generic translate-on-XZ — shelf / spawn / fence)
  //   - `def.floorplanMoveTarget` (anchor-aware 2D — door / window / item)
  //   - `def.affordanceTools.move` (a kind-owned 3D mover)
  // From the menu's perspective all three are "this kind can move from
  // the floor plan." The `MoveTool` dispatcher resolves the right path.
  const canMove =
    !registryMoveDisabled(node) &&
    (!!def.capabilities.movable || !!def.floorplanMoveTarget || !!def.affordanceTools?.move)
  const canDuplicate = isNodeDuplicable(node)
  const canDelete = def.capabilities.deletable !== false

  const handleMove = () => {
    if (startZoneRoomTransform(node, 'move')) return
    sfxEmitter.emit('sfx:item-pick')
    const sceneNodes = useScene.getState().nodes
    setMovingNode(resolveMoveActionNode(node, sceneNodes) as never)
    // 2D-owned move: `FloorplanRegistryMoveOverlay` runs the whole gesture.
    // Mark the origin (after `setMovingNode`, which resets it to null) so
    // `ToolManager` keeps the 3D affordance mover from also adopting the node
    // and reverting it on unmount. Mirrors the orange move-dot path.
    setMovingNodeOrigin('2d')
    // Match the legacy 3D `floating-action-menu`: clear selection so
    // selection-gated affordances unmount during the drag. Specifically
    // the slab / ceiling boundary editor (`ToolManager` shows it when
    // `selectedSlabId !== undefined`) would otherwise stay visible
    // and render its vertex / edge handles on top of the moving mesh
    // in split-view 3D. The move overlay reads `movingNode`, not the
    // selection, so clearing it doesn't disturb the move itself; the
    // commit path re-selects the node when it ends.
    useViewer.getState().setSelection({ selectedIds: [] })
  }

  const handleCurve = () => {
    if (!canCurve) return
    sfxEmitter.emit('sfx:item-pick')
    useInteractionScope.getState().begin(curveReshapeScope(node.id))
  }

  const handleDuplicate = () => {
    if (!node.parentId) return
    putAway()
    if (startZoneRoomTransform(node, 'duplicate')) return
    sfxEmitter.emit('sfx:item-pick')
    if (registryMoveDisabled(node)) {
      try {
        const id = duplicateWithoutMove(node)
        if (id) useViewer.getState().setSelection({ selectedIds: [id] })
      } catch (error) {
        console.error('Failed to duplicate node', error)
      }
      return
    }
    useScene.temporal.getState().pause()
    let draftId: AnyNodeId | null = null
    try {
      if (duplicatesAsFreshSubtree(node as AnyNode)) {
        draftId = createFreshPlacementSubtree(node.id as AnyNodeId)
        const draft = draftId ? useScene.getState().nodes[draftId] : null
        if (!draft) return
        setMovingNode(draft as never)
      } else {
        const cloned = prepareFreshPlacementRootDuplicate(node as AnyNode)
        const parsed = def.schema.parse(cloned) as AnyNode
        draftId = parsed.id as AnyNodeId
        useScene.getState().createNodes([
          {
            node: parsed,
            parentId: node.parentId as AnyNodeId,
            collectionIds: collectionIdsOf(useScene.getState().collections, node.id),
          },
        ])
        setMovingNode(parsed as never)
      }
      setMovingNodeOrigin('2d')
      useViewer.getState().setSelection({ selectedIds: [] })
    } catch (error) {
      if (draftId && useScene.getState().nodes[draftId]) {
        useScene.getState().deleteNode(draftId)
      }
      console.error('Failed to duplicate node', error)
    } finally {
      useScene.temporal.getState().resume()
    }
  }

  const handleDelete = () => {
    sfxEmitter.emit('sfx:item-delete')
    deleteByHand([selectedId])
    useViewer.getState().setSelection({ selectedIds: [] })
  }

  return createPortal(
    <div
      className="pointer-events-none fixed z-30 flex w-max flex-col items-center"
      ref={menuRef}
      style={{
        left: position.left,
        top: position.top,
        transform: `translate(-50%, calc(-100% - ${MENU_GAP}px))`,
      }}
    >
      <NodeActionMenu
        onCurve={canCurve ? handleCurve : undefined}
        onDelete={canDelete ? handleDelete : undefined}
        onDuplicate={canDuplicate ? handleDuplicate : undefined}
        onMove={canMove ? handleMove : undefined}
        onPointerDown={(event) => event.stopPropagation()}
        onPointerUp={(event) => event.stopPropagation()}
        subject={subject ? subjectInSentence(subject, i18n) : undefined}
      />
      <QuickActionRow nodeId={selectedId} />
    </div>,
    document.body,
  )
}
