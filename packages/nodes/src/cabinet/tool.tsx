'use client'

import {
  type AnyNode,
  type AnyNodeId,
  CabinetModuleNode,
  CabinetNode,
  createSceneApi,
  emitter,
  type GridEvent,
  getWallLocalFaceZ,
  isCurvedWall,
  isNativeWall,
  isToolKey,
  keyTurn,
  type NodeEvent,
  type PlacementDefinition,
  resolveSupportSlabPatch,
  sceneRegistry,
  spatialGridManager,
  useLocale,
  useScene,
  type WallEvent,
  type WallNode,
} from '@pascal-app/core'
import {
  clearPlacementSurface,
  createPlacementFamilyGesture,
  EDITOR_LAYER,
  getFloorStackPreviewPosition,
  getSideFromNormal,
  isGridSnapActive,
  isMagneticSnapActive,
  isTypingTarget,
  isValidWallSideFace,
  markToolCancelConsumed,
  movementSfxStepKey,
  PLACEMENT_TYPING_DISTANCE_OFFSET,
  PlacementBox,
  PlacementDimensionGuides,
  type PlacementInput,
  PlacementTypingEntry,
  type PlacementTypingField,
  type PlacementTypingState,
  publishPlacementSurface,
  routePlacementTypingKey,
  triggerSFX,
  typedPlacementValues,
  useAlignmentGuides,
  useEditor,
  useFacingPose,
  usePlacementPreview,
  usePlacementTyping,
} from '@pascal-app/editor'
import { prepareTranslucentPreview, usePreviewObject3D, useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { useFrame } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type Group, Matrix4, Quaternion, Ray, Vector3 } from 'three'
import {
  type FloorPlacementClickTriggerEvent,
  getLevelLocalSnappedPosition,
  stopPlacementCommitPropagation,
  subscribeFloorPlacementClicks,
  subscribeFloorPlacementDoubleClicks,
} from '../shared/floor-placement'
import { LevelOffsetGroup } from '../shared/level-offset-group'
import type { WallHit } from '../shared/wall-attach-target'
import { findWallOpeningConflicts } from '../shared/wall-opening-clearance'
import {
  type CabinetStretchPreview,
  cabinetStretchExitSide,
  chooseCabinetContinuousAnchor,
  createCabinetContinuousContinuation,
  isCabinetContinuousFollowUpClick,
  isForcePlacementEvent,
  planCabinetContinuousStretch,
  resolveCabinetContinuousValidity,
  type StretchAnchor,
  type StretchContinuation,
} from './continuous-placement'
import { bumpCabinetRunsNear, cabinetDefinition, cabinetRunFootprint } from './definition'
import { parseCabinetDimensionInput } from './dimension-input'
import { buildCabinetGeometry } from './geometry'
import { cabinetModuleForRunInsertion } from './insertion'
import {
  type CabinetItem,
  type CabinetLanding,
  type CabinetPin,
  type CabinetSight,
  cabinetFootprint,
  cabinetInHand,
  cabinetPlacementRefusal,
  cabinetRunDraft,
  createCabinetPlacement,
  ISLAND_SEATING_OVERHANG,
} from './placement'
import {
  buildCabinetPlacementSizeDimensions,
  getCabinetPlacementCoordinates,
  resolveCabinetPlacementDimensionPosition,
  resolveCabinetPlacementDimensions,
  resolveCabinetTypedPlacementPosition,
} from './placement-dimensions'
import useCabinetPlacementStatus from './placement-status'
import useCabinetPlacementType from './placement-type'
import { runLocalToPlan } from './run-layout'
import { addCabinetModuleSide, addCornerRun, previewCornerAdditionLayout } from './run-ops'
import { findClosestCabinetWallInPlan } from './wall-snap'

const PREVIEW_OPACITY = 0.55

/** What the tool draws: where the item in hand rests, or the leg of a run it is stretched into. */
type CabinetPlacement = CabinetLanding & {
  valid: boolean
  // Rubber-band state: anchor is `position`/`yaw`; modules are run-local
  // center offsets filling the anchor→cursor span.
  stretch?: CabinetStretchPreview
  stretchAnchor?: StretchAnchor
  reason?: string
}

const faceNormal = (yaw: number): [number, number, number] => [Math.sin(yaw), 0, Math.cos(yaw)]

type DraftSegment = {
  anchor: StretchAnchor
  stretch: CabinetStretchPreview
}

type DraftAnchorState = StretchAnchor | StretchContinuation

function isStretchContinuation(anchor: DraftAnchorState): anchor is StretchContinuation {
  return 'straightAnchor' in anchor
}

function stretchWithAdjustedConnectedWidth(
  stretch: CabinetStretchPreview,
  connectedWidth: number,
): CabinetStretchPreview {
  if (stretch.modules.length < 2) return stretch
  const widths = [
    stretch.modules[0]!.width,
    connectedWidth,
    ...stretch.modules.slice(2).map((module) => module.width),
  ]
  const halfFirst = widths[0]! / 2
  let cum = 0
  const modules = widths.map((width) => {
    const x = stretch.direction * (cum + width / 2 - halfFirst)
    cum += width
    return { x, width }
  })
  const total = widths.reduce((sum, width) => sum + width, 0)
  return {
    modules,
    length: total,
    centerLocalX: stretch.direction * (total / 2 - halfFirst),
    direction: stretch.direction,
  }
}

function buildCabinetPlacementPreviewNode({
  island,
  position,
  previewModule,
  yaw,
}: {
  island: boolean
  position: [number, number, number]
  previewModule: Pick<
    ReturnType<typeof CabinetModuleNode.parse>,
    'width' | 'depth' | 'carcassHeight'
  >
  yaw: number
}) {
  const defaults = cabinetDefinition.defaults()
  return CabinetNode.parse({
    ...defaults,
    name: island ? 'Kitchen Island Preview' : 'Modular Cabinet Preview',
    position,
    rotation: yaw,
    width: previewModule.width,
    depth: previewModule.depth,
    carcassHeight: previewModule.carcassHeight,
    ...(island && {
      countertopBackOverhang: ISLAND_SEATING_OVERHANG,
      withFinishedBack: true,
    }),
  })
}

function WallSnapGuide({
  blocked,
  guide,
}: {
  blocked: boolean
  guide: NonNullable<CabinetLanding['guide']>
}) {
  const dx = guide.end[0] - guide.start[0]
  const dz = guide.end[2] - guide.start[2]
  const length = Math.hypot(dx, dz)
  if (length <= 1e-4) return null
  return (
    <group
      position={[
        (guide.start[0] + guide.end[0]) / 2,
        guide.start[1],
        (guide.start[2] + guide.end[2]) / 2,
      ]}
      rotation={[0, Math.atan2(-dz, dx), 0]}
    >
      <mesh>
        <boxGeometry args={[length, 0.018, 0.018]} />
        <meshBasicMaterial
          color={blocked ? '#ef4444' : '#f59e0b'}
          opacity={blocked ? 0.85 : 0.7}
          transparent
        />
      </mesh>
    </group>
  )
}

// Re-key only the sibling runs whose countertop join the new run can affect.
// The adjacency watcher in system.tsx skips a run's first sighting, so it
// never re-keys neighbors when a run APPEARS — this covers that gap. History
// stays paused inside `bumpCabinetRunsNear`, keeping placement one undo step.
function bumpCabinetRunsNearNewRun(runId: AnyNodeId) {
  const scene = useScene.getState()
  const run = scene.nodes[runId]
  if (run?.type !== 'cabinet') return
  bumpCabinetRunsNear(
    createSceneApi(useScene),
    [cabinetRunFootprint(run, scene.nodes)],
    new Set([runId]),
  )
}

/** The one cabinet in hand: where it lands, and the shared gesture that previews and writes it. */
type Held = {
  placing: ReturnType<typeof createCabinetPlacement>
  controller: ReturnType<typeof createPlacementFamilyGesture>
  running: ReturnType<ReturnType<typeof createPlacementFamilyGesture>['start']>
}

const joinLabel = ({ join }: CabinetPlacement) =>
  join?.end
    ? `Join ${join.run.name || 'Kitchen run'} · ${join.end.side} side · Depth matched`
    : null

/** The pointed side of a wall, as the shared gesture takes it; null off a wall's face. */
function wallFacePoint(
  event: FloorPlacementClickTriggerEvent,
): Pick<PlacementInput, 'host' | 'feature' | 'point'> | null {
  if (!('node' in event) || !isNativeWall(event.node)) return null
  if (!(event.normal && isValidWallSideFace(event.normal)) || isCurvedWall(event.node)) return null
  const feature = getSideFromNormal(event.normal) === 'front' ? 'a' : 'b'
  return {
    host: event.node,
    feature,
    point: [event.localPosition[0], event.localPosition[1], getWallLocalFaceZ(event.node, feature)],
  }
}

/** Where the pointer looks along, in the plan of the level; straight down where a plan is pointed at. */
function pointerRay(levelId: string, event: FloorPlacementClickTriggerEvent): CabinetSight | null {
  const world = 'node' in event ? event.nativeEvent?.ray : undefined
  if ('node' in event && !world) return null
  const level = sceneRegistry.nodes.get(levelId)
  if (level) level.updateWorldMatrix(true, false)
  const toLevel = level ? new Matrix4().copy(level.matrixWorld).invert() : new Matrix4()
  if (world)
    return {
      ray: world.clone().applyMatrix4(toLevel),
      reach: isNativeWall((event as NodeEvent).node) ? event.nativeEvent.distance : Infinity,
    }
  const { localRay, localFrameId } = event as GridEvent
  if (localRay) {
    const frame = localFrameId ? sceneRegistry.nodes.get(localFrameId) : null
    const ray = new Ray(new Vector3(...localRay.origin), new Vector3(...localRay.direction))
    if (frame) {
      frame.updateWorldMatrix(true, false)
      ray.applyMatrix4(frame.matrixWorld)
    }
    return { ray: ray.applyMatrix4(toLevel), reach: Infinity }
  }
  const [x, , z] = getLevelLocalSnappedPosition(levelId, event, 0, true)
  return { ray: new Ray(new Vector3(x, 1e3, z), new Vector3(0, -1, 0)), reach: Infinity }
}

const CabinetPlacementTool = () => {
  const activeLevelId = useViewer((s) => s.selection.levelId)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const locale = useLocale()
  const activeDimensionId = usePlacementPreview((s) => s.activeDimensionId)
  const dimensionInput = usePlacementPreview((s) => s.dimensionInput)
  const typingActive = usePlacementTyping((s) => s.isActive)
  const typingProjectedPosition = usePlacementTyping((s) => s.projectedPosition)
  const [placement, setPlacement] = useState<CabinetPlacement | null>(null)
  const [draftSegments, setDraftSegments] = useState<DraftSegment[]>([])
  const toolDefaults = useEditor((state) => state.toolDefaults.cabinet)
  const placementType = useCabinetPlacementType((s) => s.type)
  const islandMode = placementType === 'island'
  const islandModeRef = useRef(useCabinetPlacementType.getState().type === 'island')
  const placementRef = useRef<CabinetPlacement | null>(null)
  const draftSegmentsRef = useRef<DraftSegment[]>([])
  const chainRootRunRef = useRef<CabinetNode | null>(null)
  const chainRunRef = useRef<CabinetNode | null>(null)
  const chainEndModuleRef = useRef<ReturnType<typeof CabinetModuleNode.parse> | null>(null)
  const chainCornerSideRef = useRef<'left' | 'right' | null>(null)
  const previousSnapRef = useRef<string | null>(null)
  const previousWasWallSnapRef = useRef(false)
  const previousTickFrameRef = useRef(-1)
  const draftAnchorRef = useRef<DraftAnchorState | null>(null)
  const typedWallHitRef = useRef<WallHit | null>(null)
  // Set while a code path intentionally ends the session *and* owns the
  // placement afterwards (canvas-click commit, island toggle) so the
  // restore-on-cancel logic stays out of the way.
  const suppressTypedRestoreRef = useRef(false)
  const lastPlacementEventRef = useRef<FloorPlacementClickTriggerEvent | null>(null)
  const activeGhostRef = useRef<Group | null>(null)
  const surfacePointRef = useRef(new Vector3())
  const surfaceNormalRef = useRef(new Vector3(0, 1, 0))
  const surfaceQuatRef = useRef(new Quaternion())
  const surfaceForwardRef = useRef(new Vector3(0, 0, 1))
  const facingPointRef = useRef(new Vector3())

  const [size, setSize] = useState<CabinetItem['size']>()
  const sizeRef = useRef(size)
  const previewNode = useMemo(
    () => cabinetInHand({ defaults: toolDefaults, size, island: false }),
    [toolDefaults, size],
  )
  const previewNodeRef = useRef(previewNode)
  previewNodeRef.current = previewNode
  const footprint = useMemo(
    () => cabinetFootprint(previewNode, islandMode),
    [islandMode, previewNode],
  )
  const footprintRef = useRef(footprint)
  footprintRef.current = footprint
  const ghost = usePreviewObject3D(() => {
    const group = buildCabinetGeometry(previewNode)
    prepareTranslucentPreview(group, { opacity: PREVIEW_OPACITY })
    return group
  }, [previewNode])
  const insertionGhost = usePreviewObject3D(() => {
    const node = CabinetModuleNode.parse({
      ...previewNode,
      plinthHeight: 0,
      showPlinth: false,
      countertopThickness: 0,
      withCountertop: false,
    })
    const group = buildCabinetGeometry(node)
    prepareTranslucentPreview(group, { opacity: PREVIEW_OPACITY, layer: EDITOR_LAYER })
    return group
  }, [previewNode])
  // The stretched span renders one ghost per module — the same Object3D can't
  // appear twice in the scene, so extra modules reuse pooled clones (geometry
  // and materials stay shared) instead of cloning on every pointer move.
  const ghostPoolRef = useRef<{ source: Group | null; clones: Group[] }>({
    source: null,
    clones: [],
  })
  const ghostForIndex = useCallback(
    (index: number): Group => {
      if (!ghost) throw new Error('Cabinet preview ghost is not ready')
      if (index === 0) return ghost
      if (ghostPoolRef.current.source !== ghost) {
        ghostPoolRef.current = { source: ghost, clones: [] }
      }
      const pool = ghostPoolRef.current.clones
      while (pool.length < index) pool.push(ghost.clone())
      return pool[index - 1] as Group
    },
    [ghost],
  )
  const publishFloorplanPreview = useCallback(
    (next: CabinetPlacement, island = islandModeRef.current) => {
      const stretch = next.stretch
      const previewPosition = stretch
        ? runLocalToPlan({ position: next.position, rotation: next.yaw }, [
            stretch.centerLocalX,
            0,
            0,
          ])
        : next.position
      const livePreviewNode = next.join?.end
        ? { ...previewNodeRef.current, depth: next.join.end.depth }
        : previewNodeRef.current
      const node = buildCabinetPlacementPreviewNode({
        island,
        position: previewPosition,
        previewModule: livePreviewNode,
        yaw: next.yaw,
      })
      const previewModules = (stretch?.modules ?? [{ x: 0, width: livePreviewNode.width }]).map(
        (module) =>
          CabinetModuleNode.parse({
            ...livePreviewNode,
            id: undefined,
            parentId: node.id,
            position: [module.x - (stretch?.centerLocalX ?? 0), 0, 0],
            width: module.width,
          }),
      )
      let floorplanNode: AnyNode = {
        ...node,
        parentId: activeLevelId,
        children: previewModules.map((module) => module.id),
        ...(stretch ? { width: stretch.length } : {}),
      }
      let floorplanContextNodes: AnyNode[] = previewModules
      const { join } = next
      if (join) {
        const { nodes } = useScene.getState()
        const modules = [
          ...join.modules.flatMap(({ id, position, width }) => {
            const module = nodes[id]
            return module?.type === 'cabinet-module' ? [{ ...module, position, width }] : []
          }),
          CabinetModuleNode.parse({
            ...cabinetModuleForRunInsertion(livePreviewNode, join.run),
            position: join.inserted.position,
            width: join.inserted.width,
          }),
        ]
        floorplanNode = CabinetNode.parse({
          ...join.run,
          children: modules.map((module) => module.id as AnyNodeId),
        })
        floorplanContextNodes = modules
      }
      const placementDimensions =
        activeLevelId && !island
          ? resolveCabinetPlacementDimensions({
              depth: livePreviewNode.depth,
              levelId: activeLevelId,
              nodes: useScene.getState().nodes,
              position: previewPosition,
              providedWallHit:
                typedWallHitRef.current && next.wallLocalX != null
                  ? { ...typedWallHitRef.current, localX: next.wallLocalX }
                  : undefined,
              rotation: next.yaw,
              wallId: next.wallId,
              width: stretch?.length ?? livePreviewNode.width,
            })
          : []
      const sizeDimensions =
        stretch || island
          ? []
          : buildCabinetPlacementSizeDimensions({
              depth: livePreviewNode.depth,
              height: livePreviewNode.carcassHeight,
              position: previewPosition,
              rotation: next.yaw,
              width: livePreviewNode.width,
            })
      const refusalReason = next.valid ? null : (next.reason ?? cabinetPlacementRefusal(next))
      const reasonAt: [number, number, number] | null = next.valid ? null : previewPosition
      const previewStore = usePlacementPreview.getState()
      const sameReasonAt =
        previewStore.reasonAt === reasonAt ||
        (previewStore.reasonAt != null &&
          reasonAt != null &&
          previewStore.reasonAt[0] === reasonAt[0] &&
          previewStore.reasonAt[1] === reasonAt[1] &&
          previewStore.reasonAt[2] === reasonAt[2])
      if (
        previewStore.valid !== next.valid ||
        previewStore.reason !== refusalReason ||
        !sameReasonAt
      ) {
        previewStore.setValidity(next.valid, refusalReason, reasonAt)
      }
      // A stretched span can exceed the schema's width cap — override post-parse.
      previewStore.set(
        floorplanNode,
        null,
        [...placementDimensions, ...sizeDimensions].map((dimension) => ({
          ...dimension,
          typeable: true,
        })),
        floorplanContextNodes,
      )
    },
    [activeLevelId],
  )

  useFrame(() => {
    const ghostGroup = activeGhostRef.current
    const current = placementRef.current
    if (!(ghostGroup && current)) {
      clearPlacementSurface()
      useFacingPose.getState().clear()
      return
    }

    ghostGroup.getWorldPosition(surfacePointRef.current)
    const facingPoint = current.stretch
      ? ghostGroup.localToWorld(facingPointRef.current.set(current.stretch.centerLocalX, 0, 0))
      : facingPointRef.current.copy(surfacePointRef.current)
    if (current.snappedToWall) {
      ghostGroup.getWorldQuaternion(surfaceQuatRef.current)
      const forward = surfaceForwardRef.current.set(0, 0, 1).applyQuaternion(surfaceQuatRef.current)
      forward.y = 0
      if (forward.lengthSq() > 1e-6) {
        surfaceNormalRef.current.copy(forward.normalize())
      } else surfaceNormalRef.current.set(...faceNormal(current.yaw))
      surfacePointRef.current.addScaledVector(surfaceNormalRef.current, -previewNode.depth / 2)
    } else {
      surfaceNormalRef.current.set(0, 1, 0)
    }
    publishPlacementSurface(surfacePointRef.current, surfaceNormalRef.current)
    useFacingPose.getState().set({
      position: [facingPoint.x, facingPoint.y, facingPoint.z],
      rotationY: current.yaw,
      depth: current.stretch ? footprint.body[2] : previewNode.depth,
    })
  })

  useEffect(() => {
    if (!activeLevelId) return
    placementRef.current = null
    draftSegmentsRef.current = []
    chainRootRunRef.current = null
    chainRunRef.current = null
    chainEndModuleRef.current = null
    chainCornerSideRef.current = null
    setDraftSegments([])
    previousSnapRef.current = null
    previousWasWallSnapRef.current = false
    previousTickFrameRef.current = -1
    draftAnchorRef.current = null
    typedWallHitRef.current = null
    lastPlacementEventRef.current = null
    usePlacementTyping.getState().clear()
    let turn = 0
    let held: Held | null = null
    let lastInput: PlacementInput | null = null
    let pointed: CabinetSight | null = null

    const itemInHand = (): CabinetItem => ({
      defaults: toolDefaults,
      size: sizeRef.current,
      island: islandModeRef.current,
    })
    /** The item in hand on the shared place-on-surface gesture; stretching a run lets go of it. */
    const hold = (): Held => {
      const placing = createCabinetPlacement(itemInHand(), {
        levelId: activeLevelId,
        joins: () => useEditor.getState().getContinuation('cabinet') === 'single',
        pointed: () => pointed,
      })
      const controller = createPlacementFamilyGesture({
        node: placing.node,
        definition: placing.definition as PlacementDefinition,
        // Undo, a peer or another mode ended it: nothing is in hand until the pointer moves again.
        onPreview: (proposal) => {
          if (!proposal && !draftAnchorRef.current) forgetPlacement()
        },
      })
      return { placing, controller, running: controller.start() }
    }
    const letGo = () => {
      const { running } = held ?? {}
      held = null
      running?.cancel()
    }
    const propose = (input: PlacementInput): CabinetPlacement => {
      if (!held?.running.active) {
        letGo()
        held = hold()
      }
      lastInput = input
      held.running.preview({
        ...input,
        gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
        alignment: { candidates: [], magnetic: isMagneticSnapActive() },
        turn,
      })
      const proposal = held.controller.proposal()
      return {
        ...held.placing.landing()!,
        valid: !!proposal?.valid,
        ...(proposal?.reason && { reason: proposal.reason }),
      }
    }
    /** Holds it at a typed place; the pointer takes it again when it moves. */
    const proposeAt = (pin: CabinetPin): CabinetPlacement => {
      if (!held?.running.active) {
        letGo()
        held = hold()
      }
      held.placing.pin(pin)
      return propose({ ...lastInput!, alt: false })
    }
    const inputOf = (event: FloorPlacementClickTriggerEvent): PlacementInput => {
      const alt = isForcePlacementEvent(event)
      pointed = alt ? null : pointerRay(activeLevelId, event)
      const input = { parentId: activeLevelId, gridStep: 0, alt, view: '3d' as const }
      const face =
        !alt && !islandModeRef.current && (isGridSnapActive() || isMagneticSnapActive())
          ? wallFacePoint(event)
          : null
      return face
        ? { ...input, ...face }
        : { ...input, point: getLevelLocalSnappedPosition(activeLevelId, event, 0, true) }
    }
    const commitHeld = (): AnyNodeId | null => {
      if (!(held?.running.active && held.controller.proposal()?.valid)) return null
      const holding = held
      const { running, controller } = holding
      held = null
      running.commit()
      // The scene changed under it and refuses it now: still in hand.
      if (running.active) {
        held = holding
        return null
      }
      const [id] = controller.selection()
      return id && useScene.getState().nodes[id as AnyNodeId] ? (id as AnyNodeId) : null
    }
    const forgetPlacement = () => {
      placementRef.current = null
      setPlacement(null)
      usePlacementPreview.getState().clear()
      useAlignmentGuides.getState().clear()
    }
    let lastWallEventTime = -1
    let wallOwnedPointerAt = Number.NEGATIVE_INFINITY
    const WALL_OWNS_POINTER_MS = 64
    const markWallOwnedPointer = () => {
      wallOwnedPointerAt = performance.now()
    }
    const wallOwnsPointer = () => performance.now() - wallOwnedPointerAt < WALL_OWNS_POINTER_MS

    const clearDraft = () => {
      draftSegmentsRef.current = []
      chainRootRunRef.current = null
      chainRunRef.current = null
      chainEndModuleRef.current = null
      chainCornerSideRef.current = null
      setDraftSegments([])
      draftAnchorRef.current = null
      forgetPlacement()
      previousSnapRef.current = null
      previousTickFrameRef.current = -1
      clearPlacementSurface()
      useFacingPose.getState().clear()
      useCabinetPlacementStatus.getState().setBlocked(false)
    }

    const applyPlacementType = (type: 'cabinet' | 'island') => {
      const nextIslandMode = type === 'island'
      if (nextIslandMode === islandModeRef.current) return
      const currentPlacement = placementRef.current
      const hasContinuousDraft =
        draftAnchorRef.current !== null || draftSegmentsRef.current.length > 0
      if (hasContinuousDraft) clearDraft()
      islandModeRef.current = nextIslandMode
      // Island mode has no wall snapping, so a live typed session would be
      // orphaned (frozen pointer + vanished HUD). End it — the toggle owns
      // the placement afterwards, so suppress the pose restore.
      if (nextIslandMode && usePlacementTyping.getState().isActive) {
        suppressTypedRestoreRef.current = true
        usePlacementTyping.getState().clear()
        typedWallHitRef.current = null
      }
      letGo()
      if (!hasContinuousDraft && currentPlacement && lastInput) {
        // An island stands away from walls: what was pointed at is only a place on the floor.
        const { host: _host, feature: _feature, point, ...input } = lastInput
        publishPlacement(propose({ ...input, point: _host ? currentPlacement.position : point }))
      }
    }

    // The segmented draft survives only while continuous mode is on.
    const resolveDraftAnchor = (): DraftAnchorState | null => {
      const anchor = draftAnchorRef.current
      if (!anchor) return null
      if (useEditor.getState().getContinuation('cabinet') !== 'continuous') {
        clearDraft()
        return null
      }
      return anchor
    }

    const resolveRawPosition = (event: FloorPlacementClickTriggerEvent): [number, number, number] =>
      getLevelLocalSnappedPosition(activeLevelId, event, 0, true)

    const resolveStretchedValidity = (
      anchor: StretchAnchor,
      stretch: CabinetStretchPreview,
      forcePlace: boolean,
    ) => {
      const spanCenter = runLocalToPlan({ position: anchor.position, rotation: anchor.yaw }, [
        stretch.centerLocalX,
        0,
        0,
      ])
      const ignoreIds = chainRootRunRef.current
        ? [chainRootRunRef.current.id as AnyNodeId]
        : undefined
      const collision: { conflictIds: string[]; valid: boolean; refusal?: 'floor' | 'opening' } =
        (() => {
          const floorResult = spatialGridManager.canPlaceOnFloor(
            activeLevelId,
            spanCenter,
            [stretch.length, footprintRef.current.body[1], footprintRef.current.body[2]],
            [0, anchor.yaw, 0],
            ignoreIds,
          )
          const nodes = useScene.getState().nodes
          const wall = anchor.wallId ? nodes[anchor.wallId] : undefined
          const wallHit =
            isNativeWall(wall) && anchor.wallLocalX != null
              ? { wall, localX: anchor.wallLocalX + stretch.centerLocalX }
              : findClosestCabinetWallInPlan({
                  excludeIds: [],
                  nodes,
                  parentLevelId: activeLevelId as AnyNodeId,
                  planPoint: [spanCenter[0], spanCenter[2]],
                  yaw: anchor.yaw,
                })
          const openingConflictIds =
            wallHit && (wallHit.localX ?? null) != null
              ? findWallOpeningConflicts({
                  bottom: 0,
                  height: footprintRef.current.body[1],
                  localX: wallHit.localX!,
                  nodes,
                  wall: wallHit.wall,
                  width: stretch.length,
                })
              : []
          const valid = floorResult.valid && openingConflictIds.length === 0
          return {
            conflictIds: [...new Set([...floorResult.conflictIds, ...openingConflictIds])],
            valid,
            ...(valid
              ? {}
              : { refusal: floorResult.valid ? ('opening' as const) : ('floor' as const) }),
          }
        })()
      const result = resolveCabinetContinuousValidity(collision, forcePlace)
      return { ...result, refusal: result.valid ? undefined : collision.refusal }
    }

    // While stretching, the run is pinned at the anchored first module and
    // grows toward the cursor — the far end tracks the pointer smoothly.
    const resolveStretchedPlacement = (
      anchor: StretchAnchor,
      event: FloorPlacementClickTriggerEvent,
      rawOverride?: [number, number, number],
    ): CabinetPlacement => {
      useAlignmentGuides.getState().clear()
      // `rawOverride` lets callers seed the stretch geometry directly (typed
      // entry commits at the typed pose — the reused pointer event's cursor
      // position is stale and must not grow the run).
      const raw = rawOverride ?? resolveRawPosition(event)
      let stretch = planCabinetContinuousStretch({
        anchor,
        previewWidth: previewNodeRef.current.width,
        rawPlanPosition: raw,
      })
      if (
        anchor.leadingWidth != null &&
        chainRunRef.current &&
        chainEndModuleRef.current &&
        chainCornerSideRef.current
      ) {
        const preview = previewCornerAdditionLayout({
          module: chainEndModuleRef.current,
          run: chainRunRef.current,
          nodes: useScene.getState().nodes,
          side: chainCornerSideRef.current,
        })
        if (!preview) {
          return {
            position: anchor.position,
            yaw: anchor.yaw,
            snappedToWall: anchor.snappedToWall,
            wallId: anchor.wallId,
            wallLocalX: anchor.wallLocalX,
            valid: false,
            refusal: 'corner',
            stretch,
            stretchAnchor: anchor,
          }
        }
        stretch = stretchWithAdjustedConnectedWidth(stretch, preview.connectedWidth)
      }
      const result = resolveStretchedValidity(anchor, stretch, isForcePlacementEvent(event))
      return {
        position: anchor.position,
        yaw: anchor.yaw,
        snappedToWall: anchor.snappedToWall,
        wallId: anchor.wallId,
        wallLocalX: anchor.wallLocalX,
        valid: result.valid,
        refusal: result.refusal,
        stretch,
        stretchAnchor: anchor,
      }
    }

    const resolveActiveStretchPlacement = (
      anchor: DraftAnchorState,
      event: FloorPlacementClickTriggerEvent,
    ): CabinetPlacement => {
      if (isStretchContinuation(anchor)) {
        return resolveStretchedPlacement(
          chooseCabinetContinuousAnchor(anchor, resolveRawPosition(event)),
          event,
        )
      }
      return resolveStretchedPlacement(anchor, event)
    }

    const proposeAtPointer = (event: FloorPlacementClickTriggerEvent) => {
      held?.placing.pin(null)
      return propose(inputOf(event))
    }

    const publishPlacement = (next: CabinetPlacement, frame = -1) => {
      placementRef.current = next
      setPlacement(next)
      useCabinetPlacementStatus.getState().setBlocked(!next.valid)
      useCabinetPlacementStatus
        .getState()
        .setTarget(next.valid ? joinLabel(next) : (next.reason ?? cabinetPlacementRefusal(next)))
      if (!next.stretch) useAlignmentGuides.getState().set(next.guides ?? [])
      publishFloorplanPreview(next)
      const nextSnapKey = movementSfxStepKey({
        coords:
          next.snappedToWall && typeof next.wallLocalX === 'number'
            ? [next.wallLocalX]
            : [next.position[0], next.position[2]],
        gridSnapActive: isGridSnapActive(),
        gridStep: useEditor.getState().gridSnapStep,
      })
      const prev = previousSnapRef.current
      const wasWallSnap = previousWasWallSnapRef.current
      if (frame !== previousTickFrameRef.current && prev !== nextSnapKey) {
        if (next.snappedToWall && !wasWallSnap) {
          triggerSFX('sfx:item-pick')
        } else {
          triggerSFX('sfx:grid-snap')
        }
        previousSnapRef.current = nextSnapKey
        previousTickFrameRef.current = frame
      }
      previousWasWallSnapRef.current = next.snappedToWall
    }

    const onGridMove = (event: GridEvent) => {
      const ts = event.nativeEvent?.timeStamp ?? -1
      if (ts === lastWallEventTime || wallOwnsPointer()) return
      if (usePlacementTyping.getState().isActive) return
      lastPlacementEventRef.current = event
      const anchor = resolveDraftAnchor()
      if (anchor) {
        publishPlacement(resolveActiveStretchPlacement(anchor, event), ts)
        return
      }
      publishPlacement(proposeAtPointer(event), ts)
    }

    const onWallMove = (event: WallEvent) => {
      lastWallEventTime = event.nativeEvent?.timeStamp ?? -1
      if (event.node.parentId !== activeLevelId) return
      if (usePlacementTyping.getState().isActive) {
        event.stopPropagation()
        return
      }
      lastPlacementEventRef.current = event
      const anchor = resolveDraftAnchor()
      if (anchor) {
        markWallOwnedPointer()
        publishPlacement(resolveActiveStretchPlacement(anchor, event), lastWallEventTime)
        event.stopPropagation()
        return
      }
      const next = proposeAtPointer(event)
      publishPlacement(next, lastWallEventTime)
      if (!(next.snappedToWall || next.join || next.full)) return
      markWallOwnedPointer()
      event.stopPropagation()
    }

    const commitDraftSegment = (
      segment: DraftSegment,
    ): {
      endModule: ReturnType<typeof CabinetModuleNode.parse>
      run: CabinetNode
    } | null => {
      const sceneApi = createSceneApi(useScene)
      try {
        return useScene.transaction(() => {
          if (!(chainRunRef.current && chainEndModuleRef.current && chainCornerSideRef.current)) {
            const { run: cabinet, moduleAt } = cabinetRunDraft(
              itemInHand(),
              previewNodeRef.current,
              {
                levelId: activeLevelId,
                position: segment.anchor.position,
                yaw: segment.anchor.yaw,
              },
            )
            sceneApi.upsert(cabinet, activeLevelId)
            const modules = segment.stretch.modules.map((m, index) => moduleAt(m.x, m.width, index))
            for (const module of modules) sceneApi.upsert(module, cabinet.id as AnyNodeId)
            const liveRun = sceneApi.get<CabinetNode>(cabinet.id as AnyNodeId) ?? cabinet
            sceneApi.update(
              liveRun.id as AnyNodeId,
              resolveSupportSlabPatch(liveRun, sceneApi.nodes()),
            )
            bumpCabinetRunsNearNewRun(cabinet.id as AnyNodeId)
            return {
              endModule: modules[modules.length - 1]!,
              run: sceneApi.get<CabinetNode>(cabinet.id as AnyNodeId) ?? liveRun,
            }
          }

          const connectedId = addCornerRun({
            module: chainEndModuleRef.current,
            run: chainRunRef.current,
            sceneApi,
            side: chainCornerSideRef.current,
          })
          if (!connectedId) throw new Error('Unable to create cabinet corner')
          const connectedModule =
            sceneApi.get<ReturnType<typeof CabinetModuleNode.parse>>(connectedId)
          const nextRun = connectedModule?.parentId
            ? sceneApi.get<CabinetNode>(connectedModule.parentId as AnyNodeId)
            : null
          if (!(connectedModule && nextRun))
            throw new Error('Unable to resolve connected corner run')

          const plannedConnectedWidths = segment.stretch.modules
            .slice(1)
            .map((module) => module.width)
          let anchorModule = connectedModule
          for (const expectedWidth of plannedConnectedWidths.slice(1)) {
            const addedId = addCabinetModuleSide({
              anchorModule,
              run: nextRun,
              sceneApi,
              side: 'right',
            })
            if (!addedId) break
            let added = sceneApi.get<ReturnType<typeof CabinetModuleNode.parse>>(addedId)
            if (!added) break
            if (expectedWidth < added.width - 1e-4) {
              const leftEdge = added.position[0] - added.width / 2
              sceneApi.update(added.id as AnyNodeId, {
                width: expectedWidth,
                position: [leftEdge + expectedWidth / 2, added.position[1], added.position[2]],
              })
              added = sceneApi.get<ReturnType<typeof CabinetModuleNode.parse>>(addedId) ?? added
            }
            anchorModule = added
          }

          bumpCabinetRunsNearNewRun(nextRun.id as AnyNodeId)
          const liveNextRun = sceneApi.get<CabinetNode>(nextRun.id as AnyNodeId) ?? nextRun
          sceneApi.update(
            liveNextRun.id as AnyNodeId,
            resolveSupportSlabPatch(liveNextRun, sceneApi.nodes()),
          )
          const rootRun = chainRootRunRef.current
          if (rootRun) {
            const liveRoot = sceneApi.get<CabinetNode>(rootRun.id as AnyNodeId) ?? rootRun
            sceneApi.update(
              liveRoot.id as AnyNodeId,
              resolveSupportSlabPatch(liveRoot, sceneApi.nodes()),
            )
          }
          return {
            endModule: anchorModule,
            run: sceneApi.get<CabinetNode>(nextRun.id as AnyNodeId) ?? nextRun,
          }
        })
      } catch {
        return null
      }
    }

    const resolveCurrentDraftSegment = (
      anchor: DraftAnchorState,
      event: FloorPlacementClickTriggerEvent,
    ): DraftSegment | null => {
      const currentPlacement =
        placementRef.current?.stretch && placementRef.current.stretchAnchor
          ? placementRef.current
          : resolveActiveStretchPlacement(anchor, event)
      if (!(currentPlacement.valid && currentPlacement.stretch && currentPlacement.stretchAnchor)) {
        return null
      }
      return { anchor: currentPlacement.stretchAnchor, stretch: currentPlacement.stretch }
    }

    const resize = (field: 'width' | 'depth' | 'carcassHeight', value: number) => {
      const { width, depth, carcassHeight } = previewNodeRef.current
      const next = { width, depth, carcassHeight, [field]: value }
      sizeRef.current = next
      setSize(next)
      previewNodeRef.current = cabinetInHand(itemInHand())
      footprintRef.current = cabinetFootprint(previewNodeRef.current, islandModeRef.current)
      letGo()
    }

    const onDoubleClick = (event: FloorPlacementClickTriggerEvent) => {
      const anchor = resolveDraftAnchor()
      if (!anchor) return
      const segment = resolveCurrentDraftSegment(anchor, event)
      if (segment) {
        const committed = commitDraftSegment(segment)
        if (committed) {
          chainRunRef.current = committed.run
          chainEndModuleRef.current = committed.endModule
          chainCornerSideRef.current = cabinetStretchExitSide(segment.stretch)
          triggerSFX('sfx:item-place')
        }
      }
      clearDraft()
      stopPlacementCommitPropagation(event)
    }

    // Returns true when a cabinet (or insertion) was actually committed —
    // `fromTypedCommit` marks the synthetic Enter-commit call, which manages
    // the typing session itself in its caller.
    const onClickInner = (
      event: FloorPlacementClickTriggerEvent,
      fromTypedCommit = false,
      rawOverride?: [number, number, number],
    ): boolean => {
      const anchor = resolveDraftAnchor()
      if (anchor) {
        const detail =
          ((event as { nativeEvent?: { detail?: number } }).nativeEvent?.detail as
            | number
            | undefined) ?? 1
        if (isCabinetContinuousFollowUpClick(detail)) {
          clearDraft()
          stopPlacementCommitPropagation(event)
          return false
        }
        const segment = resolveCurrentDraftSegment(anchor, event)
        if (!segment) {
          stopPlacementCommitPropagation(event)
          return false
        }
        const committed = commitDraftSegment(segment)
        if (!committed) {
          stopPlacementCommitPropagation(event)
          return false
        }
        chainRootRunRef.current ??= committed.run
        chainRunRef.current = committed.run
        chainEndModuleRef.current = committed.endModule
        chainCornerSideRef.current = cabinetStretchExitSide(segment.stretch)
        draftAnchorRef.current = createCabinetContinuousContinuation({
          anchor: segment.anchor,
          previewDepth: previewNodeRef.current.depth,
          previewWidth: previewNodeRef.current.width,
          stretch: segment.stretch,
        })
        publishPlacement(resolveActiveStretchPlacement(draftAnchorRef.current, event))
        triggerSFX('sfx:item-place')
        stopPlacementCommitPropagation(event)
        return true
      }
      const next =
        isForcePlacementEvent(event) || !placementRef.current || !held?.running.active
          ? proposeAtPointer(event)
          : placementRef.current
      if (!next.valid) {
        stopPlacementCommitPropagation(event)
        return false
      }
      if (useEditor.getState().getContinuation('cabinet') === 'continuous') {
        draftSegmentsRef.current = []
        setDraftSegments([])
        chainRootRunRef.current = null
        chainRunRef.current = null
        chainEndModuleRef.current = null
        chainCornerSideRef.current = null
        draftAnchorRef.current = {
          position: next.position,
          yaw: next.yaw,
          snappedToWall: next.snappedToWall,
          wallId: next.wallId,
          wallLocalX: next.wallLocalX,
          ...(next.snappedToWall && { wallSurfaceNormal: faceNormal(next.yaw) }),
        }
        letGo()
        // Typed entry commits at the typed pose: seed the stretch preview
        // there (zero-length) instead of growing toward the stale cursor
        // position carried by the reused pointer event.
        publishPlacement(
          rawOverride
            ? resolveStretchedPlacement(draftAnchorRef.current, event, rawOverride)
            : resolveStretchedPlacement(draftAnchorRef.current, event),
        )
        triggerSFX('sfx:item-pick')
        stopPlacementCommitPropagation(event)
        return true
      }
      const placed = commitHeld()
      if (!placed) {
        // The scene moved on since it was shown: show where it stands with it now.
        if (lastInput) publishPlacement(propose(lastInput))
        stopPlacementCommitPropagation(event)
        return false
      }
      useViewer.getState().setSelection({ selectedIds: [placed] })
      useEditor.getState().setMode('select')
      triggerSFX('sfx:item-place')
      useAlignmentGuides.getState().clear()
      usePlacementPreview.getState().clear()
      usePlacementTyping.getState().clear()
      typedWallHitRef.current = null
      clearPlacementSurface()
      useFacingPose.getState().clear()
      stopPlacementCommitPropagation(event)
      return true
    }

    // Canvas clicks land here. A click during typed entry commits the typed
    // preview (what the user sees); the session is only ended when the
    // commit actually succeeds — an invalid typed pose keeps the session
    // alive so the values can still be edited.
    const onClick = (
      event: FloorPlacementClickTriggerEvent,
      fromTypedCommit = false,
      rawOverride?: [number, number, number],
    ): boolean => {
      const typingActive = !fromTypedCommit && usePlacementTyping.getState().isActive
      const committed = onClickInner(event, fromTypedCommit, rawOverride)
      if (typingActive && committed) {
        suppressTypedRestoreRef.current = true
        usePlacementTyping.getState().clear()
        typedWallHitRef.current = null
      }
      return committed
    }

    const applyTypedPlacement = () => {
      const typing = usePlacementTyping.getState()
      const current = placementRef.current
      const hit = typedWallHitRef.current
      if (!typing.isActive || !current || !hit || current.stretch) return false

      const [distance, offset] = typedPlacementValues().map((typed, field) =>
        typed === null ? typing.fieldDefaults[field] : typed,
      )
      if (distance == null || offset == null) return false

      const resolved = resolveCabinetTypedPlacementPosition({
        depth: previewNodeRef.current.depth,
        distance,
        hit,
        levelId: activeLevelId,
        nodes: useScene.getState().nodes,
        offset,
        position: current.position,
        width: previewNodeRef.current.width,
      })
      if (!resolved) return false

      // A typed place is the wall's: it joins no run it was hovering.
      const next = proposeAt({
        position: resolved.position,
        yaw: resolved.yaw,
        snappedToWall: true,
        wallId: current.wallId,
        wallLocalX: resolved.wallLocalX,
        guide: current.guide,
        snapReason: current.snapReason,
      })
      placementRef.current = next
      setPlacement(next)
      usePlacementTyping.getState().setProjectedPosition(next.position)
      publishFloorplanPreview(next)
      return true
    }

    const beginTypedPlacement = (activeField: PlacementTypingField) => {
      const current = placementRef.current
      if (!current || current.stretch || !current.snappedToWall || !current.wallId) return false
      const nodes = useScene.getState().nodes
      const excludedWallIds = Object.values(nodes as Record<AnyNodeId, AnyNode>)
        .filter((node): node is WallNode => isNativeWall(node) && node.id !== current.wallId)
        .map((node) => node.id as AnyNodeId)
      const hit = findClosestCabinetWallInPlan({
        excludeIds: excludedWallIds,
        // The placement already knows its wall; a typed perpendicular offset
        // can push the cabinet center beyond the normal snap distance, so
        // don't cap the projection — just make sure the closest wall is the
        // one we're attached to.
        maxDistance: Infinity,
        nodes,
        parentLevelId: activeLevelId,
        planPoint: [current.position[0], current.position[2]],
      })
      if (!hit || hit.wall.id !== current.wallId) return false

      const coordinates = getCabinetPlacementCoordinates({
        depth: previewNodeRef.current.depth,
        hit,
        levelId: activeLevelId,
        nodes,
        position: current.position,
        width: previewNodeRef.current.width,
      })
      typedWallHitRef.current = hit
      suppressTypedRestoreRef.current = false
      usePlacementTyping.getState().begin({
        labels: PLACEMENT_TYPING_DISTANCE_OFFSET,
        fieldDefaults: [coordinates.distance, coordinates.offset],
        activeField,
      })
      return true
    }

    let handledSubmitRevision = usePlacementTyping.getState().submitRevision
    let previousTypingFields = usePlacementTyping.getState().fields
    let previousTypingField = usePlacementTyping.getState().activeField
    let previousTypingActive = usePlacementTyping.getState().isActive
    const unsubscribePlacementTyping = usePlacementTyping.subscribe(
      (state: PlacementTypingState) => {
        const fieldsChanged =
          state.fields[0] !== previousTypingFields[0] || state.fields[1] !== previousTypingFields[1]
        const activeFieldChanged = state.activeField !== previousTypingField
        const becameActive = state.isActive && !previousTypingActive
        const becameInactive = !state.isActive && previousTypingActive
        previousTypingFields = state.fields
        previousTypingField = state.activeField
        previousTypingActive = state.isActive

        if (state.isActive && (fieldsChanged || activeFieldChanged || becameActive)) {
          applyTypedPlacement()
        }
        // Any exit path (Escape in the HUD input, tool cancel, commit) must
        // drop the frozen wall hit — otherwise pointer moves keep feeding it
        // into `publishFloorplanPreview`. An uncommitted exit re-resolves
        // placement from the last pointer event so `placementRef` does not
        // stay stuck at the cancelled typed pose.
        if (becameInactive) {
          typedWallHitRef.current = null
          if (!suppressTypedRestoreRef.current && lastPlacementEventRef.current) {
            const event = lastPlacementEventRef.current
            const anchor = resolveDraftAnchor()
            const next = anchor
              ? resolveActiveStretchPlacement(anchor, event)
              : proposeAtPointer(event)
            publishPlacement(next)
          }
          suppressTypedRestoreRef.current = false
        }
        if (state.submitRevision === handledSubmitRevision) return
        handledSubmitRevision = state.submitRevision
        if (!applyTypedPlacement()) return

        // Typed commits must honor the typed pose. Reusing the last pointer
        // event in continuous mode would replay a stale `altKey` into
        // `isForcePlacementEvent` and re-resolve placement from the old
        // cursor hit instead of the typed distance/offset. `node` is also
        // stripped: `stopPlacementCommitPropagation` installs a 300ms
        // window click swallow for real wall hits, which would eat the
        // user's next real click after this keyboard commit.
        const baseCommitEvent =
          useEditor.getState().getContinuation('cabinet') === 'continuous'
            ? (lastPlacementEventRef.current ??
              ({ nativeEvent: {} } as FloorPlacementClickTriggerEvent))
            : ({ nativeEvent: {} } as FloorPlacementClickTriggerEvent)
        const { node: _node, ...baseEventWithoutNode } = baseCommitEvent as NodeEvent<AnyNode>
        const commitEvent: FloorPlacementClickTriggerEvent = {
          ...baseEventWithoutNode,
          nativeEvent: { ...(baseCommitEvent.nativeEvent ?? {}), altKey: false },
        }
        // Seed any continuous-mode stretch at the typed position (zero-length
        // span), not the stale cursor carried by the reused pointer event.
        // Restore is suppressed: a successful commit owns the placement, and
        // `onClick`'s internal `clear()` would otherwise re-trigger the
        // restore logic below and revert the fresh stretch anchor.
        const typedPosition = placementRef.current?.position
        suppressTypedRestoreRef.current = true
        const committed = onClick(commitEvent, true, typedPosition)
        // Keep the typed values when the pose was rejected (e.g. collision)
        // so Enter does not silently wipe the session — the user can adjust
        // distance/offset and retry.
        if (!committed) {
          suppressTypedRestoreRef.current = false
          return
        }
        typedWallHitRef.current = null
        usePlacementTyping.getState().clear()
      },
    )

    const applyTypedDimension = () => {
      const editor = usePlacementPreview.getState()
      const current = placementRef.current
      if (!(editor.activeDimensionId && editor.dimensionInput && current)) {
        return false
      }
      const value = parseCabinetDimensionInput(editor.dimensionInput, {
        locale,
        metricNotation: useViewer.getState().metricNotation,
        unit: useViewer.getState().unit,
      })
      if (value === null) return false
      if (!current.stretch) {
        const sizeField =
          editor.activeDimensionId === 'cabinet-width'
            ? 'width'
            : editor.activeDimensionId === 'cabinet-depth'
              ? 'depth'
              : editor.activeDimensionId === 'cabinet-height'
                ? 'carcassHeight'
                : null
        if (sizeField) {
          const limits =
            sizeField === 'width'
              ? { max: 3, min: 0.3 }
              : sizeField === 'depth'
                ? { max: 1.2, min: 0.3 }
                : { max: 1.4, min: 0.4 }
          const nextValue = Math.min(limits.max, Math.max(limits.min, value))
          const pin = held?.placing.pinned()
          resize(sizeField, nextValue)
          // At a typed place it keeps its back to the wall; elsewhere the pointer still holds it.
          const seated =
            pin?.wallId &&
            resolveCabinetPlacementDimensionPosition({
              depth: previewNodeRef.current.depth,
              dimensionId: 'wall-clearance',
              levelId: activeLevelId,
              nodes: useScene.getState().nodes,
              position: pin.position,
              rotation: pin.yaw,
              wallId: pin.wallId,
              value: 0,
              width: previewNodeRef.current.width,
            })
          const next = pin ? proposeAt({ ...pin, ...seated }) : propose(lastInput!)
          placementRef.current = next
          setPlacement(next)
          publishFloorplanPreview(next)
          editor.clearDimensionEditor()
          return true
        }
      }
      if (current.stretch && current.stretchAnchor) {
        const spanPosition = runLocalToPlan({ position: current.position, rotation: current.yaw }, [
          current.stretch.centerLocalX,
          0,
          0,
        ])
        const resolved = resolveCabinetPlacementDimensionPosition({
          depth: previewNodeRef.current.depth,
          dimensionId: editor.activeDimensionId,
          levelId: activeLevelId,
          nodes: useScene.getState().nodes,
          position: spanPosition,
          rotation: current.yaw,
          wallId: current.wallId,
          value,
          width: current.stretch.length,
        })
        if (!resolved) return false
        const anchorPosition = runLocalToPlan(
          { position: resolved.position, rotation: current.yaw },
          [-current.stretch.centerLocalX, 0, 0],
        )
        const nextAnchor = {
          ...current.stretchAnchor,
          position: anchorPosition,
          ...(current.wallId && current.wallLocalX != null
            ? { wallLocalX: resolved.wallLocalX - current.stretch.centerLocalX }
            : {}),
        }
        const validity = resolveStretchedValidity(nextAnchor, current.stretch, false)
        const next = {
          ...current,
          position: anchorPosition,
          stretchAnchor: nextAnchor,
          valid: validity.valid,
          ...(current.wallId && current.wallLocalX != null
            ? { wallLocalX: resolved.wallLocalX - current.stretch.centerLocalX }
            : {}),
        }
        placementRef.current = next
        setPlacement(next)
        publishFloorplanPreview(next)
        editor.clearDimensionEditor()
        return true
      }
      const resolved = resolveCabinetPlacementDimensionPosition({
        depth: previewNodeRef.current.depth,
        dimensionId: editor.activeDimensionId,
        levelId: activeLevelId,
        nodes: useScene.getState().nodes,
        position: current.position,
        rotation: current.yaw,
        wallId: current.wallId,
        value,
        width: previewNodeRef.current.width,
      })
      if (!resolved) return false
      const next = proposeAt({
        position: resolved.position,
        yaw: current.yaw,
        snappedToWall: current.snappedToWall,
        wallId: current.wallId,
        wallLocalX: resolved.wallLocalX,
        guide: current.guide,
        snapReason: current.snapReason,
      })
      placementRef.current = next
      setPlacement(next)
      publishFloorplanPreview(next)
      editor.clearDimensionEditor()
      return true
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return
      const dimensionEditor = usePlacementPreview.getState()
      const typingOutcome = routePlacementTypingKey(event, {
        begin: (field) => !dimensionEditor.activeDimensionId && beginTypedPlacement(field),
      })
      if (typingOutcome === 'commit') usePlacementTyping.getState().requestCommit()
      if (typingOutcome) return
      if (event.key === 'Tab' && dimensionEditor.dimensions.length > 0) {
        const currentIndex = dimensionEditor.dimensions.findIndex(
          (dimension) => dimension.id === dimensionEditor.activeDimensionId,
        )
        const direction = event.shiftKey ? -1 : 1
        const nextIndex =
          (currentIndex + direction + dimensionEditor.dimensions.length) %
          dimensionEditor.dimensions.length
        dimensionEditor.selectDimension(dimensionEditor.dimensions[nextIndex]!.id)
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (dimensionEditor.activeDimensionId && placementRef.current) {
        if (event.key === 'Enter') {
          applyTypedDimension()
          event.preventDefault()
          event.stopPropagation()
          return
        }
        if (event.key === 'Escape') {
          dimensionEditor.clearDimensionEditor()
          event.preventDefault()
          event.stopPropagation()
          return
        }
        if (event.key === 'Backspace' || event.key === 'Delete') {
          dimensionEditor.setDimensionInput(
            event.key === 'Delete'
              ? ''
              : dimensionEditor.dimensionInput.slice(
                  0,
                  Math.max(0, dimensionEditor.dimensionInput.length - 1),
                ),
          )
          event.preventDefault()
          event.stopPropagation()
          return
        }
        if (
          event.key.length === 1 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          /^[0-9a-zA-Z.'"+\- ]$/.test(event.key)
        ) {
          dimensionEditor.setDimensionInput(dimensionEditor.dimensionInput + event.key)
          event.preventDefault()
          event.stopPropagation()
          return
        }
      }
      if (isToolKey(event.key, 'island')) {
        event.preventDefault()
        event.stopPropagation()
        useCabinetPlacementType.getState().cycleType()
        triggerSFX('sfx:item-rotate')
        return
      }
      const turned = keyTurn(event.key)
      if (!turned) return
      event.preventDefault()
      event.stopPropagation()
      turn += turned
      const current = placementRef.current
      if (current && !current.snappedToWall && !current.stretch && lastInput)
        publishPlacement(propose(lastInput))
      triggerSFX('sfx:item-rotate')
    }

    const onCancel = () => {
      if (usePlacementTyping.getState().isActive) {
        markToolCancelConsumed()
        usePlacementTyping.getState().clear()
        typedWallHitRef.current = null
        return
      }
      if (!draftAnchorRef.current) return
      markToolCancelConsumed()
      clearDraft()
    }

    // The pointer is gone: the neighbours that made room go back. A run being stretched stays put,
    // and so does what is being typed.
    const onLeave = () => {
      const { activeDimensionId } = usePlacementPreview.getState()
      if (usePlacementTyping.getState().isActive || activeDimensionId) return
      if (placementRef.current?.join) letGo()
    }

    emitter.on('grid:leave', onLeave)
    window.addEventListener('blur', onLeave)
    emitter.on('grid:move', onGridMove)
    emitter.on('wall:move', onWallMove)
    emitter.on('tool:cancel', onCancel)
    const unsubscribeCabinetPlacementType = useCabinetPlacementType.subscribe((state) => {
      applyPlacementType(state.type)
    })
    const unsubscribePlacementClicks = subscribeFloorPlacementClicks(onClick)
    const unsubscribePlacementDoubleClicks = subscribeFloorPlacementDoubleClicks(onDoubleClick)
    window.addEventListener('keydown', onKeyDown, true)
    // A size half typed would be read in the other units.
    const unsubscribeUnits = useViewer.subscribe((now, before) => {
      if (now.unit !== before.unit || now.metricNotation !== before.metricNotation)
        usePlacementPreview.getState().clearDimensionEditor()
    })
    return () => {
      unsubscribeUnits()
      letGo()
      emitter.off('grid:leave', onLeave)
      window.removeEventListener('blur', onLeave)
      emitter.off('grid:move', onGridMove)
      emitter.off('wall:move', onWallMove)
      emitter.off('tool:cancel', onCancel)
      unsubscribeCabinetPlacementType()
      unsubscribePlacementTyping()
      unsubscribePlacementClicks()
      unsubscribePlacementDoubleClicks()
      window.removeEventListener('keydown', onKeyDown, true)
      draftAnchorRef.current = null
      usePlacementPreview.getState().clear()
      usePlacementTyping.getState().clear()
      typedWallHitRef.current = null
      clearPlacementSurface()
      useFacingPose.getState().clear()
      useAlignmentGuides.getState().clear()
      useCabinetPlacementStatus.getState().setBlocked(false)
    }
  }, [activeLevelId, locale, publishFloorplanPreview, toolDefaults])

  if (!(activeLevelId && placement && ghost && insertionGhost)) return null
  const stretch = placement.stretch
  const draftModuleOffsets = draftSegments.map((segment, segmentIndex) =>
    draftSegments
      .slice(0, segmentIndex)
      .reduce((sum, previous) => sum + previous.stretch.modules.length, 0),
  )
  const activeStretchGhostOffset = draftSegments.reduce(
    (sum, segment) => sum + segment.stretch.modules.length,
    0,
  )
  const placementLabel = !placement.valid
    ? null
    : placement.join?.end
      ? joinLabel(placement)
      : stretch
        ? `${draftSegments.length + 1} leg${draftSegments.length + 1 === 1 ? '' : 's'} · ${stretch.modules.length} module${stretch.modules.length === 1 ? '' : 's'} · Click to continue · Double-click/Esc to finish`
        : placement.snappedToWall
          ? placement.snapReason === 'cabinet-edge'
            ? 'Edge snap'
            : placement.snapReason === 'corner'
              ? 'Corner snap'
              : 'Wall snap'
          : `Place ${previewNode.name ?? 'cabinet'}`
  const labelPosition = stretch
    ? runLocalToPlan({ position: placement.position, rotation: placement.yaw }, [
        stretch.centerLocalX,
        0,
        0,
      ])
    : placement.position
  const visualPosition = getFloorStackPreviewPosition({
    node: buildCabinetPlacementPreviewNode({
      island: islandMode,
      position: placement.position,
      previewModule: previewNode,
      yaw: placement.yaw,
    }),
    position: placement.position,
    rotation: placement.yaw,
    levelId: activeLevelId,
  })
  const placementBoxDimensions: [number, number, number] = [
    stretch
      ? stretch.length + (previewNode.withCountertop ? previewNode.countertopOverhang * 2 : 0)
      : footprint.dimensions[0],
    footprint.dimensions[1],
    placement.join?.end?.depth ?? footprint.dimensions[2],
  ]
  const placementBoxPlanPosition = runLocalToPlan(
    { position: placement.position, rotation: placement.yaw },
    [stretch?.centerLocalX ?? 0, 0, footprint.offset[1]],
  )
  const placementBoxPosition: [number, number, number] = [
    placementBoxPlanPosition[0],
    visualPosition[1],
    placementBoxPlanPosition[2],
  ]

  return (
    <LevelOffsetGroup>
      {placement.guide && <WallSnapGuide blocked={!placement.valid} guide={placement.guide} />}
      <PlacementBox
        activeDimensionId={stretch ? null : activeDimensionId}
        dimensionInput={dimensionInput}
        dimensions={placementBoxDimensions}
        measurements={{ unit, metricNotation }}
        measurementValues={
          stretch
            ? undefined
            : [
                previewNode.width,
                previewNode.carcassHeight,
                placement.join?.end?.depth ?? previewNode.depth,
              ]
        }
        onDimensionSelect={
          stretch ? undefined : (id) => usePlacementPreview.getState().selectDimension(id)
        }
        position={placementBoxPosition}
        rotationY={placement.yaw}
        valid={placement.valid}
      />
      <PlacementDimensionGuides />
      {draftSegments.map((segment, segmentIndex) => (
        <group
          key={`draft-${segmentIndex}`}
          position={segment.anchor.position}
          rotation={[0, segment.anchor.yaw, 0]}
        >
          {segment.stretch.modules.map((module, index) => (
            <group
              key={`${segmentIndex}-${index}`}
              position={[module.x, 0, 0]}
              scale={[module.width / previewNode.width, 1, 1]}
            >
              <primitive object={ghostForIndex(draftModuleOffsets[segmentIndex]! + index)} />
            </group>
          ))}
        </group>
      ))}
      <group position={visualPosition} ref={activeGhostRef} rotation={[0, placement.yaw, 0]}>
        {placement.join ? (
          <group
            scale={[1, 1, (placement.join?.end?.depth ?? previewNode.depth) / previewNode.depth]}
          >
            <primitive object={insertionGhost as Group} />
          </group>
        ) : stretch ? (
          stretch.modules.map((module, index) => (
            <group
              key={index}
              position={[module.x, 0, 0]}
              scale={[module.width / previewNode.width, 1, 1]}
            >
              <primitive object={ghostForIndex(activeStretchGhostOffset + index)} />
            </group>
          ))
        ) : (
          <primitive object={ghost as Group} />
        )}
      </group>
      {typingActive && !stretch && placement.snappedToWall ? (
        <PlacementTypingEntry
          position={[
            typingProjectedPosition?.[0] ?? placement.position[0],
            visualPosition[1] + previewNode.carcassHeight + 0.45,
            typingProjectedPosition?.[2] ?? placement.position[2],
          ]}
        />
      ) : null}
      {placementLabel ? (
        <Html
          center
          position={[
            labelPosition[0],
            previewNode.plinthHeight + previewNode.carcassHeight + 0.35,
            labelPosition[2],
          ]}
          style={{ pointerEvents: 'none', userSelect: 'none' }}
          zIndexRange={[100, 0]}
        >
          <div className="flex items-center gap-2 whitespace-nowrap rounded-full border border-border/60 bg-background/90 px-4 py-1.5 text-xs shadow-sm backdrop-blur">
            <span className="font-medium text-foreground">{placementLabel}</span>
          </div>
        </Html>
      ) : null}
    </LevelOffsetGroup>
  )
}

// Remount when the chosen item changes so typed dimensions and drafts cannot leak
// from a base cabinet into a fridge or an overhead cabinet.
export default function CabinetTool() {
  const preset = useEditor((state) => state.toolDefaults.cabinet?.kitchenPreset)
  return <CabinetPlacementTool key={String(preset ?? 'base-door')} />
}
