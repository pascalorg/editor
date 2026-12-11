'use client'

import {
  type AlignmentAnchor,
  type AnyNode,
  canHostOnTop,
  canHostSurfaceChild,
  editRecord,
  emitter,
  evaluateSurface,
  type GridEvent,
  generateId,
  holdHiddenWallPointerEvents,
  type NodeEvent,
  nodeAlignmentAnchors,
  nodeRegistry,
  openingHostCoordinates,
  openingHostFeatures,
  openingHostNormalComponent,
  openingHostPlanDistance,
  placementChoiceIndex,
  placementHitHost,
  placementSurface,
  placementSurfaceHosts,
  relativeSurfaceFrame,
  roofSurfaceFeatureAt,
  sceneRegistry,
  surfaceCoordinates,
  surfaceFeatures,
  surfacePlanContains,
  surfacePlanElevation,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { transformPoint } from '@pascal-app/core/procedural-items'
import { isTypingTarget, useViewer, useViewerEngine } from '@pascal-app/viewer'
import {
  type ComponentType,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { type Group, Matrix3, Matrix4, type Object3D, Quaternion, Ray, Vector3 } from 'three'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import { clearPlacementSurface } from '../../../lib/active-placement-surface'
import { cameraFacingYaw } from '../../../lib/camera-facing'
import { familySurfacePoint } from '../../../lib/family-surface-point'
import { isFreeRotatable, playRotationKeySFX } from '../../../lib/node-rotation'
import {
  createPlacementFamilyGesture,
  isFloorStandingSurfacePlacement,
  type PlacementInput,
  type PlacementProposal,
  placementUsesRigidPreview,
} from '../../../lib/placement-family'
import { syncPlacementGridSurface } from '../../../lib/placement-grid-surface'
import {
  authoredPlacementPoint,
  groundRelativePlacementPosition,
  placementPresentationOffset,
  presentedPlacementPoint,
} from '../../../lib/placement-presentation'
import type { RunningGesture } from '../../../lib/run-gesture'
import { createMovementSfxTick } from '../../../lib/sfx/movement-tick'
import { triggerSFX } from '../../../lib/sfx-bus'
import { placesOnSiteGround } from '../../../lib/site-ground-tools'
import { surfacePlacementGuides } from '../../../lib/surface-placement-guides'
import useAlignmentGuides from '../../../store/use-alignment-guides'
import useEditor, { isGridSnapActive, isMagneticSnapActive } from '../../../store/use-editor'
import useInteractionScope, { useMovingNode } from '../../../store/use-interaction-scope'
import useOpeningGuides from '../../../store/use-opening-guides'
import usePlacementPreview from '../../../store/use-placement-preview'
import { visibleScene } from '../../../store/view-layout'
import { swallowNextClick } from '../../editor/node-arrow-handles'
import { DrawingFamilyMoveTool } from './drawing-family-move-tool'
import { DrawingFamilyTool } from './drawing-family-tool'
import { GeometryPreview } from './family-geometry-preview'
import {
  type FloorProjectionHandle,
  type FloorProjectionPose,
  PlacementFloorProjection,
} from './placement-floor-projection'

const identity = {
  position: [0, 0, 0] as [number, number, number],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as [[number, number, number], [number, number, number], [number, number, number]],
}
const pointIn = (
  point: [number, number, number],
  host: ReturnType<ReturnType<typeof worldPoses>['pose']>,
) => relativeSurfaceFrame({ ...identity, position: point }, host ?? identity).position

/** The node inside `host`'s subtree whose own geometry `object` belongs to, if not `host`. */
function mountedOwner(
  host: AnyNode,
  object: Object3D,
  nodes: Readonly<Record<string, AnyNode>>,
): AnyNode | undefined {
  const root = sceneRegistry.nodes.get(host.id)
  const chain = new Set<Object3D>()
  for (let at: Object3D | null = object; at && at !== root; at = at.parent) chain.add(at)
  let owner = host
  for (;;) {
    const child = ('children' in owner ? (owner.children as unknown[]) : [])
      .map((id) => (typeof id === 'string' ? nodes[id] : undefined))
      .find((candidate) => {
        const registered = candidate && sceneRegistry.nodes.get(candidate.id)
        return !!registered && chain.has(registered)
      })
    if (!child) break
    owner = child
  }
  return owner === host ? undefined : owner
}

/** What the ghost renders; its pose travels separately (`GhostPose`). */
type Ghost = { node: AnyNode; valid: boolean; rigid: boolean; shape: string }

/** The ghost's building-local pose and its floor projection. */
type GhostPose = FloorProjectionPose & {
  position: [number, number, number]
  quaternion: Quaternion
}

/**
 * What a kind's preview builds from: the draft without its pose, which the preview group
 * supplies. Equal shapes reuse the mounted preview, so moving the cursor rebuilds no mesh.
 */
const previewShape = (node: AnyNode) =>
  JSON.stringify({ ...node, position: undefined, rotation: undefined })

function applyGhostPose(
  pose: GhostPose | null,
  group: Group | null,
  projection: FloorProjectionHandle | null,
) {
  if (!pose) return
  // Only a scene object takes the pose (a plan-only mount renders the group as a DOM node).
  if (group?.isObject3D) {
    group.position.set(...pose.position)
    group.quaternion.copy(pose.quaternion)
  }
  projection?.update(pose)
}

/** Canvas input adapter. Plan events and mesh hits both feed the family's controller. */
export default function PlacementFamilyTool() {
  const tool = useEditor((s) => s.tool)
  const moving = useMovingNode()
  const family = nodeRegistry.get(moving?.type ?? tool ?? '')?.placement?.family
  if (moving && (family === 'draw-area' || family === 'draw-along-path'))
    return <DrawingFamilyMoveTool />
  return family === 'draw-area' || family === 'draw-along-path' ? (
    <DrawingFamilyTool />
  ) : (
    <SurfacePlacementFamilyTool />
  )
}

export function SurfacePlacementFamilyTool({ source }: { source?: AnyNode } = {}) {
  const scene = useEditor(visibleScene)
  const engine = useViewerEngine()
  const tool = useEditor((s) => s.tool)
  const activeMoving = useMovingNode()
  const moving = source ?? activeMoving
  const selectedLevelId = useViewer((s) => s.selection.levelId)
  const kind = moving?.type ?? tool
  const selectedItem = useEditor((s) => s.selectedItem)
  const toolDefaults = useEditor((s) => (kind ? s.toolDefaults[kind] : undefined))
  const definition = kind ? nodeRegistry.get(kind) : undefined
  const levelId =
    selectedLevelId ??
    (definition?.placement?.family === 'place-on-surface' &&
    definition.placement.options.parent === 'site'
      ? useScene.document.byKind('site')[0]?.id
      : undefined)
  // The cursor moves the ghost through refs (`applyGhostPose`); React renders it again only
  // when its shape, validity or rigid hand-off changes.
  const [ghost, setGhost] = useState<Ghost | null>(null)
  const ghostPose = useRef<GhostPose | null>(null)
  const ghostGroup = useRef<Group>(null)
  const ghostProjection = useRef<FloorProjectionHandle>(null)
  useLayoutEffect(() =>
    applyGhostPose(ghostPose.current, ghostGroup.current, ghostProjection.current),
  )
  const Preview = useMemo(
    () =>
      definition?.preview
        ? (lazy(definition.preview) as ComponentType<{ node: AnyNode; invalid?: boolean }>)
        : GeometryPreview,
    [definition],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: catalog selection reseeds through the kind's placedFields hook.
  useEffect(() => {
    if (
      !definition?.placement ||
      (!moving && definition.placement.ready && !definition.placement.ready()) ||
      !levelId ||
      !['place-on-surface', 'hosted-opening'].includes(definition.placement.family)
    )
      return
    const family = definition.placement
    if (family.family !== 'place-on-surface' && family.family !== 'hosted-opening') return
    const roofOpening =
      family.family === 'hosted-opening' &&
      family.options.hosts.includes('roof') &&
      !family.options.hosts.includes('wall')
    const roofPlacement =
      roofOpening ||
      (family.family === 'place-on-surface' && family.options.surfaces.includes('roof'))
    let surfaceParentId: string | null = null
    if (family.family === 'place-on-surface' && family.options.parent === 'site') {
      surfaceParentId = levelId
      while (
        surfaceParentId &&
        useScene.document.get(surfaceParentId)?.type !== family.options.parent
      )
        surfaceParentId = useScene.document.get(surfaceParentId)?.parentId ?? null
    }
    let releaseWallEvents = () => {}
    if (moving) {
      const scope = useInteractionScope.getState()
      if (!scope.adoptSubtree(moving.id) && moving.metadata?.isNew) {
        const stored = useScene.document.get(moving.id)
        if (stored) {
          scope.noteSubtreeCreation(stored)
          scope.adoptSubtree(moving.id)
        }
      }
    }
    const restoreRaycasts: Array<() => void> = []
    let stopSnapUpdates = () => {}
    let handledRelease = false
    let inputEpoch = 0
    let disposed = false
    let committed = false
    let space = false
    let rightPress: { x: number; y: number; time: number } | null = null
    const movement = createMovementSfxTick()
    const navigates = (native?: {
      shiftKey?: boolean
      ctrlKey?: boolean
      metaKey?: boolean
      buttons?: number
    }) =>
      space ||
      (!moving && native?.shiftKey) ||
      !!((native?.buttons ?? 0) & 6) ||
      useViewer.getState().cameraDragging
    const freshId = () => {
      const result = definition.schema.shape.id.safeParse(undefined)
      return result.success ? result.data : generateId(kind!)
    }
    let node =
      moving ??
      (definition.schema.parse({
        ...definition.defaults(),
        ...toolDefaults,
        type: kind,
        id: freshId(),
        parentId: levelId,
        ...(definition.classKinds ? { containedIn: levelId } : {}),
      }) as AnyNode)
    if (!moving && family.family === 'place-on-surface' && 'rotation' in node)
      node = {
        ...node,
        rotation: Array.isArray(node.rotation)
          ? [node.rotation[0], cameraFacingYaw(), node.rotation[2]]
          : cameraFacingYaw(),
      } as AnyNode
    if (!moving && family.placedFields) {
      node = { ...node, ...family.placedFields(node) } as AnyNode
      node = {
        ...node,
        ...family.placedFields(node, { nodes: useScene.getState().nodes, supportElevation: null }),
      } as AnyNode
    }
    let controller = createPlacementFamilyGesture({
      node,
      definition: family,
      moving: !!moving,
      onPreview: preview,
    })
    let running: RunningGesture<PlacementInput> | null = null
    let last: PlacementInput | null = null
    const pressDrag = !!moving && useEditor.getState().placementDragMode
    let grabOffset: [number, number, number] | null = null
    const initialBounds = definition.capabilities.dragBounds?.(node, useScene.getState().nodes)
    const initialCenter = initialBounds?.center ?? [0, 0, 0]
    const initialPose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
      node.id,
    )
    const anchor = initialPose
      ? initialPose.axes[0].map(
          (n, i) => n * initialCenter[0] + initialPose.axes[2][i]! * initialCenter[2],
        )
      : initialCenter
    const cursorPoint = (
      point: [number, number, number],
      poses: ReturnType<typeof worldPoses>,
    ): [number, number, number] => {
      if (!pressDrag && !grabOffset) return [point[0] - anchor[0]!, point[1], point[2] - anchor[2]!]
      if (!grabOffset) {
        const origin = poses.pose(node.id)?.position ?? point
        grabOffset = point.map((value, index) => value - origin[index]!) as [number, number, number]
      }
      return point.map((value, index) => value - grabOffset![index]!) as [number, number, number]
    }
    let flipped = false
    let turn = 0
    let candidateRecord: Readonly<Record<string, AnyNode>> | null = null
    let planarCandidates: AnyNode[] = []
    let wallCandidateRecord: Readonly<Record<string, AnyNode>> | null = null
    let planarWallCandidates: AnyNode[] = []
    let alignmentRecord: Readonly<Record<string, AnyNode>> | null = null
    let alignmentCandidates: AlignmentAnchor[] = []
    let shown: Ghost | null = null
    function preview(next: PlacementProposal | null) {
      const nodes = useScene.getState().nodes
      // One pose pass per proposal places the ghost, its floor projection and a refusal reason.
      let reasonAt: [number, number, number] | null = null
      if (next) {
        const overlay = editRecord(nodes)
        overlay[next.node.id] = next.node
        const poses = worldPoses(overlay, { explicitParents: true })
        let pose = poses.pose(next.node.id)
        // Cursor refusals already include the pointed surface height; do not add
        // an authored node's implicit floor support to that height a second time.
        if (!next.valid && next.placementPoint && pose && 'position' in next.node)
          pose = {
            ...pose,
            position: transformPoint(
              next.node.parentId ? (poses.pose(next.node.parentId) ?? identity) : identity,
              next.node.position,
            ),
          }
        if (
          next.valid &&
          pose &&
          family.family === 'place-on-surface' &&
          family.options.parent === 'site' &&
          'position' in next.node
        ) {
          const reference =
            shown?.valid && shown.shape === previewShape(next.node) ? shown.node : next.node
          pose = {
            ...pose,
            position: transformPoint(
              next.node.parentId ? (poses.pose(next.node.parentId) ?? identity) : identity,
              groundRelativePlacementPosition(next.node, reference, nodes),
            ),
          }
        }
        // A refused ghost sits at the cursor; its reason is drawn beside it in plan and 3D.
        const landing = next.placementPoint
          ? transformPoint(
              next.node.parentId ? (poses.pose(next.node.parentId) ?? identity) : identity,
              next.placementPoint,
            )
          : undefined
        if (!next.valid && pose) reasonAt = pointIn(landing ?? pose.position, poses.pose(levelId!))
        const buildingId = useViewer.getState().selection.buildingId
        const building = buildingId ? (poses.pose(buildingId) ?? identity) : identity
        const offset = placementPresentationOffset(next.node.parentId, nodes)
        const presented = pose
          ? {
              ...pose,
              position: pose.position.map((v, i) => v + offset[i]!) as [number, number, number],
            }
          : identity
        const at = relativeSurfaceFrame(presented, building)
        // Parent group is building-local. Matrix is assembled from document frames only.
        const matrix = [...at.axes[0], 0, ...at.axes[1], 0, ...at.axes[2], 0, ...at.position, 1]
        ghostPose.current = {
          position: at.position,
          quaternion: new Quaternion().setFromRotationMatrix(new Matrix4().fromArray(matrix)),
          centerX: at.position[0],
          centerY: at.position[1],
          centerZ: at.position[2],
          floorY:
            relativeSurfaceFrame(poses.pose(levelId!) ?? identity, building).position[1] +
            offset[1],
          width: 'width' in next.node ? next.node.width : 0.6,
          rotationY: Math.atan2(-at.axes[0][2], at.axes[0][0]),
        }
        applyGhostPose(ghostPose.current, ghostGroup.current, ghostProjection.current)
        // Building-owned placements still draw on the selected level's presented
        // plane. Their ghost spans levels, but input must not subtract the gap twice.
        syncPlacementGridSurface(
          next.node,
          nodes,
          poses,
          landing,
          family.family === 'place-on-surface' && family.options.parent === 'building'
            ? levelId
            : next.node.parentId,
        )
        const rigid = !!moving && next.valid && placementUsesRigidPreview(next.node, moving, family)
        const shape = previewShape(next.node)
        if (shown?.shape !== shape || shown.valid !== next.valid || shown.rigid !== rigid) {
          shown = { node: next.node, valid: next.valid, rigid, shape }
          setGhost(shown)
        }
      } else {
        ghostPose.current = null
        syncPlacementGridSurface(null, nodes)
        if (shown) {
          shown = null
          setGhost(null)
        }
      }
      useOpeningGuides.getState().set(next ? surfacePlacementGuides(next.node, nodes) : [])
      useAlignmentGuides.getState().set(next?.guides ?? [])
      const parent = next?.node.parentId ? nodes[next.node.parentId] : null
      if (next) {
        usePlacementPreview.getState().setValidity(next.valid, next.reason, reasonAt)
        usePlacementPreview.getState().set(next.node, parent)
      } else usePlacementPreview.getState().clear()
    }
    const finish = () => {
      useEditor.getState().setMovingNode(null)
      useEditor.getState().setTool(null)
      useEditor.getState().setMode('select')
    }
    const update = (input: PlacementInput) => {
      if (input.host) input = { ...input, host: useScene.document.get(input.host.id) }
      if (family.family === 'place-on-surface') {
        const nodes = useScene.getState().nodes
        if (alignmentRecord !== nodes) {
          alignmentRecord = nodes
          alignmentCandidates = useScene.document
            .byParent(levelId)
            .filter((candidate) => candidate.id !== node.id)
            .flatMap((candidate) => nodeAlignmentAnchors(candidate, nodes))
        }
        input = {
          ...input,
          alignment: {
            candidates: alignmentCandidates.filter((anchor) => anchor.nodeId !== input.host?.id),
            magnetic: isMagneticSnapActive(),
          },
        }
      }
      if (family.family === 'hosted-opening')
        input = { ...input, alignment: { candidates: [], magnetic: isMagneticSnapActive() } }
      last = input
      // Every canvas listener and every mesh a pointer event crosses may propose (refused faces
      // included); the last proposal of the event is the one shown. Resolve it once, after the
      // event's handlers ran, instead of previewing each: at the window, where the pointer event
      // ends its dispatch, or after the current task for input that is not a pointer event.
      if (!pending && !pointerDispatch) queueMicrotask(flush)
      pending = input
    }
    let pending: PlacementInput | null = null
    let pendingGrid: { event: GridEvent; fromPlan: boolean; native: object; epoch: number } | null =
      null
    let pointerDispatch = false
    const pointerArrives = () => {
      pointerDispatch = true
      pendingGrid = null
      // A listener that stops the event short of the window still gets its proposal shown.
      setTimeout(() => pointerDispatch && pointerLeaves())
    }
    const pointerLeaves = () => {
      pointerDispatch = false
      const deferred = pendingGrid
      pendingGrid = null
      if (
        deferred &&
        deferred.epoch === inputEpoch &&
        !disposed &&
        !committed &&
        !hostEvents.has(deferred.native)
      )
        applyGrid(deferred.event, deferred.fromPlan)
      flush()
    }
    const flush = () => {
      const input = pending
      pending = null
      if (!input || disposed || committed) return
      if (!running?.active) running = controller.start()
      const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
      const hostFrame = input.host ? poses.pose(input.host.id) : poses.pose(input.parentId!)
      const soundPoint = hostFrame ? transformPoint(hostFrame, input.point) : input.point
      movement.schedule(
        {
          coords: [soundPoint[0], soundPoint[2]],
          gridSnapActive: !input.alt && input.gridStep > 0,
          gridStep: input.gridStep,
        },
        () => !!controller.proposal()?.valid,
      )
      running.preview({
        ...input,
        side: flipped ? (input.side === 'back' ? 'front' : 'back') : input.side,
        flipped,
        turn,
        ...(family.family === 'place-on-surface' &&
        flipped &&
        (input.feature === 'a' || input.feature === 'b')
          ? { feature: input.feature === 'a' ? 'b' : 'a' }
          : {}),
      })
    }
    const commit = () => {
      flush()
      if (committed || !controller.proposal()?.valid || useScene.getState().readOnly) return
      movement.flush()
      triggerSFX('sfx:item-place')
      running?.commit()
      running = null
      const id = controller.committedId()
      committed = true
      preview(null)
      if (moving || useEditor.getState().continuationByContext.point !== 'repeat') {
        finish()
        useViewer.getState().setSelection({ selectedIds: [id] })
      } else {
        committed = false
        node = definition.schema.parse({ ...node, id: freshId() }) as AnyNode
        controller = createPlacementFamilyGesture({ node, definition: family, onPreview: preview })
      }
    }
    const hostEvents = new WeakSet<object>()
    const gridClickEvents = new WeakSet<object>()
    const refusedHosts = new WeakMap<object, Set<string>>()
    const grid = (event: GridEvent, fromPlan = false) => {
      handledRelease = false
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (fromPlan || !native) return applyGrid(event, fromPlan)
      // A native grid listener and the mesh hit share one pointer event. The hit wins
      // in either dispatch order, without placing a temporary draft on the floor.
      const epoch = inputEpoch
      if (pointerDispatch) {
        pendingGrid = { event, fromPlan, native, epoch }
        return
      }
      queueMicrotask(() => {
        if (epoch === inputEpoch && !disposed && !committed && !hostEvents.has(native))
          applyGrid(event, fromPlan)
      })
    }
    const applyGrid = (event: GridEvent, fromPlan = false) => {
      const nodes = useScene.getState().nodes
      const poses = worldPoses(nodes, { explicitParents: true })
      const point = cursorPoint(
        familySurfacePoint(
          event,
          surfaceParentId && !event.surfaceHit ? nodes[surfaceParentId] : undefined,
          nodes,
        ),
        poses,
      )
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (navigates(native)) {
        native?.preventDefault?.()
        leave()
        return
      }
      const target = native?.target
      const plan =
        fromPlan ||
        (typeof Element !== 'undefined' && target instanceof Element && !!target.closest('svg'))
      const input: PlacementInput = {
        point: pointIn(point, poses.pose(levelId)),
        parentId: levelId,
        gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
        alt: native?.altKey,
        view: plan ? '2d' : '3d',
      }
      const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
      const standsOnFloor = isFloorStandingSurfacePlacement(node, family, nodes)
      const currentSurface =
        moving && plan && (binding || node.parentId)
          ? placementSurface(binding ? nodes[binding.target] : nodes[node.parentId!])
          : null
      const constrainedSurface =
        family.surface?.(node) ??
        (standsOnFloor && currentSurface === 'wall' ? 'floor' : currentSurface)
      let host = event.surfaceHit ? nodes[event.surfaceHit.hostId] : undefined
      // A wall-mounted item hangs inside its wall's subtree, so the canvas surface query names
      // the wall for the item's own faces. The item owns them: its top takes the hit as a mesh
      // hit would, and its other faces refuse rather than reach the wall behind.
      const rawMounted =
        host && !plan && event.surfaceObject && family.family === 'place-on-surface'
          ? mountedOwner(host, event.surfaceObject, nodes)
          : undefined
      const mounted = rawMounted?.id === node.id ? undefined : rawMounted
      // Canvas listeners can finish before mesh dispatch. Claim the semantic host through
      // the same path now, so a later grid/ancestor hit cannot replace this proposal.
      const hitHost =
        mounted ??
        (!plan &&
        (family.family === 'hosted-opening' || (host && (event.surfaceNormal || surfaceParentId)))
          ? host
          : undefined)
      if (hitHost) {
        const frame = event.localFrameId ? poses.pose(event.localFrameId) : null
        const direction = (v: readonly number[]) =>
          frame
            ? [0, 1, 2].map((i) => frame.axes.reduce((sum, axis, j) => sum + axis[i]! * v[j]!, 0))
            : [...v]
        const position = (v: [number, number, number]) =>
          frame ? presentedPlacementPoint(transformPoint(frame, v), event.localFrameId, nodes) : v
        const ray = event.localRay
          ? new Ray(
              new Vector3(...position(event.localRay.origin)),
              new Vector3(...direction(event.localRay.direction)).normalize(),
            )
          : undefined
        const claimed = hit(
          {
            node: hitHost,
            position: event.position,
            localPosition: event.localPosition,
            object: event.surfaceObject,
            nativeEvent: { nativeEvent: native, ray },
            stopPropagation: () => {},
          } as unknown as NodeEvent,
          event.surfaceNormal ? direction(event.surfaceNormal) : undefined,
        )
        if (claimed) return
        if (mounted) {
          update({
            ...input,
            host: mounted,
            point: pointIn(point, poses.pose(mounted.id)),
            unsupported: true,
          })
          return
        }
        if (family.family === 'hosted-opening') return
        // A surface face refused by `claim` (e.g. a wall top edge or ceiling for a floor item)
        // must not fall through and bind to that same host without a normal check.
        host = undefined
      }
      if (surfaceParentId && !host) {
        update(input)
        return
      }
      const wallSnapBand = (wallHost: AnyNode) => {
        const halfWall =
          ('thickness' in wallHost && typeof wallHost.thickness === 'number'
            ? wallHost.thickness
            : 0.2) / 2
        const footprint = nodeRegistry
          .get(node.type)
          ?.capabilities.floorPlaced?.footprint?.(node, { nodes })
        return halfWall + (footprint?.dimensions[2] ?? 0) / 2 + 0.15
      }
      if (
        plan &&
        standsOnFloor &&
        host &&
        placementSurface(host) === 'wall' &&
        (input.alt ||
          openingHostPlanDistance(host, pointIn(point, poses.pose(host.id))) > wallSnapBand(host))
      )
        host = undefined
      if (plan && !host && constrainedSurface && constrainedSurface !== 'floor')
        host = binding ? nodes[binding.target] : node.parentId ? nodes[node.parentId] : undefined
      if (
        plan &&
        standsOnFloor &&
        !host &&
        !input.alt &&
        (!constrainedSurface || constrainedSurface === 'floor')
      ) {
        if (wallCandidateRecord !== nodes) {
          wallCandidateRecord = nodes
          planarWallCandidates = useScene.document
            .byParent(levelId)
            .filter(
              (candidate) =>
                placementSurface(candidate) === 'wall' &&
                openingHostFeatures(candidate).includes('a'),
            )
        }
        let wallDistance = Infinity
        for (const candidate of planarWallCandidates) {
          if (candidate.id === node.id) continue
          const candidatePoint = pointIn(point, poses.pose(candidate.id))
          const segmentDistance = openingHostPlanDistance(candidate, candidatePoint)
          if (segmentDistance < Math.min(wallDistance, wallSnapBand(candidate))) {
            host = candidate
            wallDistance = segmentDistance
          }
        }
      }
      if (
        plan &&
        roofPlacement &&
        !standsOnFloor &&
        (!constrainedSurface || constrainedSurface === 'roof')
      ) {
        if (candidateRecord !== nodes) {
          candidateRecord = nodes
          planarCandidates = useScene.document
            .byParent(levelId)
            .flatMap((candidate) => placementSurfaceHosts(candidate, (id) => nodes[id]))
            .filter((candidate) => placementSurface(candidate) === 'roof')
        }
        host = undefined
        let elevation = -Infinity
        for (const candidate of planarCandidates) {
          const local = pointIn(point, poses.pose(candidate.id))
          const feature = roofSurfaceFeatureAt(candidate, local)
          if (!feature) continue
          const surface = evaluateSurface(candidate, feature, local[0], local[2])
          const height = (poses.pose(candidate.id)?.position[1] ?? 0) + surface.position[1]
          if (height > elevation) {
            host = candidate
            elevation = height
          }
        }
      }
      if (
        (!host ||
          (plan &&
            (family.family === 'hosted-opening' ||
              (!binding &&
                constrainedSurface !== 'item' &&
                !(standsOnFloor && placementSurface(host) === 'wall'))))) &&
        !(plan && roofPlacement)
      ) {
        // Indexed parent candidates, captured from the active level, never a whole-document scan.
        if (candidateRecord !== nodes) {
          candidateRecord = nodes
          planarCandidates = useScene.document
            .byParent(levelId)
            .filter((candidate) =>
              family.family === 'hosted-opening' || constrainedSurface === 'wall'
                ? openingHostFeatures(candidate).includes('a') ||
                  (family.family === 'hosted-opening' &&
                    family.options.hosts.includes('fence') &&
                    openingHostFeatures(candidate).includes('centerline'))
                : constrainedSurface === 'ceiling'
                  ? placementSurface(candidate) === 'ceiling'
                  : placementSurface(candidate) === 'floor' &&
                    surfaceFeatures(candidate, (id) => nodes[id]).includes('top'),
            )
        }
        const candidates = planarCandidates
        let distance = Infinity
        for (const candidate of candidates) {
          if (candidate.id === node.id) continue
          const features =
            family.family === 'hosted-opening'
              ? openingHostFeatures(candidate)
              : surfaceFeatures(candidate, (id) => nodes[id])
          if (
            family.family === 'hosted-opening' &&
            !features.includes('a') &&
            !features.includes('centerline')
          )
            continue
          if (
            family.family === 'place-on-surface' &&
            !constrainedSurface &&
            !features.includes('top')
          )
            continue
          const candidatePoint = pointIn(point, poses.pose(candidate.id))
          if (family.family === 'hosted-opening' || constrainedSurface === 'wall') {
            const segmentDistance = openingHostPlanDistance(candidate, candidatePoint)
            if (segmentDistance < Math.min(distance, 0.5)) {
              host = candidate
              distance = segmentDistance
            }
          } else if (surfacePlanContains(candidate, candidatePoint, (id) => nodes[id])) {
            const elevation = surfacePlanElevation(candidate, candidatePoint, (id) => nodes[id])
            if (-elevation < distance) {
              host = candidate
              distance = -elevation
            }
          }
        }
      }
      if (
        host &&
        constrainedSurface &&
        placementSurface(host) !== constrainedSurface &&
        !(standsOnFloor && constrainedSurface === 'floor' && placementSurface(host) === 'wall')
      )
        host = undefined
      if (
        host &&
        plan &&
        !surfacePlanContains(host, pointIn(point, poses.pose(host.id)), (id) => nodes[id])
      )
        host = undefined
      if (host) {
        input.host = host
        input.point = pointIn(point, poses.pose(host.id))
        if (plan && constrainedSurface === 'item')
          input.point[1] = pointIn(poses.pose(node.id)?.position ?? point, poses.pose(host.id))[1]
        if (plan && constrainedSurface === 'wall' && 'position' in node)
          input.point[1] = binding?.v ?? node.position[1]
        input.side = input.point[2] >= 0 ? 'front' : 'back'
        const features =
          family.family === 'hosted-opening'
            ? openingHostFeatures(host)
            : surfaceFeatures(host, (id) => nodes[id])
        if (roofPlacement && placementSurface(host) === 'roof') {
          input.feature = roofSurfaceFeatureAt(host, input.point)
          if (!input.feature) input.host = undefined
        } else if (family.family === 'hosted-opening') {
          input.feature = features.reduce<string | undefined>(
            (best, f) =>
              !best ||
              Math.abs(openingHostCoordinates(host!, f, input.point)[2]) <
                Math.abs(openingHostCoordinates(host!, best, input.point)[2])
                ? f
                : best,
            undefined,
          )
          if (input.feature) {
            input.point = openingHostCoordinates(host, input.feature, input.point)
            if (openingHostFeatures(host).includes('centerline'))
              input.side = input.point[2] >= 0 ? 'front' : 'back'
          }
        }
        if (family.family === 'place-on-surface' && placementSurface(host) !== 'roof') {
          input.feature =
            plan && binding?.target === host.id
              ? binding.feature
              : plan && family.feature?.(node) && features.includes(family.feature(node)!)
                ? family.feature(node)
                : features.reduce<string | undefined>((best, feature) => {
                    const score = (f: string) => {
                      const at = surfaceCoordinates(host!, f, input.point, (id) => nodes[id])
                      const surface = evaluateSurface(host!, f, at.u, at.v, (id) => nodes[id])
                      return Math.hypot(...surface.position.map((n, i) => n - input.point[i]!))
                    }
                    return !best || score(feature) < score(best) ? feature : best
                  }, undefined)
        }
      }
      update(input)
    }
    const hit = (event: NodeEvent, faceNormal?: number[]): boolean => {
      for (
        let target: AnyNode | undefined = event.node;
        target;
        target = target.parentId ? useScene.document.get(target.parentId) : undefined
      )
        if (target.id === node.id) {
          if (moving && !last && !grabOffset && initialPose)
            grabOffset = event.position.map(
              (value, axis) => value - initialPose.position[axis]!,
            ) as [number, number, number]
          event.stopPropagation()
          return false
        }
      const eventIdentity = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (eventIdentity && hostEvents.has(eventIdentity)) return true
      // A face belongs to the nearest node, which sees the hit first. When it refuses, its
      // ancestors take nothing from that pointer event: not the same hit bubbling up (a refused
      // top read as the floor below) nor a farther face of theirs (the wall behind a shelf).
      // The canvas surface query decides.
      const refused = eventIdentity ? refusedHosts.get(eventIdentity) : undefined
      if (refused?.has(event.node.id)) return false
      if (claim(event, faceNormal)) return true
      if (surfaceParentId) {
        const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
        if (navigates(native)) return false
        const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
        if (native) hostEvents.add(native)
        event.stopPropagation()
        update({
          host: event.node,
          point: pointIn(event.position, poses.pose(event.node.id)),
          parentId: levelId,
          gridStep: 0,
          view: '3d',
          unsupported: true,
        })
        return true
      }
      if (eventIdentity) {
        const ancestors = refused ?? new Set<string>()
        for (let at = event.node.parentId; at; at = useScene.document.get(at)?.parentId ?? null)
          ancestors.add(at)
        refusedHosts.set(eventIdentity, ancestors)
      }
      return false
    }
    const claim = (event: NodeEvent, faceNormal?: number[]): boolean => {
      const nodes = useScene.getState().nodes
      const poses = worldPoses(nodes, { explicitParents: true })
      if (
        surfaceParentId &&
        (surfaceParentId === event.node.id ||
          (event.node.parentId === surfaceParentId && placesOnSiteGround(event.node.type)))
      ) {
        const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
        if (navigates(native)) return false
        if (native) hostEvents.add(native)
        update({
          point: pointIn(
            cursorPoint(familySurfacePoint(event, nodes[surfaceParentId], nodes), poses),
            poses.pose(levelId),
          ),
          parentId: levelId,
          gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
          alt: native?.altKey,
          view: '3d',
        })
        event.stopPropagation()
        return true
      }
      const openingParent = event.node.parentId ? nodes[event.node.parentId] : undefined
      const hitNode =
        isFloorStandingSurfacePlacement(node, family, nodes) &&
        nodeRegistry.get(event.node.type)?.placement?.family === 'hosted-opening' &&
        placementSurface(openingParent) === 'wall'
          ? openingParent!
          : event.node
      const { host, feature: memberFeature } = placementHitHost(
        hitNode,
        event.position,
        nodes,
        family.family === 'hosted-opening' && !roofOpening,
      )
      if (
        family.family === 'place-on-surface' &&
        (!family.options.surfaces.includes(placementSurface(host)) ||
          (isFloorStandingSurfacePlacement(node, family, nodes) &&
            (placementSurface(host) === 'ceiling' || placementSurface(host) === 'roof')) ||
          (placementSurface(host) === 'item' &&
            (!canHostOnTop(host) || !canHostSurfaceChild(host, node.type, node.id))))
      )
        return false
      const point = cursorPoint(authoredPlacementPoint(event.position, event.node.id, nodes), poses)
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (navigates(native)) return false
      const input: PlacementInput = {
        host,
        point: pointIn(point, poses.pose(host.id)),
        parentId: levelId,
        gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
        alt: native?.altKey,
        view: '3d',
      }
      input.side = input.point[2] >= 0 ? 'front' : 'back'
      const hostFrame = poses.pose(host.id) ?? identity
      // The face normal is in the hit mesh's own frame, which a model may turn inside its node
      // (catalog wall geometry, Z-up exports); the event already refreshed that mesh's matrix.
      // Events built without a mesh (scripted input) state the normal in the node's frame.
      const hitFrame = poses.pose(event.node.id) ?? identity
      const worldNormal = faceNormal
        ? faceNormal
        : !event.normal
          ? undefined
          : event.object
            ? new Vector3(...event.normal)
                .applyMatrix3(new Matrix3().getNormalMatrix(event.object.matrixWorld))
                .normalize()
                .toArray()
            : [0, 1, 2].map((i) =>
                hitFrame.axes.reduce((sum, axis, j) => sum + axis[i]! * event.normal![j]!, 0),
              )
      const normal = worldNormal
        ? hostFrame.axes.map((axis) =>
            axis.reduce((sum, value, i) => sum + value * worldNormal[i]!, 0),
          )
        : undefined
      if (
        family.family === 'hosted-opening' &&
        !roofOpening &&
        !openingHostFeatures(host).includes('centerline') &&
        normal
      ) {
        if (
          Math.abs(normal[1]!) > 0.1 ||
          !openingHostFeatures(host).some(
            (feature) =>
              Math.abs(
                openingHostNormalComponent(host, feature, normal as [number, number, number]),
              ) >= 0.9,
          )
        ) {
          update({ ...input, host: undefined, point: pointIn(point, poses.pose(levelId)) })
          return false
        }
      }
      const features =
        family.family === 'hosted-opening'
          ? openingHostFeatures(host)
          : surfaceFeatures(host, (id) => nodes[id])
      input.feature =
        memberFeature ??
        features.reduce<string | undefined>((best, f) => {
          const distance = (feature: string) =>
            family.family === 'hosted-opening'
              ? Math.abs(openingHostCoordinates(host, feature, input.point)[2])
              : Math.abs(
                  surfaceCoordinates(
                    host,
                    feature,
                    pointIn(event.position, poses.pose(host.id)),
                    (id) => nodes[id],
                  ).offset,
                )
          return !best || distance(f) < distance(best) ? f : best
        }, undefined)
      if (
        family.family === 'place-on-surface' &&
        family.surface?.(node) &&
        family.surface(node) !== placementSurface(host, input.feature, (id) => nodes[id])
      )
        return false
      if (roofPlacement && placementSurface(host) === 'roof')
        input.feature = roofSurfaceFeatureAt(host, input.point)
      if (
        family.family === 'hosted-opening' &&
        !roofOpening &&
        !openingHostFeatures(host).includes('centerline') &&
        input.feature &&
        normal
      ) {
        const normalOffset = openingHostNormalComponent(
          host,
          input.feature,
          normal as [number, number, number],
        )
        input.side = normalOffset >= 0 ? 'front' : 'back'
      }
      if (family.family === 'hosted-opening' && !input.feature) {
        input.host = undefined
        input.point = pointIn(point, poses.pose(levelId))
      }
      if (family.family === 'hosted-opening' && !roofOpening) {
        input.point = input.feature
          ? openingHostCoordinates(host, input.feature, input.point)
          : input.point
        if (openingHostFeatures(host).includes('centerline'))
          input.side = input.point[2] >= 0 ? 'front' : 'back'
      }
      if (family.family === 'place-on-surface' && input.feature && event.nativeEvent?.ray) {
        const at = surfaceCoordinates(host, input.feature, input.point, (id) => nodes[id])
        const surface = evaluateSurface(host, input.feature, at.u, at.v, (id) => nodes[id])
        const origin = pointIn(
          authoredPlacementPoint(event.nativeEvent.ray.origin.toArray(), host.id, nodes),
          hostFrame,
        )
        const direction = hostFrame.axes.map((axis) =>
          axis.reduce((sum, n, i) => sum + n * event.nativeEvent.ray.direction.getComponent(i), 0),
        )
        const denominator = surface.axes[1].reduce((sum, n, i) => sum + n * direction[i]!, 0)
        if (Math.abs(denominator) > 1e-8) {
          const distance =
            surface.axes[1].reduce(
              (sum, n, i) => sum + n * (surface.position[i]! - origin[i]!),
              0,
            ) / denominator
          input.point = origin.map((n, i) => n + distance * direction[i]!) as [
            number,
            number,
            number,
          ]
          input.point = pointIn(
            cursorPoint(transformPoint(hostFrame, input.point), poses),
            hostFrame,
          )
        }
      }
      if (family.family === 'place-on-surface' && normal && hitNode === event.node) {
        if (input.feature) {
          const at = surfaceCoordinates(host, input.feature, input.point, (id) => nodes[id])
          const axis = evaluateSurface(host, input.feature, at.u, at.v, (id) => nodes[id]).axes[1]
          if (axis.reduce((sum, n, i) => sum + n * normal[i]!, 0) < 0.75) return false
        } else if (normal[1]! < 0.75) return false
      }
      if (native) hostEvents.add(native)
      event.stopPropagation()
      update(input)
      return true
    }
    const leave = () => {
      inputEpoch++
      pendingGrid = null
      pending = null
      preview(null)
    }
    const gridClick = (e: GridEvent) => {
      if (handledRelease) {
        handledRelease = false
        return
      }
      const native = e.nativeEvent?.nativeEvent ?? e.nativeEvent
      if (native?.ctrlKey || native?.metaKey) return
      if (navigates(native)) {
        native?.preventDefault?.()
        leave()
        return
      }
      const epoch = inputEpoch
      const apply = () => {
        if (epoch !== inputEpoch || disposed || committed || (native && hostEvents.has(native)))
          return
        applyGrid(e)
        if (native) {
          hostEvents.add(native)
          gridClickEvents.add(native)
        }
        commit()
      }
      if (native) queueMicrotask(apply)
      else apply()
    }
    const hitClick = (e: NodeEvent) => {
      const native = e.nativeEvent?.nativeEvent ?? e.nativeEvent
      if (native?.ctrlKey || native?.metaKey) return
      if (native && gridClickEvents.has(native)) return
      if ((e.node.id === node.id && last) || hit(e)) {
        handledRelease = true
        commit()
        e.stopPropagation()
      }
    }
    const key = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return
      if (event.key === 'Alt' && last) update({ ...last, alt: true })
      if (event.code === 'Space') {
        space = true
        return
      }
      const choice = family.choices?.find((c) => c.key.toLowerCase() === event.key.toLowerCase())
      if (
        choice &&
        Object.entries(choice.when ?? {}).every(
          ([field, value]) => (node as Record<string, unknown>)[field] === value,
        )
      ) {
        const initialIndex = placementChoiceIndex(choice, node)
        const index = (initialIndex + 1) % choice.patches.length
        node = { ...node, ...choice.patches[index] } as AnyNode
        running?.cancel()
        running = null
        controller = createPlacementFamilyGesture({
          node,
          definition: family,
          moving: !!moving,
          onPreview: preview,
        })
        if (last) update(last)
      }

      const rotKey = event.key.toLowerCase()
      if ((rotKey === 'r' || rotKey === 't') && !event.metaKey && !event.ctrlKey) {
        if (roofOpening && moving) {
          const action = definition.keyboardActions?.[rotKey]
          if (action?.appliesTo(node)) {
            event.preventDefault()
            action.run(node)
            playRotationKeySFX()
          }
        }
        if (rotKey === 'r' && family.family === 'hosted-opening' && !roofOpening) {
          const current = controller.proposal()?.node ?? node
          if (
            definition.keyboardActions?.r?.verb === 'flip' &&
            definition.keyboardActions.r.appliesTo(current)
          ) {
            event.preventDefault()
            flipped = !flipped
            playRotationKeySFX()
            if (last) update(last)
          }
        }
        if (family.family === 'place-on-surface') {
          event.preventDefault()
          const current = controller.proposal()?.node ?? node
          const wallFlip =
            last?.host &&
            placementSurface(last.host) === 'wall' &&
            (family.surface?.(current) === 'wall' ||
              (definition.keyboardActions?.r?.verb === 'flip' &&
                definition.keyboardActions.r.appliesTo(current))) &&
            ['a', 'b'].includes(last.feature ?? '')
          if (wallFlip) {
            if (rotKey === 't') return
            flipped = !flipped
          } else {
            if (!isFreeRotatable(current)) return
            turn += rotKey === 'r' ? 1 : -1
          }
          playRotationKeySFX()
          if (last) update(last)
        }
      }
    }
    const overPlan = (event: PointerEvent) => {
      if (
        (event.target as Element | null)?.closest?.(
          'button, input, select, textarea, [role="button"]',
        )
      )
        return false
      const scene = document.querySelector?.('[data-floorplan-scene]') as SVGGElement | null
      const rect = scene?.ownerSVGElement?.getBoundingClientRect()
      return (
        !!rect &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      )
    }
    const planMove = (event: PointerEvent) => {
      if (!moving || !overPlan(event)) return
      const scene = document.querySelector?.('[data-floorplan-scene]') as SVGGElement | null
      const svg = scene?.ownerSVGElement
      const ctm = scene?.getScreenCTM()
      if (!svg || !ctm) return
      const point = svg.createSVGPoint()
      point.x = event.clientX
      point.y = event.clientY
      const at = point.matrixTransform(ctm.inverse())
      const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
      const frame = poses.pose(levelId) ?? identity
      const world = frame.position.map(
        (v, axis) => v + at.x * frame.axes[0][axis]! + at.y * frame.axes[2][axis]!,
      ) as [number, number, number]
      grid({ position: world, localPosition: [at.x, 0, at.y], nativeEvent: event as never }, true)
    }
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') space = false
      if (event.key === 'Alt' && last && !isTypingTarget(event.target))
        update({ ...last, alt: false })
    }
    const blur = () => {
      space = false
      leave()
    }
    const press = (event: PointerEvent) => {
      if (event.button === 2)
        rightPress = { x: event.clientX, y: event.clientY, time: performance.now() }
    }
    const toolCancel = () => {
      inputEpoch++
      pending = null
      movement.cancel()
      markToolCancelConsumed()
      const hadDraft = controller.proposal() !== null
      running?.cancel()
      running = null
      last = null
      flipped = false
      turn = 0
      preview(null)
      if (moving || !hadDraft) finish()
    }
    const cancel = () => {
      inputEpoch++
      pending = null
      movement.cancel()
      running?.cancel()
      preview(null)
      finish()
    }
    const release = (event: PointerEvent) => {
      if (event.button === 2) {
        if (
          rightPress &&
          performance.now() - rightPress.time < 250 &&
          Math.hypot(event.clientX - rightPress.x, event.clientY - rightPress.y) < 5
        )
          cancel()
        rightPress = null
        return
      }
      if (navigates(event) || event.ctrlKey || event.metaKey) return
      if (event.button !== 0 || (!pressDrag && !(moving && last?.view === '2d' && overPlan(event))))
        return
      swallowNextClick()
      if (!last) {
        cancel()
        return
      }
      update({ ...last, alt: event.altKey })
      commit()
    }
    const cleanup = (clearPreview = true) => {
      disposed = true
      pendingGrid = null
      while (restoreRaycasts.length) restoreRaycasts.pop()!()
      stopSnapUpdates()
      stopSnapUpdates = () => {}
      releaseWallEvents()
      releaseWallEvents = () => {}
      emitter.off('grid:leave', leave)
      emitter.off('grid:move', grid)
      emitter.off('grid:click', gridClick)
      emitter.off('node:move', hit)
      emitter.off('node:enter', hit)
      emitter.off('node:click', hitClick)
      window.removeEventListener('keydown', key)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('blur', blur)
      window.removeEventListener('pointerdown', press)
      window.removeEventListener('pointermove', planMove)
      window.removeEventListener('pointermove', pointerArrives, true)
      window.removeEventListener('pointermove', pointerLeaves)
      emitter.off('tool:cancel', toolCancel)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', cancel)
      movement.cancel()
      try {
        running?.cancel()
      } finally {
        clearPlacementSurface()
        if (clearPreview) preview(null)
      }
    }
    try {
      releaseWallEvents =
        family.family === 'hosted-opening' || family.options.surfaces.includes('wall')
          ? holdHiddenWallPointerEvents()
          : () => {}
      if (moving) {
        if (engine) restoreRaycasts.push(engine.compiler.suppressPicking(moving.id))
        const suppressed = new WeakSet<Object3D>()
        const suppressTree = (object: Object3D) => {
          if (object.userData.compilerStandIn || suppressed.has(object)) return
          suppressed.add(object)
          const original = object.raycast
          object.raycast = () => {}
          const onChildAdded = (event: { child: Object3D }) => suppressTree(event.child)
          object.addEventListener('childadded', onChildAdded)
          restoreRaycasts.push(() => {
            object.raycast = original
            object.removeEventListener('childadded', onChildAdded)
          })
          for (const child of object.children) suppressTree(child)
        }
        const rootObject = sceneRegistry.nodes.get(moving.id)
        if (rootObject) suppressTree(rootObject)
      }
      stopSnapUpdates = useEditor.subscribe((state, previous) => {
        if (
          last &&
          (state.snappingModeByContext !== previous.snappingModeByContext ||
            state.gridSnapStep !== previous.gridSnapStep)
        )
          update({ ...last, gridStep: isGridSnapActive() ? state.gridSnapStep : 0 })
      })
      preview(null)
      if (moving) syncPlacementGridSurface(node, useScene.getState().nodes)
      window.addEventListener('keydown', key)
      window.addEventListener('keyup', keyUp)
      window.addEventListener('blur', blur)
      window.addEventListener('pointerdown', press)
      window.addEventListener('pointermove', pointerArrives, true)
      window.addEventListener('pointermove', planMove)
      window.addEventListener('pointermove', pointerLeaves)
      emitter.on('grid:leave', leave)
      emitter.on('grid:move', grid)
      emitter.on('grid:click', gridClick)
      emitter.on('node:move', hit)
      emitter.on('node:enter', hit)
      emitter.on('node:click', hitClick)
      window.addEventListener('pointerup', release)
      window.addEventListener('pointercancel', cancel)
      emitter.on('tool:cancel', toolCancel)
    } catch (error) {
      cleanup(false)
      globalThis.reportError(error)
      return
    }
    return cleanup
  }, [definition, kind, levelId, moving, selectedItem, toolDefaults, scene])
  if (!ghost || !Preview) return null
  return (
    <>
      <PlacementFloorProjection ref={ghostProjection} />
      {!ghost.rigid && (
        <group name="placement-preview" ref={ghostGroup}>
          <Suspense fallback={null}>
            <Preview node={ghost.node} invalid={!ghost.valid} />
          </Suspense>
        </group>
      )}
    </>
  )
}
