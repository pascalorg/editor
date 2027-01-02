'use client'

import {
  type ActionHandle,
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  type Cursor,
  createSceneApi,
  type ExtentHandle,
  formatAngleRadians,
  type CanonicalHandleDescriptor as HandleDescriptor,
  type HandlePortal,
  nodeRegistry,
  type PointHandle,
  portDistributionRole,
  sceneRegistry,
  type TopBindingSnapResult,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { STATIC_RENDER_LIVE_USER_DATA, useViewer } from '@pascal-app/viewer'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { createPortal, type ThreeEvent, useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  BufferGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  Euler,
  Float32BufferAttribute,
  type Group,
  Matrix4,
  type Object3D,
  OrthographicCamera,
  Plane,
  Quaternion,
  Ray,
  RingGeometry,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../lib/constants'
import {
  GROUP_MOVE_DRAG_LABEL,
  RESIZE_HANDLE_DRAG_LABEL,
  ROTATE_HANDLE_DRAG_LABEL,
} from '../../lib/contextual-help'
import { createEditorApi } from '../../lib/editor-api'
import { isMoveHandle, isWholeMove, withGizmoHandles } from '../../lib/gizmo-handles'
import { gripPart, heldGrip, isPoint } from '../../lib/grip-spacing'
import { doubleClickHandle } from '../../lib/handle-double-click'
import { documentFrameMatrix, handleFrameNodes } from '../../lib/handle-frame'
import {
  buildIntentTopHandleDescriptor,
  commitIntentTopDrag,
  intentTopDragFields,
  resolveIntentTopDragStep,
  topChangedSince,
  withIntentTopPreviewPatch,
} from '../../lib/intent-top-handle'
import { nodeWith } from '../../lib/node-with'

import { outlineOfHandles } from '../../lib/outline-refusal'
import { sfxEmitter } from '../../lib/sfx-bus'
import useDirectManipulationFeedback from '../../store/use-direct-manipulation-feedback'
import useEditor, { isGridSnapActive, isMagneticSnapActive } from '../../store/use-editor'
import useElevationGuides from '../../store/use-elevation-guides'
import { useHandleGroup } from '../../store/use-handle-group'
import { useHandleReadout, useRefusedOutline } from '../../store/use-handle-readout'
import useInteractionScope, {
  useActiveHandleDrag,
  useDrawnHole,
  useEndpointReshape,
  useIsCurveReshape,
  useMovingNode,
} from '../../store/use-interaction-scope'
import useOpeningGuides from '../../store/use-opening-guides'
import usePlacementPreview from '../../store/use-placement-preview'
import { ToolPreviewLine } from '../tools/shared/tool-preview-line'
import { PortEndChip, usePortChips } from '../ui/panels/port-link-controls'
import {
  createAngleDrag,
  createExtentDrag,
  createPointDrag,
  resolveHandleBound,
  wallSizePlan,
} from './handles/descriptor-drag'
import {
  ARROW_COLOR,
  ARROW_HOVER_COLOR,
  ARROW_SCALE,
  HandleArrow,
  NO_RAYCAST,
} from './handles/handle-arrow'
import {
  computeFreezeOffset,
  resolveLinearHandlePosition,
  resolveLinearHandleRotation,
} from './handles/handle-placement'
import { HandleReadout3D } from './handles/handle-readout'
import { PointControl } from './handles/point-control'
import {
  createAngleRayInput,
  createExtentRayInput,
  createPointRayInput,
  pointDragStart,
} from './handles/ray-input'
import { hoverPoint, revealRigGrips, spaceRigGrips } from './handles/rig-grips'
import { type HandleDragControls, useHandleDrag } from './handles/use-handle-drag'

// Pooled scratch for the handle rig's world-relative pose mapping.
const _rigRelative = new Matrix4()
const _rigScratchScale = new Vector3()
const _resizeRay = new Ray()
const MEASUREMENT_SURFACE_EXCLUDE_USER_DATA = {
  measurementSurface: false,
  ...STATIC_RENDER_LIVE_USER_DATA,
}

// Tilt that stands a flat XZ-plane move cross up into a node's facing plane
// (its local XY = a wall face) for `plane: 'node-normal'` handles.
const NODE_NORMAL_TILT: [number, number, number] = [Math.PI / 2, 0, 0]

const _frameQuaternion = new Quaternion()
const _axisQuaternion = new Quaternion()
const _frameEuler = new Euler()
const _yAxis = new Vector3(0, 1, 0)

function composeFrameRotation(
  frame: readonly [number, number, number],
  axisRotationY: number,
): [number, number, number] {
  _frameQuaternion.setFromEuler(_frameEuler.set(frame[0], frame[1], frame[2]))
  _axisQuaternion.setFromAxisAngle(_yAxis, axisRotationY)
  _frameEuler.setFromQuaternion(_frameQuaternion.multiply(_axisQuaternion))
  return [_frameEuler.x, _frameEuler.y, _frameEuler.z]
}

export { swallowNextClick } from '../../lib/swallow-click'
export {
  ARROW_COLOR,
  ARROW_HOVER_COLOR,
  ARROW_SCALE,
  createArrowHandleGeometry,
  createArrowHitAreaGeometry,
  createEndpointHitAreaGeometry,
  createMoveCrossHandleGeometry,
  createRotateArrowHandleGeometry,
  createRotateArrowHitAreaGeometry,
  HandleArrow,
  type HandleArrowInputShape,
  type HandleArrowPlacement,
  type HandleArrowProps,
  HIT_AREA_MARGIN,
  InvisibleHandleHitArea,
  NO_RAYCAST,
  useArrowMaterial,
  useInvisibleHitAreaMaterial,
} from './handles/handle-arrow'
export { spaceRigGrips } from './handles/rig-grips'

// How far a DOWNWARD tracker's dashed leader pokes past its cube so the
// dashes visibly thread through it (the cube sits ON the line, not at
// its end). Upward trackers — wall / chimney height — stop at the cube.
const TRACKER_THROUGH = 0.12

type SceneApiForHandles = ReturnType<typeof createSceneApi>
type CenteredGuideDecoration = {
  center?: (node: AnyNode, sceneApi: SceneApiForHandles) => readonly [number, number, number]
  radius: (node: AnyNode, sceneApi: SceneApiForHandles) => number
}

function guideDecorationCenter(decoration: unknown, node: AnyNode, sceneApi: SceneApiForHandles) {
  return (decoration as CenteredGuideDecoration | undefined)?.center?.(node, sceneApi)
}

function guideDecorationRadius(decoration: unknown, node: AnyNode, sceneApi: SceneApiForHandles) {
  return (decoration as CenteredGuideDecoration).radius(node, sceneApi)
}

// Mirrors the formatter used by wall / fence measurement labels so all
// in-world dimension chips read consistently.
function formatDimension(value: number, unit: 'metric' | 'imperial'): string {
  if (unit === 'imperial') {
    const feet = value * 3.280_84
    const wholeFeet = Math.floor(feet)
    const inches = Math.round((feet - wholeFeet) * 12)
    if (inches === 12) return `${wholeFeet + 1}'0"`
    return `${wholeFeet}'${inches}"`
  }
  return `${Number.parseFloat(value.toFixed(2))}m`
}

// In-world dimension chip rendered next to a resize arrow during hover
// or drag. Uses the same screen-space `<Html>` recipe + text-shadow
// halo as the wall measurement label so it reads at every camera angle.
function DimensionLabel({
  position,
  text,
}: {
  position: readonly [number, number, number]
  text: string
}) {
  return (
    <Html
      center
      position={position as unknown as [number, number, number]}
      style={{ pointerEvents: 'none', userSelect: 'none' }}
      zIndexRange={[25, 0]}
    >
      <div
        className="whitespace-nowrap font-bold font-mono text-[13px]"
        style={{
          color: '#fafafa',
          textShadow:
            '-1.5px -1.5px 0 #0b0b0b, 1.5px -1.5px 0 #0b0b0b, -1.5px 1.5px 0 #0b0b0b, 1.5px 1.5px 0 #0b0b0b, 0 0 4px #0b0b0b',
        }}
      >
        {text}
      </div>
    </Html>
  )
}

export function NodeArrowHandles() {
  const selectedIds = useViewer((state) => state.selection.selectedIds)
  const activeRotateNodeId = useDirectManipulationFeedback((state) => state.activeRotateNodeId)
  const mode = useEditor((state) => state.mode)
  const isFloorplanHovered = useEditor((state) => state.isFloorplanHovered)
  const movingNode = useMovingNode()
  const activeHandleDrag = useActiveHandleDrag()
  // Endpoint / curve drags reshape the selected wall or fence; hide its
  // resize arrows for the duration so they don't clutter (or get blocked
  // by) the drag's own cursor + dimension overlays. Mirrors the same guard
  // on the legacy wall handles (`WallMoveSideHandles`).
  const endpointReshape = useEndpointReshape()
  const isCurveReshape = useIsCurveReshape()
  const drawingHole = useDrawnHole()

  // A zone picked in the Scene list is the selection's own `zoneId`.
  const zoneId = useViewer((state) => state.selection.zoneId)
  const roomId = useEditor((state) => state.room?.zoneId)
  const roomSelection = !selectedIds.length && !activeRotateNodeId && mode === 'select' && roomId
  const selectedId =
    selectedIds.length === 1
      ? selectedIds[0]
      : (activeRotateNodeId ??
        (selectedIds.length === 0 && mode === 'select' ? (roomId ?? zoneId) : null))
  // Handles follow the selected placement row or part when the kind has sub-targets.
  const selectedSubId = useViewer((state) =>
    selectedIds.length === 1 ? state.selectedSubId : null,
  )
  const rawNode = useScene((state) => {
    if (!selectedId) return null
    return state.nodes[selectedId as AnyNodeId] ?? null
  })

  // Merge any live drag override so the arrows themselves (positions,
  // ring decorations) track the in-flight drag instead of freezing at
  // pre-drag values. Subscribe to just this node's entry so unrelated
  // override writes don't re-render the handle stack.
  const liveOverride = useLiveNodeOverrides((s) =>
    rawNode ? s.overrides.get(rawNode.id) : undefined,
  )
  const refused = useRefusedOutline(rawNode?.id)
  const node = useMemo<AnyNode | null>(
    () =>
      rawNode && (liveOverride || refused)
        ? nodeWith(rawNode, liveOverride, refused?.patch)
        : rawNode,
    [rawNode, liveOverride, refused],
  )
  const activeGroup = useHandleGroup((s) =>
    s.active && s.active.nodeId === node?.id ? s.active.group : null,
  )
  const def = node ? nodeRegistry.forNode(node) : null
  const curving = isCurveReshape && !!node
  const descriptorSceneApi = useMemo(() => createSceneApi(useScene), [])
  // Every handle of the open group (or, with none open, of the node), and which of them show. The
  // list keeps its order while a drag changes what applies, so a handle stays the same handle.
  const listed = useMemo(() => {
    if (!(node && def)) return null
    const declared = def.handles
      ? typeof def.handles === 'function'
        ? def.handles(node as never, descriptorSceneApi, { subId: selectedSubId })
        : (def.handles as HandleDescriptor[])
      : []
    const hasTopHandle = declared.some(
      (descriptor) =>
        descriptor.kind === 'extent' && descriptor.axis === 'y' && descriptor.direction !== -1,
    )
    const synthesizedTop =
      !hasTopHandle && def.intent?.top && selectedSubId === null
        ? buildIntentTopHandleDescriptor(node, descriptorSceneApi)
        : null
    const all = roomSelection
      ? synthesizedTop
        ? [synthesizedTop]
        : []
      : withGizmoHandles(node, synthesizedTop ? [...declared, synthesizedTop] : declared)
    const descriptors = all.filter(
      (descriptor) =>
        !activeGroup ||
        ((descriptor.kind === 'extent' || descriptor.kind === 'angle') &&
          descriptor.latchGroup === activeGroup),
    )
    const shown = new Set<number>()
    for (const [index, descriptor] of descriptors.entries())
      if (
        // Asked to curve it, only the bend is in hand.
        (!curving || (descriptor.kind === 'point' && descriptor.field === 'curveOffset')) &&
        (!('visible' in descriptor) ||
          descriptor.visible?.(node as never, descriptorSceneApi) !== false)
      )
        shown.add(index)
    return shown.size ? { descriptors, shown } : null
  }, [node, def, descriptorSceneApi, activeGroup, selectedSubId, curving, roomSelection])

  const shouldRender =
    Boolean(
      node &&
        (listed ||
          (portDistributionRole(node) ?? nodeRegistry.forNode(node)?.distributionRole) === 'run'),
    ) &&
    !isFloorplanHovered &&
    mode !== 'delete' &&
    // Any whole-node move (placement or press-drag) hides the rig: the item is
    // following the cursor, so its rotate/resize handles would only clutter and
    // draw stray selection rays. The active handle-drag scope (resize/rotate)
    // sets `activeHandleDrag`, not `movingNode`, so those are unaffected.
    !movingNode &&
    // One pasted object is carried as a selection, under the group's label.
    activeHandleDrag?.label !== GROUP_MOVE_DRAG_LABEL &&
    !endpointReshape &&
    (!isCurveReshape || curving) &&
    !drawingHole

  const chips = usePortChips(node)
  if (!shouldRender || !node) return null
  // Key by the selected node id so switching selection REMOUNTS the rig.
  // The portal target + ride-mesh refs are seeded from the scene registry
  // in `useState` initializers; without a remount they'd persist from the
  // previous selection and the arrows would ride the old node's world pose
  // (right local placements, wrong frame) until the resolve effect happened
  // to catch up. Remounting re-resolves both refs synchronously for the new
  // node, so the arrows land in the right place the instant it's selected.
  return (
    <>
      <HandleReadout3D />
      {listed && (
        <NodeArrowHandlesForNode
          descriptors={listed.descriptors}
          shown={listed.shown}
          intentTopEnabled={Boolean(def?.intent?.top && selectedSubId === null)}
          key={`${node.id}${selectedSubId ?? ''}`}
          node={node}
        />
      )}
      {chips.map((port) => {
        const position = new Vector3(...port.position).applyMatrix4(
          documentFrameMatrix(node.parentId),
        )
        return (
          // Under the end: its handles stand on it and above. `center` is a transform: one here would replace it.
          <Html center key={port.id} position={position} style={{ pointerEvents: 'none' }}>
            <div style={{ pointerEvents: 'auto', transform: 'translateY(26px)' }}>
              <PortEndChip node={node} port={port.id} />
            </div>
          </Html>
        )
      })}
    </>
  )
}

/**
 * `id`, or the nearest thing it stands in that is on the canvas: a compiled node only has a stand-in,
 * which is drawn nowhere, and handles mounted in one would not be either.
 */
function mountedFrame(id: string | null): { id: string; object: Object3D } | null {
  const { nodes } = useScene.getState()
  for (let at = id; at; at = nodes[at as AnyNodeId]?.parentId ?? null) {
    const object = sceneRegistry.mounted.get(at)
    if (object) return { id: at, object }
  }
  return null
}

// Resolves the portal target + ride mesh chain. Descriptor-level `portal`
// toggles between two layout patterns; descriptor placement is *always* in
// the selected node's local frame regardless of mode.
//
//  - 'parent' (default): mount inside the selected node's parent mesh.
//    The wrapper mirrors the node's own local pose, so handles live in
//    node-local coords directly. No inner group. Used by columns / walls
//    / anything where the node IS the thing the user selected and whose
//    rotation should drive the handle frame.
//  - 'grandparent': mount inside the grandparent mesh (to escape the
//    parent's selection-outline traversal). The wrapper mirrors the
//    parent mesh's local pose; a nested inner group mirrors the node's
//    own local pose. Handles end up in node-local coords. Used by doors /
//    windows — handles need to ride the wall's rotation but not be
//    children of the wall mesh.
function NodeArrowHandlesForNode({
  node,
  descriptors,
  shown,
  intentTopEnabled,
}: {
  node: AnyNode
  descriptors: HandleDescriptor[]
  /** Which of `descriptors` apply now; the one being dragged stays until it is let go. */
  shown: ReadonlySet<number>
  intentTopEnabled: boolean
}) {
  const misplaced = usePlacementPreview((s) => !s.valid && s.node?.id === node.id)
  const refusedOutline = useRefusedOutline(node.id)
  const refusedEdit = useHandleReadout((s) => s.nodeId === node.id && !!s.edit?.refused)
  const invalid = refusedEdit || !!refusedOutline || misplaced
  const controlledGroup = useHandleGroup((s) =>
    s.active?.nodeId === node.id ? s.active.group : null,
  )
  const parentId = node.parentId ?? null

  const applicable = descriptors.filter((_, index) => shown.has(index))
  const portalMode: HandlePortal =
    (['host', 'grandparent'] as const).find((mode) => applicable.some((d) => d.portal === mode)) ??
    'parent'

  const portalTargetResolver = applicable.find(
    (descriptor) => descriptor.portalTarget !== undefined,
  )?.portalTarget
  const descriptorSceneApi = useMemo(() => createSceneApi(useScene), [])

  // Portal target: the mesh we createPortal into.
  const portalTargetId = useScene((state) => {
    if (portalTargetResolver) {
      return portalTargetResolver(node as never, descriptorSceneApi) ?? null
    }
    const parentId = node.parentId ?? null
    if (!parentId || portalMode !== 'grandparent') return parentId
    return state.nodes[parentId as AnyNodeId]?.parentId ?? null
  })
  // Outer wrapper mirrors this mesh's local pose. For 'parent' mode the
  // outer IS the node (so handles + drag math both live in node-local).
  // For 'grandparent' the outer rides the parent and an inner group adds
  // the node's own pose. For 'host' there is no mesh: the outer rides the parent alone.
  const outerRideId = portalMode === 'parent' ? (node.id as AnyNodeId) : parentId
  const innerRideId = portalMode === 'grandparent' ? (node.id as AnyNodeId) : null

  const [portal, setPortal] = useState(() => mountedFrame(portalTargetId))
  const [outerRide, setOuterRide] = useState<Object3D | null>(() =>
    outerRideId ? (sceneRegistry.nodes.get(outerRideId as AnyNodeId) ?? null) : null,
  )
  const [innerRide, setInnerRide] = useState<Object3D | null>(() =>
    innerRideId ? (sceneRegistry.nodes.get(innerRideId as AnyNodeId) ?? null) : null,
  )

  useEffect(() => {
    let frameId = 0
    const resolve = () => {
      const nextPortal = mountedFrame(portalTargetId)
      const nextOuter = outerRideId
        ? (sceneRegistry.nodes.get(outerRideId as AnyNodeId) ?? null)
        : null
      const nextInner = innerRideId
        ? (sceneRegistry.nodes.get(innerRideId as AnyNodeId) ?? null)
        : null
      setPortal((cur) => (cur?.object === nextPortal?.object ? cur : nextPortal))
      setOuterRide((cur) => (cur === nextOuter ? cur : nextOuter))
      setInnerRide((cur) => (cur === nextInner ? cur : nextInner))
      // Inner ride is optional ('parent' mode skips it).
      const needInner = innerRideId !== null
      if (!nextPortal || !nextOuter || (needInner && !nextInner)) {
        frameId = window.requestAnimationFrame(resolve)
      }
    }
    resolve()
    return () => {
      if (frameId) window.cancelAnimationFrame(frameId)
    }
  }, [portalTargetId, outerRideId, innerRideId])

  const outerRef = useRef<Group>(null)
  const innerRef = useRef<Group>(null)

  // Keep arrow objects on SCENE_LAYER so the post-processing scenePass
  // captures them in the depth/normal MRT — that's what feeds the ink-edge
  // shader, and it's the reason the wall height arrow (which also stays on
  // SCENE_LAYER) reads as a proper 3D plate with outlined edges. Putting
  // them on EDITOR_LAYER hides them from scenePass and the chevron renders
  // flat. Arrows are only mounted while a node is selected, so thumbnail
  // captures (which never have selection) don't need the layer-based
  // exclusion the wall arrow also goes without.

  // Grips that lie on one another give way; not while one is dragged.
  const gripHeld = useRef(false)
  useFrame(({ camera, size, pointer }) => {
    const rig = innerRef.current ?? outerRef.current
    if (!rig) return
    const nodes = handleFrameNodes()
    _rigRelative
      .copy(documentFrameMatrix(portal?.id, nodes))
      .invert()
      .multiply(documentFrameMatrix(node.id, nodes))
    if (innerRef.current && outerRef.current) {
      outerRef.current.position.set(0, 0, 0)
      outerRef.current.quaternion.identity()
    }
    _rigRelative.decompose(rig.position, rig.quaternion, _rigScratchScale)
    if (!gripHeld.current) spaceRigGrips(rig, camera, size)
    revealRigGrips(rig, camera, size, hoverPoint(pointer, size), gripHeld.current)
  })

  // Active-drag tracking. When a handle starts dragging, it claims its
  // descriptor index here and snapshots the store node at drag-start.
  // Non-active arrows re-render against the snapshot + a freeze offset
  // that undoes the mesh's `position` drift in node-local frame — so
  // asymmetric resize (width L/R, length L/R) doesn't visually slide the
  // depth / height / rotate chevrons. They stay anchored at their
  // pre-drag world positions for the duration of the drag.
  //
  // Hooks must sit ABOVE the early-return guard below — the registry-
  // resolve `useEffect` flips `portal` from null → object after
  // the first frame, so a guard between two hooks would change the
  // hook count between renders and trip React's rules-of-hooks check.
  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  const [preDragNode, setPreDragNode] = useState<AnyNode | null>(null)
  // Latch groups currently toggled open. A `latch` cube descriptor flips its
  // group here on click; arrows tagged with a `latchGroup` only render while
  // their group is in this set. Local to this mount, so it resets on deselect
  // (the rig remounts per selection — see the `key` on NodeArrowHandlesForNode).
  const [openLatchGroups, setOpenLatchGroups] = useState<ReadonlySet<string>>(() => new Set())
  const toggleLatchGroup = useMemo(
    () => (group: string) =>
      setOpenLatchGroups((prev) => {
        const next = new Set(prev)
        if (next.has(group)) next.delete(group)
        else next.add(group)
        return next
      }),
    [],
  )
  const dragControls = useMemo<HandleDragControls>(
    () => ({
      onStart: (index: number, snapshot: AnyNode) => {
        gripHeld.current = true
        setActiveIndex(index)
        setPreDragNode(snapshot)
      },
      onEnd: () => {
        gripHeld.current = false
        setActiveIndex(null)
        setPreDragNode(null)
      },
    }),
    [],
  )

  if (!portal || !outerRide || (innerRideId !== null && !innerRide)) return null

  // `arrowFrame` is the Object3D used as the spatial reference for the
  // per-arrow drag math — its world matrix maps node-local coords to
  // world. In 'parent' mode that's the outer ride (= the node mesh
  // itself). In 'grandparent' mode it's the inner ride (= the node mesh)
  // because the inner group mirrors the node's local pose under the
  // wall-riding outer wrapper.
  const arrowFrame = innerRide ?? outerRide

  // A translate drag moves `position`, so the whole handle rig should travel
  // with the mesh — the freeze-at-pre-drag mechanism (built for asymmetric
  // resize that re-centres the mesh) must NOT fire for the non-active arrows
  // here, or they'd lag behind the moving item.
  const activeIsTranslate = activeIndex !== null && descriptors[activeIndex]?.kind === 'point'
  // While a rotate gizmo is mid-drag, drop the opposite-side move cross: you
  // can't move and rotate at once, so it only clutters the rotation.
  const activeDescriptor = activeIndex !== null ? descriptors[activeIndex] : undefined
  const activeIsRotate =
    !!activeDescriptor && 'shape' in activeDescriptor && activeDescriptor.shape === 'rotate'

  const heldIndex = heldGrip(descriptors, activeIndex)
  const arrows = descriptors.map((descriptor, index) => {
    if (!shown.has(index) && index !== activeIndex) return null
    if (activeIsRotate && isMoveHandle(descriptor)) return null
    // A `latch` cube toggles its group's visibility; render it always.
    if (descriptor.kind === 'action' && descriptor.group) {
      return (
        <LatchCube
          descriptor={descriptor}
          key={index}
          node={node}
          onToggle={toggleLatchGroup}
          open={openLatchGroups.has(descriptor.group!)}
        />
      )
    }
    // Arrows/arcs tagged with a latch group stay hidden until that group is open.
    const latchGroup =
      descriptor.kind === 'extent' || descriptor.kind === 'angle'
        ? descriptor.latchGroup
        : undefined
    if (latchGroup && latchGroup !== controlledGroup && !openLatchGroups.has(latchGroup))
      return null
    return (
      // The place in the node's whole list, whatever is hidden: stable through a drag.
      <group key={index} userData={{ grip: gripPart(descriptor), gripHeld: index === heldIndex }}>
        <ArrowHandle
          activeIndex={activeIndex}
          descriptor={descriptor}
          held={index === heldIndex}
          dragControls={dragControls}
          handleIndex={index}
          intentTopEnabled={intentTopEnabled}
          liveNode={node}
          preDragNode={preDragNode}
          rideObject={arrowFrame}
          suppressFreeze={activeIsTranslate}
        />
      </group>
    )
  })

  const outline = invalid
    ? outlineOfHandles(node, applicable, descriptorSceneApi, refusedOutline?.field)
    : []
  const invalidOutline =
    outline.length >= 3 ? (
      <ToolPreviewLine points={[...outline, outline[0]!]} color="#ef4444" lineWidth={3} />
    ) : null

  return createPortal(
    <group ref={outerRef} userData={MEASUREMENT_SURFACE_EXCLUDE_USER_DATA}>
      {innerRideId !== null ? (
        <group ref={innerRef}>
          {arrows}
          {invalidOutline}
        </group>
      ) : (
        <>
          {arrows}
          {invalidOutline}
        </>
      )}
    </group>,
    portal.object,
  )
}

function ArrowHandle({
  descriptor,
  liveNode,
  preDragNode,
  activeIndex,
  handleIndex,
  held,
  dragControls,
  rideObject,
  suppressFreeze,
  intentTopEnabled,
}: {
  descriptor: HandleDescriptor
  liveNode: AnyNode
  preDragNode: AnyNode | null
  activeIndex: number | null
  handleIndex: number
  /** It is in hand, or it is the corner that the grip in hand has added. */
  held: boolean
  dragControls: HandleDragControls
  rideObject: Object3D
  /** When the active drag is a translate, non-active arrows ride the moving
   *  mesh instead of freezing at their pre-drag world position. */
  suppressFreeze?: boolean
  intentTopEnabled: boolean
}) {
  // During a drag, non-active arrows render against the pre-drag store
  // snapshot. The active arrow always uses the live (override-merged)
  // node so it tracks the cursor, and so do all when a point is dragged:
  // what stands on the point goes with it.
  const isOtherActive = activeIndex !== null && activeIndex !== handleIndex && preDragNode !== null
  const placementNode = isOtherActive && !suppressFreeze ? (preDragNode as AnyNode) : liveNode
  const freezeOffset =
    isOtherActive && preDragNode && !suppressFreeze
      ? computeFreezeOffset(liveNode, preDragNode)
      : null

  if (descriptor.kind === 'extent' && descriptor.shape !== 'radius') {
    return (
      <LinearArrow
        descriptor={descriptor}
        dragControls={dragControls}
        freezeOffset={freezeOffset}
        handleIndex={handleIndex}
        intentTopEnabled={
          intentTopEnabled &&
          descriptor.kind === 'extent' &&
          descriptor.axis === 'y' &&
          descriptor.direction !== -1
        }
        liveNode={liveNode}
        node={placementNode}
        rideObject={rideObject}
      />
    )
  }
  if (descriptor.kind === 'angle') {
    return (
      <ArcArrow
        descriptor={descriptor}
        dragControls={dragControls}
        freezeOffset={freezeOffset}
        handleIndex={handleIndex}
        liveNode={liveNode}
        node={placementNode}
        rideObject={rideObject}
      />
    )
  }
  if (descriptor.kind === 'extent') {
    return (
      <CornerRadiusKnob
        descriptor={descriptor}
        dragControls={dragControls}
        handleIndex={handleIndex}
        node={placementNode}
        rideObject={rideObject}
      />
    )
  }
  if (descriptor.kind === 'point') {
    return (
      <PointGrip
        descriptor={descriptor}
        dragControls={dragControls}
        handleIndex={handleIndex}
        held={held}
        node={liveNode}
        rideObject={rideObject}
      />
    )
  }
  if (descriptor.kind === 'action') {
    // Tap-action handles (fence side-move arrows, corner pickers) aren't
    // resize handles, so the freeze-at-pre-drag mechanism — which only
    // exists to stop arrows sliding when an asymmetric width/length resize
    // re-centers the mesh — doesn't apply to them. Track the live node so
    // their height-dependent placement (side arrows ride the top, corner
    // leaders span the full height) follows a height drag in real time.
    return <TapActionArrow descriptor={descriptor} node={liveNode} />
  }
  return null
}

const CORNER_RADIUS_DOT_INSET = 0.2
const CORNER_RADIUS_POSITION_FACTOR = Math.SQRT2 - 1

function CornerRadiusKnob({
  descriptor,
  node,
  handleIndex,
  dragControls,
  rideObject,
}: {
  descriptor: ExtentHandle<AnyNode>
  node: AnyNode
  handleIndex: number
  dragControls: HandleDragControls
  rideObject: Object3D
}) {
  const [isHovered, setIsHovered] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const { camera } = useThree()
  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  const [sx, sy] = descriptor.corner!
  const radius = descriptor.currentValue(node)
  const inset = CORNER_RADIUS_DOT_INSET + CORNER_RADIUS_POSITION_FACTOR * radius
  const position: [number, number, number] = [
    sx * (descriptor.width!(node) / 2 - inset / Math.SQRT2),
    sy * (descriptor.height!(node) / 2 - inset / Math.SQRT2),
    0,
  ]

  const activate = useHandleDrag({
    kind: 'drag',
    cursor: 'grabbing',
    dragControls,
    handleIndex,
    node,
    rideObject,
    setIsDragging,
    onStart: ({ initialNode, nodeId, rideObject: dragRideObject, sceneApi: dragSceneApi }) => {
      const worldMatrix = dragRideObject.matrixWorld.clone()
      const inverseWorldMatrix = worldMatrix.clone().invert()
      const center = new Vector3().setFromMatrixPosition(worldMatrix)
      const normal = new Vector3().setFromMatrixColumn(worldMatrix, 2).normalize()
      const plane = new Plane().setFromNormalAndCoplanarPoint(normal, center)
      const maxRadius = resolveHandleBound(
        descriptor.max,
        Number.POSITIVE_INFINITY,
        initialNode,
        dragSceneApi,
      )
      const preview = descriptor.createPreview?.(initialNode as never)

      return {
        markDirty: !preview,
        commit: preview ? (patch) => preview.commit(patch as never) : undefined,
        onBegin: () => {
          useInteractionScope.getState().begin({
            kind: 'handle-drag',
            nodeId,
            handle: 'Corner radius',
          })
        },
        onCancel: () => preview?.cancel(),
        onEnd: () => {
          useInteractionScope.getState().endIf((scope) => scope.kind === 'handle-drag')
        },
        move: ({ event, modifiers, intersectPlane }) => {
          const hit = new Vector3()
          if (!intersectPlane(event.clientX, event.clientY, plane, hit)) return null
          hit.applyMatrix4(inverseWorldMatrix)
          const diagonalDistance =
            (descriptor.width!(initialNode) / 2 +
              descriptor.height!(initialNode) / 2 -
              sx * hit.x -
              sy * hit.y) /
            Math.SQRT2
          const next = Math.min(
            maxRadius,
            Math.max(
              0,
              (diagonalDistance - CORNER_RADIUS_DOT_INSET) / CORNER_RADIUS_POSITION_FACTOR,
            ),
          )
          const patch = descriptor.apply(initialNode as never, next, dragSceneApi, modifiers)
          preview?.preview(patch as never)
          return patch as Partial<AnyNode>
        },
      }
    },
  })

  return (
    <HandleArrow
      activeCursor="grabbing"
      cursor="grab"
      hover={isHovered || isDragging}
      hoverScale={1.3}
      onHoverChange={setIsHovered}
      onPointerDown={activate}
      placement={{ position, rotation: [0, 0, 0], baseScale: zoom * 0.42 }}
      round
      shape="corner-picker"
    >
      {isHovered || isDragging ? (
        <DimensionLabel
          position={[0, 0.22, 0]}
          text={formatDimension(radius, useViewer.getState().unit)}
        />
      ) : null}
    </HandleArrow>
  )
}

function pickCursor(descriptor: ExtentHandle<AnyNode>): Cursor {
  if (descriptor.kind === 'extent' && descriptor.cursor) return descriptor.cursor
  return descriptor.axis === 'y' ? 'ns-resize' : 'ew-resize'
}

function LinearArrow({
  descriptor,
  node,
  liveNode,
  freezeOffset,
  handleIndex,
  dragControls,
  rideObject,
  intentTopEnabled,
}: {
  descriptor: ExtentHandle<AnyNode>
  /** Effective node for placement (preDrag snapshot when another arrow is active). */
  node: AnyNode
  /** Always the live (override-merged) node — used inside drag handlers. */
  liveNode: AnyNode
  /** Node-local offset that undoes the mesh's `position` drift; null when not frozen. */
  freezeOffset: [number, number, number] | null
  handleIndex: number
  dragControls: HandleDragControls
  rideObject: Object3D
  intentTopEnabled: boolean
}) {
  const [isHovered, setIsHovered] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const { camera } = useThree()
  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  const baseScale = zoom * ARROW_SCALE
  const unit = useViewer((s) => s.unit)

  const cursor = pickCursor(descriptor)
  // When a handle declares `measureLabel`, its readout is routed to the
  // floating dimension pill (via `activeHandleDrag`) and its own in-world
  // chip is suppressed — matches the wall height handle.
  const measureLabel = descriptor.kind === 'extent' ? descriptor.measureLabel : undefined
  // Optional per-tick feedback hook (doors/windows publish proximity/sill guides
  // for the edge being resized); cleared when the drag ends.
  const onDrag = descriptor.kind === 'extent' ? descriptor.onDrag : undefined
  const placementSceneApi = useMemo(() => createSceneApi(useScene), [])
  const basePosition = resolveLinearHandlePosition(descriptor, node, placementSceneApi, baseScale)
  // `freezeOffset` (in node-local frame) cancels the mesh's `position`
  // drift while another arrow is being dragged — `basePosition` is
  // computed against the pre-drag snapshot, then we subtract the offset
  // so the arrow's WORLD location matches its pre-drag world location.
  // Active arrows + idle state have `freezeOffset === null`, so the
  // position passes through unchanged.
  const position: [number, number, number] = freezeOffset
    ? [
        basePosition[0] - freezeOffset[0],
        basePosition[1] - freezeOffset[1],
        basePosition[2] - freezeOffset[2],
      ]
    : [basePosition[0], basePosition[1], basePosition[2]]
  const baseRotationY = descriptor.placement.rotationY?.(node, placementSceneApi) ?? 0
  // Default chevron points +X. Rotate around Y to face the chosen axis.
  const axisRotationY = descriptor.axis === 'z' ? -Math.PI / 2 : 0
  // For axis === 'y' we orient the chevron up. Z-rotation by π/2 then
  // Y-rotation chains via the parent <group> below.
  const rotationY = baseRotationY + axisRotationY
  // A descriptor on a tilted sub-frame supplies that frame's full rotation; the
  // axis turn composes inside it so the arrow points along its `dragAxis`.
  const frameRotation =
    descriptor.kind === 'extent'
      ? descriptor.placement.rotation?.(node, placementSceneApi)
      : undefined
  const arrowRotation = frameRotation
    ? composeFrameRotation(frameRotation, axisRotationY)
    : ([0, rotationY, 0] as [number, number, number])

  const activate = useHandleDrag({
    kind: 'drag',
    cursor,
    dragControls,
    handleIndex,
    node,
    rideObject,
    setIsDragging,
    onStart: ({
      event,
      getPointerRay,
      initialNode,
      nodeId,
      rideObject: dragRideObject,
      sceneApi,
    }) => {
      const travel = createExtentRayInput({
        descriptor,
        initialNode,
        sceneApi,
        handlePosition: position,
        frame: dragRideObject.matrixWorld,
        grabRay: getPointerRay(event.nativeEvent.clientX, event.nativeEvent.clientY, _resizeRay),
      })
      if (!travel) return null

      const extent = createExtentDrag({
        descriptor,
        initialNode,
        nodeId,
        sceneApi,
        modifiers: {
          altKey: event.nativeEvent.altKey,
          shiftKey: event.nativeEvent.shiftKey,
          ctrlKey: event.nativeEvent.ctrlKey,
          metaKey: event.nativeEvent.metaKey,
        },
      })
      const overrideId = extent.overrideId
      const { initialValue, min: minBound, max: maxBound } = extent

      // Last value an emitted resize tick fired at — a new tick fires only
      // when the (snapped + clamped) value actually changes, so the cue
      // tracks real size steps instead of every sub-pixel pointer jitter.
      let lastTickValue = initialValue
      let lastTopSnap: TopBindingSnapResult | null = null
      let lastTopPatch: Partial<AnyNode> = {}
      const heldTop = sceneApi.get(nodeId)
      const size = overrideId === nodeId ? wallSizePlan(initialNode, sceneApi) : null
      return {
        overrideId,
        related: size?.related ?? extent.related,
        plan: size?.plan ?? extent.plan,
        commit: intentTopEnabled
          ? () =>
              commitIntentTopDrag({
                initialNode,
                overrideId,
                patch: lastTopPatch,
                snap: lastTopSnap,
                sceneApi,
                baseCommit: extent.commit,
              })
          : extent.commit,
        changed:
          intentTopEnabled && heldTop
            ? () => topChangedSince(heldTop, sceneApi.get(nodeId), sceneApi.get)
            : undefined,
        onBegin: () => {
          // Always claim the handle-drag scope so the HUD knows a resize is the
          // active interaction (keeps the idle select hints off-screen). The
          // dimension-pill handles carry their `measureLabel`; plain resize
          // arrows use the generic label.
          useInteractionScope.getState().begin({
            kind: 'handle-drag',
            nodeId,
            handle: measureLabel ?? RESIZE_HANDLE_DRAG_LABEL,
          })
        },
        onEnd: () => {
          // The number goes with the hand; pointing at the arrow again brings it back.
          setIsHovered(false)
          useInteractionScope.getState().endIf((sc) => sc.kind === 'handle-drag')
          if (descriptor.kind === 'extent') {
            descriptor.onDragEnd?.(initialNode as never, sceneApi)
          }
          if (onDrag) useOpeningGuides.getState().clear()
          if (intentTopEnabled) useElevationGuides.getState().clear(nodeId)
        },
        move: ({ event: moveEvent, modifiers, getPointerRay: getMovePointerRay }) => {
          const delta = travel(getMovePointerRay(moveEvent.clientX, moveEvent.clientY, _resizeRay))
          const rawNext = initialValue + delta * extent.factorFor(modifiers)
          const resolveStandardSnap = () => extent.value(rawNext, modifiers, lastTickValue)

          let next: number
          if (intentTopEnabled) {
            // Resolve vertical datum snaps against unquantized height BEFORE grid quantization.
            const rawStep = resolveIntentTopDragStep({
              initialNode,
              nodes: sceneApi.nodes(),
              rawHeight: rawNext,
              snapActive: (isMagneticSnapActive() || isGridSnapActive()) && !modifiers.altKey,
            })
            lastTopSnap = rawStep.snap
            next = lastTopSnap
              ? Math.min(maxBound, Math.max(minBound, rawStep.height))
              : resolveStandardSnap()
            const guide = rawStep.guide
            if (guide) {
              if (!lastTopSnap) guide.elevation += next - rawStep.height
              useElevationGuides.getState().publish(guide)
            } else useElevationGuides.getState().clear(nodeId)
          } else {
            next = resolveStandardSnap()
          }
          if (next !== lastTickValue) {
            lastTickValue = next
            sfxEmitter.emit('sfx:resize')
          }
          let patch = extent.patch(next, modifiers)
          size?.show(
            intentTopEnabled
              ? intentTopDragFields(initialNode, patch, lastTopSnap, sceneApi.nodes())
              : patch,
            next,
          )
          if (intentTopEnabled) {
            lastTopPatch = patch
            patch = withIntentTopPreviewPatch({
              patch,
              snap: lastTopSnap,
              initialNode,
              nodes: sceneApi.nodes(),
            })
          }
          // Let the kind publish live guides for the edge being resized.
          onDrag?.(nodeWith(initialNode, patch), sceneApi)
          return patch
        },
      }
    },
  })

  const innerRotation = resolveLinearHandleRotation(descriptor, position)

  // Optional guide decoration — linear handles use it for curved-stair
  // width / inner-radius rings; radial handles use it for the column's
  // round footprint ring.
  const decoration = descriptor.decoration
  const showDecoration = Boolean(decoration) && (isHovered || isDragging)

  // Dimension chip — shows the live value the drag is steering. `node`
  // is already the effective (override-merged) node, so currentValue
  // returns the in-flight value during a drag and the label tracks
  // smoothly without an extra subscription.
  // `measureLabel` handles route their readout to the floating dimension
  // pill, so suppress the inline chip here to avoid showing it twice.
  const showLabel = (isHovered || isDragging) && !measureLabel
  // A handle that edits another node (a downspout sliding its gutter's outlet) previews there.
  useLiveNodeOverrides((s) => {
    const target = showLabel ? descriptor.target?.(node, placementSceneApi) : undefined
    return target && s.overrides.get(target)
  })
  const labelText = showLabel ? formatDimension(descriptor.currentValue(node), unit) : ''

  // `tracker` shape on a linear-resize handle: render a dashed vertical
  // leader from the floor up to a small cube at `placement.position`. The
  // cube is the drag target and reuses the same `activate` pointer handler
  // as the chevron path, so all the override/commit plumbing is unchanged.
  // Only valid for axis='y' resize handles — the leader is rendered at
  // (0,0,0)→(0,position.y,0) in the same group as the cube, so for x/z
  // axes the leader would still climb vertically and look wrong.
  const shape = descriptor.kind === 'extent' && descriptor.shape === 'tracker' ? 'tracker' : 'arrow'

  if (shape === 'tracker') {
    // Descriptors can pin the leader's bottom Y above the floor — e.g.
    // chimney body height starts at the deck plane, not at y=0, so the
    // dashed leader spans only the body's visible extent.
    const trackerDescriptor = descriptor as ExtentHandle<AnyNode>
    const baseY = trackerDescriptor.trackerBaseY?.(node as never, placementSceneApi) ?? 0
    // Leader spans base ↔ cube either direction. Upward (cube above base:
    // wall / chimney height) it stops at the cube as before. Downward
    // (cube below base: a downspout's length cube under the gutter
    // outlet) it pokes `TRACKER_THROUGH` past the cube so the dashes
    // thread through it instead of the leader collapsing to nothing.
    const cubeY = position[1]
    const cubeBelowBase = cubeY < baseY
    const leaderBottomY = Math.min(baseY, cubeY) - (cubeBelowBase ? TRACKER_THROUGH : 0)
    const leaderHeight = Math.max(Math.max(baseY, cubeY) - leaderBottomY, 0)
    return (
      <>
        {showDecoration && decoration ? (
          <GuideRing
            center={guideDecorationCenter(decoration, node, placementSceneApi)}
            radius={guideDecorationRadius(decoration, node, placementSceneApi)}
            y={decoration.y?.(node as never) ?? 0}
          />
        ) : null}
        {showLabel ? (
          <DimensionLabel
            position={[position[0], position[1] + 0.22, position[2]]}
            text={labelText}
          />
        ) : null}
        <TrackerShape
          basePosition={[position[0], leaderBottomY, position[2]]}
          baseScale={zoom}
          cubePosition={position}
          cursor={cursor}
          hover={isHovered}
          leaderHeight={leaderHeight}
          onHoverChange={setIsHovered}
          onPointerDown={activate}
        />
      </>
    )
  }

  return (
    <>
      {showDecoration && decoration ? (
        <GuideRing
          center={guideDecorationCenter(decoration, node, placementSceneApi)}
          radius={guideDecorationRadius(decoration, node, placementSceneApi)}
          y={decoration.y?.(node as never) ?? 0}
        />
      ) : null}
      <HandleArrow
        cursor={cursor}
        hover={isHovered}
        indicatorRotation={innerRotation}
        onDoubleClick={
          descriptor.reset === undefined
            ? undefined
            : (event) => {
                if (doubleClickHandle(liveNode, descriptor)) event.stopPropagation()
              }
        }
        onHoverChange={setIsHovered}
        onPointerDown={activate}
        placement={{ position, rotation: arrowRotation, baseScale }}
        shape="chevron"
        thin
      >
        {showLabel ? <DimensionLabel position={[0, 0.22, 0]} text={labelText} /> : null}
      </HandleArrow>
    </>
  )
}

// Thin horizontal ring used as a visual guide alongside a resize arrow —
// e.g. the curved-stair width arrow traces the outer rim, the inner-radius
// arrow traces the central pillar. Floats at node-local `y`, lies in the
// XZ plane.
export function GuideRing({
  center,
  radius,
  y,
}: {
  center?: readonly [number, number, number]
  radius: number
  y: number
}) {
  const safeRadius = Math.max(radius, 0.01)
  const ringGeometry = useMemo(() => {
    const inner = Math.max(safeRadius - 0.015, 0.001)
    const outer = safeRadius + 0.015
    return new RingGeometry(inner, outer, 96)
  }, [safeRadius])
  const ringMaterial = useMemo(
    () =>
      new MeshBasicNodeMaterial({
        color: new Color(ARROW_COLOR),
        side: DoubleSide,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false,
      }),
    [],
  )
  useEffect(() => () => ringGeometry.dispose(), [ringGeometry])
  useEffect(() => () => ringMaterial.dispose(), [ringMaterial])

  return (
    <mesh
      frustumCulled={false}
      geometry={ringGeometry}
      material={ringMaterial}
      position={center ? [center[0], y, center[2]] : [0, y, 0]}
      renderOrder={1009}
      rotation={[-Math.PI / 2, 0, 0]}
    />
  )
}

const ROTATION_GUIDE_COLOR = ARROW_COLOR
const ROTATION_GUIDE_SEGMENTS = 48

// Live rotation readout shown while a whole-node rotate gizmo is dragged.
// Mirrors the wall-draft angle arc: a filled wedge + outline swept from the
// pointer's bearing at grab (`startAngle`) to its current bearing
// (`endAngle`) around the rotation pivot, plus a degree chip at the wedge's
// midpoint. All coordinates are world-space — the guide is portalled to the
// scene root so it stays fixed while the node mesh rotates underneath it.
export type RotationGuideData = {
  center: [number, number, number]
  startAngle: number
  endAngle: number
  radius: number
  labelPos: [number, number, number]
  /** Swept magnitude in radians, for the degree chip. */
  sweep: number
}

export function RotationGuide({ data }: { data: RotationGuideData }) {
  const { center, startAngle, endAngle, radius, labelPos, sweep } = data
  const { outline, fill } = useMemo(() => {
    const span = endAngle - startAngle
    const count = Math.max(8, Math.ceil((Math.abs(span) / Math.PI) * ROTATION_GUIDE_SEGMENTS))
    const arc = Array.from({ length: count + 1 }, (_, index) => {
      const angle = startAngle + (span * index) / count
      return new Vector3(
        center[0] + Math.cos(angle) * radius,
        center[1],
        center[2] + Math.sin(angle) * radius,
      )
    })
    const centerV = new Vector3(center[0], center[1], center[2])
    const outlineGeo = new BufferGeometry().setFromPoints([centerV, ...arc, centerV])
    const positions: number[] = []
    for (let i = 0; i < arc.length - 1; i++) {
      const a = arc[i]
      const b = arc[i + 1]
      if (!a || !b) continue
      positions.push(centerV.x, centerV.y, centerV.z, a.x, a.y, a.z, b.x, b.y, b.z)
    }
    const fillGeo = new BufferGeometry()
    fillGeo.setAttribute('position', new Float32BufferAttribute(positions, 3))
    return { outline: outlineGeo, fill: fillGeo }
  }, [center, startAngle, endAngle, radius])
  useEffect(() => () => outline.dispose(), [outline])
  useEffect(() => () => fill.dispose(), [fill])

  return (
    <>
      <mesh
        frustumCulled={false}
        geometry={fill}
        layers={EDITOR_LAYER}
        raycast={NO_RAYCAST}
        renderOrder={1008}
      >
        <meshBasicMaterial
          color={ROTATION_GUIDE_COLOR}
          depthTest={false}
          depthWrite={false}
          opacity={0.18}
          side={DoubleSide}
          transparent
        />
      </mesh>
      <RotationGuideOutline geometry={outline} />
      <DimensionLabel position={labelPos} text={formatAngleRadians(sweep)} />
    </>
  )
}

function RotationGuideOutline({ geometry }: { geometry: BufferGeometry }) {
  return (
    // @ts-expect-error - R3F accepts Three line primitives, matching the wall draft arc.
    <line frustumCulled={false} geometry={geometry} layers={EDITOR_LAYER} renderOrder={1009}>
      <lineBasicNodeMaterial
        color={ROTATION_GUIDE_COLOR}
        depthTest={false}
        depthWrite={false}
        linewidth={2}
        opacity={0.95}
        transparent
      />
    </line>
  )
}

// Live whole-node rotation readout for a single-node rotate gizmo, rendered as
// a CHILD of the node frame (sibling of its guide ring). Because it lives in
// the node's own frame, it is automatically concentric and coplanar with the
// ring — on flat ground the frame's XZ is world-horizontal, on a pitched roof
// it follows the slope, with no world-space basis math.
//
// The wedge fills the node-local XZ plane at the ring's height `y`. Its leading
// edge sits at the rotate handle's bearing `handleAngle` (which is fixed in the
// node frame, so it tracks the orbiting handle), and it opens BACKWARD by the
// swept `delta` — so the trailing edge stays pinned to the grab direction in
// world while the node spins. `orbitRadius` is the handle's in-plane distance
// from the pivot; the fill is pulled inside it so it reads as the handle
// swinging around rather than overlapping the icon.
function RotationWedge({
  center,
  delta,
  handleAngle,
  orbitRadius,
  y,
}: {
  center?: readonly [number, number, number]
  delta: number
  handleAngle: number
  orbitRadius: number
  y: number
}) {
  const radius = Math.min(Math.max(orbitRadius * 0.72, 0.3), 1.6)
  const { outline, fill } = useMemo(() => {
    const start = handleAngle - delta
    const span = delta
    const count = Math.max(8, Math.ceil((Math.abs(span) / Math.PI) * ROTATION_GUIDE_SEGMENTS))
    const arc = Array.from({ length: count + 1 }, (_, index) => {
      const angle = start + (span * index) / count
      return new Vector3(Math.cos(angle) * radius, 0, Math.sin(angle) * radius)
    })
    const centerV = new Vector3(0, 0, 0)
    const outlineGeo = new BufferGeometry().setFromPoints([centerV, ...arc, centerV])
    const positions: number[] = []
    for (let i = 0; i < arc.length - 1; i++) {
      const a = arc[i]
      const b = arc[i + 1]
      if (!a || !b) continue
      positions.push(0, 0, 0, a.x, a.y, a.z, b.x, b.y, b.z)
    }
    const fillGeo = new BufferGeometry()
    fillGeo.setAttribute('position', new Float32BufferAttribute(positions, 3))
    return { outline: outlineGeo, fill: fillGeo }
  }, [delta, handleAngle, radius])
  useEffect(() => () => outline.dispose(), [outline])
  useEffect(() => () => fill.dispose(), [fill])

  const labelRadius = radius + 0.22
  const midAngle = handleAngle - delta / 2
  const labelPos: [number, number, number] = [
    Math.cos(midAngle) * labelRadius,
    0,
    Math.sin(midAngle) * labelRadius,
  ]

  return (
    <group position={center ? [center[0], y, center[2]] : [0, y, 0]}>
      <mesh
        frustumCulled={false}
        geometry={fill}
        layers={EDITOR_LAYER}
        raycast={NO_RAYCAST}
        renderOrder={1008}
      >
        <meshBasicMaterial
          color={ROTATION_GUIDE_COLOR}
          depthTest={false}
          depthWrite={false}
          opacity={0.18}
          side={DoubleSide}
          transparent
        />
      </mesh>
      <RotationGuideOutline geometry={outline} />
      <DimensionLabel position={labelPos} text={formatAngleRadians(Math.abs(delta))} />
    </group>
  )
}

// Angular drag: project pointer to a horizontal plane at the arrow's Y
// and measure the signed angle around the node's local origin (in world
// XZ). Pass the normalised delta to `apply` — the descriptor owns the
// per-field math (sweep handles write `sweepAngle` AND `rotation` from
// the same delta to keep the opposite edge world-fixed).
function ArcArrow({
  descriptor,
  node,
  liveNode,
  freezeOffset,
  handleIndex,
  dragControls,
  rideObject,
}: {
  descriptor: AngleHandle<AnyNode>
  /** Effective node for placement (preDrag snapshot when another arrow is active). */
  node: AnyNode
  /** Always the live (override-merged) node — used inside drag handlers. */
  liveNode: AnyNode
  /** Node-local offset that undoes the mesh's `position` drift; null when not frozen. */
  freezeOffset: [number, number, number] | null
  handleIndex: number
  dragControls: HandleDragControls
  rideObject: Object3D
}) {
  const [isHovered, setIsHovered] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  // 'rotate' descriptors (whole-node rotation handles like the elevator
  // corner) render a two-headed curved arrow; everything else (stair
  // sweep, etc.) keeps the chevron.
  const isRotateShape = descriptor.shape === 'rotate'
  const activeRotateNodeId = useDirectManipulationFeedback((state) => state.activeRotateNodeId)
  const isDirectRotating = isRotateShape && activeRotateNodeId === liveNode.id
  // 'node-normal' spins the node about its local +Z (a wall item flat against
  // its wall) instead of yaw about world-Y. The drag plane and the icon both
  // tilt into that plane, and the horizontal-only wedge/ring readout is
  // suppressed.
  const isNodeNormalRot = descriptor.rotationPlane === 'node-normal'
  const hasCustomAxis = Boolean(descriptor.rotationAxis)
  const { camera } = useThree()
  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  // The rotate icon is denser than the chevron; pump scale a touch so the
  // ribbon reads at the same on-screen size as the other handles.
  const arrowScale = isRotateShape ? ARROW_SCALE * 1.05 : ARROW_SCALE
  const baseScale = zoom * arrowScale
  // Live rotation amount (radians swept since grab) — non-null only while a
  // `shape: 'rotate'` gizmo is mid-drag. Drives the in-frame wedge readout.
  const [rotationDelta, setRotationDelta] = useState<number | null>(null)

  const placementSceneApi = useMemo(() => createSceneApi(useScene), [])
  const basePosition = descriptor.placement.position(node, placementSceneApi)
  // See the LinearArrow note on freezeOffset — for rotation drags the
  // delta collapses to zero (position doesn't change), so the rotate
  // gizmo naturally rotates with the mesh while another arrow is being
  // dragged. The offset only kicks in for asymmetric resize drags that
  // recompute `position` to anchor the opposite edge.
  const position: [number, number, number] = freezeOffset
    ? [
        basePosition[0] - freezeOffset[0],
        basePosition[1] - freezeOffset[1],
        basePosition[2] - freezeOffset[2],
      ]
    : [basePosition[0], basePosition[1], basePosition[2]]
  const rotationY = descriptor.placement.rotationY?.(node, placementSceneApi) ?? 0
  const customRotation = descriptor.placement.rotation?.(node, placementSceneApi)
  // Rotation gizmo: hover signals "grabbable", active drag signals
  // "grabbed". `ew-resize` was wrong — it implies linear width drag.
  const hoverCursor: Cursor = 'grab'
  const dragCursor: Cursor = 'grabbing'

  // Optional guide ring (elevator rotation circle) shown while the arc
  // arrow is hovered or dragging. Same recipe as the linear / radial
  // decoration path.
  const decoration = descriptor.decoration
  const decorationCenter = guideDecorationCenter(decoration, node, placementSceneApi)
  const showDecoration = Boolean(decoration) && (isHovered || isDragging || isDirectRotating)

  const activate = useHandleDrag({
    kind: 'drag',
    cursor: dragCursor,
    dragControls,
    handleIndex,
    node,
    rideObject,
    setIsDragging,
    onStart: ({
      event,
      initialNode,
      intersectPlane,
      nodeId,
      rideObject: dragRideObject,
      sceneApi,
    }) => {
      const input = createAngleRayInput({
        descriptor,
        node,
        sceneApi,
        handlePosition: position,
        frame: dragRideObject.matrixWorld,
      })
      const plane = input.plane
      const hitWorld = new Vector3()
      if (!intersectPlane(event.nativeEvent.clientX, event.nativeEvent.clientY, plane, hitWorld)) {
        return null
      }
      const sweep = input.begin(hitWorld)
      const angle = createAngleDrag({ descriptor, initialNode, nodeId, sceneApi })

      // A distinct label selects rotation snapping instead of resize measurements.
      if (isRotateShape) {
        useInteractionScope
          .getState()
          .begin({ kind: 'handle-drag', nodeId: node.id, handle: ROTATE_HANDLE_DRAG_LABEL })
      }

      return {
        overrideId: angle.overrideId,
        commit: angle.commit,
        related: angle.related,
        plan: angle.plan,
        onEnd: () => {
          setRotationDelta(null)
          if (isRotateShape) {
            useInteractionScope.getState().endIf((sc) => sc.kind === 'handle-drag')
          }
        },
        move: ({ event: moveEvent, modifiers, intersectPlane: intersectMovePlane }) => {
          const hit = new Vector3()
          if (!intersectMovePlane(moveEvent.clientX, moveEvent.clientY, plane, hit)) return null
          const altKey = modifiers.altKey || moveEvent.altKey
          const swept = sweep(hit)
          const delta = angle.delta(swept, altKey)
          if (isRotateShape && !isNodeNormalRot && !hasCustomAxis) {
            setRotationDelta(Math.abs(delta) < 0.0087 ? null : delta)
          }
          return angle.move(swept, { ...modifiers, altKey })
        },
      }
    },
  })

  return (
    <>
      {showDecoration && decoration ? (
        <GuideRing
          center={guideDecorationCenter(decoration, node, placementSceneApi)}
          radius={guideDecorationRadius(decoration, node, placementSceneApi)}
          y={decoration.y?.(node as never) ?? 0}
        />
      ) : null}
      {/* Live rotation readout. Rendered HERE (a child of the node frame, the
          same frame the guide ring lives in) rather than portalled to world
          space, so the wedge is automatically concentric and coplanar with the
          ring on any surface — flat ground or a pitched roof. */}
      {rotationDelta !== null ? (
        <RotationWedge
          center={decorationCenter}
          delta={rotationDelta}
          handleAngle={Math.atan2(
            position[2] - (decorationCenter?.[2] ?? 0),
            position[0] - (decorationCenter?.[0] ?? 0),
          )}
          orbitRadius={Math.hypot(
            position[0] - (decorationCenter?.[0] ?? 0),
            position[2] - (decorationCenter?.[2] ?? 0),
          )}
          y={decoration?.y?.(node as never) ?? 0}
        />
      ) : null}
      <HandleArrow
        activeCursor={dragCursor}
        cursor={hoverCursor}
        hover={isHovered || isDirectRotating}
        onHoverChange={setIsHovered}
        onPointerDown={activate}
        placement={{
          position,
          // The curved arrow is built flat in XZ. For a custom axis, use its
          // declared Euler frame; for a wall-normal spin, tilt into local XY.
          rotation: customRotation
            ? [customRotation[0], customRotation[1], customRotation[2]]
            : isNodeNormalRot
              ? [Math.PI / 2, 0, rotationY]
              : [0, rotationY, 0],
          baseScale,
        }}
        shape={isRotateShape ? 'curved-arrow' : 'chevron'}
        thin
      />
    </>
  )
}

// A point handle: a dot where it is free on its plane (`gripPart`), arrows
// where a direction matters: the move cross of a whole node, the bar of one
// that runs along a line, the arrow of an outline's side. The gizmo's point
// (`mover`) hands the node to its registry mover, press-drag-release; a kind's
// own point drags its position across its plane through the shared runner.
function PointGrip({
  descriptor,
  node,
  handleIndex,
  held,
  dragControls,
  rideObject,
}: {
  descriptor: PointHandle<AnyNode>
  node: AnyNode
  handleIndex: number
  held: boolean
  dragControls: HandleDragControls
  rideObject: Object3D
}) {
  const [isHovered, setIsHovered] = useState(false)
  const [, setIsDragging] = useState(false)
  const { camera } = useThree()
  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  const placementSceneApi = useMemo(() => createSceneApi(useScene), [])
  const position = descriptor.placement.position(node, placementSceneApi)
  const nodeNormal = descriptor.plane === 'node-normal'
  const yaw = descriptor.placement.rotationY?.(node, placementSceneApi) ?? 0

  const engageMover = useHandleDrag({
    kind: 'tap',
    onTap: (event) => {
      setIsHovered(false)
      createEditorApi(event).engageMoveDrag(node)
    },
  })
  const drag = useHandleDrag({
    kind: 'drag',
    cursor: 'move',
    dragControls,
    handleIndex,
    node,
    rideObject,
    setIsDragging,
    onStart: ({ event, initialNode, intersectPlane, nodeId, rideObject: frame, sceneApi }) => {
      const parentFrame = documentFrameMatrix(initialNode.parentId, handleFrameNodes())
      const input = createPointRayInput({
        descriptor,
        handlePosition: position,
        frame: frame.matrixWorld,
        parentFrame,
      })
      const grab = new Vector3()
      if (!intersectPlane(event.nativeEvent.clientX, event.nativeEvent.clientY, input.plane, grab))
        return null
      const travel = input.begin(grab)
      const point = createPointDrag({
        descriptor,
        initialNode,
        nodeId,
        sceneApi,
        start: pointDragStart(initialNode, position, frame.matrixWorld, parentFrame),
      })
      const hit = new Vector3()
      return {
        onBegin: () =>
          useInteractionScope.getState().begin({
            kind: 'handle-drag',
            nodeId,
            handle: RESIZE_HANDLE_DRAG_LABEL,
            directional: !!descriptor.endpoint,
            whole: isWholeMove(descriptor as HandleDescriptor),
          }),
        onEnd: () =>
          useInteractionScope
            .getState()
            .endIf((scope) => scope.kind === 'handle-drag' && scope.nodeId === nodeId),
        overrideId: point.overrideId,
        commit: point.commit,
        related: point.related,
        plan: point.plan,
        outline: point.outline,
        showsAtPress: descriptor.role === 'add',
        move: ({ event: moveEvent, modifiers, intersectPlane: intersectMovePlane }) => {
          if (!intersectMovePlane(moveEvent.clientX, moveEvent.clientY, input.plane, hit))
            return null
          return point.move(travel(hit), modifiers)
        },
      }
    },
  })

  const onPointerDown = descriptor.mover ? engageMover : drag
  const onDoubleClick = (event: ThreeEvent<MouseEvent>) => {
    if (doubleClickHandle(node, descriptor)) event.stopPropagation()
  }
  const part = gripPart(descriptor)
  if (isPoint(part))
    return (
      <PointControl
        held={held}
        hover={isHovered}
        onDoubleClick={onDoubleClick}
        onHoverChange={setIsHovered}
        onPointerDown={onPointerDown}
        position={position}
        kind={descriptor.role}
      />
    )
  return (
    <HandleArrow
      cursor={descriptor.axis ? 'ew-resize' : 'move'}
      hover={isHovered || held}
      onHoverChange={setIsHovered}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      placement={{
        position: [position[0], position[1], position[2]],
        // Turned about the upright, then stood up into the node's face.
        rotation: nodeNormal ? [NODE_NORMAL_TILT[0], 0, -yaw] : [0, yaw, 0],
        baseScale: zoom * ARROW_SCALE,
      }}
      shape={
        !descriptor.axis
          ? 'move-cross'
          : descriptor.mover || isWholeMove(descriptor as HandleDescriptor)
            ? 'bar'
            : 'chevron'
      }
      thin
    />
  )
}

// Click-to-engage affordance — no drag plumbing, just a click target. The
// descriptor's `onActivate` receives sceneApi + editorApi so it can engage
// move tools, endpoint drags, or any other editor-state transition without
// importing editor internals from the node-def layer.
function TapActionArrow({
  descriptor,
  node,
}: {
  descriptor: ActionHandle<AnyNode>
  node: AnyNode
}) {
  const [isHovered, setIsHovered] = useState(false)
  const { camera } = useThree()
  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1

  const placementSceneApi = useMemo(() => createSceneApi(useScene), [])
  const position = descriptor.placement.position(node, placementSceneApi)
  const rotationY = descriptor.placement.rotationY?.(node, placementSceneApi) ?? 0
  const shape = descriptor.shape ?? 'arrow'
  const cursor: Cursor = descriptor.cursor ?? (shape === 'corner-picker' ? 'move' : 'ew-resize')

  const onActivate = useHandleDrag({
    kind: 'tap',
    onTap: (event) => {
      setIsHovered(false)
      descriptor.onActivate?.(node as never, createSceneApi(useScene), createEditorApi(event))
    },
  })

  if (shape === 'corner-picker')
    return (
      <PointControl
        cursor={cursor}
        hover={isHovered}
        onHoverChange={setIsHovered}
        onPointerDown={onActivate}
        position={position}
        kind={descriptor.role}
      />
    )

  const baseScale = zoom * ARROW_SCALE
  // A `move-cross` with `plane: 'node-normal'` stands up into the node's facing
  // plane (a wall face) like the door / window / wall-item move grips; other
  // tap-actions keep their in-plane `rotationY`.
  const rotation: [number, number, number] =
    descriptor.plane === 'node-normal' ? NODE_NORMAL_TILT : [0, rotationY, 0]
  return (
    <HandleArrow
      cursor={cursor}
      hover={isHovered}
      onHoverChange={setIsHovered}
      onPointerDown={onActivate}
      placement={{ position, rotation, baseScale }}
      shape={shape === 'move-cross' ? 'move-cross' : 'chevron'}
      thin
    />
  )
}

// Click-to-latch cube. A persistent grip (the `tracker` cube) that toggles
// the visibility of every arrow tagged with its `latchGroup` on click. Sized
// to match the duct selection cube (`baseScale = zoom`, full TRACKER_CUBE_SIZE)
// so every latch grip reads the same across the app. Stays highlighted while
// its group is open so the user can tell it's engaged.
function LatchCube({
  descriptor,
  node,
  open,
  onToggle,
}: {
  descriptor: ActionHandle<AnyNode>
  node: AnyNode
  open: boolean
  onToggle: (group: string) => void
}) {
  const [isHovered, setIsHovered] = useState(false)
  const { camera } = useThree()
  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  const baseScale = zoom

  const placementSceneApi = useMemo(() => createSceneApi(useScene), [])
  const position = descriptor.placement.position(node, placementSceneApi)
  const rotationY = descriptor.placement.rotationY?.(node, placementSceneApi) ?? 0

  // Route through the shared tap path so the cube click is swallowed before it
  // reaches the select tool — stops R3F propagation, suppresses box-select, and
  // eats the trailing DOM click that would otherwise select the host node.
  const onPointerDown = useHandleDrag({
    kind: 'tap',
    onTap: () => {
      setIsHovered(false)
      onToggle(descriptor.group!)
    },
  })

  return (
    <HandleArrow
      cursor="grab"
      hover={isHovered || open}
      hoverScale={1.15}
      onHoverChange={setIsHovered}
      onPointerDown={onPointerDown}
      placement={{ position, rotation: [0, rotationY, 0], baseScale }}
      shape="tracker"
    />
  )
}

// The dashed leader of a tracker.
const CORNER_DASH_SIZE = 0.1
const CORNER_GAP_SIZE = 0.07
const CORNER_DASH_THICKNESS = 0.006

function buildDashedVerticalGeometry(height: number) {
  const dashes: BufferGeometry[] = []
  let y = 0
  while (y < height) {
    const end = Math.min(y + CORNER_DASH_SIZE, height)
    const length = end - y
    const cylinder = new CylinderGeometry(CORNER_DASH_THICKNESS, CORNER_DASH_THICKNESS, length, 8)
    cylinder.translate(0, y + length / 2, 0)
    dashes.push(cylinder)
    y = end + CORNER_GAP_SIZE
  }
  if (!dashes.length) return new BufferGeometry()
  const merged = mergeGeometries(dashes, false) ?? dashes[0]
  for (const dash of dashes) dash.dispose()
  return merged
}

// Tracker visual for the `linear-resize` handle's `shape: 'tracker'` option.
// Mirrors the corner picker (dashed vertical leader from the floor) but caps
// the leader with a small draggable cube instead of a hex disc, and the cube
// sits at the TOP of the leader rather than the floor — the visual reads as
// "this cube is the wall top; drag it to raise/lower." All interactivity
// (pointer-down → linear-resize drag) is wired by the parent `LinearArrow`.
function TrackerShape({
  basePosition,
  baseScale,
  cubePosition,
  cursor,
  hover,
  leaderHeight,
  onHoverChange,
  onPointerDown,
}: {
  basePosition: readonly [number, number, number]
  baseScale: number
  cubePosition: readonly [number, number, number]
  cursor: Cursor
  hover: boolean
  leaderHeight: number
  onHoverChange: (hovered: boolean) => void
  onPointerDown: (event: ThreeEvent<PointerEvent>) => void
}) {
  // `leaderHeight === 0` (wallHeight collapsed to floor) would make the
  // dashed builder return an empty geometry — skip the mesh entirely in
  // that case so the cube still renders by itself.
  const hasLeader = leaderHeight > 0.0001
  const dashedGeometry = useMemo(
    () => (hasLeader ? buildDashedVerticalGeometry(leaderHeight) : null),
    [hasLeader, leaderHeight],
  )
  useEffect(() => () => dashedGeometry?.dispose(), [dashedGeometry])

  const dashMaterial = useMemo(
    () =>
      new MeshBasicNodeMaterial({
        color: new Color(ARROW_COLOR),
        transparent: true,
        opacity: 0.85,
        depthTest: false,
        depthWrite: false,
      }),
    [],
  )
  useEffect(() => {
    const next = hover ? ARROW_HOVER_COLOR : ARROW_COLOR
    dashMaterial.color.set(next)
  }, [dashMaterial, hover])
  useEffect(() => () => dashMaterial.dispose(), [dashMaterial])

  return (
    <>
      {dashedGeometry ? (
        <mesh
          frustumCulled={false}
          geometry={dashedGeometry}
          material={dashMaterial}
          position={basePosition}
          renderOrder={1001}
        />
      ) : null}
      <HandleArrow
        cursor={cursor}
        hover={hover}
        hoverScale={1.25}
        onHoverChange={onHoverChange}
        onPointerDown={onPointerDown}
        placement={{ position: cubePosition, baseScale }}
        shape="tracker"
      />
    </>
  )
}
