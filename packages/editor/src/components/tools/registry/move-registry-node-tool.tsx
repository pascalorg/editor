'use client'

import '../../../three-types'

import {
  type AlignmentGuide,
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  bboxCornerAnchors,
  cascadeDirty,
  collectAlignmentAnchors,
  createSceneApi,
  emitter,
  findLevelAncestorId,
  floorPlacedCollides,
  footprintAABBFrom,
  type GridEvent,
  type GroupMoveSnapResult,
  getFloorPlacedElevation,
  getFloorPlacedFootprints,
  type MovableConfig,
  movingFootprintAnchors,
  NON_PHYSICAL_HOST_KINDS,
  type NodeEvent,
  nodeRegistry,
  type ParentFrameSnapMatch,
  type PlanBindingSnapResult,
  type PortConnectivity,
  resolveAlignment,
  resolveConnectivityUpdates,
  resolveFacingIndicator,
  resolveFrozenFloorPlacementPatch,
  resolveSupportSlabPatch,
  type SurfaceRejectReason,
  sceneRegistry,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { isTypingTarget, useViewer, useViewerEngine } from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type Group, Vector3 } from 'three'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import { commitFreshPlacementSubtree } from '../../../lib/fresh-planar-placement'
import {
  buildIntentPlanCommitPatch,
  publishIntentPlanSnap,
  resolveIntentPlanMoveSnap,
} from '../../../lib/intent-plan-move'
import {
  isFreshPlacementMetadata,
  stripPlacementMetadataFlags,
} from '../../../lib/placement-metadata'
import {
  offsetPlanPositionByLocalCenter,
  resolvePrioritizedPlanarCursorPosition,
} from '../../../lib/planar-cursor-placement'
import { resolveAttachmentPreviewRotation } from '../../../lib/rigid-plan-svg-transform'
import { createMovementSfxTick } from '../../../lib/sfx/movement-tick'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { resolveSnapFlags } from '../../../lib/snapping-mode'
import {
  surfaceAttachmentId,
  surfaceAttachmentUpdates,
  updateSurfaceNode,
} from '../../../lib/surface-attachment'
import useAlignmentGuides from '../../../store/use-alignment-guides'
import useEditor, {
  getActiveSnappingMode,
  isAlignmentGuideActive,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../../../store/use-editor'
import useFacingPose from '../../../store/use-facing-pose'
import useInteractionScope from '../../../store/use-interaction-scope'
import { swallowNextClick } from '../../editor/node-arrow-handles'
import { CursorSphere } from '../shared/cursor-sphere'
import { DragBoundingBox } from '../shared/drag-bounding-box'
import { getFloorStackPreviewPosition } from '../shared/floor-stack-preview'
import { useFreshPlacementVisibility } from '../shared/fresh-placement-visibility'
import { PlacementBox } from '../shared/placement-box'
import {
  type PointerSupportSurface,
  resolvePointerSupportSurface,
} from '../shared/pointer-support-cap'
import { createItemSurfaceGridDispatch, createRegistryItemSurfaceMove } from './item-surface-move'

/** Snap a world-plan coordinate to the editor's active grid step (0.5 / 0.25
 *  / 0.1 / 0.05), read live so changing the step mid-drag takes effect. */
const snapToGridStep = (value: number) => {
  if (!resolveSnapFlags(getActiveSnappingMode()).grid) return value
  const step = useEditor.getState().gridSnapStep
  return Math.round(value / step) * step
}

/** 45° steps, matching the GLB item placement rotation. */
const ROTATION_STEP = Math.PI / 4

export function resolveMoveRotationStep(
  freeRotation: number,
  delta: number,
  attachmentRotation: number | null,
): number | null {
  if (attachmentRotation !== null) return null
  return freeRotation + delta
}

/** Default magnetic radius (meters, XZ) for `movable.portSnap`. */
const PORT_SNAP_RADIUS_M = 0.5
const VALID_COLOR = 0x22_c5_5e
const INVALID_COLOR = 0xef_44_44

type DragBoundsOverride = {
  size: [number, number, number]
  center?: [number, number, number]
  centerY?: number
}

/**
 * Alignment anchors for the moving node. When the kind declares
 * `capabilities.dragBounds` with an off-origin `center` (a composite cabinet
 * run whose modules extend past the node origin), the anchors come from that
 * declared box instead of the origin-centred footprint.
 */
function movingDragBoundsAnchors(
  node: AnyNode,
  bounds: DragBoundsOverride | null,
  x: number,
  z: number,
  rotationY: number,
) {
  if (!bounds?.center) return movingFootprintAnchors(node, x, z, rotationY)
  const center = offsetPlanPositionByLocalCenter([x, 0, z], bounds.center, rotationY)
  const aabb = footprintAABBFrom(center, bounds.size, rotationY)
  return bboxCornerAnchors(node.id, aabb.minX, aabb.minZ, aabb.maxX, aabb.maxZ)
}

function alignmentGuideFromParentFrameMatch(match: ParentFrameSnapMatch): AlignmentGuide {
  return {
    axis: match.axis,
    coord: match.axis === 'x' ? match.from.x : match.from.z,
    from: match.from,
    to: match.to,
    anchor: match.from,
    movingAnchorKind: 'corner',
    candidateAnchorKind: 'corner',
    candidateNodeId: match.candidateNodeId,
    distance: Math.hypot(match.to.x - match.from.x, match.to.z - match.from.z),
  }
}

/**
 * Magnetic port snap for a dragged node: if one of the node's own ports
 * (read live from `def.ports`) lands within `radius` of a matching scene
 * port at the candidate XZ, return the node XZ that mates them exactly.
 *
 * Pure core: ports come through `nodeRegistry` so this stays layer-clean.
 * Ports are level-local meters — the same frame as the cursor's
 * `localPosition`, so no extra transform is needed. The dragged node's
 * ports move rigidly with its position, so a port at candidate `(x,z)`
 * sits at `portStored + (candidate - nodeStored)`. We pick the closest
 * (own-port, target-port) pair and shift the node so they coincide in XZ.
 */
function resolvePortSnap(
  node: AnyNode,
  candidate: [number, number],
  config: { systems?: readonly string[]; radius?: number },
): [number, number] | null {
  const nodePos = (node as { position?: [number, number, number] }).position
  if (!nodePos) return null
  const ownPorts = nodeRegistry.get(node.type)?.ports?.(node)
  if (!ownPorts || ownPorts.length === 0) return null

  const radius = config.radius ?? PORT_SNAP_RADIUS_M
  const radiusSq = radius * radius
  const { systems } = config
  const dragDx = candidate[0] - nodePos[0]
  const dragDz = candidate[1] - nodePos[2]

  const nodes = useScene.getState().nodes
  let bestDistSq = radiusSq
  let snap: [number, number] | null = null

  for (const node2 of Object.values(nodes)) {
    if (!node2 || node2.id === node.id) continue
    const targets = nodeRegistry.get(node2.type)?.ports?.(node2)
    if (!targets) continue
    for (const target of targets) {
      if (systems && target.system !== undefined && !systems.includes(target.system)) continue
      for (const own of ownPorts) {
        // Own port at the candidate position = stored port + drag delta.
        const ownX = own.position[0] + dragDx
        const ownZ = own.position[2] + dragDz
        const dx = target.position[0] - ownX
        const dz = target.position[2] - ownZ
        const distSq = dx * dx + dz * dz
        if (distSq <= bestDistSq) {
          bestDistSq = distSq
          // Shift the node so this own port lands on the target (XZ only).
          snap = [candidate[0] + dx, candidate[1] + dz]
        }
      }
    }
  }
  return snap
}

/** Figma-style alignment-snap threshold (meters), matching the 2D
 *  floor-plan overlay's `ALIGNMENT_THRESHOLD_M`. 8 cm gives a magnetic pull
 *  without fighting grid snap. Fixed for v1 — no zoom-scaling in 3D. */
const ALIGNMENT_THRESHOLD_M = 0.08

/**
 * Generic move tool for any registry-backed kind.
 *
 * **Commit triggers**: the tool listens for `grid:click` and the generic
 * `node:click` event. A click on the grid plane fires `grid:click`; a click
 * on the moved node itself (or any other 3D geometry the ray happens to land
 * on) fires `node:click`. Without the node-click listener, clicking on the
 * cursor's own mesh during a move would silently drop the commit —
 * the user perceives "click did nothing" because the click hit the
 * vertical face of e.g. a shelf instead of the grid plane below it.
 *
 * The latest cursor position from `grid:move` is stored in a ref so
 * any of these click variants commit at the same spot the cursor was
 * indicating.
 */
type ClickTriggerEvent = GridEvent | NodeEvent<AnyNode>

export function MoveRegistryNodeTool({ node: source }: { node: AnyNode }) {
  const engine = useViewerEngine()
  const node = useMemo(
    () =>
      isFreshPlacementMetadata(source.metadata)
        ? (useScene.getState().nodes[source.id] ?? source)
        : source,
    [source],
  )
  const itemSurfaceMove = useMemo(() => createRegistryItemSurfaceMove(node), [node])
  const suppressRaycastsRef = useRef<(() => void) | null>(null)
  const intentPlanSnapRef = useRef<PlanBindingSnapResult | null>(null)
  const previewGroupRef = useRef<Group>(null)
  useFrame(() => {
    suppressRaycastsRef.current?.()
    if (!previewGroupRef.current) return
    const nodes = useScene.getState().nodes
    const parentId = nodes[node.id]?.parentId ?? node.parentId
    const parent = parentId ? nodes[parentId as AnyNodeId] : undefined
    // Building-parented kinds already preview in the tool group's frame.
    const levelId =
      (parentId ? findLevelAncestorId(parentId as AnyNodeId, nodes) : null) ??
      (parent?.type === 'building' ? null : useViewer.getState().selection.levelId)
    previewGroupRef.current.position.y = levelId
      ? (sceneRegistry.nodes.get(levelId)?.position.y ?? 0)
      : 0
  })
  // Live camera ref — the pointer-surface cap reconstructs the cursor world
  // ray (camera → grid hit) to find which walking surface is aimed at.
  const camera = useThree((s) => s.camera)
  const cameraRef = useRef(camera)
  cameraRef.current = camera
  // Level-local elevation of the surface the pointer ray points at,
  // refreshed per grid move. Caps the floor-support election so a deck
  // hanging above the aimed-at floor never lifts the dragged node.
  const supportCapRef = useRef<number | null>(null)
  const supportSurfaceRef = useRef<PointerSupportSurface | null>(null)
  // Kinds whose `position` lives in a host parent's local frame declare
  // `movable.parentFrame` (cabinet module ↔ its run). The tool converts the
  // plan-frame cursor through the capability's hooks and previews via
  // `useLiveNodeOverrides` so the parent's composite geometry re-flows.
  const parentFrame = nodeRegistry.get(node.type)?.capabilities?.movable?.parentFrame ?? null
  const frameParent = useMemo(
    () => parentFrame?.resolveParent(node, useScene.getState().nodes) ?? null,
    [parentFrame, node],
  )
  const originalPosition: [number, number, number] = useMemo(
    () =>
      'position' in node && Array.isArray((node as { position?: unknown }).position)
        ? ((node as { position: [number, number, number] }).position ?? [0, 0, 0])
        : [0, 0, 0],
    [node],
  )
  /**
   * Y-axis rotation of the node at move-start. Captured so the
   * imperative drag preview (and the `useLiveTransforms` mirror) keeps
   * the original orientation — otherwise hardcoding `rotation: 0` in
   * `useLiveTransforms.set` would override `node.rotation[1]` during
   * the drag, the shelf would visually un-rotate to 0, then snap back
   * to its true rotation on commit (when the live transform clears).
   * The user reads that snap as "reverts to a weird position".
   */
  const originalRotationY: number = useMemo(() => {
    if ('rotation' in node) {
      const r = (node as { rotation?: unknown }).rotation
      if (typeof r === 'number') return r
      if (Array.isArray(r)) return (r as [number, number, number])[1] ?? 0
    }
    return 0
  }, [node])
  const [cursorPosition, setCursorPosition] = useState<[number, number, number]>(originalPosition)
  /**
   * The latest snapped cursor position from `grid:move`. We commit at
   * THIS position regardless of which event variant fires the click —
   * a `grid:click` carries the same coords, but a node-click (e.g.
   * `shelf:click`) carries the hit point on the clicked node's mesh,
   * which can be slightly off-cursor when the user clicks the vertical
   * face of the moved node itself. Reading from the ref keeps the
   * commit position consistent with the visible cursor.
   */
  const lastCursorRef = useRef<[number, number, number]>(originalPosition)
  const dragAnchorRef = useRef<[number, number] | null>(null)
  /**
   * Becomes true on the first `grid:move` after this move arms. Commits are
   * ignored until then so a click that *armed* this move (e.g. the trailing
   * `click` event of the click that just committed the previous copy, when a
   * preset placement immediately re-arms the next one) can't auto-drop a
   * second copy at the spot. Every real placement moves the cursor into
   * position before the drop click, so this never blocks a legitimate commit.
   */
  const hasMovedRef = useRef(false)
  // Live Y-rotation during the drag, seeded from the node's current rotation
  // and bumped by R/T. Applied imperatively + mirrored to `useLiveTransforms`,
  // and committed to the scene on drop.
  const rotationRef = useRef(originalRotationY)
  const freeRotationRef = useRef(originalRotationY)
  const attachmentRotationRef = useRef<number | null>(null)
  // Snapshot of which ducts / fittings are mated to this node's ports at
  // drag-start (duct fittings only). Drives the "connected ductwork follows"
  // behaviour: connected nodes preview through `useLiveNodeOverrides` during
  // the drag and commit alongside the moved node on drop. Null for kinds with
  // no ports, so every other movable kind is unaffected.
  const connectivityRef = useRef<PortConnectivity | null>(null)
  // Node ids touched by a parent-frame kind's derived live preview, such as
  // linked cabinet corner runs. This is separate from port connectivity so
  // each preview channel can be cleared independently.
  const parentFramePreviewIdsRef = useRef<AnyNodeId[]>([])
  // Node ids this drag has pushed live overrides onto — cleared on
  // commit / cancel / unmount so a follow-on drag starts clean.
  const overriddenIdsRef = useRef<AnyNodeId[]>([])

  // Colliding floor kinds (item / shelf / column) show the same green/red
  // footprint box GLB items use (instead of the vertical-arrow cursor) and
  // refuse an invalid drop unless Alt forces it. The gate + footprint both come
  // from the kind's declarative `floorPlaced` capability, so opting a new kind
  // in is just `collides: true` — no change here.
  // Parent-frame kinds skip the world-frame floor-collision check — their
  // position isn't in the level frame the spatial grid indexes. They may
  // still provide a parent-frame collision check and use the same bounds box.
  const collides =
    !frameParent &&
    floorPlacedCollides(nodeRegistry.get(node.type)?.capabilities?.floorPlaced, node)
  // Snapshot the scene once at drag-start — bounds depend on `node` (locked
  // for the lifetime of this tool) and any sibling state the kind reads. If a
  // future kind needs live sibling state mid-drag, switch to a subscribed
  // selector; for v1 (elevator shaft, cabinet run) start-time is correct and
  // avoids subscribing the whole `nodes` map.
  const dragBounds = useMemo(
    (): DragBoundsOverride | null =>
      (nodeRegistry.get(node.type)?.capabilities?.dragBounds?.(node, useScene.getState().nodes) as
        | DragBoundsOverride
        | undefined) ?? null,
    [node],
  )
  const parentFrameCollides = Boolean(
    frameParent && parentFrame?.isValidPosition && dragBounds?.size,
  )
  // Collision extents: the declared drag bounds (composite kinds — a cabinet
  // run spans its modules) win over the single-node footprint.
  const resolvedFootprint = useMemo(
    () =>
      dragBounds?.size ??
      nodeRegistry.get(node.type)?.capabilities?.floorPlaced?.footprint?.(node)?.dimensions ??
      null,
    [dragBounds, node],
  )
  const boxDimensions = useMemo(
    () => (collides || parentFrameCollides ? resolvedFootprint : null),
    [collides, parentFrameCollides, resolvedFootprint],
  )
  const [valid, setValid] = useState(true)
  const [surfaceRejection, setSurfaceRejection] = useState<SurfaceRejectReason | null>(null)
  const previewRotationY = useCallback(
    (rotationY = rotationRef.current) =>
      parentFrame && frameParent
        ? parentFrame.parentRotationY(frameParent, useScene.getState().nodes) + rotationY
        : itemSurfaceMove?.hosted
          ? itemSurfaceMove.planPose(lastCursorRef.current, rotationY).rotationY
          : rotationY,
    [parentFrame, frameParent, itemSurfaceMove],
  )
  const visualPositionFor = useCallback(
    (position: [number, number, number], rotationY = rotationRef.current) => {
      if (parentFrame && frameParent) {
        return parentFrame.localToPlan(frameParent, position, useScene.getState().nodes)
      }
      if (itemSurfaceMove?.hosted) return itemSurfaceMove.planPose(position, rotationY).position
      return getFloorStackPreviewPosition({
        node: useScene.getState().nodes[node.id] ?? node,
        position,
        rotation: (() => {
          const r = (node as { rotation?: unknown }).rotation
          return Array.isArray(r)
            ? [(r[0] as number) ?? 0, rotationY, (r[2] as number) ?? 0]
            : rotationY
        })(),
        maxElevation: supportCapRef.current,
      })
    },
    [parentFrame, frameParent, node, itemSurfaceMove],
  )
  const canonicalPositionFromPlan = useCallback(
    (planX: number, localY: number, planZ: number): [number, number, number] =>
      parentFrame && frameParent
        ? parentFrame.planToLocal(frameParent, planX, localY, planZ, useScene.getState().nodes)
        : [planX, localY, planZ],
    [parentFrame, frameParent],
  )
  const originalPlanPosition = useMemo(
    () => visualPositionFor(originalPosition, originalRotationY),
    [originalPosition, originalRotationY, visualPositionFor],
  )
  const [cursorRotationY, setCursorRotationY] = useState(() => previewRotationY(originalRotationY))
  const { isFreshPlacement, previewVisible, revealFreshPlacement, useAbsoluteCursorPlacement } =
    useFreshPlacementVisibility({ node })
  const preserveLevelAndElevation =
    !isFreshPlacement &&
    nodeRegistry.get(node.type)?.capabilities?.movable?.preserveLevelAndElevation === true
  // Kinds that declare `movable.cursorAttached` (duct fittings) pin to the
  // cursor instead of preserving the grab offset — small connector-like
  // nodes read an offset drag as "lagging behind the mouse".
  const cursorAttached = nodeRegistry.get(node.type)?.capabilities?.movable?.cursorAttached === true
  // Kinds that declare `movable.portSnap` (duct terminals) magnetically
  // mate one of their own ports onto a nearby scene port while dragging —
  // a register collar drops onto a duct run end. Reads `def.ports` through
  // the core registry, so it stays layer-clean (no @pascal-app/nodes import).
  const portSnapConfig = nodeRegistry.get(node.type)?.capabilities?.movable?.portSnap ?? null
  // Kind-owned magnetic snap for the generic 3D move path. Cabinets use this
  // to settle a dragged run flush against a wall without forking the move tool.
  const groupMoveSnapConfig =
    nodeRegistry.get(node.type)?.capabilities?.movable?.groupMoveSnap ?? null
  const groupMoveSnapPoseConfig =
    nodeRegistry.get(node.type)?.capabilities?.movable?.groupMoveSnapPose ?? null
  const movableValidityConfig =
    (nodeRegistry.get(node.type)?.capabilities?.movable as MovableConfig | undefined) ?? null
  const gridSnapPositionConfig =
    nodeRegistry.get(node.type)?.capabilities?.movable?.gridSnapPosition ?? null
  // Mirrors of `valid` / Alt for the event handlers inside the effect, which
  // can't read React state without stale closures.
  const validRef = useRef(true)
  const altRef = useRef(false)

  const exitMoveMode = useCallback(() => {
    useEditor.getState().setMovingNode(null)
  }, [])

  useEffect(() => {
    const ownsSubtree = useInteractionScope.getState().adoptSubtree(node.id)
    useScene.temporal.getState().pause()
    const movementSfx = createMovementSfxTick()
    dragAnchorRef.current = null
    hasMovedRef.current = false
    rotationRef.current = originalRotationY
    freeRotationRef.current = originalRotationY
    attachmentRotationRef.current = null
    altRef.current = false
    validRef.current = true
    // No pointer surface known yet — uncapped election (the node keeps its
    // persisted host / committed elevation until the first grid move).
    supportCapRef.current = null
    supportSurfaceRef.current = null
    // Re-sync the box transform to the (possibly new) node. `node` changes
    // without this component remounting whenever a positioned preset re-arms a
    // fresh clone after a drop, or the user picks a different catalog tile —
    // and `useState` only honours its initial value, so without this the box
    // would keep the previous clone's rotation/position until the next R/T.
    setCursorRotationY(previewRotationY(originalRotationY))
    lastCursorRef.current = originalPosition
    let floorY = originalPosition[1]
    let centeredAfterHost = false
    let committed = false
    const isNew = isFreshPlacement

    const baseRotation = (node as { rotation?: unknown }).rotation
    const toCommitRotation = (y: number): number | [number, number, number] => {
      const live = useScene.getState().nodes[node.id]
      const rotation =
        live && surfaceAttachmentId(live) && 'rotation' in live ? live.rotation : baseRotation
      return Array.isArray(rotation) ? [rotation[0] ?? 0, y, rotation[2] ?? 0] : y
    }

    const resolvePosition = (position: [number, number, number]) => {
      const nodes = useScene.getState().nodes
      const current = nodes[node.id] ?? node
      return (
        nodeRegistry.get(current.type)?.capabilities?.movable?.resolvePosition?.({
          node: current,
          position,
          nodes,
        }) ?? position
      )
    }

    const keepStartingElevation = (position: [number, number, number], yaw: number) => {
      if (!preserveLevelAndElevation) return position
      const rotation = toCommitRotation(yaw)
      const currentNodes = useScene.getState().nodes
      const effectiveNode = { ...node, position, rotation } as AnyNode
      const lift = getFloorPlacedElevation({
        node: effectiveNode,
        nodes: { ...currentNodes, [node.id]: effectiveNode },
        position,
        rotation,
      })
      return [position[0], originalPlanPosition[1] - lift, position[2]] as [number, number, number]
    }

    const currentLevelId = () =>
      (preserveLevelAndElevation
        ? findLevelAncestorId(node.id, useScene.getState().nodes)
        : null) ??
      useViewer.getState().selection.levelId ??
      (itemSurfaceMove ? findLevelAncestorId(node.id, useScene.getState().nodes) : node.parentId)

    const getVisualPosition = visualPositionFor
    const applyMeshPose = (position: [number, number, number], rotationY = rotationRef.current) => {
      const object = sceneRegistry.nodes.get(node.id)
      if (!object) return
      object.position.set(...position)
      object.rotation.y = rotationY
    }
    const markMovedNodeDirty = () => {
      if (useScene.getState().nodes[node.id]) {
        for (const id of cascadeDirty(node.id as AnyNodeId, { scene: createSceneApi(useScene) }))
          useScene.getState().markDirty(id)
      }
    }

    // Connectivity follow (duct fittings): the moved node with its live drag
    // transform, so `def.ports` recomputes for `resolveConnectivityUpdates`.
    // Uses the logical (un-stacked) position + Y rotation that commit writes,
    // not the floor-lifted visual position.
    const buildPreviewNode = (position: [number, number, number], rotationY: number): AnyNode =>
      ({
        ...(node as Record<string, unknown>),
        position,
        rotation: toCommitRotation(rotationY),
      }) as AnyNode

    // Resolve the patches that keep connected ductwork attached and preview
    // them through `useLiveNodeOverrides` (transient — no history churn;
    // GeometrySystem merges overrides via getEffectiveNode). Each connected
    // node is re-dirtied so its geometry rebuilds against the new override.
    // False, previewing nothing, when the connected joints cannot follow.
    const previewConnectivity = (
      position: [number, number, number],
      rotationY: number,
    ): boolean => {
      const connectivity = connectivityRef.current
      if (!connectivity) return true
      const updates = resolveConnectivityUpdates(
        connectivity,
        buildPreviewNode(position, rotationY),
      )
      if (!updates) return false
      if (updates.length === 0) return true
      useLiveNodeOverrides
        .getState()
        .setMany(updates.map((u) => [u.id, u.data as Record<string, unknown>] as const))
      overriddenIdsRef.current = updates.map((u) => u.id)
      for (const u of updates) {
        if (useScene.getState().nodes[u.id]) useScene.getState().markDirty(u.id)
      }
      return true
    }

    const clearConnectivityOverrides = () => {
      for (const id of overriddenIdsRef.current) {
        useLiveNodeOverrides.getState().clear(id)
        if (useScene.getState().nodes[id]) useScene.getState().markDirty(id)
      }
    }

    const syncParentFramePreview = (position: [number, number, number]) => {
      if (!frameParent) return
      const entries: Array<readonly [AnyNodeId, Record<string, unknown>]> = [
        [node.id as AnyNodeId, { position, rotation: rotationRef.current }],
      ]
      const derivedEntries = parentFrame?.previewOverrides?.({
        node,
        parent: frameParent,
        position,
        sceneApi: createSceneApi(useScene),
      })
      if (derivedEntries) {
        for (const [id, values] of derivedEntries) {
          if (id === node.id) continue
          entries.push([id, values as Record<string, unknown>])
        }
      }

      const nextIds = new Set(entries.map(([id]) => id))
      for (const id of parentFramePreviewIdsRef.current) {
        if (!nextIds.has(id)) useLiveNodeOverrides.getState().clear(id)
      }
      useLiveNodeOverrides.getState().setMany(entries)
      parentFramePreviewIdsRef.current = [...nextIds]

      const scene = useScene.getState()
      for (const [id] of entries) {
        if (scene.nodes[id]) scene.markDirty(id)
      }
      if (frameParent.id !== node.id) scene.markDirty(frameParent.id as AnyNodeId)
    }

    const clearParentFramePreview = () => {
      if (!frameParent) return
      const ids = new Set<AnyNodeId>([node.id as AnyNodeId, ...parentFramePreviewIdsRef.current])
      const scene = useScene.getState()
      for (const id of ids) {
        useLiveNodeOverrides.getState().clear(id)
        if (scene.nodes[id]) scene.markDirty(id)
      }
      parentFramePreviewIdsRef.current = []
      scene.markDirty(frameParent.id as AnyNodeId)
    }

    setCursorPosition(getVisualPosition(originalPosition, originalRotationY))

    // Re-run the floor-collision check at the live cursor + rotation and push
    // the result to the box colour. Alt (free place) forces a valid (green)
    // override so the user can drop on top of an existing item on purpose. Only
    // shelves show the box, so this no-ops for every other movable kind.
    const recomputeValidity = () => {
      const rejection = itemSurfaceMove?.rejection ?? null
      setSurfaceRejection(rejection)
      if (rejection) {
        validRef.current = false
        setValid(false)
        return
      }
      if (!boxDimensions && !movableValidityConfig) return
      if (altRef.current || itemSurfaceMove?.hosted) {
        const valid = !itemSurfaceMove?.hosted || itemSurfaceMove.valid
        validRef.current = valid
        setValid(valid)
        return
      }
      if (parentFrameCollides && frameParent && parentFrame?.isValidPosition) {
        const candidate = {
          ...(node as Record<string, unknown>),
          position: lastCursorRef.current,
        } as AnyNode
        const validPosition = parentFrame.isValidPosition({
          node: candidate,
          parent: frameParent,
          position: lastCursorRef.current,
          nodes: useScene.getState().nodes as Record<string, AnyNode>,
        })
        validRef.current = validPosition
        setValid(validPosition)
        return
      }
      const levelId = currentLevelId()
      if (!levelId) {
        validRef.current = true
        setValid(true)
        return
      }
      const livePosition = lastCursorRef.current
      const liveRotation = previewRotationY(rotationRef.current)
      const floorPlaced = nodeRegistry.get(node.type)?.capabilities?.floorPlaced
      const effectiveNode = {
        ...((useScene.getState().nodes[node.id] ?? node) as Record<string, unknown>),
        position: livePosition,
        rotation: Array.isArray((node as { rotation?: unknown }).rotation)
          ? [
              ((node as { rotation?: unknown }).rotation as [number?, number?, number?])[0] ?? 0,
              rotationRef.current,
              ((node as { rotation?: unknown }).rotation as [number?, number?, number?])[2] ?? 0,
            ]
          : rotationRef.current,
      } as AnyNode
      const footprints = floorPlaced
        ? getFloorPlacedFootprints(floorPlaced, effectiveNode, { nodes: useScene.getState().nodes })
        : []
      const resolvedFootprints: Array<{
        position: [number, number, number]
        dimensions: [number, number, number]
        rotation: [number, number, number]
      }> = footprints.map((footprint) => ({
        position: footprint.position ?? livePosition,
        dimensions: footprint.dimensions,
        rotation: footprint.rotation,
      }))
      const { valid: placeable } =
        resolvedFootprints.length > 0
          ? spatialGridManager.canPlaceOnFloorFootprints(levelId, resolvedFootprints, [node.id])
          : boxDimensions
            ? spatialGridManager.canPlaceOnFloor(
                levelId,
                getVisualPosition(livePosition),
                boxDimensions,
                [0, liveRotation, 0],
                [node.id],
              )
            : { valid: true }
      const kindValid = movableValidityConfig?.isValidPosition
        ? movableValidityConfig.isValidPosition({
            node: effectiveNode,
            position: livePosition,
            rotation: rotationRef.current,
            levelId: levelId as AnyNodeId | null,
            nodes: useScene.getState().nodes as Record<string, AnyNode>,
          })
        : true
      const positionValid = placeable && kindValid
      validRef.current = positionValid
      setValid(positionValid)
    }
    recomputeValidity()

    // Disable raycast on the moved node's meshes for the duration of
    // the drag. As the shelf follows the cursor, the cursor ray would
    // otherwise hit the moved mesh first → only `${kind}:move` fires →
    // `grid:move` stops updating `lastCursorRef` → clicks would commit
    // at the stale (initial) position. With raycast disabled, the ray
    // passes through the moved mesh and continues to the grid plane,
    // so `grid:move` keeps firing and the cursor tracks correctly.
    // We restore the original raycast on cleanup.
    const restoreRaycasts: Array<() => void> = []
    if (engine) restoreRaycasts.push(engine.compiler.suppressPicking(node.id))
    const suppressed = new WeakSet<object>()
    const suppressRaycasts = () => {
      sceneRegistry.nodes.get(node.id)?.traverse((child) => {
        if (suppressed.has(child)) return
        suppressed.add(child)
        const original = child.raycast
        child.raycast = () => {}
        restoreRaycasts.push(() => {
          child.raycast = original
        })
      })
    }
    // Reparenting remounts the renderer, so new meshes must also let the cursor ray through.
    suppressRaycastsRef.current = suppressRaycasts
    suppressRaycasts()

    // Static alignment candidates — anchors of every OTHER alignable object
    // (items, walls, fences, slabs, ceilings, columns) ON THE SAME LEVEL,
    // gathered once at drag start (the scene graph is stable during an
    // imperative move). Level-scoped so a node directly below on another
    // floor doesn't snap (alignment is XZ-only). Coords are building-local,
    // the same frame as `event.localPosition` and the rendered cursor, so
    // the guide dots line up with the cursor.
    const alignmentCandidates = collectAlignmentAnchors(
      useScene.getState().nodes,
      node.id,
      currentLevelId(),
    )

    // Connectivity snapshot (existing port-bearing nodes only — fresh
    // placements aren't connected to anything yet). Records which ducts /
    // fittings are mated to this node's ports so they can follow the drag.
    connectivityRef.current = null
    overriddenIdsRef.current = []
    if (!isNew && nodeRegistry.get(node.type)?.ports) {
      const snapshot = analyzePortConnectivity(node, useScene.getState().nodes)
      if (snapshot.connections.length > 0) connectivityRef.current = snapshot
    }

    const applySurfacePose = (pose: { position: [number, number, number]; rotationY: number }) => {
      lastCursorRef.current = pose.position
      rotationRef.current = pose.rotationY
      freeRotationRef.current = pose.rotationY
      attachmentRotationRef.current = null
      centeredAfterHost = true
      dragAnchorRef.current = null
      hasMovedRef.current = true
      revealFreshPlacement()
      setCursorPosition(getVisualPosition(pose.position))
      setCursorRotationY(previewRotationY(pose.rotationY))
      useAlignmentGuides.getState().clear()
      recomputeValidity()
    }
    const detachSurface = (
      worldPosition: [number, number, number],
      leaveEvent?: NodeEvent<AnyNode>,
    ) => {
      const pose = leaveEvent
        ? itemSurfaceMove?.leave(leaveEvent, rotationRef.current)
        : itemSurfaceMove?.detach(worldPosition, rotationRef.current)
      if (!pose) return
      floorY = 0
      const pointed = resolvePointerSupportSurface(cameraRef.current, worldPosition)
      supportCapRef.current = pointed?.elevation ?? null
      supportSurfaceRef.current = pointed
      applySurfacePose(pose)
      applyMeshPose(pose.position)
    }
    let lastSurfaceEvent: NodeEvent<AnyNode> | null = null
    const onItemMove = (event: NodeEvent<AnyNode>) => {
      if (committed || !resolvedFootprint || !itemSurfaceMove) return
      lastSurfaceEvent = event
      const pose = itemSurfaceMove.enter(event, resolvedFootprint, rotationRef.current)
      if (pose) {
        applySurfacePose(pose)
        // Compare floor and host movement in the same plan frame, never host-local storage.
        const point = new Vector3(...pose.worldPosition)
        const levelId = currentLevelId()
        if (levelId) sceneRegistry.nodes.get(levelId)?.worldToLocal(point)
        movementSfx.tick({
          coords: [point.x, point.z],
          gridSnapActive: isGridSnapActive(),
          gridStep: useEditor.getState().gridSnapStep,
        })
      } else {
        if (
          itemSurfaceMove.hosted &&
          (itemSurfaceMove.rejection === 'footprint-outside-surface' ||
            itemSurfaceMove.rejection === 'footprint-exceeds-host' ||
            itemSurfaceMove.rejection === 'no-surface')
        )
          detachSurface(event.position)
        recomputeValidity()
      }
    }
    const onItemLeave = (event: NodeEvent<AnyNode>) => {
      if (!itemSurfaceMove?.hosted || committed) return
      if (event.node.id !== useScene.getState().nodes[node.id]?.parentId) return
      event.stopPropagation()
      detachSurface(event.position, event)
    }

    const onGridMove = (event: GridEvent) => {
      const blocked = Boolean(itemSurfaceMove?.blocksGrid(event, cameraRef.current))
      if (!committed && !blocked) {
        itemSurfaceMove?.clearRejectionForGrid(event)
        detachSurface(event.position)
      }
      if (committed || blocked) return
      // The pointer decides the target surface AND the cursor plan point,
      // both resolved from the true camera ray in one place. The event's
      // own hit can't be used directly: its plane rides at the ghost's
      // last height, so whenever that plane sits on a different storey
      // than the aimed-at surface the hit XZ is perspective-skewed along
      // the ray — electing at that skewed point is what made a drag over
      // a deck-above-a-floor hop between the two surfaces (each hop moved
      // the plane, which re-skewed the next hit, which flipped the
      // election back). Cap and XZ from the same ray ∩ pointed-surface
      // test are plane-height independent, so the elected surface is a
      // single fixed point per pointer ray.
      const pointed = resolvePointerSupportSurface(cameraRef.current, event.position)
      supportCapRef.current = preserveLevelAndElevation ? null : (pointed?.elevation ?? null)
      supportSurfaceRef.current = preserveLevelAndElevation ? null : pointed
      const rawX = preserveLevelAndElevation
        ? event.localPosition[0]
        : (pointed?.localPoint?.[0] ?? event.localPosition[0])
      const rawZ = preserveLevelAndElevation
        ? event.localPosition[2]
        : (pointed?.localPoint?.[2] ?? event.localPosition[2])
      revealFreshPlacement()

      const magnetic = isMagneticSnapActive()
      const attachmentEnabled = magnetic || isGridSnapActive()
      const absolute = useAbsoluteCursorPlacement || cursorAttached || centeredAfterHost
      const centerOffset: [number, number, number] =
        absolute && dragBounds?.center
          ? offsetPlanPositionByLocalCenter(
              [0, 0, 0],
              dragBounds.center,
              previewRotationY(freeRotationRef.current),
            )
          : [0, 0, 0]
      let attachmentRotationY: number | null = null
      let kindAttachmentSnapped = false
      const planSnapState: { current: PlanBindingSnapResult | null } = { current: null }
      const liveMoveNode = useScene.getState().nodes[node.id] ?? node
      const hasIntentPlan = Boolean(nodeRegistry.get(liveMoveNode.type)?.intent?.plan)
      const resolved = resolvePrioritizedPlanarCursorPosition({
        cursor: [rawX, rawZ],
        original: [originalPlanPosition[0], originalPlanPosition[2]],
        anchor: dragAnchorRef.current,
        mode: absolute ? 'absolute' : 'relative',
        localCenter: dragBounds?.center,
        rotationY: previewRotationY(freeRotationRef.current),
        // Snap follows the mode (raw in Off via snapToGridStep); Alt = force only.
        snap: gridSnapPositionConfig ? undefined : snapToGridStep,
        snapPoint:
          isGridSnapActive() && gridSnapPositionConfig
            ? ([planX, planZ]) => {
                const snappedPosition = gridSnapPositionConfig({
                  node,
                  // Kind-owned grid hooks exchange origins and apply their own footprint offsets.
                  candidatePosition: canonicalPositionFromPlan(
                    planX - centerOffset[0],
                    floorY,
                    planZ - centerOffset[2],
                  ),
                  candidateRotation: freeRotationRef.current,
                  movingIds: [node.id as AnyNodeId],
                  nodes: useScene.getState().nodes as Record<string, AnyNode>,
                  levelId: (currentLevelId() as AnyNodeId | null) ?? null,
                  gridStep: useEditor.getState().gridSnapStep,
                })
                const snappedPlanPosition = getVisualPosition(
                  snappedPosition,
                  freeRotationRef.current,
                )
                return [
                  snappedPlanPosition[0] + centerOffset[0],
                  snappedPlanPosition[2] + centerOffset[2],
                ]
              }
            : undefined,
        resolveAttachment:
          (attachmentEnabled && (groupMoveSnapPoseConfig || groupMoveSnapConfig)) || hasIntentPlan
            ? ([planX, planZ]) => {
                if (attachmentEnabled && (groupMoveSnapPoseConfig || groupMoveSnapConfig)) {
                  const snapArgs: Parameters<NonNullable<typeof groupMoveSnapPoseConfig>>[0] = {
                    node,
                    candidatePosition: canonicalPositionFromPlan(planX, floorY, planZ),
                    candidateRotation:
                      absolute && dragBounds?.center
                        ? freeRotationRef.current
                        : rotationRef.current,
                    movingIds: [node.id as AnyNodeId],
                    nodes: useScene.getState().nodes as Record<string, AnyNode>,
                    levelId: (currentLevelId() as AnyNodeId | null) ?? null,
                  }
                  const snappedPosition: GroupMoveSnapResult | null = groupMoveSnapPoseConfig
                    ? groupMoveSnapPoseConfig(snapArgs)
                    : (() => {
                        const position = groupMoveSnapConfig?.(snapArgs)
                        return position ? { position } : null
                      })()
                  if (snappedPosition) {
                    kindAttachmentSnapped = true
                    attachmentRotationY = snappedPosition.rotation ?? null
                    const snappedPlanPosition = getVisualPosition(
                      snappedPosition.position,
                      snappedPosition.rotation ?? rotationRef.current,
                    )
                    return [snappedPlanPosition[0], snappedPlanPosition[2]]
                  }
                }
                // Resolve intent datum snaps against the unquantized cursor proposal BEFORE grid
                // quantization so off-grid axis crossings (e.g. 0.25/0.25 on a 0.5 m grid) bind both axes.
                if (hasIntentPlan) {
                  const candidatePos = canonicalPositionFromPlan(planX, floorY, planZ)
                  const resolvedPlan = resolveIntentPlanMoveSnap({
                    node: liveMoveNode,
                    nodes: useScene.getState().nodes,
                    point: [candidatePos[0], candidatePos[2]],
                    levelId: currentLevelId(),
                    enabled: attachmentEnabled,
                  })
                  planSnapState.current = resolvedPlan
                  if (resolvedPlan && !resolvedPlan.willUnbind) {
                    const snappedPlanPosition = getVisualPosition(
                      [resolvedPlan.point[0], candidatePos[1], resolvedPlan.point[1]],
                      rotationRef.current,
                    )
                    return [snappedPlanPosition[0], snappedPlanPosition[2]]
                  }
                }
                return null
              }
            : undefined,
      })
      dragAnchorRef.current = resolved.anchor
      let [x, z] = resolved.point
      const attachmentSnapped = resolved.attachmentSnapped
      attachmentRotationRef.current = kindAttachmentSnapped ? attachmentRotationY : null
      const nextRotationY = resolveAttachmentPreviewRotation(
        freeRotationRef.current,
        attachmentRotationRef.current,
      )
      if (nextRotationY !== rotationRef.current) {
        rotationRef.current = nextRotationY
        setCursorRotationY(previewRotationY(nextRotationY))
      }

      const planSnap = planSnapState.current
      intentPlanSnapRef.current = planSnap
      if (planSnap && !planSnap.willUnbind) {
        useAlignmentGuides.getState().set([])
        publishIntentPlanSnap(planSnap)
      } else {
        publishIntentPlanSnap(planSnap)
        // Figma-style alignment snap layered on top of grid snap: when the
        // moving item's edge lines up (on X or Z) with another item's edge,
        // publish a guide. The guide connects to the nearest real corner of the
        // candidate (resolver tie-break), so the dot always sits on an actual
        // point. Alignment "lines" are DISPLAYED in every mode except Off
        // (isAlignmentGuideActive); the magnetic pull toward them applies only in
        // 'lines' mode (magnetic). Alt is force-place, not a snap bypass.
        if (!attachmentSnapped && isAlignmentGuideActive() && alignmentCandidates.length > 0) {
          const result = resolveAlignment({
            moving: movingDragBoundsAnchors(
              node,
              dragBounds,
              x,
              z,
              previewRotationY(rotationRef.current),
            ),
            candidates: alignmentCandidates,
            threshold: ALIGNMENT_THRESHOLD_M,
          })
          if (result.snap && magnetic) {
            x += result.snap.dx
            z += result.snap.dz
          }
          useAlignmentGuides.getState().set(result.guides)
        } else {
          useAlignmentGuides.getState().set([])
        }
      }

      // Magnetic port snap (duct terminals): mate a collar onto a nearby
      // duct run end. Takes precedence over grid / alignment snap; Alt
      // bypasses. Only kinds that opted in via `movable.portSnap`.
      if (magnetic && portSnapConfig) {
        // Build the preview node at the ORIGINAL position but with the LIVE
        // rotation so `def.ports` reflects any mid-drag R/T rotation. Without
        // this the snap solver mates the pre-rotation collar and commit then
        // writes the rotated node offset from the port it visually snapped to.
        const snapNode = buildPreviewNode(originalPosition, rotationRef.current)
        const mated = resolvePortSnap(snapNode, [x, z], portSnapConfig)
        if (mated) {
          x = mated[0]
          z = mated[1]
          useAlignmentGuides.getState().clear()
        }
      }

      let position = canonicalPositionFromPlan(x, floorY, z)
      if (
        !attachmentSnapped &&
        (magnetic || isGridSnapActive()) &&
        parentFrame?.magneticSnap &&
        frameParent
      ) {
        const preSnapPosition = position
        const snappedPosition = parentFrame.magneticSnap(
          node,
          frameParent,
          position,
          useScene.getState().nodes,
        )
        if (
          snappedPosition[0] !== position[0] ||
          snappedPosition[1] !== position[1] ||
          snappedPosition[2] !== position[2]
        ) {
          position = snappedPosition
          const snappedPlanPosition = getVisualPosition(position)
          x = snappedPlanPosition[0]
          z = snappedPlanPosition[2]
        }
        if (isAlignmentGuideActive() && parentFrame.magneticSnapMatches) {
          const guides = parentFrame
            .magneticSnapMatches(
              node,
              frameParent,
              preSnapPosition,
              snappedPosition,
              useScene.getState().nodes,
            )
            .map(alignmentGuideFromParentFrameMatch)
          if (guides.length > 0) useAlignmentGuides.getState().set(guides)
        }
      }
      if (!preserveLevelAndElevation && !parentFrame && pointed?.sourceNodeId) {
        const rotation = toCommitRotation(rotationRef.current)
        const effectiveNode = {
          ...((useScene.getState().nodes[node.id] ?? node) as Record<string, unknown>),
          position,
          rotation,
        } as AnyNode
        position = resolveFrozenFloorPlacementPatch(
          effectiveNode,
          { ...useScene.getState().nodes, [node.id]: effectiveNode },
          {
            position,
            rotation,
            elevation: pointed.elevation,
            preferredSlabId: pointed.supportSlabId,
          },
        ).position
      }
      position = resolvePosition(keepStartingElevation(position, rotationRef.current))
      // Carry connected ductwork along (preview only — committed on drop). A
      // position the connected joints cannot follow holds the last frame,
      // which is what the drop commits.
      if (!previewConnectivity(position, rotationRef.current)) return
      const visualPosition = getVisualPosition(position)
      hasMovedRef.current = true
      setCursorPosition(visualPosition)
      lastCursorRef.current = position
      recomputeValidity()

      // Pure imperative: move the mesh via its registered Object3D ref.
      applyMeshPose(position)
      // Publish to `useLiveTransforms` so the 2D floor plan can mirror
      // the drag in real-time (the floor-plan layer subscribes to this
      // store and overrides the node's rendered position when an entry
      // is set). Without this the 2D representation stays at the
      // committed scene position until the move ends.
      //
      // For position-based kinds (shelf, item, column, spawn) we write
      // the absolute world plan position here. Polygon-based kinds
      // (slab / ceiling / fence) follow a different delta contract —
      // their floor-plan move-targets handle the override themselves.
      // The pointer surface cap rides along so FloorElevationSystem's
      // per-frame Y agrees with this tool's preview.
      useLiveTransforms.getState().set(node.id, {
        position,
        rotation: rotationRef.current,
        supportElevationCap: supportCapRef.current ?? undefined,
      })
      syncParentFramePreview(position)
      markMovedNodeDirty()

      const soundStep = {
        coords: [x, z],
        gridSnapActive: isGridSnapActive() && !attachmentSnapped,
        gridStep: useEditor.getState().gridSnapStep,
      }
      if (itemSurfaceMove) {
        movementSfx.schedule(
          soundStep,
          () => !itemSurfaceMove.blocksGrid(event, cameraRef.current),
          true,
        )
      } else movementSfx.tick(soundStep, true)
    }

    const gridDispatch = createItemSurfaceGridDispatch(onGridMove)
    const receiveGridMove = (event: GridEvent) => {
      if (itemSurfaceMove?.hosted) gridDispatch.schedule(event)
      else {
        gridDispatch.cancel()
        onGridMove(event)
      }
    }

    /** Commit the move at the latest cursor position. Shared by every
     *  click variant — grid plane, the moved node itself, or any other
     *  3D surface the user happens to click on during the move.
     *
     *  Order is deliberate: write scene FIRST, then clear
     *  `useLiveTransforms`. If we cleared the live transform first,
     *  `ParametricNodeRenderer` would re-render with
     *  `position = liveTransform?.position ?? node.position` → undefined
     *  → original `node.position` (the scene write hasn't happened yet),
     *  briefly snapping the mesh back to its starting spot before the
     *  next render lands the new position. Writing scene first means
     *  every render shows either the live drag position (liveTransform
     *  still set) or the new committed position (liveTransform cleared
     *  AND scene updated) — never the original.
     */
    const commitAtCursor = (event: ClickTriggerEvent) => {
      // One physical click can reach here twice: `node:click` is synthesized
      // on *pointerup* (`use-node-events`),
      // while `grid:click` rides the browser's native *click* event from a
      // canvas DOM listener (`use-grid-events`) that deliberately ignores
      // stopPropagation — and this effect stays subscribed until React
      // re-renders after `exitMoveMode`. Without this guard the second pass
      // finds the fresh draft already deleted and takes the orphan re-create
      // path below, minting a hidden ghost copy and replaying the SFX.
      if (committed) return
      gridDispatch.flush()
      movementSfx.flush()
      if (itemSurfaceMove?.rejection || (itemSurfaceMove?.hosted && !itemSurfaceMove.valid)) return
      // Ignore a commit that fires before the cursor has moved into place —
      // it's the stray trailing click of whatever armed this move, not a
      // deliberate drop. Prevents preset re-arm from double-placing.
      if (!hasMovedRef.current) return
      // Refuse a drop on an invalid (red) footprint, matching the GLB item
      // tool — unless Alt (free place) is held to force placement. Other kinds
      // carry no validity box (`validRef` stays true), so they're never blocked.
      if (!validRef.current && !altRef.current) return
      const position = resolvePosition([...lastCursorRef.current])

      const rotation = toCommitRotation(rotationRef.current)
      let committedId = node.id as AnyNodeId

      if (useScene.getState().nodes[node.id]) {
        const effectiveNode = {
          ...((useScene.getState().nodes[node.id] ?? node) as Record<string, unknown>),
          position,
          rotation,
        } as AnyNode
        const liveCommitNode = useScene.getState().nodes[node.id] ?? node
        const planBindingPatch = buildIntentPlanCommitPatch(
          liveCommitNode,
          intentPlanSnapRef.current,
        )
        const data = {
          ...(itemSurfaceMove ? { parentId: effectiveNode.parentId } : {}),
          position,
          rotation,
          ...planBindingPatch,
          // The pointer cap makes the persisted host reproduce the capped
          // election — a drop under a deck stores the aimed-at lower slab
          // (or the ground), not the deck hanging above.
          ...(preserveLevelAndElevation
            ? {}
            : resolveSupportSlabPatch(
                effectiveNode,
                {
                  ...useScene.getState().nodes,
                  [node.id]: effectiveNode,
                },
                {
                  maxElevation: supportCapRef.current,
                  preferredSlabId: supportSurfaceRef.current?.supportSlabId,
                  pinSupport: supportSurfaceRef.current?.sourceNodeId != null,
                },
              )),
          ...(isNew
            ? {
                metadata: stripPlacementMetadataFlags(node.metadata),
                visible: true,
              }
            : null),
        } as Partial<AnyNode>

        if (isNew) {
          const finalId = commitFreshPlacementSubtree(node.id as AnyNodeId, data, (reason) => {
            setSurfaceRejection(reason)
            setValid(false)
          })
          if (!finalId) return
          committed = true
          committedId = finalId
        } else {
          // Fold the connected-ductwork follow-updates into the SAME
          // batch as the moved node so the whole thing is one undo step.
          const connectivityUpdates = connectivityRef.current
            ? resolveConnectivityUpdates(
                connectivityRef.current,
                buildPreviewNode(position, rotationRef.current),
              )?.filter((u) => useScene.getState().nodes[u.id])
            : []
          if (!connectivityUpdates) return
          const surfaceId = surfaceAttachmentId(effectiveNode)
          itemSurfaceMove?.restore()
          useScene.temporal.getState().resume()
          useScene
            .getState()
            .updateNodes([
              { id: node.id as AnyNodeId, data },
              ...surfaceAttachmentUpdates(node.id, effectiveNode.parentId, surfaceId),
              ...connectivityUpdates,
            ])
          // Kind-owned derived-state maintenance after a parent-frame move
          // (cabinet run re-flow + linked corner-run re-anchor). Runs in the
          // resumed window so its writes are undoable alongside the move.
          if (parentFrame?.onCommit && frameParent) {
            const liveNode = useScene.getState().nodes[node.id as AnyNodeId]
            const liveParent = useScene.getState().nodes[frameParent.id as AnyNodeId]
            if (liveNode && liveParent) {
              parentFrame.onCommit(liveNode, liveParent, createSceneApi(useScene))
              const committedNodes = useScene.getState().nodes
              const committedParent = committedNodes[frameParent.id as AnyNodeId]
              if (committedParent) {
                useScene
                  .getState()
                  .updateNode(
                    committedParent.id,
                    resolveSupportSlabPatch(committedParent, committedNodes),
                  )
              }
            }
          }
          useScene.temporal.getState().pause()
          committed = true
        }
      } else if (node.parentId) {
        // Orphan re-create path: re-parse via the registry's schema.
        const def = nodeRegistry.get(node.type)
        if (def) {
          const reparsed = def.schema.parse({
            ...(node as Record<string, unknown>),
            id: undefined,
            metadata: {},
            position,
            rotation,
          }) as AnyNode
          const committedNode = def.schema.parse({
            ...reparsed,
            parentId: node.parentId,
            ...(preserveLevelAndElevation
              ? {}
              : resolveSupportSlabPatch(
                  { ...reparsed, parentId: node.parentId } as AnyNode,
                  {
                    ...useScene.getState().nodes,
                    [reparsed.id]: reparsed,
                  },
                  {
                    maxElevation: supportCapRef.current,
                    preferredSlabId: supportSurfaceRef.current?.supportSlabId,
                    pinSupport: supportSurfaceRef.current?.sourceNodeId != null,
                  },
                )),
          }) as AnyNode
          useScene.temporal.getState().resume()
          useScene.getState().createNode(committedNode, node.parentId as AnyNodeId)
          useScene.temporal.getState().pause()
          committed = true
        }
      }

      // Clear after the scene write so React reconciles against the new
      // canonical position, then restamp the lifted presentation Y for the
      // current frame.
      useLiveTransforms.getState().clear(node.id)
      // Connected ductwork is now committed to the store — drop its live
      // overrides so the renderers read the canonical path/position.
      clearConnectivityOverrides()
      clearParentFramePreview()
      applyMeshPose(position)

      useAlignmentGuides.getState().clear()
      if (isNew && committed) {
        useViewer.getState().setSelection({ selectedIds: [committedId] })
      }

      sfxEmitter.emit('sfx:item-place')
      useEditor.getState().setMovingNodeOrigin('3d')
      exitMoveMode()

      // Stop further propagation so other listeners (e.g. a selection
      // change on the clicked node) don't fire during the commit click.
      const native = (event as { nativeEvent?: unknown }).nativeEvent
      if (
        native &&
        typeof (native as { stopPropagation?: () => void }).stopPropagation === 'function'
      ) {
        ;(native as { stopPropagation: () => void }).stopPropagation()
      }
      const direct = (event as { stopPropagation?: () => void }).stopPropagation
      if (typeof direct === 'function') direct.call(event)
    }

    // R / T rotate the dragged node about Y in 45° steps — matching the GLB
    // item placement keys (and the "Rotate" hints the move HUD shows). Applied
    // imperatively + mirrored to the live transform; committed on drop.
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return
      // Hold Alt (free place) to force placement on an invalid (red) footprint,
      // matching the GLB item tool. Recolour the box to green while held.
      if (e.key === 'Alt') {
        altRef.current = true
        recomputeValidity()
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      let delta = 0
      if (e.key === 'r' || e.key === 'R') delta = ROTATION_STEP
      else if (e.key === 't' || e.key === 'T') delta = -ROTATION_STEP
      else return
      e.preventDefault()
      const nextFreeRotation = resolveMoveRotationStep(
        freeRotationRef.current,
        delta,
        attachmentRotationRef.current,
      )
      if (nextFreeRotation === null) return
      const hostedPose = itemSurfaceMove?.rotate(nextFreeRotation)
      let position = hostedPose?.position ?? lastCursorRef.current
      if (
        !hostedPose &&
        hasMovedRef.current &&
        (useAbsoluteCursorPlacement || cursorAttached) &&
        dragBounds?.center
      ) {
        const planCenter = offsetPlanPositionByLocalCenter(
          getVisualPosition(position),
          dragBounds.center,
          previewRotationY(rotationRef.current),
        )
        const planOrigin = offsetPlanPositionByLocalCenter(
          planCenter,
          [-dragBounds.center[0], 0, -dragBounds.center[2]],
          previewRotationY(nextFreeRotation),
        )
        position = canonicalPositionFromPlan(planOrigin[0], position[1], planOrigin[2])
      }
      const rotationY = hostedPose?.rotationY ?? nextFreeRotation
      position = keepStartingElevation(position, rotationY)
      // Rotating the fitting swings its collars — connected ducts follow. A
      // swing they cannot follow holds the last frame; a surface-hosted node
      // has already turned with its host, so its drop refuses instead.
      if (!previewConnectivity(position, rotationY) && !hostedPose) return
      sfxEmitter.emit('sfx:item-rotate')
      lastCursorRef.current = position
      freeRotationRef.current = rotationY
      rotationRef.current = rotationY
      setCursorRotationY(previewRotationY(rotationRef.current))
      const visualPosition = getVisualPosition(position)
      setCursorPosition(visualPosition)
      applyMeshPose(position)
      if (!itemSurfaceMove?.hosted)
        useLiveTransforms.getState().set(node.id, {
          position,
          rotation: rotationRef.current,
          supportElevationCap: supportCapRef.current ?? undefined,
        })
      syncParentFramePreview(position)
      markMovedNodeDirty()
      // Rotation changes the footprint's collision span — re-check validity.
      if (!itemSurfaceMove?.hosted && itemSurfaceMove?.rejection && lastSurfaceEvent)
        onItemMove(lastSurfaceEvent)
      else recomputeValidity()
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') {
        altRef.current = false
        recomputeValidity()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)

    const surfaceKinds = Array.from(nodeRegistry.kindEntries(), ([kind]) => kind).filter(
      (kind) => !NON_PHYSICAL_HOST_KINDS.includes(kind),
    )
    for (const kind of surfaceKinds) {
      emitter.on(`${kind}:enter` as never, onItemMove)
      emitter.on(`${kind}:move` as never, onItemMove)
      emitter.on(`${kind}:leave` as never, onItemLeave)
      emitter.on(`${kind}:click` as never, commitAtCursor)
    }
    emitter.on('grid:move', receiveGridMove)
    emitter.on('grid:click', commitAtCursor)

    const onPlacementDragPointerUp = (event: PointerEvent) => {
      if (!useEditor.getState().placementDragMode) return
      if (event.button !== 0) return
      swallowNextClick()
      if (!hasMovedRef.current) {
        exitMoveMode()
        return
      }
      commitAtCursor({
        nativeEvent: event,
        stopPropagation: () => event.stopPropagation(),
      } as unknown as ClickTriggerEvent)
    }
    window.addEventListener('pointerup', onPlacementDragPointerUp)

    emitter.on('node:click', commitAtCursor)

    const onCancel = () => {
      movementSfx.cancel()
      gridDispatch.cancel()
      useLiveTransforms.getState().clear(node.id)
      clearConnectivityOverrides()
      clearParentFramePreview()
      if (isNew) {
        updateSurfaceNode(node.id, {}, null)
        if (!ownsSubtree) useScene.getState().deleteNode(node.id)
      } else {
        itemSurfaceMove?.restore()
        applyMeshPose(originalPosition, originalRotationY)
        markMovedNodeDirty()
      }
      useAlignmentGuides.getState().clear()
      useScene.temporal.getState().resume()
      markToolCancelConsumed()
      exitMoveMode()
    }
    emitter.on('tool:cancel', onCancel)

    return () => {
      movementSfx.cancel()
      gridDispatch.cancel()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      suppressRaycastsRef.current = null
      for (const kind of surfaceKinds) {
        emitter.off(`${kind}:enter` as never, onItemMove)
        emitter.off(`${kind}:move` as never, onItemMove)
        emitter.off(`${kind}:leave` as never, onItemLeave)
        emitter.off(`${kind}:click` as never, commitAtCursor)
      }
      emitter.off('grid:move', receiveGridMove)
      emitter.off('grid:click', commitAtCursor)
      window.removeEventListener('pointerup', onPlacementDragPointerUp)
      emitter.off('node:click', commitAtCursor)
      emitter.off('tool:cancel', onCancel)
      // Restore the moved meshes' raycast so they're hoverable / selectable
      // again after the drag ends.
      for (const restore of restoreRaycasts) restore()
      // Drop any alignment guides this drag published — covers Esc / mid-drag
      // unmount / commit paths uniformly.
      useAlignmentGuides.getState().clear()
      const finalisedBy2D = useEditor.getState().movingNodeOrigin === '2d'
      if (!committed && !finalisedBy2D && (!isNew || (!ownsSubtree && itemSurfaceMove))) {
        useLiveTransforms.getState().clear(node.id)
        clearConnectivityOverrides()
        clearParentFramePreview()
        itemSurfaceMove?.restore()
        applyMeshPose(originalPosition, originalRotationY)
        markMovedNodeDirty()
      }
      useScene.temporal.getState().resume()
    }
  }, [
    boxDimensions,
    engine,
    resolvedFootprint,
    itemSurfaceMove,
    dragBounds,
    canonicalPositionFromPlan,
    parentFrame,
    frameParent,
    parentFrameCollides,
    cursorAttached,
    portSnapConfig,
    groupMoveSnapConfig,
    groupMoveSnapPoseConfig,
    movableValidityConfig,
    gridSnapPositionConfig,
    exitMoveMode,
    isFreshPlacement,
    node,
    originalPosition,
    originalPlanPosition,
    originalRotationY,
    preserveLevelAndElevation,
    previewRotationY,
    revealFreshPlacement,
    useAbsoluteCursorPlacement,
    visualPositionFor,
  ])

  // Forward-facing triangle for the footprint-box branch (item / shelf / column
  // — anything that renders `<PlacementBox>`). Published to the editor-side
  // overlay; the `<DragBoundingBox>` branch (e.g. stair, which has no centred
  // footprint) publishes its own. The box is centred on `cursorPosition`, so
  // the footprint centre is the origin. Clears on unmount.
  const facing = resolveFacingIndicator(node.type)
  useEffect(() => {
    if (!previewVisible || !facing || !boxDimensions) return
    useFacingPose.getState().set({
      position: cursorPosition,
      rotationY: cursorRotationY,
      depth: boxDimensions[2],
      center: dragBounds?.center ? [dragBounds.center[0], dragBounds.center[2]] : undefined,
      reversed: facing.reversed,
    })
  }, [previewVisible, facing, boxDimensions, dragBounds, cursorPosition, cursorRotationY])
  useEffect(() => () => useFacingPose.getState().clear(), [])

  if (!previewVisible) return null

  if (boxDimensions && !dragBounds?.center) {
    return (
      <group ref={previewGroupRef}>
        <PlacementBox
          dimensions={boxDimensions}
          position={cursorPosition}
          rotationY={cursorRotationY}
          valid={valid}
        />
      </group>
    )
  }

  const dragCenterPosition =
    dragBounds?.center && dragBounds.size
      ? offsetPlanPositionByLocalCenter(cursorPosition, dragBounds.center, cursorRotationY)
      : cursorPosition

  return (
    <group ref={previewGroupRef}>
      <CursorSphere color="#a78bfa" height={2.5} position={dragCenterPosition} />
      <DragBoundingBox
        center={dragBounds?.center}
        centerY={dragBounds?.centerY}
        color={
          surfaceRejection
            ? INVALID_COLOR
            : boxDimensions
              ? valid
                ? VALID_COLOR
                : INVALID_COLOR
              : undefined
        }
        nodeId={node.id}
        position={cursorPosition}
        rotationY={cursorRotationY}
        size={dragBounds?.size}
      />
    </group>
  )
}
