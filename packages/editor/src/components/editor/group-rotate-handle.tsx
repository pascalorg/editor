'use client'

import { useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { createPortal, type ThreeEvent, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef, useState } from 'react'
import { OrthographicCamera, Plane, type Ray, Vector2, Vector3 } from 'three'
import { GROUP_MOVE_DRAG_LABEL, GROUP_ROTATE_DRAG_LABEL } from '../../lib/contextual-help'
import { intersectSpatialDragPlane } from '../../lib/spatial-drag-plane'
import { getSpatialPointerId } from '../../lib/spatial-pointer-input'
import useEditor, { isAngleSnapActive } from '../../store/use-editor'
import { useActiveHandleDrag, useMovingNode } from '../../store/use-interaction-scope'
import { VIEW_3D } from '../../store/view-layout'
import { turnBetween } from '../editor-2d/floorplan-group-move'
import { suppressBoxSelectForPointer } from '../tools/select/box-select-state'
import { beginGroupSession, type GroupSession, holdGroup } from './group-session'
import {
  CORNER_OFFSET,
  collectParticipants,
  computeGroupBox,
  computeGroupPlanBox,
  groupParticipants,
  levelFrame,
} from './group-transform-shared'
import {
  ARROW_COLOR,
  ARROW_HOVER_COLOR,
  ARROW_SCALE,
  createRotateArrowHandleGeometry,
  createRotateArrowHitAreaGeometry,
  GuideRing,
  RotationGuide,
  type RotationGuideData,
  useArrowMaterial,
  useInvisibleHitAreaMaterial,
} from './node-arrow-handles'
import { useMeshSettleEpoch } from './use-mesh-settle-epoch'

/**
 * Group-rotate gizmo. When 2+ transformable nodes in the active level frame are
 * selected, a single rotation handle appears at the selection's bounding-box
 * center. Dragging it spins every selected node rigidly around that shared
 * center — orbiting each node's position AND turning its yaw by the same delta,
 * so the group rotates as one piece.
 *
 * The single-selection case is handled by `NodeArrowHandles`; a full-level
 * box-select promotes to a building selection, so neither reaches this gizmo.
 */
export function GroupRotateHandle() {
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const levelId = useViewer((s) => s.selection.levelId)
  const mode = useEditor((s) => s.mode)
  const movingNode = useMovingNode()
  const activeHandleDrag = useActiveHandleDrag()
  const isFloorplanHovered = useEditor((s) => s.isFloorplanHovered)
  // Re-derive participants whenever the scene mutates (e.g. after a commit).
  // Drags only touch `useLiveNodeOverrides`, so this does not fire mid-drag.
  const nodes = useScene((s) => s.nodes)
  // Re-measure the pivot/corner once the meshes settle after a scene change.
  const meshEpoch = useMeshSettleEpoch(nodes)

  const participantIds = useMemo(
    () => groupParticipants(selectedIds, levelId, nodes),
    [selectedIds, levelId, nodes],
  )

  const shouldRender =
    participantIds.length >= 2 &&
    mode !== 'delete' &&
    !movingNode &&
    !isFloorplanHovered &&
    // Hide while the sibling move gizmo drags the group — the frozen corner
    // this handle would sit at goes stale as the group slides under it.
    activeHandleDrag?.label !== GROUP_MOVE_DRAG_LABEL

  if (!shouldRender) return null
  // Remount when the moving set changes so the rest pivot re-seeds cleanly.
  return (
    <GroupRotateHandleInner
      ids={participantIds}
      key={participantIds.join(',')}
      meshEpoch={meshEpoch}
    />
  )
}

function GroupRotateHandleInner({ ids, meshEpoch }: { ids: string[]; meshEpoch: number }) {
  const { camera, raycaster, gl, scene } = useThree()
  const arrowGeometry = useMemo(() => createRotateArrowHandleGeometry(), [])
  const hitGeometry = useMemo(() => createRotateArrowHitAreaGeometry(), [])
  const arrowMaterial = useArrowMaterial()
  const hitMaterial = useInvisibleHitAreaMaterial()
  const [isHovered, setIsHovered] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [guide, setGuide] = useState<RotationGuideData | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const frozenRest = useRef<{ pivot: Vector3; corner: Vector3 } | null>(null)

  useEffect(() => {
    arrowMaterial.color.set(isHovered ? ARROW_HOVER_COLOR : ARROW_COLOR)
  }, [arrowMaterial, isHovered])
  useEffect(() => () => arrowGeometry.dispose(), [arrowGeometry])
  useEffect(() => () => hitGeometry.dispose(), [hitGeometry])
  useEffect(() => () => arrowMaterial.dispose(), [arrowMaterial])
  useEffect(() => () => dragCleanupRef.current?.(), [])

  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  const baseScale = zoom * ARROW_SCALE * 1.05
  const scale = (isHovered ? 1.12 : 1) * baseScale

  // Both rest points come from the level-frame box (the dashed boxes' box, also
  // keyboard R/T's pivot), carried to world so they stay on it under a rotated
  // building; the world mesh box only supplies heights.
  //   - `pivot`  = box center, Y at the group's base → the rotation origin
  //   - `corner` = far box corner at mid-height → where the gizmo sits
  const rest = useMemo(() => {
    void meshEpoch
    const box = computeGroupBox(ids)
    if (!box) return null
    const levelId = useViewer.getState().selection.levelId
    const { matrix } = levelFrame(levelId)
    const plan = computeGroupPlanBox(ids, levelId)
    const pivot = plan
      ? new Vector3((plan.minX + plan.maxX) / 2, 0, (plan.minZ + plan.maxZ) / 2).applyMatrix4(
          matrix,
        )
      : new Vector3((box.min.x + box.max.x) / 2, 0, (box.min.z + box.max.z) / 2)
    pivot.y = box.min.y
    const corner = plan
      ? new Vector3(plan.maxX + CORNER_OFFSET, 0, plan.maxZ + CORNER_OFFSET).applyMatrix4(matrix)
      : new Vector3(box.max.x + CORNER_OFFSET, 0, box.max.z + CORNER_OFFSET)
    corner.y = (box.min.y + box.max.y) / 2
    return { pivot, corner }
  }, [ids, meshEpoch])

  if (!rest) return null
  const active = isDragging && frozenRest.current ? frozenRest.current : rest
  const corner = active.corner

  const onHoverEnter = (event: ThreeEvent<PointerEvent>) => {
    event.stopPropagation()
    setIsHovered(true)
    if (document.body.style.cursor !== 'grabbing') document.body.style.cursor = 'grab'
  }
  const onHoverLeave = (event: ThreeEvent<PointerEvent>) => {
    event.stopPropagation()
    setIsHovered(false)
    if (document.body.style.cursor === 'grab') document.body.style.cursor = ''
  }

  const activate = (event: ThreeEvent<PointerEvent>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    suppressBoxSelectForPointer(event)
    const spatialPointerId = getSpatialPointerId(event.nativeEvent)
    const spatialRay = spatialPointerId ? event.ray.clone() : null
    const pointerTarget = event.object as typeof event.object & {
      releasePointerCapture?: (pointerId: number) => void
      setPointerCapture?: (pointerId: number) => void
    }

    frozenRest.current = { pivot: rest.pivot.clone(), corner: rest.corner.clone() }
    const center = rest.pivot.clone()

    const levelId = useViewer.getState().selection.levelId
    const starts = collectParticipants(ids, useScene.getState().nodes, levelId)
    if (starts.length === 0) return

    // Placements live in the level frame; the world pivot must be converted into
    // it before orbiting positions, or a rotated building displaces the centre.
    // The swept angle is frame-invariant (both frames differ by a constant yaw,
    // which cancels in `angleOf(move) - angleOf(start)`), so it's still measured
    // in world against `center` — keeping the world-space guide overlay correct.
    const localCenter = center.clone().applyMatrix4(levelFrame(levelId).inverse)

    // Horizontal drag plane at the pivot; bearing measured around the pivot.
    const plane = new Plane(new Vector3(0, 1, 0), -center.y)
    const angleOf = (p: Vector3) => Math.atan2(p.z - center.z, p.x - center.x)

    // Wedge radius tracks how far the group spreads from the pivot — sample each
    // participant's anchor point(s).
    let spread = 0
    const reach = (x: number, z: number) => {
      spread = Math.max(spread, Math.hypot(x - localCenter.x, z - localCenter.z))
    }
    for (const s of starts) {
      if (s.kind === 'endpoint') {
        reach(s.start[0], s.start[1])
        reach(s.end[0], s.end[1])
      } else if (s.kind === 'polygon') {
        for (const [x, z] of s.polygon) {
          reach(x, z)
        }
      } else {
        reach(s.position[0], s.position[2])
      }
    }
    const guideRadius = Math.min(Math.max(spread * 0.6, 0.3), 3)

    const ndc = new Vector2()
    const setNDC = (clientX: number, clientY: number) => {
      const rect = gl.domElement.getBoundingClientRect()
      ndc.set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
      )
    }

    if (!spatialRay) {
      setNDC(event.nativeEvent.clientX, event.nativeEvent.clientY)
      raycaster.setFromCamera(ndc, camera)
    }
    const hit = new Vector3()
    if (!intersectSpatialDragPlane(spatialRay ?? raycaster.ray, plane, hit)) return
    const initialAngle = angleOf(hit)
    if (spatialPointerId) pointerTarget.setPointerCapture?.(event.pointerId)

    const applyRay = (session: GroupSession, ray: Ray, free: boolean) => {
      const to = new Vector3()
      if (!intersectSpatialDragPlane(ray, plane, to)) return
      const turn = turnBetween(initialAngle, angleOf(to), !free && isAngleSnapActive())
      const local = to.clone().applyMatrix4(levelFrame(levelId).inverse)
      session.turnTo(turn, [local.x, local.z])
      if (Math.abs(turn) < 0.0087) return setGuide(null)
      const midAngle = initialAngle + turn / 2
      const labelRadius = guideRadius + 0.22
      setGuide({
        center: [center.x, center.y, center.z],
        startAngle: initialAngle,
        endAngle: initialAngle + turn,
        radius: guideRadius,
        labelPos: [
          center.x + Math.cos(midAngle) * labelRadius,
          center.y + 0.02,
          center.z + Math.sin(midAngle) * labelRadius,
        ],
        sweep: Math.abs(turn),
      })
    }
    holdGroup({
      press: event,
      view: VIEW_3D,
      immediate: true,
      // What cannot stand there, or is no longer what was shown, springs back.
      keepsRefused: false,
      spatial: spatialPointerId
        ? { pointerId: spatialPointerId, onMove: (session, ray) => applyRay(session, ray, false) }
        : undefined,
      begin: (onEnd) => {
        const session = beginGroupSession({
          ids,
          levelId,
          label: GROUP_ROTATE_DRAG_LABEL,
          onEnd: () => {
            onEnd()
            if (spatialPointerId) pointerTarget.releasePointerCapture?.(event.pointerId)
            setIsDragging(false)
            setGuide(null)
            frozenRest.current = null
            dragCleanupRef.current = null
          },
        })
        if (!session) return null
        setIsDragging(true)
        dragCleanupRef.current = () => session.cancel('unmount')
        return session
      },
      follow: (session, move, free) => {
        setNDC(move.clientX, move.clientY)
        raycaster.setFromCamera(ndc, camera)
        applyRay(session, raycaster.ray, free)
      },
    })
  }

  return createPortal(
    <>
      {(isHovered || isDragging) && (
        <group position={[corner.x, corner.y, corner.z]}>
          <GuideRing radius={0.2 * scale} y={0} />
        </group>
      )}
      <group position={[corner.x, corner.y, corner.z]}>
        {/* Fat invisible grab target (torus wrapping the arrow). A plain
            default-layer mesh with the standard raycast — the shared
            `InvisibleHandleHitArea` (EDITOR_LAYER + custom raycast) never
            received pointer events in this portalled context: R3F's
            `createPortal` gives the portal root its own fresh `Raycaster`
            (default mask = layer 0 only), so the EDITOR_LAYER enable applied
            to the root raycaster in `custom-camera-controls` never reaches
            it. Harmless render-wise — the material is colorWrite:false /
            depthWrite:false, so nothing leaks into thumbnails or the ink
            pass. A proper fix would enable EDITOR_LAYER on the portal
            raycaster from inside the portal. */}
        <mesh
          frustumCulled={false}
          geometry={hitGeometry}
          material={hitMaterial}
          onPointerDown={activate}
          onPointerEnter={onHoverEnter}
          onPointerLeave={onHoverLeave}
          {...({ pointerEventsOrder: 10 } as Record<string, unknown>)}
          scale={baseScale}
        />
        <mesh
          frustumCulled={false}
          geometry={arrowGeometry}
          material={arrowMaterial}
          onPointerDown={activate}
          onPointerEnter={onHoverEnter}
          onPointerLeave={onHoverLeave}
          {...({ pointerEventsOrder: 10 } as Record<string, unknown>)}
          renderOrder={1010}
          scale={scale}
        />
      </group>
      {guide ? <RotationGuide data={guide} /> : null}
    </>,
    scene,
  )
}

export default GroupRotateHandle
