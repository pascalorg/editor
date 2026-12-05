'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  createSceneApi,
  emitter,
  type FenceNode,
  getActiveRoofHeight,
  getEffectiveNode,
  getWallCurveLength,
  getWallEffectiveHeightForNodes,
  getWallThickness,
  isCurvedWall,
  isDerivedNode,
  isNodeDuplicable,
  isRegistryMovable,
  isRegistrySelectable,
  isSplineFence,
  type NodeQuickAction,
  nodeRegistry,
  runAsSingleSceneHistoryStep,
  type SlabNode,
  sceneRegistry,
  summarizeSystemFor,
  useLiveNodeOverrides,
  usePascalI18n,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { useFrame } from '@react-three/fiber'
import { useCallback, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { useShallow } from 'zustand/react/shallow'
import { useReducedMotion } from '../../hooks/use-reduced-motion'
import { resolveMoveActionNode } from '../../lib/direct-manipulation'
import { getFloatingMenuScale } from '../../lib/floating-menu-scale'
import { resolveFloatingActionMenuVisibility } from '../../lib/interaction/overlay-policy'
import { curveReshapeScope, holeEditScope } from '../../lib/interaction/scope'
import { registryMoveDisabled } from '../../lib/node-action-movement'
import { subjectInSentence, useNodeSubject } from '../../lib/node-subject'
import { playBlockedQuickActionFeedback } from '../../lib/quick-action-feedback'
import { collectQuickActionNodeScope } from '../../lib/quick-action-nodes'
import { deleteSelectedSeparator } from '../../lib/room-structure-commands'
import { captureElementActionOrigin, completeElementAction } from '../../lib/room-zone-routing'
import { emitDeleteSFX, sfxEmitter } from '../../lib/sfx-bus'
import { cn } from '../../lib/utils'
import useEditor from '../../store/use-editor'
import useInteractionScope, {
  useActiveHandleDrag,
  useEndpointReshape,
  useIsCurveReshape,
} from '../../store/use-interaction-scope'
import { IconRefGlyph } from '../ui/icon-ref'
import { duplicateNodeAndPickUp } from './duplicate-node'
import { formatMeasurement, MeasurementPill } from './measurement-pill'
import { NodeActionMenu } from './node-action-menu'
import { startZoneRoomTransform } from './room-controls'

/**
 * A kind shows the system pill when it exposes typed ports — `def.ports`
 * is exactly what makes a node participate in the supply/return graph the
 * pill summarizes. Keeps the menu off a hand-maintained kind list.
 */
const hasPorts = (type: string) => nodeRegistry.get(type)?.ports != null

/**
 * A kind shows the rotation-axis pill when its R/T keyboard rotation
 * turns around a user-cyclable axis (`keyboardActions.axisCycling`) —
 * duct / pipe fittings with full 3D orientation.
 */
const hasAxisCycling = (type: string) =>
  nodeRegistry.get(type)?.keyboardActions?.axisCycling === true

const ALLOWED_TYPES = [
  'item',
  'door',
  'window',
  'elevator',
  'roof',
  'roof-segment',
  'stair',
  'stair-segment',
  'wall',
  'fence',
  'column',
  'slab',
  'ceiling',
  'spawn',
]
const DELETE_ONLY_TYPES: string[] = []
const HOLE_TYPES = ['slab', 'ceiling']

// World-space Y distance from a node's bbox top to the floating menu anchor.
// Per-type because in-world chrome above the node (height-resize arrows,
// measurement labels) varies in vertical reach.
// `EXTRA_MENU_LIFT` is a uniform global nudge — easier to tune one
// constant than to bump every per-type entry below.
const EXTRA_MENU_LIFT = 0.35
const MENU_Y_OFFSET_DEFAULT = 0.3
const MENU_Y_OFFSETS: Record<string, number> = {
  wall: 0.5,
  door: 0.6,
  window: 0.6,
  column: 0.6,
  // Fence: still clears the height-resize arrow (sits at fence.height +
  // 0.45) plus the chevron's visual size, but kept low so the menu sits
  // close to the fence rather than floating well above it.
  fence: 0.7,
  // Elevator: clears the cab-height arrow which sits above the SHAFT
  // top (resolved through level entries), so the menu floats above it.
  elevator: 0.9,
  stair: 0.2,
  'stair-stair': 1.1,
  'stair-landing': 0.9,
  // Slab: clears the height arrow that sits at elevation + 0.22 plus the
  // chevron's own visual reach, so the menu floats just above it.
  slab: 0.7,
  // Room: measured from the top of its walls, with a wall's clearance.
  zone: 0.5,
  // Ceiling: clears the upward height arrow that sits ~0.22 above the
  // ceiling plane, plus extra headroom so the menu doesn't crowd the
  // chevron at any zoom level.
  ceiling: 1.0,
  // Shelf: clears the height arrow that sits at shelf.height + 0.22
  // plus the chevron's visual reach.
  shelf: 0.6,
}

export function getMenuYOffset(node: AnyNode | null): number {
  if (!node) return MENU_Y_OFFSET_DEFAULT + EXTRA_MENU_LIFT
  // A window or door built from a script has a height arrow only when its script declares height.
  if (
    (node.type === 'door' || node.type === 'window') &&
    node.source &&
    !node.source.manifest.params.some((spec) => spec.id === 'height')
  ) {
    return MENU_Y_OFFSET_DEFAULT + EXTRA_MENU_LIFT
  }
  if (node.type === 'stair-segment') {
    return (MENU_Y_OFFSETS[`stair-${node.segmentType}`] ?? MENU_Y_OFFSET_DEFAULT) + EXTRA_MENU_LIFT
  }
  return (MENU_Y_OFFSETS[node.type] ?? MENU_Y_OFFSET_DEFAULT) + EXTRA_MENU_LIFT
}

function getAttributeVersion(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null | undefined,
): number {
  return attribute && 'version' in attribute && typeof attribute.version === 'number'
    ? attribute.version
    : 0
}

function SideAddGlyph({ direction }: { direction: 'left' | 'right' }) {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <rect x="8" y="7" width="9" height="10" rx="1.75" />
      <path d="M12.5 7v10" />
      {direction === 'left' ? (
        <>
          <path d="M6.5 12H2.75" />
          <path d="m5.5 9.75-2.75 2.25 2.75 2.25" />
        </>
      ) : (
        <>
          <path d="M17.5 12h3.75" />
          <path d="m18.5 9.75 2.75 2.25-2.75 2.25" />
        </>
      )}
    </svg>
  )
}

// Builtin string tokens map to the generic glyphs above; kind-owned marks
// arrive as IconRef objects and render through the shared IconRefGlyph.
function QuickActionIcon({ action }: { action: NodeQuickAction }) {
  const icon = action.icon
  if (!icon) return null
  if (typeof icon === 'object') return <IconRefGlyph icon={icon} size={14} />
  switch (icon) {
    case 'add-left':
      return <SideAddGlyph direction="left" />
    case 'add-right':
      return <SideAddGlyph direction="right" />
    default:
      return null
  }
}

function collectQuickActionNodes(
  nodes: Record<AnyNodeId, AnyNode>,
  selectedId: string | null,
): Record<AnyNodeId, AnyNode> | null {
  if (!selectedId) return null
  const selected = nodes[selectedId as AnyNodeId]
  const def = selected ? nodeRegistry.get(selected.type) : undefined
  if (!def?.quickActions) return null
  return collectQuickActionNodeScope(nodes, selectedId, def.quickActionNodeScope)
}

// Pooled scratch for the per-frame anchor recompute (see useFrame below) so a
// dragged node doesn't allocate a fresh Box3 + Vector3 every frame.
const _anchorBox = new THREE.Box3()
const _anchorCenter = new THREE.Vector3()

function getObjectGeometryKey(object: THREE.Object3D): string {
  const parts: string[] = []
  object.traverse((child) => {
    const geometry = (child as Partial<THREE.Mesh>).geometry
    if (!geometry) return

    parts.push(
      [
        geometry.id,
        getAttributeVersion(geometry.getAttribute('position')),
        getAttributeVersion(geometry.getIndex()),
      ].join(':'),
    )
  })
  return parts.join('|')
}

const _meshBox = new THREE.Box3()

/** The bounds of what renders: hidden objects and invisible-material hit boxes are skipped. */
function setFromVisibleMeshes(box: THREE.Box3, root: THREE.Object3D): void {
  box.makeEmpty()
  root.updateWorldMatrix(true, true)
  const visit = (object: THREE.Object3D) => {
    if (!object.visible) return
    const mesh = object as THREE.Mesh
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined
    const shown = Array.isArray(material) ? material.some((m) => m.visible) : material?.visible
    if (mesh.isMesh && shown && mesh.geometry) {
      mesh.geometry.computeBoundingBox()
      if (mesh.geometry.boundingBox) {
        box.union(_meshBox.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld))
      }
    }
    for (const child of object.children) visit(child)
  }
  visit(root)
}

function setNodeDerivedMenuAnchor(
  node: AnyNode,
  object: THREE.Object3D,
  target: THREE.Vector3,
): boolean {
  if (node.type !== 'roof-segment') return false

  const visualTop =
    node.wallHeight +
    getActiveRoofHeight(node) +
    Math.max(0, node.deckThickness ?? 0) +
    Math.max(0, node.shingleThickness ?? 0)

  target.set(0, visualTop, 0).applyMatrix4(object.matrixWorld)
  target.y += getMenuYOffset(node)
  return true
}

// Fence schema defaults — mirror packages/nodes/src/fence/definition.ts so the
// pill reads sensibly before an explicit height / thickness is set.
const FENCE_DEFAULT_HEIGHT = 1.8
const FENCE_DEFAULT_THICKNESS = 0.08

// Dimensions for the height-drag pill. Walls and fences both carry
// start/end/curveOffset, so getWallCurveLength covers length for either.
function getHeightPillDimensions(node: WallNode | FenceNode): {
  height: number
  length: number
  thickness: number
} {
  if (node.type === 'wall') {
    return {
      height: getWallEffectiveHeightForNodes(node, useScene.getState().nodes, 0),
      length: getWallCurveLength(node),
      thickness: getWallThickness(node),
    }
  }
  return {
    height: node.height ?? FENCE_DEFAULT_HEIGHT,
    length: getWallCurveLength(node),
    thickness: node.thickness ?? FENCE_DEFAULT_THICKNESS,
  }
}

export function FloatingActionMenu() {
  const i18n = usePascalI18n()
  const reducedMotion = useReducedMotion()
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const updateNode = useScene((s) => s.updateNode)
  const mode = useEditor((s) => s.mode)
  const isFloorplanHovered = useEditor((s) => s.isFloorplanHovered)
  const canFindNode = useEditor((s) => s.canFindNode)
  const endpointReshape = useEndpointReshape()
  const isCurveReshape = useIsCurveReshape()
  const setMovingNode = useEditor((s) => s.setMovingNode)
  const setSelection = useViewer((s) => s.setSelection)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  // Drives the height-drag dimension pill below the menu. `activeHandleDrag`
  // flips only at drag start / end, so subscribing here is cheap — the live
  // height value is written imperatively in the useFrame below.
  const activeHandleDrag = useActiveHandleDrag()
  // R/T rotation axis for kinds with full 3D orientation (duct fittings).
  const rotationAxis = useEditor((s) => s.rotationAxis)
  const scope = useInteractionScope((s) => s.scope)

  const groupRef = useRef<THREE.Group>(null)
  const menuScaleRef = useRef<HTMLDivElement>(null)
  const pillHeightRef = useRef<HTMLSpanElement>(null)

  // Cached world anchor. The anchor is derived from `Box3.setFromObject`,
  // which traverses the selected object's children — so a node with a
  // continuously-animating child (the spinning turbine-vent head) makes the
  // AABB wobble a few millimetres every frame, and the menu drifts even with
  // a still camera. We instead recompute the box only when the selection,
  // the object's world transform, or its geometry actually changes, and
  // reuse the cached anchor otherwise. (Also removes a per-frame
  // `setFromObject` for every selection.)
  const anchorRef = useRef(new THREE.Vector3())
  const hasAnchorRef = useRef(false)
  const lastMatrixRef = useRef(new THREE.Matrix4())
  const lastAnchorKeyRef = useRef<{
    id: string | null
    node: AnyNode | null
    geometryKey: string | null
  }>({
    id: null,
    node: null,
    geometryKey: null,
  })

  // Only show for single selection of specific types
  const selectedId = selectedIds.length === 1 ? (selectedIds[0] ?? null) : null

  // Subscribe just to the selected node so unrelated scene updates do not
  // re-render this menu.
  const node = useScene((s) => (selectedId ? (s.nodes[selectedId as AnyNodeId] ?? null) : null))
  const subject = useNodeSubject(selectedId as AnyNodeId | null)
  const quickActionNodes = useScene(useShallow((s) => collectQuickActionNodes(s.nodes, selectedId)))
  const quickActions = useMemo<NodeQuickAction[]>(
    () =>
      node && quickActionNodes
        ? (nodeRegistry.get(node.type)?.quickActions?.({
            node: node as never,
            nodes: quickActionNodes,
          }) ?? [])
        : [],
    [node, quickActionNodes],
  )
  // ALLOWED_TYPES is the hardcoded set; registry-driven kinds (any
  // NodeDefinition with `capabilities.selectable`) get the floating menu
  // by default too. Phase 4 collapses these into a single registry check.
  const isValidType = node
    ? nodeRegistry.get(node.type)?.presentation?.actionMenu !== false &&
      (ALLOWED_TYPES.includes(node.type) || isRegistrySelectable(node.type))
    : false

  // Height-drag pill: shown just above the menu only while the selected
  // wall/fence height arrow is being dragged. Length + thickness are fixed
  // during a height drag, so they're computed here; the live height value
  // is updated imperatively in the useFrame (same pattern as the scale).
  const pillNode = node?.type === 'wall' || node?.type === 'fence' ? node : null
  const isHeightDragPill =
    pillNode !== null &&
    activeHandleDrag?.nodeId === selectedId &&
    activeHandleDrag?.label === 'height'
  const pillDims = pillNode ? getHeightPillDimensions(pillNode) : null
  const menuVisibility = resolveFloatingActionMenuVisibility(scope, isHeightDragPill)

  // Boolean selector, only re-renders when curving availability actually flips.
  const canCurveSelectedWall = useScene((s) => {
    if (!selectedId) return false
    const selectedNode = s.nodes[selectedId as AnyNodeId]
    if (selectedNode?.type !== 'wall') return false
    return !(selectedNode.children ?? []).some((childId) => {
      const child = s.nodes[childId as AnyNodeId]
      if (!child) return false
      if (child.type === 'door' || child.type === 'window') return true
      if (child.type === 'item') {
        const attachTo = child.asset?.attachTo
        return attachTo === 'wall' || attachTo === 'wall-side'
      }
      return false
    })
  })

  useFrame((state) => {
    if (!(selectedId && node && isValidType && groupRef.current)) return

    // Scale the HTML menu with camera zoom (ortho) or inverse distance
    // (perspective) so it feels anchored to the world, clamped on both ends
    // so it stays readable at extreme zoom-out and doesn't fill the screen
    // when zoomed in close.
    if (menuScaleRef.current) {
      const scale = getFloatingMenuScale(state.camera, groupRef.current.position)
      menuScaleRef.current.style.transform = `scale(${scale})`
    }

    // Live height readout for the drag pill. The dragged height lands in
    // `useLiveNodeOverrides` (not the scene store) each frame, so read it
    // imperatively here instead of forcing a per-frame React re-render.
    if (
      pillHeightRef.current &&
      (node?.type === 'wall' || node?.type === 'fence') &&
      activeHandleDrag?.nodeId === selectedId &&
      activeHandleDrag?.label === 'height'
    ) {
      const override = useLiveNodeOverrides.getState().overrides.get(selectedId) as
        | { height?: number }
        | undefined
      const fallbackHeight =
        node.type === 'wall'
          ? getWallEffectiveHeightForNodes(node, useScene.getState().nodes, 0)
          : FENCE_DEFAULT_HEIGHT
      const liveHeight = override?.height ?? node.height ?? fallbackHeight
      pillHeightRef.current.textContent = `H ${formatMeasurement(liveHeight, unit, metricNotation)}`
    }

    const obj = sceneRegistry.nodes.get(selectedId)
    if (obj) {
      obj.updateWorldMatrix(true, false)

      // Recompute the anchor only when the object genuinely changes —
      // reselected, moved (its own world matrix changed), or resized
      // (a fresh store node on commit, or a live override / handle drag
      // mid-resize). A spinning child changes the head's matrix, not the
      // registered group's, so it never triggers a recompute → the menu
      // holds still.
      // Cheapest guards first: a selection swap, the object's own world
      // transform changing (true every frame during a drag), a live override,
      // or an active handle drag all force a recompute on their own — so skip
      // the geometry traversal (`getObjectGeometryKey` walks the whole subtree
      // reading attribute versions) until none of them fired and a
      // geometry-only change is the only thing left that could move the anchor.
      const overrideActive = useLiveNodeOverrides.getState().overrides.get(selectedId) != null
      const dragActive = activeHandleDrag?.nodeId === selectedId
      const selectionChanged =
        lastAnchorKeyRef.current.id !== selectedId || lastAnchorKeyRef.current.node !== node
      const matrixChanged = !lastMatrixRef.current.equals(obj.matrixWorld)

      let geometryKey = lastAnchorKeyRef.current.geometryKey
      let needsRecompute = selectionChanged || matrixChanged || overrideActive || dragActive
      // Only when nothing cheaper fired do we pay for the subtree traversal —
      // a geometry-only change is the lone remaining trigger. When a cheaper
      // guard already forced a recompute the stored key is reused; the matrix
      // (or override/drag) keeps recomputing the anchor every frame, so a
      // geometry edit mid-drag is absorbed, and the next idle frame refreshes
      // the key against the live geometry.
      if (!needsRecompute) {
        geometryKey = getObjectGeometryKey(obj)
        if (geometryKey !== lastAnchorKeyRef.current.geometryKey) needsRecompute = true
      }

      if (needsRecompute) {
        const effectiveNode = getEffectiveNode(node)
        if (!setNodeDerivedMenuAnchor(effectiveNode, obj, anchorRef.current)) {
          // Built from a script: its hidden hit box, cutout and collider are not what the person sees.
          if ('source' in effectiveNode && effectiveNode.source)
            setFromVisibleMeshes(_anchorBox, obj)
          if (_anchorBox.isEmpty() || !('source' in effectiveNode && effectiveNode.source)) {
            _anchorBox.setFromObject(obj)
          }
          if (!_anchorBox.isEmpty()) {
            _anchorBox.getCenter(_anchorCenter)
            // Position above the object. Per-type offsets clear each kind's
            // in-world chrome (height-resize arrows, measurement labels).
            anchorRef.current.set(
              _anchorCenter.x,
              _anchorBox.max.y + getMenuYOffset(effectiveNode),
              _anchorCenter.z,
            )
            hasAnchorRef.current = true
          }
        } else {
          hasAnchorRef.current = true
        }
        lastMatrixRef.current.copy(obj.matrixWorld)
        lastAnchorKeyRef.current = { id: selectedId, node, geometryKey }
      }

      if (hasAnchorRef.current) {
        groupRef.current.position.copy(anchorRef.current)
      }
    }
  })

  const handleCurve = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      if (!node) return
      sfxEmitter.emit('sfx:item-pick')
      if (node.type === 'wall') {
        if (!canCurveSelectedWall) return
        useInteractionScope.getState().begin(curveReshapeScope(node.id))
      } else if (node.type === 'fence') {
        useInteractionScope.getState().begin(curveReshapeScope(node.id))
      } else {
        return
      }
      setSelection({ selectedIds: [] })
    },
    [canCurveSelectedWall, node, setSelection],
  )
  const handleMove = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      if (!node) return
      if (startZoneRoomTransform(node, 'move')) return
      sfxEmitter.emit('sfx:item-pick')
      const sceneNodes = useScene.getState().nodes
      setMovingNode(resolveMoveActionNode(node, sceneNodes) as any)
      setSelection({ selectedIds: [] })
    },
    [node, setMovingNode, setSelection],
  )
  const handleDuplicate = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      if (node) duplicateNodeAndPickUp(node as AnyNode)
    },
    [node],
  )

  const handleAddHole = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      if (!(node && selectedId && (node.type === 'slab' || node.type === 'ceiling'))) return

      const polygon = (node as SlabNode | CeilingNode).polygon
      let cx = 0
      let cz = 0
      for (const [x, z] of polygon) {
        cx += x
        cz += z
      }
      cx /= polygon.length
      cz /= polygon.length

      const holeSize = 0.5
      const newHole: Array<[number, number]> = [
        [cx - holeSize, cz - holeSize],
        [cx + holeSize, cz - holeSize],
        [cx + holeSize, cz + holeSize],
        [cx - holeSize, cz + holeSize],
      ]
      const surfaceNode = node as SlabNode | CeilingNode
      const currentHoles = surfaceNode.holes || []
      const currentMetadata = currentHoles.map(
        (_, index) => surfaceNode.holeMetadata?.[index] ?? { source: 'manual' as const },
      )
      updateNode(selectedId as AnyNodeId, {
        holes: [...currentHoles, newHole],
        holeMetadata: [...currentMetadata, { source: 'manual' }],
      })
      useInteractionScope
        .getState()
        .begin(holeEditScope({ nodeId: selectedId, holeIndex: currentHoles.length }))
      // Re-assert selection so the node stays selected
      setSelection({ selectedIds: [selectedId] })
    },
    [node, selectedId, updateNode, setSelection],
  )

  const handleDelete = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      if (!selectedId) return
      const origin = captureElementActionOrigin([selectedId])
      if (node?.type === 'separator') {
        deleteSelectedSeparator(selectedId as AnyNodeId, origin)
        return
      }
      emitDeleteSFX(node?.type)
      setSelection({ selectedIds: [] })
      useScene.getState().deleteNode(selectedId as AnyNodeId)
      completeElementAction(origin)
    },
    [node?.type, selectedId, setSelection],
  )

  // "Find in catalog": the editor only signals intent — the host (community)
  // listens for `selection:find-node` and reveals the node in its browser.
  const handleFind = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      if (node) emitter.emit('selection:find-node', node)
    },
    [node],
  )

  const handleQuickAction = useCallback(
    (action: NodeQuickAction) => (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation()
      if (!node) return
      if (action.disabled) {
        if (action.blockedFeedback) {
          playBlockedQuickActionFeedback(e.currentTarget, reducedMotion)
        }
        return
      }
      const run = () => action.run({ node, sceneApi: createSceneApi(useScene) })
      const result =
        action.history === 'single' ? runAsSingleSceneHistoryStep(useScene, run) : run()
      if (result?.selectedIds) setSelection({ selectedIds: result.selectedIds })
      if (result?.selectedIds) {
        const selectedDifferentNode = result.selectedIds.some((id) => id !== node.id)
        sfxEmitter.emit(selectedDifferentNode ? 'sfx:item-place' : 'sfx:item-pick')
      }
    },
    [node, reducedMotion, setSelection],
  )

  if (
    !(selectedId && node && isValidType && !isFloorplanHovered && mode !== 'delete') ||
    // A footprint's floor has one control, its height handle; no pill.
    (node.type === 'slab' && node.plateRole === 'base') ||
    endpointReshape ||
    isCurveReshape ||
    !menuVisibility.root
  )
    return null

  return (
    <group>
      <group ref={groupRef}>
        <Html
          center
          style={{
            pointerEvents: 'auto',
            touchAction: 'none',
          }}
          zIndexRange={[25, 0]}
        >
          <div
            className="relative flex flex-col items-center"
            ref={menuScaleRef}
            style={{ transformOrigin: 'center center' }}
          >
            {menuVisibility.actions ? (
              <NodeActionMenu
                onFind={
                  node &&
                  canFindNode &&
                  nodeRegistry.get(node.type)?.presentation?.findInCatalog !== false
                    ? handleFind
                    : undefined
                }
                onAddHole={
                  node && HOLE_TYPES.includes(node.type) && !isDerivedNode(node)
                    ? handleAddHole
                    : undefined
                }
                onCurve={
                  (node?.type === 'fence' && !isSplineFence(node) && !isCurvedWall(node)) ||
                  (node?.type === 'wall' && canCurveSelectedWall)
                    ? handleCurve
                    : undefined
                }
                onMove={
                  // Fully registry-driven: any kind that declares
                  // `capabilities.movable`, a `floorplanMoveTarget`, or a
                  // 3D `affordanceTools.move` mover gets the Move button.
                  // Adding a new movable kind never touches this file.
                  node && isRegistryMovable(node.type) && !registryMoveDisabled(node)
                    ? handleMove
                    : undefined
                }
                onDelete={handleDelete}
                onDuplicate={
                  node &&
                  isNodeDuplicable(node as AnyNode) &&
                  node.type !== 'spawn' &&
                  !DELETE_ONLY_TYPES.includes(node.type) &&
                  !HOLE_TYPES.includes(node.type)
                    ? handleDuplicate
                    : undefined
                }
                onPointerDown={(e) => e.stopPropagation()}
                onPointerUp={(e) => e.stopPropagation()}
                subject={subject ? subjectInSentence(subject, i18n) : undefined}
              />
            ) : null}
            {menuVisibility.actions && quickActions.length > 0 ? (
              <div
                className="pointer-events-auto mt-1 inline-flex w-max items-center justify-center gap-0.5 rounded-lg border border-border/50 bg-background/90 px-1.5 py-1 shadow-md backdrop-blur-md"
                onPointerDown={(e) => e.stopPropagation()}
                onPointerUp={(e) => e.stopPropagation()}
              >
                {quickActions.map((action) => (
                  <button
                    aria-disabled={action.disabled || undefined}
                    aria-label={action.title ?? action.label}
                    className={cn(
                      'tooltip-trigger flex items-center rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground',
                      action.disabled &&
                        'cursor-not-allowed opacity-40 hover:bg-transparent hover:text-muted-foreground',
                    )}
                    disabled={action.disabled && !action.blockedFeedback}
                    key={action.id}
                    onClick={handleQuickAction(action)}
                    title={action.title ?? action.label}
                    type="button"
                  >
                    <span className="flex items-center gap-1.5" data-quick-action-feedback>
                      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-current">
                        <QuickActionIcon action={action} />
                      </span>
                      <span className="whitespace-nowrap leading-none" data-quick-action-label>
                        {action.label}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            {/* Height-drag dimension pill. Absolutely positioned just above
                the menu (away from the height arrow below it) so it rides the
                same scale transform + anchor, never overlaps the menu, and
                needs no menu lift — which is what caused the click flicker.
                Non-interactive. */}
            {isHeightDragPill && pillDims ? (
              <div className="-translate-x-1/2 pointer-events-none absolute bottom-full left-1/2 mb-2">
                <MeasurementPill
                  height={pillDims.height}
                  length={pillDims.length}
                  primary="height"
                  ref={pillHeightRef}
                  thickness={pillDims.thickness}
                  unit={unit}
                />
              </div>
            ) : null}
            {/* HVAC chrome above the menu — same slot as the wall height
                pill. System pill (which tree, run length, equipment reach)
                for every distribution kind; the rotation-axis pill stacks
                under it for duct fittings. */}
            {node && hasPorts(node.type) ? (
              <div className="-translate-x-1/2 pointer-events-none absolute bottom-full left-1/2 mb-2 flex flex-col items-center gap-1">
                <SystemSummaryPill metricNotation={metricNotation} nodeId={node.id} unit={unit} />
                {hasAxisCycling(node.type) ? (
                  <div className="flex items-center gap-2 whitespace-nowrap rounded-full border border-border/60 bg-background/90 px-4 py-1.5 text-xs tabular-nums shadow-sm backdrop-blur">
                    <span className="font-medium text-foreground">
                      {i18n._({ id: 'editor.floatingActionMenu.axis', message: 'Axis' })}{' '}
                      {rotationAxis.toUpperCase()}
                    </span>
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                    <span className="text-muted-foreground">
                      {i18n._({ id: 'editor.floatingActionMenu.rTRotate', message: 'R/T rotate' })}
                    </span>
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                    <span className="text-muted-foreground">
                      {i18n._({ id: 'editor.floatingActionMenu.axis2', message: '⌥ axis' })}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </Html>
      </group>
    </group>
  )
}

/**
 * System summary pill for a selected distribution kind (HVAC duct / DWV
 * pipe / refrigerant lineset): which supply/return tree it belongs to, its
 * run length, and whether it actually reaches a piece of equipment.
 *
 * Mounted only while an HVAC node is selected, so the full-`nodes`
 * subscription it needs (connectivity changes when ANY joint moves) doesn't
 * re-render the always-mounted parent menu on every unrelated scene tick.
 */
function SystemSummaryPill({
  metricNotation,
  nodeId,
  unit,
}: {
  metricNotation: 'meters' | 'millimeters'
  nodeId: AnyNodeId
  unit: 'metric' | 'imperial'
}) {
  const i18n = usePascalI18n()
  const allNodes = useScene((s) => s.nodes)
  const summary = useMemo(() => summarizeSystemFor(nodeId, allNodes), [nodeId, allNodes])
  if (!summary) return null
  return (
    <div className="flex items-center gap-2 whitespace-nowrap rounded-full border border-border/60 bg-background/90 px-4 py-1.5 text-xs tabular-nums shadow-sm backdrop-blur">
      <span className="font-medium text-foreground">
        {summary.systems.length > 0
          ? summary.systems.map((sys) => sys[0]!.toUpperCase() + sys.slice(1)).join(' + ')
          : i18n._({ id: 'editor.floatingActionMenu.system', message: 'System' })}
      </span>
      {summary.runCount > 0 ? (
        <>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <span className="text-muted-foreground">
            {formatMeasurement(summary.runLengthM, unit, metricNotation)} ·{' '}
            {i18n._({
              id: 'editor.floatingActionMenu.runCount',
              message: '{count, plural, one {{number} run} other {{number} runs}}',
              values: { count: summary.runCount, number: String(summary.runCount) },
            })}
          </span>
        </>
      ) : null}
      {summary.terminalCount > 0 ? (
        <>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <span className="text-muted-foreground">
            {i18n._({
              id: 'editor.floatingActionMenu.registerCount',
              message: '{count, plural, one {# register} other {# registers}}',
              values: { count: summary.terminalCount },
            })}
          </span>
        </>
      ) : null}
      {summary.connectedToEquipment ? null : (
        <>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <span className="font-medium text-amber-500">
            {i18n._({ id: 'editor.floatingActionMenu.noEquipment', message: '⚠ no equipment' })}
          </span>
        </>
      )}
    </div>
  )
}
