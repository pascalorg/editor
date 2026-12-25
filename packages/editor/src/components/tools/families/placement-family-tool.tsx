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
  groundHeightAt,
  holdHiddenWallPointerEvents,
  keyTurn,
  type NodeEvent,
  nodeAlignmentAnchors,
  nodeRegistry,
  openingHostCoordinates,
  openingHostFeatures,
  openingHostNormalComponent,
  openingHostPlanDistance,
  placementChoiceIndex,
  type placementEditPreview,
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
  TUNING,
  terrainFieldOf,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { transformPoint } from '@pascal-app/core/procedural-items'
import { draftOpeningFace, isTypingTarget, useViewer, useViewerEngine } from '@pascal-app/viewer'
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
import { selectReleasedNode } from '../../../lib/carried-selection'
import { drawnPoints } from '../../../lib/drawing-translation'
import { familySurfacePoint, worldRayOf } from '../../../lib/family-surface-point'
import { changedFields } from '../../../lib/gesture-changes'
import {
  type FaceReading,
  followFace,
  goesThrough,
  heldPlace,
  isHeldFace,
  isSamePointer,
  type PlacePointer,
  pointerOnPlane,
  readFace,
  standsFree,
} from '../../../lib/held-place'
import { pressTravel, viewOf } from '../../../lib/held-press'
import { isMemberSurface, memberFeatureOf, nearestMemberSurface } from '../../../lib/member-surface'
import { isFreeRotatable, playRotationKeySFX } from '../../../lib/node-rotation'
import { openingInHand } from '../../../lib/opening-in-hand'
import { moveTo, onPlacementDragEnd } from '../../../lib/placement-drag-release'
import {
  createPlacementFamilyGesture,
  isFloorStandingSurfacePlacement,
  lacksPlanHeight,
  onlyWaitsOnFloor,
  type PlacementInput,
  type PlacementProposal,
  placementUsesRigidPreview,
  requiredSurface,
  unopenableWall,
} from '../../../lib/placement-family'
import { syncPlacementGridSurface } from '../../../lib/placement-grid-surface'
import { isUnplaced } from '../../../lib/placement-metadata'
import {
  authoredPlacementPoint,
  groundRelativePlacementPosition,
  placementPresentationOffset,
  presentedPlacementPoint,
} from '../../../lib/placement-presentation'
import { roofThroughCut } from '../../../lib/roof-through-cut'
import type { RunningGesture } from '../../../lib/run-gesture'
import { createMovementSfxTick } from '../../../lib/sfx/movement-tick'
import { triggerSFX } from '../../../lib/sfx-bus'
import { placesOnSiteGround } from '../../../lib/site-ground-tools'
import { surfacePlacementGuides } from '../../../lib/surface-placement-guides'
import { swallowNextClick } from '../../../lib/swallow-click'
import useAlignmentGuides from '../../../store/use-alignment-guides'
import useEditor, { isGridSnapActive, isMagneticSnapActive } from '../../../store/use-editor'
import useInteractionScope, { useMovingNode } from '../../../store/use-interaction-scope'
import useOpeningGuides from '../../../store/use-opening-guides'
import usePlacementPreview from '../../../store/use-placement-preview'
import { VIEW_2D, VIEW_3D, visibleScene } from '../../../store/view-layout'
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
  const family = (moving ? nodeRegistry.forNode(moving) : nodeRegistry.get(tool ?? ''))?.placement
    ?.family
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
  const base = kind ? nodeRegistry.get(kind) : undefined
  const definition = moving
    ? nodeRegistry.forNode(moving)
    : base?.nativeRecipes && kind
      ? nodeRegistry.forNode({ ...base.defaults(), ...toolDefaults, type: kind })
      : base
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
  // What the node was picked up with that the scene does not hold (a caller's own turn, a finish).
  const heldFields = useMemo(() => {
    const stored = moving && useScene.document.get(moving.id)
    return stored ? changedFields(stored, moving) : {}
  }, [moving])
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
    let stopLost = () => {}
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
    // A stored node is moved as it stands now, not as it was when this effect last ran.
    const stored = moving && useScene.document.get(moving.id)
    let node =
      (stored && ({ ...stored, ...heldFields } as AnyNode)) ??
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
    let chosen: Partial<AnyNode> = heldFields
    let last: PlacementInput | null = null
    const pressDrag = !!moving && useEditor.getState().placementDragMode
    // What was taken by a grip or by itself goes from where it stands as far as the pointer goes.
    const taken = useEditor.getState().placementDragPointer
    const grabbed = !!stored && !isUnplaced(stored.id) && (pressDrag || !!taken)
    const pulled = pressTravel(taken ?? {})
    // Picked up by a click no button is held that a hand could shake: the first pixel carries it.
    // A browser gives a click in whole pixels, and a move in parts of one.
    const travelled = (native?: Partial<PointerEvent>) =>
      pulled(native) ||
      (!pressDrag &&
        [
          [native?.clientX, taken?.clientX],
          [native?.clientY, taken?.clientY],
        ].some(([to, from]) => Math.abs(to! - from!) >= 1))
    /** Where the pointer was when it was taken; 'middle' where the view cannot say. */
    let hold: PlacePointer | 'middle' | null = null
    /** Where the press was, when that is known: not where the pointer was first heard of. */
    let startsAt: PlacePointer | null = null
    /** The node as it was when its place was last shown: someone else can edit it meanwhile. */
    let shownFrom: AnyNode | undefined
    /** The pointer as the page last told of it. */
    let pointerAt: PointerEvent | null = null
    /** Where the pointer was when its place was no longer true: from there it shows none. */
    let barred: PointerEvent | null = null
    let heldGrab: FaceReading | null = null
    let leftFace = false
    /** Whether where it was last carried to is still on the face it stands on. */
    let staysOnFace = false
    let atRest = false
    let grabOffset: [number, number, number] | null = null
    const initialBounds = definition.capabilities.dragBounds?.(node, useScene.getState().nodes)
    const initialCenter = initialBounds?.center ?? [0, 0, 0]
    /** Where it stands in the scene as that is now, whoever put it there. */
    const standing = () => {
      const { nodes } = useScene.getState()
      const current = grabbed ? nodes[node.id] : undefined
      const poses = worldPoses(nodes, { explicitParents: true })
      const placed = poses.pose(node.id)
      // What keeps an outline and no place stands at the middle of it.
      const outline = placed && !('position' in node) ? drawnPoints(current ?? node) : null
      const pose =
        placed && outline
          ? {
              ...placed,
              position: transformPoint(
                placed,
                outline.reduce<[number, number, number]>(
                  ([x, , z], at) => [
                    x + at[0]! / outline.length,
                    0,
                    z + at[at.length - 1]! / outline.length,
                  ],
                  [0, 0, 0],
                ),
              ),
            }
          : placed
      const held = current ? heldPlace(current, family, nodes) : null
      const free =
        !!current &&
        !held &&
        !surfaceParentId &&
        'position' in current &&
        standsFree(current, levelId, nodes)
      const standsIn = held?.hostId ?? (current ?? stored)?.parentId ?? levelId
      /** Where it touches the ground it stands on, which can be sculpted. */
      const feet = (() => {
        if (!pose || held) return null
        const under = poses.pose(standsIn)
        const ground = nodes[standsIn]
        if (!under || !ground || !terrainFieldOf(ground)) return pose.position
        const [x, y, z] = pointIn(pose.position, under)
        return transformPoint(under, [x, y + groundHeightAt(ground, x, z), z])
      })()
      return { nodes, held, free, standsIn, initialPose: pose, feet }
    }
    let { nodes: stoodIn, held, free, standsIn, initialPose, feet } = standing()
    /** What the pointer went is added to where the node stands now. */
    const lookAgain = () => {
      if (!grabbed || stoodIn === useScene.getState().nodes) return
      ;({ nodes: stoodIn, held, free, standsIn, initialPose, feet } = standing())
      heldGrab = null
      grabOffset = null
    }
    const anchor = initialPose
      ? initialPose.axes[0].map(
          (n, i) => n * initialCenter[0] + initialPose!.axes[2][i]! * initialCenter[2],
        )
      : initialCenter
    /** The pointer in the authored world, read on the storey of what the node stands in. */
    const pointerOf = (event: GridEvent | NodeEvent, plan: boolean): PlacePointer => {
      const nodes = useScene.getState().nodes
      const ray = plan ? null : worldRayOf(event, nodes)
      return ray
        ? {
            origin: authoredPlacementPoint([...ray.origin], standsIn, nodes),
            direction: [...ray.direction],
          }
        : { at: familySurfacePoint(event, undefined, nodes) }
    }
    /** The same for the press; null where the view cannot say. */
    const pressPointer = (): PlacePointer | null => {
      if (taken?.ray)
        return {
          origin: authoredPlacementPoint(taken.ray.origin, standsIn, useScene.getState().nodes),
          direction: taken.ray.direction,
        }
      if (taken?.clientX === undefined || taken.clientY === undefined) return null
      if (viewOf(taken.target) === VIEW_3D) return null
      const at = planPoint(taken.clientX, taken.clientY)
      return at && { at: at.world }
    }
    /** Where the pointer is on the level plane a floor thing stands at. */
    const besideFeet = (pointer: PlacePointer) => feet && pointerOnPlane(pointer, feet, [0, 1, 0])
    /** Remembers the press as a place on what the node stands on. */
    const takeHold = (pointer: PlacePointer, plan: boolean) => {
      const pressed = taken && viewOf(taken.target)
      const other = pressed === (plan ? VIEW_3D : VIEW_2D)
      if (!hold) {
        const press = other ? null : pressPointer()
        startsAt = press
        hold = other ? 'middle' : (press ?? pointer)
      }
      if (grabOffset) return
      const nodes = useScene.getState().nodes
      const from = hold === 'middle' ? null : hold
      grabOffset = [0, 0, 0]
      if (held) {
        // Picked up in the other view, it is taken by its middle.
        heldGrab = (from && readFace(held, from, nodes)) ?? {
          u: held.u,
          v: held.v,
          across: 0,
          away: 0,
        }
        return
      }
      const at = from && besideFeet(from)
      if (at && initialPose)
        grabOffset = [at[0] - initialPose.position[0], 0, at[2] - initialPose.position[2]]
    }
    /** Goes along the face the node stands on; true when that is what the pointer does. */
    const carry = (event: GridEvent | NodeEvent, plan: boolean): boolean => {
      if (!grabbed) return false
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (navigates(native)) return false
      lookAgain()
      const pointer = pointerOf(event, plan)
      takeHold(pointer, plan)
      const claimed = () => {
        if (native) hostEvents.add(native)
        if ('stopPropagation' in event) event.stopPropagation()
        return true
      }
      if (!travelled(native)) return claimed()
      // Back where it was taken, whatever it passed on the way, it is as it was.
      if (
        startsAt &&
        isSamePointer(startsAt, pointer) &&
        !turn &&
        !flipped &&
        chosen === heldFields
      ) {
        leave()
        last = null
        leftFace = false
        return claimed()
      }
      const nodes = useScene.getState().nodes
      if (free) {
        const at = besideFeet(pointer)
        if (!at) return false
        const poses = worldPoses(nodes, { explicitParents: true })
        // A kind that keeps its own height above what is under it adds that itself.
        const own =
          family.family === 'place-on-surface' ? family.offset?.(nodes[node.id] ?? node, true) : 0
        const height = initialPose!.position[1] - (own ?? 0)
        update({
          point: pointIn(
            [at[0] - grabOffset![0], height, at[2] - grabOffset![2]],
            poses.pose(levelId),
          ),
          parentId: levelId,
          gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
          alt: native?.altKey,
          view: plan ? '2d' : '3d',
        })
        return claimed()
      }
      const place = held && heldGrab && nodes[held.hostId] ? held : null
      const at = place && followFace(place, heldGrab!, pointer, node, family, nodes)
      if (!place || !at) return false
      if (leftFace || !at.stays) {
        const hitId = 'node' in event ? event.node.id : event.surfaceHit?.hostId
        const hitNode = hitId ? nodes[hitId] : undefined
        const hitHost =
          hitNode &&
          placementHitHost(
            hitNode,
            event.position,
            nodes,
            family.family === 'hosted-opening' && !roofOpening,
          ).host
        if (
          !hitHost ||
          !isHeldFace(
            place,
            hitHost.id,
            authoredPlacementPoint(event.position, hitHost.id, nodes),
            nodes,
          )
        )
          return false
      }
      leftFace = false
      staysOnFace = at.stays
      update({
        host: nodes[place.hostId],
        feature: place.feature,
        point: at.point,
        from: at.from,
        side: at.side,
        parentId: levelId,
        gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
        alt: native?.altKey,
        view: plan ? '2d' : '3d',
      })
      return claimed()
    }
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
    function preview(
      next: PlacementProposal | null,
      drafts?: ReturnType<typeof placementEditPreview>,
    ) {
      const nodes = useScene.getState().nodes
      // One pose pass per proposal places the ghost, its floor projection and a refusal reason.
      let reasonAt: [number, number, number] | null = null
      if (next) {
        const overlay = editRecord(nodes)
        // The placed frame can depend on a related edit, such as a new outlet.
        if (drafts) {
          for (const draft of drafts.draftNodes) overlay[draft.id] = draft
          for (const [id, patch] of Object.entries(drafts.overrides))
            if (nodes[id]) overlay[id] = { ...nodes[id], ...patch } as AnyNode
        } else overlay[next.node.id] = next.node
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
        usePlacementPreview.getState().set(
          next.node,
          // The plan draws what the building owns on the level in view, as its stored entries.
          definition?.floorplanScope === 'building' && levelId
            ? (nodes[levelId] ?? parent)
            : parent,
          undefined,
          drafts?.draftNodes.filter((draft) => draft.id !== next.node.id),
        )
      } else usePlacementPreview.getState().clear()
    }
    const finish = () => {
      useEditor.getState().setMovingNode(null)
      useEditor.getState().setTool(null)
      useEditor.getState().setMode('select')
    }
    const update = (input: PlacementInput) => {
      if (barred && pointerAt?.clientX === barred.clientX && pointerAt.clientY === barred.clientY)
        return
      barred = null
      shownFrom = useScene.document.get(node.id)
      if (input.host) input = { ...input, host: useScene.document.get(input.host.id) }
      if (held && input.host)
        leftFace = input.host.id !== held.hostId || input.feature !== held.feature
      if (
        grabbed &&
        !held &&
        !input.from &&
        initialPose &&
        placementSurface(input.host) === 'floor'
      )
        input.from = pointIn(
          initialPose.position,
          worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
            input.host?.id ?? input.parentId ?? '',
          ),
        )
      // Back where it was taken, there is nothing to write.
      atRest =
        !!input.from &&
        !turn &&
        !flipped &&
        chosen === heldFields &&
        (!held?.side || input.side === held.side) &&
        (held ? [0, 1, 2] : [0, 2]).every(
          (axis) => Math.abs(input.from![axis]! - input.point[axis]!) < 1e-6,
        )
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
    const pointerArrives = (event: PointerEvent) => {
      pointerAt = event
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
    const replay = (event: PointerEvent) => (overPlan(event) ? planMove(event) : moveTo(event))
    /**
     * The place shown, for whatever writes it or shows it again. Where the node or its host has been
     * edited since, it is worked out anew where the pointer is. Without one on the same host there is
     * none, until the pointer moves.
     */
    const shownPlace = (): PlacementInput | null => {
      const was = last
      const isTrue =
        useScene.document.get(node.id) === shownFrom &&
        (!was?.host || useScene.document.get(was.host.id) === was.host)
      if (!grabbed || !was || isTrue) return was
      const at = pointerAt
      leave()
      last = null
      staysOnFace = false
      if (at) replay(at)
      const now = last as PlacementInput | null
      // On the host it stands on, only as far from there as the pointer went.
      const isTaken = !held || held.hostId !== now?.host?.id || staysOnFace
      if (now && now.host?.id === was.host?.id && isTaken) return now
      leave()
      last = null
      barred = at
      return null
    }
    const showAgain = (change: Partial<PlacementInput> = {}) => {
      const place = shownPlace()
      if (place) update({ ...place, ...change })
    }
    const commit = () => {
      shownPlace()
      if (barred) return
      if (grabbed && !turn && !flipped && chosen === heldFields && (!last || atRest)) {
        cancel()
        return
      }
      flush()
      if (committed || !controller.proposal()?.valid || useScene.getState().readOnly) return
      running?.commit()
      // Someone else's edit since the last preview refuses it: still in hand, with the reason.
      if (running?.active) return
      running = null
      const selectedIds = controller.selection()
      const built = useScene.document.get(selectedIds[0] ?? '')
      if (!built || isUnplaced(built.id)) {
        // Nothing was written: it is still in hand.
        showAgain()
        return
      }
      movement.flush()
      triggerSFX('sfx:item-place')
      committed = true
      preview(null)
      if (moving || useEditor.getState().continuationByContext.point !== 'repeat') {
        finish()
        useViewer.getState().setSelection({ selectedIds })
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
      const under = event.nativeEvent?.nativeEvent?.target ?? event.nativeEvent?.target
      if (
        carry(
          event,
          fromPlan ||
            (typeof Element !== 'undefined' && under instanceof Element && !!under.closest('svg')),
        )
      )
        return
      let point = cursorPoint(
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
        moving && plan && (binding || node.parentId) && !onlyWaitsOnFloor(node, family, nodes)
          ? placementSurface(binding ? nodes[binding.target] : nodes[node.parentId!])
          : null
      const constrainedSurface =
        requiredSurface(node, family) ??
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
        if (mounted && !grabbed) {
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
        // What cannot take it is only in the way: it goes on where it stands, behind that.
        const behind = grabbed && !held ? besideFeet(pointerOf(event, plan)) : null
        if (behind) {
          point = cursorPoint(behind, poses)
          input.point = pointIn(point, poses.pose(levelId))
        }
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
          .forNode(node)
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
          // One it is not brought nearer to does not pull it in.
          if (
            grabbed &&
            initialPose &&
            segmentDistance >
              openingHostPlanDistance(
                candidate,
                pointIn(initialPose.position, poses.pose(candidate.id)),
              ) -
                0.05
          )
            continue
          if (segmentDistance < Math.min(wallDistance, wallSnapBand(candidate))) {
            host = candidate
            wallDistance = segmentDistance
          }
        }
      }
      const seeksRoof =
        plan &&
        roofPlacement &&
        !standsOnFloor &&
        (!constrainedSurface || constrainedSurface === 'roof')
      // It is refused in the plan: nothing under the pointer is looked for.
      const lacksHeight = plan && lacksPlanHeight(node, family, nodes)
      if (seeksRoof) {
        if (candidateRecord !== nodes) {
          candidateRecord = nodes
          planarCandidates = useScene.document
            .byParent(levelId)
            .flatMap((candidate) => placementSurfaceHosts(candidate, (id) => nodes[id]))
            .filter((candidate) => placementSurface(candidate) === 'roof')
        }
        // What the kind goes on can run past the roof under it, or lie on one that has no slope to
        // point at: in plan it is found by itself.
        const member = memberFeatureOf(node, family)
        const found =
          member &&
          nearestMemberSurface(
            planarCandidates.flatMap((candidate) =>
              'children' in candidate ? candidate.children.flatMap((id) => nodes[id] ?? []) : [],
            ),
            member,
            point,
            nodes,
          )
        if (found) {
          update({ ...input, host: found.host, feature: found.feature, point: found.point })
          return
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
        !seeksRoof &&
        !lacksHeight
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
                    ((family.options.hosts.includes('fence') &&
                      openingHostFeatures(candidate).includes('centerline')) ||
                      unopenableWall(candidate)))
                : constrainedSurface === 'ceiling'
                  ? placementSurface(candidate) === 'ceiling'
                  : placementSurface(candidate) === 'floor' &&
                    surfaceFeatures(candidate, (id) => nodes[id]).includes('top'),
            )
        }
        const candidates = planarCandidates
        let distance = Infinity
        let unopenableDistance = 0.5
        for (const candidate of candidates) {
          if (candidate.id === node.id) continue
          if (family.family === 'hosted-opening' && unopenableWall(candidate)) {
            const away = openingHostPlanDistance(
              candidate,
              pointIn(point, poses.pose(candidate.id)),
            )
            unopenableDistance = Math.min(unopenableDistance, away)
            continue
          }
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
        input.unopenable = distance === Infinity && unopenableDistance < 0.5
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
    // The opening in hand has cut its wall, and a mesh hit passes through the hole. The pointer is
    // still on that wall, which the canvas surface query answers for.
    const throughOwnHole = (event: NodeEvent) => {
      const draft = openingInHand()
      const ray = event.nativeEvent?.ray
      const root = draft?.parentId ? sceneRegistry.nodes.get(draft.parentId) : undefined
      const face = root && ray && draftOpeningFace(root, draft, ray)
      return !!face && face.point.distanceTo(ray.origin) < event.nativeEvent.distance
    }
    // What is carried over a roof cuts it too: the pointer stays on the roof it was on.
    const claimThroughCut = (event: NodeEvent): boolean => {
      const carried = controller.proposal()?.node ?? node
      const roof = carried.parentId ? useScene.document.get(carried.parentId) : undefined
      const ray = event.nativeEvent?.ray
      if (!roofPlacement || !roof || placementSurface(roof) !== 'roof' || !ray) return false
      const nodes = useScene.getState().nodes
      const poses = worldPoses(nodes, { explicitParents: true })
      const frame = poses.pose(roof.id) ?? identity
      const from = pointIn(authoredPlacementPoint(ray.origin.toArray(), roof.id, nodes), frame)
      const face = roofThroughCut(roof, carried, {
        origin: from,
        direction: frame.axes.map((axis) =>
          axis.reduce((sum, value, i) => sum + value * ray.direction.getComponent(i), 0),
        ) as [number, number, number],
      })
      if (!face || face.distance > event.nativeEvent.distance) return false
      const native = event.nativeEvent.nativeEvent ?? event.nativeEvent
      if (navigates(native)) return false
      if (native) hostEvents.add(native)
      event.stopPropagation()
      const point = pointIn(cursorPoint(transformPoint(frame, face.point), poses), frame)
      update({
        host: roof,
        feature: roofSurfaceFeatureAt(roof, point) ?? face.feature,
        point,
        parentId: levelId,
        gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
        alt: native?.altKey,
        view: '3d',
      })
      return true
    }
    const hit = (event: NodeEvent, faceNormal?: number[]): boolean => {
      const pointerEvent = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (grabbed && pointerEvent && hostEvents.has(pointerEvent)) return true
      if (carry(event, false)) return true
      for (
        let target: AnyNode | undefined = event.node;
        target;
        target = target.parentId ? useScene.document.get(target.parentId) : undefined
      )
        if (target.id === node.id) {
          // The Move button centers an opening on the pointer; anything else keeps the point taken.
          if (
            moving &&
            !grabbed &&
            (pressDrag || family.family !== 'hosted-opening') &&
            !last &&
            !grabOffset &&
            initialPose
          )
            grabOffset = event.position.map(
              (value, axis) => value - initialPose!.position[axis]!,
            ) as [number, number, number]
          event.stopPropagation()
          return false
        }
      const eventIdentity = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (eventIdentity && hostEvents.has(eventIdentity)) return true
      if (throughOwnHole(event)) return false
      if (claimThroughCut(event)) return true
      // A face belongs to the nearest node, which sees the hit first. When it refuses, its
      // ancestors take nothing from that pointer event: not the same hit bubbling up (a refused
      // top read as the floor below) nor a farther face of theirs (the wall behind a shelf).
      // The canvas surface query decides.
      const refused = eventIdentity ? refusedHosts.get(eventIdentity) : undefined
      if (refused?.has(event.node.id)) return false
      if (claim(event, faceNormal)) return true
      if (surfaceParentId && !grabbed) {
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
      const member = memberFeatureOf(node, family)
      if (member && isMemberSurface(event.node, member, nodes)) {
        const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
        if (navigates(native)) return false
        const at = cursorPoint(authoredPlacementPoint(event.position, event.node.id, nodes), poses)
        if (native) hostEvents.add(native)
        event.stopPropagation()
        update({
          host: event.node,
          feature: member,
          point: pointIn(at, poses.pose(event.node.id)),
          parentId: levelId,
          gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
          alt: native?.altKey,
          view: '3d',
        })
        return true
      }
      const openingParent = event.node.parentId ? nodes[event.node.parentId] : undefined
      const hitNode =
        isFloorStandingSurfacePlacement(node, family, nodes) &&
        nodeRegistry.forNode(event.node)?.placement?.family === 'hosted-opening' &&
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
      // A wall between the eye and the floor is in the way; one it is pushed into takes it.
      if (grabbed && !held && initialPose && placementSurface(host) === 'wall') {
        const behind = besideFeet(pointerOf(event, false))
        if (
          behind &&
          isFloorStandingSurfacePlacement(node, family, nodes) &&
          !goesThrough(host, initialPose.position, cursorPoint(behind, poses), nodes)
        )
          return false
      }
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
          update({
            ...input,
            host: undefined,
            point: pointIn(point, poses.pose(levelId)),
            unopenable: unopenableWall(host),
          })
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
        requiredSurface(node, family) &&
        requiredSurface(node, family) !== placementSurface(host, input.feature, (id) => nodes[id])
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
    // The pointer is gone: so is everything it was showing, on other nodes too (the outlet a
    // downspout would drill). The next move starts over; a node being moved keeps where it was last
    // held, for a release outside the canvas.
    const leave = () => {
      inputEpoch++
      pendingGrid = null
      pending = null
      if (!moving) last = null
      movement.cancel()
      running?.cancel()
      running = null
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
        // This click came with the release: the browser's own must not land on what is behind.
        if (committed) swallowNextClick(native ?? null)
        e.stopPropagation()
      }
    }
    const key = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return
      if (event.key === 'Alt') showAgain({ alt: true })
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
        chosen = { ...chosen, ...choice.patches[index] }
        node = {
          ...((moving && useScene.document.get(moving.id)) ?? node),
          ...chosen,
        } as AnyNode
        running?.cancel()
        running = null
        controller = createPlacementFamilyGesture({
          node,
          definition: family,
          moving: !!moving,
          onPreview: preview,
        })
        showAgain()
      }

      const turned = keyTurn(event.key)
      if (turned && !event.metaKey && !event.ctrlKey) {
        if (roofOpening && moving) {
          const action = definition.keyboardActions?.[turned === 1 ? 'r' : 't']
          if (action?.appliesTo(node)) {
            event.preventDefault()
            action.run(node)
            playRotationKeySFX()
          }
        }
        if (turned === 1 && family.family === 'hosted-opening' && !roofOpening) {
          const current = controller.proposal()?.node ?? node
          if (
            definition.keyboardActions?.r?.verb === 'flip' &&
            definition.keyboardActions.r.appliesTo(current)
          ) {
            event.preventDefault()
            flipped = !flipped
            playRotationKeySFX()
            showAgain()
          }
        }
        if (family.family === 'place-on-surface') {
          event.preventDefault()
          const place = shownPlace()
          const current = controller.proposal()?.node ?? node
          const wallFlip =
            place?.host &&
            placementSurface(place.host) === 'wall' &&
            (requiredSurface(current, family) === 'wall' ||
              (definition.keyboardActions?.r?.verb === 'flip' &&
                definition.keyboardActions.r.appliesTo(current))) &&
            ['a', 'b'].includes(place.feature ?? '')
          if (wallFlip) {
            if (turned === -1) return
            flipped = !flipped
          } else {
            if (!isFreeRotatable(current)) return
            turn += turned
          }
          playRotationKeySFX()
          showAgain()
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
    /** What a place on the page is in the plan. */
    function planPoint(clientX: number, clientY: number) {
      const scene = document.querySelector?.('[data-floorplan-scene]') as SVGGElement | null
      const svg = scene?.ownerSVGElement
      const ctm = scene?.getScreenCTM?.()
      if (!svg || !ctm) return null
      const point = svg.createSVGPoint()
      point.x = clientX
      point.y = clientY
      const at = point.matrixTransform(ctm.inverse())
      const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
      const frame = poses.pose(levelId!) ?? identity
      const world = frame.position.map(
        (v, axis) => v + at.x * frame.axes[0][axis]! + at.y * frame.axes[2][axis]!,
      ) as [number, number, number]
      return { at, world }
    }
    const planMove = (event: PointerEvent) => {
      if (!moving || !overPlan(event)) return
      const point = planPoint(event.clientX, event.clientY)
      if (!point) return
      const { at, world } = point
      grid({ position: world, localPosition: [at.x, 0, at.y], nativeEvent: event as never }, true)
    }
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') space = false
      if (event.key === 'Alt' && !isTypingTarget(event.target)) showAgain({ alt: false })
    }
    const blur = () => {
      space = false
      leave()
    }
    const press = (event: PointerEvent) => {
      pointerAt = event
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
      selectReleasedNode(moving)
    }
    const cancel = () => {
      inputEpoch++
      pending = null
      movement.cancel()
      running?.cancel()
      preview(null)
      finish()
      selectReleasedNode(moving)
    }
    const release = (event: PointerEvent) => {
      if (event.button === 2) {
        if (
          rightPress &&
          performance.now() - rightPress.time < TUNING.press.cancelMs &&
          Math.hypot(event.clientX - rightPress.x, event.clientY - rightPress.y) <
            TUNING.press.cancelPx
        )
          cancel()
        rightPress = null
        return
      }
      if (navigates(event) || event.ctrlKey || event.metaKey) return
      if (event.button !== 0 || useEditor.getState().placementDragMode) return
      if (!(moving && (last ? last.view === '2d' : grabbed) && overPlan(event))) return
      swallowNextClick(event)
      // A tap elsewhere comes without a move before it.
      if (!last) planMove(event)
      putDown(event)
    }
    const putDown = (event: PointerEvent) => {
      pointerAt = event
      // Dragged in one movement, it can have heard of none before this.
      if (!last && !barred && grabbed && travelled(event)) replay(event)
      if (!last && !barred) {
        cancel()
        return
      }
      showAgain({ alt: event.altKey })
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
      stopLost()
      window.removeEventListener('pointermove', planMove)
      window.removeEventListener('pointermove', pointerArrives, true)
      window.removeEventListener('pointermove', pointerLeaves)
      emitter.off('tool:cancel', toolCancel)
      window.removeEventListener('pointerup', release)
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
        // What is carried is seen through, with everything on it: its parts may be drawn apart from it.
        const carried: string[] = [moving.id]
        for (const id of carried) {
          if (engine) restoreRaycasts.push(engine.compiler.suppressPicking(id))
          const part = useScene.document.get(id)
          if (part && 'children' in part) carried.push(...(part.children as string[]))
        }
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
        for (const id of carried) {
          const object = sceneRegistry.nodes.get(id)
          if (object) suppressTree(object)
        }
      }
      stopSnapUpdates = useEditor.subscribe((state, previous) => {
        if (
          state.snappingModeByContext !== previous.snappingModeByContext ||
          state.gridSnapStep !== previous.gridSnapStep
        )
          showAgain({ gridStep: isGridSnapActive() ? state.gridSnapStep : 0 })
      })
      preview(null)
      if (moving) syncPlacementGridSurface(node, useScene.getState().nodes)
      window.addEventListener('keydown', key)
      window.addEventListener('keyup', keyUp)
      window.addEventListener('blur', blur)
      window.addEventListener('pointerdown', press)
      stopLost = onPlacementDragEnd(putDown, cancel)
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
      emitter.on('tool:cancel', toolCancel)
    } catch (error) {
      cleanup(false)
      globalThis.reportError(error)
      return
    }
    return cleanup
  }, [definition, kind, levelId, moving, selectedItem, toolDefaults, scene, heldFields])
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
