'use client'

import {
  type AlignmentAnchor,
  type AnyNode,
  cutsHost,
  editRecord,
  emitter,
  findLevelAncestorId,
  type GridEvent,
  generateId,
  holdHiddenWallPointerEvents,
  keyTurn,
  type LevelNode,
  levelBaseElevationAt,
  type NodeEvent,
  nodeAlignmentAnchors,
  nodeRegistry,
  opensHost,
  placementChoiceIndex,
  type placementEditPreview,
  relativeSurfaceFrame,
  sceneRegistry,
  standsOnGround,
  surfaceOf,
  TUNING,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { isLevelInView, isTypingTarget, useViewer, useViewerEngine } from '@pascal-app/viewer'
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
import { commitOrSay } from '../../../lib/commit-or-say'
import { outlineExtension } from '../../../lib/drawing-outline'
import {
  familyGroundPoint,
  familySurfacePoint,
  worldRayOf,
} from '../../../lib/family-surface-point'
import { changedFields } from '../../../lib/gesture-changes'
import { pressTravel, viewOf } from '../../../lib/held-press'
import { isFreeRotatable, playRotationKeySFX } from '../../../lib/node-rotation'
import { nodeWith } from '../../../lib/node-with'
import { onePress } from '../../../lib/one-press'
import { moveTo, onPlacementDragEnd } from '../../../lib/placement-drag-release'
import { createPlacementFamilyGesture, standsWhereProposed } from '../../../lib/placement-family'
import { syncPlacementGridSurface } from '../../../lib/placement-grid-surface'
import {
  type Grip,
  gripHeight,
  gripOn,
  keepsHeight,
  type Pointer,
  placeOf,
  throughNode,
} from '../../../lib/placement-grip'
import { ownerOf, type PlacementInput, type PlacementProposal } from '../../../lib/placement-land'
import { isUnplaced } from '../../../lib/placement-metadata'
import { needsOf, type Picked, pickAround, pickFace } from '../../../lib/placement-pick'
import {
  authoredPlacementPoint,
  groundRelativePlacementPosition,
  placementPresentationOffset,
} from '../../../lib/placement-presentation'
import { less, pointerIn, poseOf, toLocal, toWorld, turnedOut } from '../../../lib/placement-scene'
import { quantize } from '../../../lib/placement-snap'
import type { RunningGesture } from '../../../lib/run-gesture'
import { sayChanged } from '../../../lib/say-changed'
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
import { RefusedOverlay } from '../shared/refused-overlay'
import { DrawingFamilyMoveTool } from './drawing-family-move-tool'
import { DrawingFamilyTool } from './drawing-family-tool'
import { GeometryPreview } from './family-geometry-preview'
import {
  type FloorProjectionHandle,
  type FloorProjectionPose,
  PlacementFloorProjection,
} from './placement-floor-projection'

type Nodes = Readonly<Record<string, AnyNode>>
type Hand = Partial<PointerEvent> | undefined
/** This many turns with the key bring a node back to how it stood. */
const FULL_TURN = Math.round((2 * Math.PI) / TUNING.turn.key)

/** What is pointed at, in the scene as it is when it is asked; `free` with Alt held. */
type Pick = (free: boolean) => Picked | null
/** What was last asked, and the scene it was asked of. */
type Aimed = { pointer: Pointer; hand: Hand; pick: Pick; nodes: Nodes; beyond?: boolean }

/**
 * What one event of the pointer has said: whether a mesh took it, whose ancestors take nothing of
 * it, and what it means on the floor. Meshes and floor tell of it in any order.
 */
type Heard = {
  native?: object
  taken: boolean
  refused: Set<string>
  /** The nearest mesh that told of it. */
  over?: string
  floor?: () => void
  click?: boolean
  /** What it said is shown: what still comes of it adds to that. */
  settled?: boolean
}
const nativeOf = ({ nativeEvent }: { nativeEvent?: unknown }) =>
  ((nativeEvent as { nativeEvent?: unknown } | undefined)?.nativeEvent ?? nativeEvent) as
    | PointerEvent
    | undefined

const identity = {
  position: [0, 0, 0] as [number, number, number],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as [[number, number, number], [number, number, number], [number, number, number]],
}
/** The node inside `host`'s subtree whose own geometry `object` belongs to, if not `host`. */
function mountedOwner(host: AnyNode, object: Object3D, nodes: Nodes): AnyNode | undefined {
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

/**
 * The world normal of the face hit. An event's own is in the hit mesh's frame, which a model may
 * turn inside its node (catalog wall geometry, Z-up exports); the event already refreshed that
 * mesh's matrix. One built without a mesh (scripted input) states it in the node's frame.
 */
function normalOf(event: NodeEvent, known?: number[]): [number, number, number] | undefined {
  if (known) return known as [number, number, number]
  if (!event.normal) return
  if (event.object)
    return new Vector3(...event.normal)
      .applyMatrix3(new Matrix3().getNormalMatrix(event.object.matrixWorld))
      .normalize()
      .toArray()
  return turnedOut(event.normal, event.node.id, useScene.getState().nodes)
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
export default function PlacementFamilyTool({ headless = false }: { headless?: boolean } = {}) {
  const tool = useEditor((s) => s.tool)
  const moving = useMovingNode()
  const scene = useEditor(visibleScene)
  if (moving && headless !== (scene === '2d') && outlineExtension(moving.type)?.recipe) return null
  const family = (moving ? nodeRegistry.forNode(moving) : nodeRegistry.get(tool ?? ''))?.placement
    ?.family
  if (moving && (family === 'draw-area' || family === 'draw-along-path'))
    return <DrawingFamilyMoveTool />
  return family === 'draw-area' ||
    family === 'draw-along-path' ||
    (!moving && tool && outlineExtension(tool)?.recipe) ? (
    <DrawingFamilyTool headless={headless} />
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
  const drawn = !!moving && !!outlineExtension(moving.type)?.recipe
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
    (definition?.floorplanScope === 'site' && !definition.placement?.family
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
      (!moving && definition.toolReady?.() === false) ||
      !levelId ||
      definition.placement.family
    )
      return
    const family = definition.placement
    // A kind can go on other surfaces once it is another one (a catalog object put on a wall).
    const asks = () => needsOf(node, family, useScene.getState().nodes)
    const { floorplanScope: scope } = definition
    /** The site, for what goes on its ground. */
    const surfaceParentId =
      scope === 'site' ? ownerOf(levelId, scope, useScene.getState().nodes) : null
    const stops: (() => void)[] = []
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
    const press = onePress()
    /** It went down over the plan while this was in hand. */
    let pressedPlan = false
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
      (stored && nodeWith(stored, heldFields)) ??
      moving ??
      (definition.schema.parse({
        ...definition.defaults(),
        ...toolDefaults,
        type: kind,
        id: freshId(),
        parentId: levelId,
        ...(definition.classKinds ? { containedIn: levelId } : {}),
      }) as AnyNode)
    const opens = opensHost(asks())
    if (!moving && !opens && 'rotation' in node)
      node = nodeWith(node, {
        rotation: Array.isArray(node.rotation)
          ? [node.rotation[0], cameraFacingYaw(), node.rotation[2]]
          : cameraFacingYaw(),
      })
    if (!moving) node = nodeWith(node, family.seed?.(node))
    const gestureOf = () =>
      createPlacementFamilyGesture({
        node,
        definition: family,
        moving: !!moving,
        onPreview: preview,
      })
    let controller = gestureOf()
    let running: RunningGesture<PlacementInput> | null = null
    let chosen: Partial<AnyNode> = heldFields
    let last: PlacementInput | null = null
    const pressDrag = !!moving && useEditor.getState().placementDragMode
    // What was taken by a grip or by itself goes from where it stands as far as the pointer goes.
    const taken = useEditor.getState().placementDragPointer
    /** It stands in the scene: a draft, from a preset or as a copy, goes where a new one does. */
    const stands = !!stored && !isUnplaced(stored.id)
    // Without a ray or a plan press there is no grasp point to project. A drawing's
    // fit can still put its centre at the pointer on the very first move.
    const grabbed =
      stands &&
      (pressDrag || !!taken) &&
      (!drawn ||
        !!taken?.ray ||
        scene === '2d' ||
        (!!taken?.target && viewOf(taken.target) === VIEW_2D))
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
    let grip: Grip | null = null
    const contact = gripHeight()
    const lifts = !!moving && keepsHeight(node)
    /** Ctrl is still down from the press that took it: it lifts once it is pressed anew. */
    let commanded = !!taken?.command
    /** How far Ctrl has lifted it from where it stands. */
    let lifted = 0
    /** Where Ctrl took it to lift it: how high it was by then, and where it was carried to. */
    let lift: { clientY: number; from: number; at: Pointer } | null = null
    /** How far the pointer went over the plan to lift it, which carries it nowhere. */
    let strayed: Pointer['world'] = [0, 0, 0]
    const initialCenter = ('position' in node &&
      definition.capabilities.dragBounds?.(node, useScene.getState().nodes)?.center) || [0, 0, 0]
    const { axes } = poseOf(node.id, useScene.getState().nodes)
    /** With nothing to say where it was taken, the pointer has the middle of it. */
    const middle = [0, 1, 2].map((i) =>
      i === 1 ? 0 : axes[0][i]! * initialCenter[0] + axes[2][i]! * initialCenter[2],
    ) as [number, number, number]
    /** Where it goes: this storey, or the one someone else moves it to while it is in hand. */
    let storey: string = levelId
    const { scope: hand } = useInteractionScope.getState()
    let pickedOn = moving && 'storey' in hand ? hand.storey : undefined
    let stoodOn = stands ? findLevelAncestorId(node.id, useScene.getState().nodes) : null
    let takenBy: Pointer | null = null
    /** The node as it stood when it was taken. */
    let takenAs: AnyNode | undefined
    let takenAt = ''
    /** Where its middle stood when it was picked up: from there on it is the person who moves it. */
    const pickedUpAt = placeOf(node, useScene.getState().nodes).map(
      (value, i) => value + middle[i]!,
    ) as Pointer['world']
    const storeyThen = stoodOn
    const isMovedMeanwhile = (nodes: Nodes) =>
      stands &&
      !!nodes[node.id] &&
      (stoodOn !== storeyThen ||
        less(placeOf(nodes[node.id]!, nodes), pickedUpAt).some(
          (value, i) => Math.abs(value + middle[i]!) > 1e-6,
        ))
    /** The point of the node the pointer took, from where it was pressed. */
    const take = (first: Pointer | null, nodes: Nodes) => {
      takenBy = first
      takenAs = nodes[node.id]
      takenAt = placeOf(takenAs ?? node, nodes).join()
      const pressed = grabbed ? taken : null
      let start: Pointer | null = first
      // Picked up in the other view, it is taken by its middle.
      if (first && pressed && viewOf(pressed.target) === (first.plan ? VIEW_3D : VIEW_2D))
        start = null
      else if (first && pressed?.ray && !first.plan) start = { ...first, ray: pressed.ray }
      else if (first?.plan && pressed?.clientX !== undefined)
        start = { ...first, world: planPoint(pressed as PointerEvent) ?? first.world }
      const site = surfaceParentId ? nodes[surfaceParentId] : undefined
      grip = gripOn((stands && takenAs) || node, family, start, nodes, (world, now, how) => {
        const under = around(world, {
          ...how,
          from: grabbed ? grip?.origin : undefined,
        })
        if (!site) return how.plan ? under : onBase(under)
        const at = familyGroundPoint(site, toLocal(world, site.id, now))
        return { point: toWorld(at, site.id, now) }
      })
    }
    let flipped = false
    let turn = 0
    /** Turned about more than one axis. */
    let about: Quaternion | null = null
    let alignmentRecord: Nodes | null = null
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
            if (nodes[id]) overlay[id] = nodeWith(nodes[id], patch)
        } else overlay[next.node.id] = next.node
        const poses = worldPoses(overlay, { explicitParents: true })
        const inWorld = (at: Pointer['world']) => toWorld(at, next.node.parentId, overlay)
        let pose = poses.pose(next.node.id)
        // Cursor refusals already include the pointed surface height; do not add
        // an authored node's implicit floor support to that height a second time.
        if (!next.valid && next.placementPoint && pose && 'position' in next.node)
          pose = {
            ...pose,
            position: inWorld(next.node.position),
          }
        if (next.valid && pose && surfaceParentId && 'position' in next.node) {
          const reference =
            shown?.valid && shown.shape === previewShape(next.node) ? shown.node : next.node
          pose = {
            ...pose,
            position: inWorld(groundRelativePlacementPosition(next.node, reference, nodes)),
          }
        }
        // A refused ghost sits at the cursor; its reason is drawn beside it in plan and 3D.
        const landing = next.placementPoint && inWorld(next.placementPoint)
        if (!next.valid && pose) reasonAt = toLocal(landing ?? pose.position, levelId, nodes)
        const buildingId = useViewer.getState().selection.buildingId
        const building = poseOf(buildingId, nodes)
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
          floorY: relativeSurfaceFrame(poseOf(levelId, nodes), building).position[1] + offset[1],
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
          scope === 'building' ? levelId : next.node.parentId,
        )
        const rigid = stands && standsWhereProposed(moving, last?.view)
        // A drawn preview can use its station to bend around the parent surface.
        const shape = drawn && !rigid ? JSON.stringify(next.node) : previewShape(next.node)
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
        usePlacementPreview.getState().setValidity(next.valid, next.reason || null, reasonAt)
        usePlacementPreview.getState().set(
          next.node,
          // The plan draws what the building owns on the level in view, as its stored entries.
          scope === 'building' && levelId ? (nodes[levelId] ?? parent) : parent,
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
      const nodes = useScene.getState().nodes
      if (alignmentRecord !== nodes) {
        alignmentRecord = nodes
        alignmentCandidates = useScene.document
          .byParent(storey)
          .filter((candidate) => candidate.id !== node.id)
          .flatMap((candidate) => nodeAlignmentAnchors(candidate, nodes))
      }
      last = pending = {
        ...input,
        alignment: {
          candidates: alignmentCandidates.filter((anchor) => anchor.nodeId !== input.host?.id),
          magnetic: isMagneticSnapActive(),
        },
      }
      // Shown once, after everyone who hears of the event has proposed.
      if ((!heard || heard.settled) && !dispatching) queueMicrotask(schedule)
    }
    let pending: PlacementInput | null = null
    let heard: Heard | null = null
    let dispatching = false
    const hear = (native?: object): Heard => {
      if (heard && heard.native === native && (native || !heard.settled)) return heard
      settle()
      if (!dispatching) queueMicrotask(settle)
      heard = { native, taken: false, refused: new Set() }
      return heard
    }
    /** The event has been told to all: a mesh takes it before the floor does. */
    const settle = () => {
      const now = heard?.settled ? null : heard
      if (now) now.settled = true
      const falls = !!now?.floor && !now.taken && !disposed && !committed
      if (falls) now.floor!()
      schedule()
      if (falls && now.click) answer()
    }
    /** The release and the browser's click are of one press: whichever comes first answers it. */
    const answer = () => {
      if (heard) heard.taken = true
      press.answer()
      commit()
    }
    const pointerArrives = () => {
      dispatching = true
      // A listener can stop the event short of the window.
      setTimeout(pointerLeaves)
    }
    const pointerLeaves = () => {
      if (dispatching) settle()
      dispatching = false
    }
    let frame: number | undefined
    const schedule = () => {
      if (!drawn) return flush()
      if (!pending || disposed || committed) return
      frame ??= requestAnimationFrame(() => {
        frame = undefined
        flush()
      })
    }
    const flush = (check = false) => {
      const input = pending
      pending = null
      if (!input || disposed || committed) return
      if (!running?.active) running = controller.start()
      const source = input.host?.id ?? input.parentId
      const soundPoint = toWorld(input.point, source, useScene.getState().nodes)
      movement.schedule(
        {
          coords: [soundPoint[0], soundPoint[2]],
          gridSnapActive: !input.alt && input.gridStep > 0,
          gridStep: input.gridStep,
        },
        () => !!controller.proposal()?.valid,
      )
      const propose = check ? controller.check : running.preview
      propose({
        ...input,
        flipped,
        turn,
        rotationDelta: about ? [about.x, about.y, about.z, about.w] : undefined,
        ...(!opens && flipped && (input.feature === 'a' || input.feature === 'b')
          ? { feature: input.feature === 'a' ? 'b' : 'a' }
          : {}),
      })
    }
    const commit = () => {
      // Back where it was taken, there is nothing to write.
      if (
        grabbed &&
        !turn &&
        !about &&
        !flipped &&
        chosen === heldFields &&
        !lost &&
        (!last || last.still)
      ) {
        cancel()
        return
      }
      // What is shown must be true of the scene as it is now, before anything is written.
      if (aimed?.nodes !== useScene.getState().nodes) again()
      if (lost) return
      flush(drawn)
      if (committed || useScene.getState().readOnly) return
      if (!controller.proposal()?.valid) {
        if (drawn && last) {
          pending = last
          schedule()
        }
        return
      }
      const written = commitOrSay(() => running?.commit())
      // Someone else's edit since the last preview refuses it: still in hand, with the reason.
      if (running?.active) return
      running = null
      const selectedIds = controller.selection()
      const built = useScene.document.get(selectedIds[0] ?? '')
      if (!written || !built || isUnplaced(built.id)) {
        // Nothing was written: it is still in hand.
        again()
        return
      }
      movement.flush()
      triggerSFX('sfx:item-place')
      committed = true
      preview(null)
      if (moving || useEditor.getState().continuationByContext.point !== 'repeat') {
        finish()
        if (!drawn || pressDrag || last?.view === '2d')
          useViewer.getState().setSelection({ selectedIds })
      } else {
        committed = false
        node = definition.schema.parse({ ...node, id: freshId() }) as AnyNode
        node = nodeWith(node, family.seed?.(node))
        controller = gestureOf()
      }
    }
    const onFloor = (native: object | undefined, said: Partial<Heard>) => {
      // What the floor said first was shown: this is said anew.
      if (heard?.settled && heard.floor && !heard.taken) heard = null
      Object.assign(hear(native), said)
    }
    const grid = (event: GridEvent) => {
      onFloor(nativeOf(event), { floor: () => applyGrid(event) })
    }
    const around = (
      world: [number, number, number],
      { seen, ...how }: { plan: boolean; free: boolean; from?: Pointer['world']; seen?: AnyNode },
    ): Picked => {
      const nodes = useScene.getState().nodes
      if (surfaceParentId && !seen) return { point: world }
      return pickAround({
        node,
        definition: family,
        world,
        storey,
        pickedOn,
        nodes,
        moving: stands,
        ...how,
        seen,
      })
    }
    const onBase = ({ host, point, ...rest }: Picked): Picked => {
      const nodes = useScene.getState().nodes
      if (host) return { host, point, ...rest }
      const [x, , z] = toLocal(point, storey, nodes)
      return {
        ...rest,
        point: toWorld([x, levelBaseElevationAt(nodes, storey, x, z), z], storey, nodes),
      }
    }
    /** The last thing pointed at: asked again whenever what it means can have changed. */
    let aimed: Aimed | null = null
    /** Where the pointer was when what it was shown on went from under it: from there, nothing. */
    let lost: { clientX?: number; clientY?: number } | null = null
    let asked: Nodes | null = null
    /** Proposes what the pointer means, `pick` saying what is pointed at; false: nothing does. */
    const aim = (pointer: Pointer, hand: Hand, pick: Pick): boolean => {
      if (
        lost &&
        hand?.clientX !== undefined &&
        hand.clientX === lost.clientX &&
        hand.clientY === lost.clientY
      )
        return false
      lost = null
      const nodes = useScene.getState().nodes
      const on = stoodOn && findLevelAncestorId(node.id, nodes)
      if (on && on !== stoodOn) {
        storey = stoodOn = pickedOn = on
        // Kept in hand, for when the storey worked on changes next.
        useInteractionScope.getState().update({ storey: on })
      }
      if (
        grip &&
        nodes !== asked &&
        (nodes[node.id] !== takenAs || placeOf(nodes[node.id] ?? node, nodes).join() !== takenAt)
      )
        grip = null
      asked = nodes
      // Picked up with no press it has its middle at the pointer, until someone else moves it.
      if (!grip && (grabbed || lifts || takenBy || isMovedMeanwhile(nodes)))
        take(
          stands
            ? (takenBy ?? (grabbed ? pointer : { world: pickedUpAt, plan: pointer.plan }))
            : null,
          nodes,
        )
      const gridStep = isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
      const command = !!(hand?.ctrlKey || hand?.metaKey)
      commanded &&= command
      const lifting = lifts && command && !commanded
      const { plan } = pointer
      if (grip && lifting) {
        lift ??= { clientY: hand!.clientY!, from: lifted, at: aimed?.pointer ?? pointer }
        const up = quantize((lift.clientY - hand!.clientY!) / TUNING.run.risePxPerMetre, gridStep)
        const height = grip.height
        lifted = Math.min(10, Math.max(-3, height + lift.from + up)) - height
      } else if (lift) {
        if (lift.at.plan && aimed)
          strayed = less(strayed, less(lift.at.world, aimed.pointer.world)) as typeof strayed
        lift = null
      }
      const at = lift?.at ?? pointer
      const free = !!hand?.altKey
      const picked = grip
        ? grip.move(
            { ...at, world: less(at.world, strayed), free },
            nodes,
            nodes[storey],
            () => pick(free),
            {
              rests: grabbed && !travelled(hand),
              up: lifted,
              // Going up it goes straight up; then it stays under the pointer.
              followed: lift?.from ?? lifted,
            },
          )
        : pick(free)
      if (!picked) return false
      if (moving && !plan && picked.host?.id === node.parentId && picked.host && family.fit) {
        const face = surfaceOf(picked.host, picked.feature, (id) => nodes[id])
        if (face?.facing === 'side') picked.height = contact(picked.point[1])
      }
      aimed = { pointer, hand, pick, nodes, beyond: picked.beyond }
      const inFrameOf = ({
        refused: _,
        under: __,
        beyond: ___,
        joins: ____,
        from,
        ...place
      }: Picked) => {
        const inFrame = (point: Pointer['world']) => toLocal(point, place.host?.id ?? storey, nodes)
        return {
          ...place,
          point: place.host ? place.point : inFrame(place.point),
          from: grabbed && from ? inFrame(from) : undefined,
        }
      }
      update({
        ...inFrameOf(picked),
        under: picked.under && inFrameOf(picked.under),
        parentId: storey,
        pickedOn,
        // What is held by where it was taken is not measured from the pointer.
        pointer: grabbed
          ? undefined
          : pointerIn(
              pointer.ray && !plan
                ? {
                    origin: authoredPlacementPoint(pointer.ray.origin, storey, nodes),
                    direction: pointer.ray.direction,
                  }
                : { at: pointer.world },
              poseOf(storey, nodes),
            ),
        over: pointer.over,
        gridStep,
        alt: hand?.altKey,
        view: plan ? '2d' : '3d',
      })
      return !picked.refused
    }
    /**
     * Asks again what is pointed at, with Alt pressed or let go. Where what it was shown on is gone
     * from there meanwhile, nothing is: it stays in hand until the pointer says where to.
     */
    const again = (alt = aimed?.hand?.altKey) => {
      if (!aimed) return
      const { pointer, hand, pick, nodes } = aimed
      const { clientX, clientY, ctrlKey, metaKey } = hand ?? {}
      const on = last?.host?.id
      const held = grip
      aimed = null
      aim(pointer, { clientX, clientY, ctrlKey, metaKey, altKey: alt }, pick)
      const now = aimed as Aimed | null
      // Carried on from where someone else put it, it goes only as far as the pointer went.
      const isThere = grip === held ? last?.host?.id === on : !now?.beyond
      if (now && (nodes === useScene.getState().nodes || isThere)) return
      leave()
      last = null
      aimed = null
      lost = { clientX, clientY }
    }
    const offset = () => grip?.offset ?? middle
    const applyGrid = (event: GridEvent, fromPlan = false) => {
      const nodes = useScene.getState().nodes
      const native = nativeOf(event)
      if (navigates(native)) {
        native?.preventDefault?.()
        leave()
        return
      }
      const target = native?.target
      const plan =
        fromPlan ||
        (typeof Element !== 'undefined' && target instanceof Element && !!target.closest('svg'))
      const presented = plan ? null : worldRayOf(event, nodes)
      let host = event.surfaceHit && !plan ? nodes[event.surfaceHit.hostId] : undefined
      // A wall-mounted item hangs inside its wall's subtree, so the canvas surface query names
      // the wall for the item's own faces. The item owns them: its top takes the hit as a mesh
      // hit would, and its other faces refuse rather than reach the wall behind.
      const rawMounted =
        host && event.surfaceObject && !opens
          ? mountedOwner(host, event.surfaceObject, nodes)
          : undefined
      const mounted = rawMounted?.id === node.id ? undefined : rawMounted
      const pointer: Pointer = {
        world: familySurfacePoint(
          event,
          surfaceParentId && !event.surfaceHit ? nodes[surfaceParentId] : undefined,
          nodes,
        ),
        ray: presented ?? undefined,
        plan,
        over: heard?.over ?? event.surfaceHit?.hostId,
      }
      const world = () =>
        pointer.world.map((value, i) => value - offset()[i]!) as [number, number, number]
      // Canvas listeners can finish before mesh dispatch. Claim the semantic host through
      // the same path now, so a later grid/ancestor hit cannot replace this proposal.
      const hitHost =
        mounted ??
        (!plan && (opens || (host && (event.surfaceNormal || surfaceParentId))) ? host : undefined)
      const through = presented && throughCarried(presented)
      if (hitHost || through) {
        const normal = event.surfaceNormal
        const claimed = hit(
          {
            node: hitHost ?? through!.host,
            position: event.position,
            object: event.surfaceObject,
            nativeEvent: {
              nativeEvent: native,
              ray: presented
                ? new Ray(new Vector3(...presented.origin), new Vector3(...presented.direction))
                : undefined,
            },
            stopPropagation: () => {},
          } as unknown as NodeEvent,
          normal && turnedOut(normal, event.localFrameId, nodes),
        )
        if (claimed) return
        if (mounted) {
          aim(pointer, native, () => ({
            host: mounted,
            point: toLocal(world(), mounted.id, useScene.getState().nodes),
            unsupported: true,
          }))
          return
        }
        if (opens) return
        // A surface face refused as a mesh hit (e.g. a wall top edge or ceiling for a floor item)
        // must not fall through and bind to that same host without a normal check.
        host = undefined
      }
      aim(pointer, native, (free) => {
        const seen = host && useScene.getState().nodes[host.id]
        if (host && !seen) return null
        const picked = around(world(), { plan, free, seen })
        // Pointed at what it does not go on, a thing for the floor stands on the floor under it.
        return !surfaceParentId && !plan && event.surfaceHit && standsOnGround(asks())
          ? onBase(picked)
          : picked
      })
    }
    /** The host seen through what is carried, if anything of the scene is not nearer. */
    const throughCarried = (
      presented: NonNullable<Pointer['ray']>,
      seen?: { host: string; normal?: [number, number, number]; distance: number },
    ) => {
      const nodes = useScene.getState().nodes
      const carried = controller.proposal()?.node ?? node
      const through = throughNode(carried, family, presented, nodes)
      if (!through || (seen && seen.distance <= through.distance + 1e-3)) return null
      // The face itself is seen: nothing was cut out of it there.
      const itself =
        seen?.host === through.host.id &&
        seen.normal &&
        new Vector3(...seen.normal).dot(new Vector3(...through.normal)) > 0.9
      return itself ? null : through
    }
    const hit = (event: NodeEvent, faceNormal?: number[]): boolean => {
      const native = nativeOf(event)
      const nodes = useScene.getState().nodes
      const ray = worldRayOf(event, nodes)
      const pointerAt = (id: string): Pointer => ({
        world: authoredPlacementPoint(event.position, id, nodes),
        ray: ray || undefined,
        plan: false,
        over: id,
      })
      for (
        let target: AnyNode | undefined = event.node;
        target;
        target = target.parentId ? nodes[target.parentId] : undefined
      )
        if (target.id === node.id) {
          // The Move button centers an opening on the pointer; anything else keeps the point taken.
          if (moving && !grabbed && !grip && !last && (pressDrag || !opens))
            take(pointerAt(node.id), nodes)
          event.stopPropagation()
          return false
        }
      const now = hear(native)
      now.over ??= event.node.id
      if (now.taken) return true
      if (navigates(native)) return false
      // A face belongs to the nearest node, which sees the hit first. When it refuses, its
      // ancestors take nothing from that pointer event: not the same hit bubbling up (a refused
      // top read as the floor below) nor a farther face of theirs (the wall behind a shelf).
      // The canvas surface query decides.
      if (now.refused.has(event.node.id)) return false
      let normal = normalOf(event, faceNormal)
      // A sheet seen from its back, as a ceiling is from the room, looks at who sees it.
      if (normal && ray && new Vector3(...normal).dot(new Vector3(...ray.direction)) > 0)
        normal = less([0, 0, 0], normal)
      const through =
        ray &&
        throughCarried(ray, {
          host: event.node.id,
          normal,
          distance: Math.hypot(...less(event.position, ray.origin)),
        })
      const pointer = pointerAt(event.node.id)
      const seen = through
        ? { ...through, node: through.host }
        : { ...pointer, normal, node: event.node }
      const stood = JSON.stringify(poseOf(seen.node.id, nodes))
      const claimed = aim({ ...pointer, world: seen.world }, native, () => {
        const nodes = useScene.getState().nodes
        const at = nodes[seen.node.id]
        // Gone, or moved from under the pointer.
        if (!at || JSON.stringify(poseOf(at.id, nodes)) !== stood) return null
        if (
          !through &&
          surfaceParentId &&
          (surfaceParentId === at.id ||
            (at.parentId === surfaceParentId && placesOnSiteGround(at.type)))
        )
          return {
            point: familySurfacePoint(event, nodes[surfaceParentId], nodes).map(
              (value, i) => value - offset()[i]!,
            ) as [number, number, number],
          }
        const picked = pickFace({
          node,
          definition: family,
          hit: { ...seen, node: at, ray: pointer.ray },
          offset: offset(),
          nodes,
        })
        if (picked || through || !surfaceParentId) return picked
        return {
          host: at,
          point: toLocal(event.position, at.id, nodes),
          unsupported: true,
        }
      })
      if (claimed) {
        now.taken = true
        event.stopPropagation()
        return true
      }
      for (let at = event.node.parentId; at; at = useScene.document.get(at)?.parentId ?? null)
        now.refused.add(at)
      return false
    }
    // The pointer is gone: so is everything it was showing, on other nodes too (the outlet a
    // downspout would drill). The next move starts over; a node being moved keeps where it was last
    // held, for a release outside the canvas.
    const leave = () => {
      if (!moving) last = aimed = null
      drop()
    }
    const drop = () => {
      heard = pending = null
      movement.cancel()
      running?.cancel()
      running = null
      preview(null)
    }
    /** Let go where another hand shows it elsewhere: that is no place anyone saw it go to. */
    const isOvertaken = () => {
      if (!moving || !running?.overtaken(node.id)) return false
      press.answer()
      cancel()
      sayChanged()
      return true
    }
    const gridClick = (e: GridEvent) => {
      const native = nativeOf(e)
      if (!press.isAnswered() && (lifts || !(native?.ctrlKey || native?.metaKey)) && !isOvertaken())
        onFloor(native, { click: !navigates(native), floor: () => applyGrid(e) })
    }
    const hitClick = (e: NodeEvent) => {
      const native = nativeOf(e)
      if (press.isAnswered() || (!lifts && (native?.ctrlKey || native?.metaKey))) return
      if (isOvertaken()) return e.stopPropagation()
      if ((e.node.id === node.id && last) || hit(e)) {
        answer()
        // This click came with the release: the browser's own must not land on what is behind.
        if (committed) swallowNextClick(native ?? null)
        e.stopPropagation()
      }
    }
    /** Alt picks the axis R turns a new one about, where its kind turns about any. */
    const cyclesAxis = !moving && !!definition.keyboardActions?.axisCycling
    const key = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return
      if (event.key === 'Alt' && cyclesAxis) {
        if (event.repeat) return
        event.preventDefault()
        useEditor.getState().cycleRotationAxis()
        return
      }
      if (event.key === 'Alt') again(true)
      if (event.code === 'Space') {
        space = true
        return
      }
      const choice =
        !drawn &&
        definition.toolChoices?.find((c) => c.key.toLowerCase() === event.key.toLowerCase())
      if (
        choice &&
        Object.entries(choice.when ?? {}).every(
          ([field, value]) => (node as Record<string, unknown>)[field] === value,
        )
      ) {
        const initialIndex = placementChoiceIndex(choice, node)
        const index = (initialIndex + 1) % choice.patches.length
        chosen = { ...chosen, ...choice.patches[index] }
        node = nodeWith((moving && useScene.document.get(moving.id)) ?? node, chosen)
        running?.cancel()
        running = null
        controller = gestureOf()
        again()
      }

      const turned = keyTurn(event.key)
      if (!turned || event.metaKey || event.ctrlKey) return
      const actions = definition.keyboardActions
      const current = controller.proposal()?.node ?? node
      const flips = actions?.r?.verb === 'flip' && actions.r.appliesTo(current)
      if (opens && !cutsHost(asks())) {
        const action = moving && actions?.[turned === 1 ? 'r' : 't']
        if (!action || !action.appliesTo(node)) return
        event.preventDefault()
        action.run(node)
        playRotationKeySFX()
        return
      }
      if (opens) {
        if (turned === -1 || !flips) return
        flipped = !flipped
      } else {
        // On an upright face there is only its other side to turn to.
        const surface =
          last?.host && surfaceOf(last.host, last.feature, (id) => useScene.document.get(id))
        if (
          surface?.facing === 'side' &&
          ['a', 'b'].includes(surface.id) &&
          (flips || asks().every(({ facing }) => facing === 'side'))
        ) {
          if (turned === -1) return event.preventDefault()
          flipped = !flipped
        } else if (actions?.axisCycling) {
          const axis = useEditor.getState().rotationAxis
          const way = turned === -1 || event.shiftKey ? -1 : 1
          about = new Quaternion()
            .setFromAxisAngle(
              new Vector3(+(axis === 'x'), +(axis === 'y'), +(axis === 'z')),
              way * TUNING.turn.key,
            )
            .multiply(about ?? new Quaternion())
          if (Math.abs(about.w) > 1 - 1e-9) about = null
        } else {
          if (!isFreeRotatable(current)) return event.preventDefault()
          turn = (turn + turned) % FULL_TURN
        }
      }
      event.preventDefault()
      playRotationKeySFX()
      again()
    }
    const planScene = () => document.querySelector?.('[data-floorplan-scene]') as SVGGElement | null
    const overPlan = ({ target, clientX, clientY }: PointerEvent) => {
      if ((target as Element | null)?.closest?.('button, input, select, textarea, [role="button"]'))
        return false
      const rect = planScene()?.ownerSVGElement?.getBoundingClientRect()
      return (
        !!rect &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      )
    }
    const planPoint = ({ clientX, clientY }: { clientX: number; clientY: number }) => {
      const svg = planScene()?.ownerSVGElement
      const ctm = planScene()?.getScreenCTM?.()
      if (!svg || !ctm) return
      const point = Object.assign(svg.createSVGPoint(), { x: clientX, y: clientY })
      const at = point.matrixTransform(ctm.inverse())
      return toWorld([at.x, 0, at.y], storey, useScene.getState().nodes)
    }
    const planMove = (event: PointerEvent) => {
      const world = moving && overPlan(event) && planPoint(event)
      if (!world) return
      applyGrid({ position: world, localPosition: world, nativeEvent: event as never }, true)
    }
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') space = false
      if (event.key === 'Control' || event.key === 'Meta') commanded = false
      if (event.key === 'Alt' && !cyclesAxis && !isTypingTarget(event.target)) again(false)
    }
    const blur = () => {
      space = false
      leave()
    }
    const pressed = (event: PointerEvent) => {
      press.down(event)
      pressedPlan = overPlan(event)
      if (event.button === 2)
        rightPress = { x: event.clientX, y: event.clientY, time: performance.now() }
    }
    const cancel = () => {
      drop()
      finish()
      if (!drawn || pressDrag) selectReleasedNode(moving)
    }
    /** An edit took back what was shown: it is shown anew, or can no longer be. */
    const meanwhile = (origin: string) => {
      const { nodes } = useScene.getState()
      if (!moving || committed || !running) return
      const there = nodes[node.id]
      if (there && !running.withdrawn) return
      const on = nodes[findLevelAncestorId(node.id, nodes) ?? ''] as LevelNode | undefined
      const seen = !on || isLevelInView(on, nodes, useViewer.getState())
      if (there && seen && (!last?.host || nodes[last.host.id])) return again()
      if (!disposed) cancel()
      if (origin !== 'local') sayChanged()
    }
    const toolCancel = () => {
      markToolCancelConsumed()
      if (moving || !controller.proposal()) return cancel()
      last = null
      flipped = false
      turn = 0
      about = null
      drop()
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
      if (!(moving && (last ? last.view === '2d' : grabbed || pressedPlan) && overPlan(event)))
        return
      swallowNextClick(event)
      // A tap elsewhere comes without a move before it.
      if (!last) planMove(event)
      putDown(event)
    }
    const putDown = (event: PointerEvent) => {
      if (isOvertaken()) return
      // Dragged in one movement, it can have heard of none before this.
      if (!last && !lost && grabbed && travelled(event))
        if (overPlan(event)) planMove(event)
        else moveTo(event)
      if (!last) {
        if (!lost) cancel()
        return
      }
      again(event.altKey)
      commit()
    }
    const ofCanvas = {
      'grid:leave': leave,
      'grid:move': grid,
      'grid:click': gridClick,
      'node:move': hit,
      'node:enter': hit,
      'node:click': hitClick,
      // A controller's press is none of the page.
      'node:pointerdown': press.down,
      'tool:cancel': toolCancel,
    }
    const cleanup = (clearPreview = true) => {
      disposed = true
      if (frame !== undefined) cancelAnimationFrame(frame)
      for (const stop of stops.splice(0).reverse()) stop()
      heard = pending = null
      movement.cancel()
      try {
        running?.cancel()
      } finally {
        clearPlacementSurface()
        if (cyclesAxis) useEditor.setState({ rotationAxis: 'y' })
        if (clearPreview) preview(null)
      }
    }
    try {
      if (
        opens ||
        family.snapTo?.includes('back') ||
        asks().some((need) => need.takes === 'fixing' && (need.facing ?? 'side') === 'side')
      )
        stops.push(holdHiddenWallPointerEvents())
      if (moving) {
        // What is carried is seen through, with everything on it: its parts may be drawn apart from it.
        const seenThrough = new Map<string, (() => void)[]>()
        const suppressed = new WeakSet<Object3D>()
        const suppressTree = (object: Object3D, undo: (() => void)[]) => {
          if (object.userData.compilerStandIn || suppressed.has(object)) return
          suppressed.add(object)
          const original = object.raycast
          object.raycast = () => {}
          const onChildAdded = (event: { child: Object3D }) => suppressTree(event.child, undo)
          object.addEventListener('childadded', onChildAdded)
          undo.push(() => {
            suppressed.delete(object)
            object.raycast = original
            object.removeEventListener('childadded', onChildAdded)
          })
          for (const child of object.children) suppressTree(child, undo)
        }
        const passThrough = (id: string) => {
          const undo = seenThrough.get(id)
          const object = undo && sceneRegistry.nodes.get(id)
          if (object) suppressTree(object, undo)
        }
        // Someone else may take a part off it, or put one on it, while it is carried.
        const carry = () => {
          const carried = new Set<string>([moving.id])
          for (const id of carried) {
            const part = useScene.document.get(id as never)
            if (part && 'children' in part)
              for (const child of part.children as string[]) carried.add(child)
          }
          for (const [id, undo] of seenThrough)
            if (!carried.has(id)) {
              seenThrough.delete(id)
              for (const stop of undo) stop()
            }
          for (const id of carried)
            if (!seenThrough.has(id)) {
              seenThrough.set(id, engine ? [engine.compiler.suppressPicking(id)] : [])
              passThrough(id)
            }
        }
        carry()
        stops.push(
          () => [...seenThrough.values()].flat().forEach((stop) => void stop()),
          useScene.document.subscribe(carry),
          sceneRegistry.onMountChange(passThrough),
        )
      }
      preview(null)
      if (moving) syncPlacementGridSurface(node, useScene.getState().nodes)
      stops.push(
        useScene.document.subscribe(({ origin }) => queueMicrotask(() => meanwhile(origin))),
        onPlacementDragEnd(putDown, cancel),
        useEditor.subscribe((state, previous) => {
          if (
            state.snappingModeByContext !== previous.snappingModeByContext ||
            state.gridSnapStep !== previous.gridSnapStep
          )
            again()
        }),
      )
      const heardUntil = new AbortController()
      const { signal } = heardUntil
      stops.push(() => heardUntil.abort())
      window.addEventListener('keydown', key, { signal })
      window.addEventListener('keyup', keyUp, { signal })
      window.addEventListener('blur', blur, { signal })
      window.addEventListener('pointerdown', pressed, { capture: true, signal })
      window.addEventListener('pointermove', pointerArrives, { capture: true, signal })
      window.addEventListener('pointermove', planMove, { signal })
      window.addEventListener('pointermove', pointerLeaves, { signal })
      window.addEventListener('pointerup', release, { signal })
      for (const [type, hears] of Object.entries(ofCanvas)) {
        emitter.on(type as never, hears as never)
        stops.push(() => emitter.off(type as never, hears as never))
      }
    } catch (error) {
      cleanup(false)
      globalThis.reportError(error)
      return
    }
    return cleanup
  }, [definition, kind, levelId, moving, selectedItem, toolDefaults, scene, heldFields, drawn])
  if (!ghost || !Preview || (drawn && scene === '2d')) return null
  return (
    <>
      {!drawn && <PlacementFloorProjection ref={ghostProjection} />}
      {ghost.rigid ? (
        !ghost.valid && <RefusedOverlay id={ghost.node.id} />
      ) : (
        <group name="placement-preview" ref={ghostGroup}>
          <Suspense fallback={null}>
            <Preview node={ghost.node} invalid={!ghost.valid} />
          </Suspense>
        </group>
      )}
    </>
  )
}
