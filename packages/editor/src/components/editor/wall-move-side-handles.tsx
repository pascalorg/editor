'use client'

import {
  type AnyNodeId,
  getWallBaseElevationForNodes,
  getWallCurveFrameAt,
  getWallEffectiveHeightForNodes,
  isCurvedWall,
  isNativeWall,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { createPortal, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useState } from 'react'
import {
  BufferGeometry,
  Color,
  CylinderGeometry,
  type Object3D,
  OrthographicCamera,
  Plane,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import {
  clearStructuralElevationGuide,
  publishStructuralElevationGuide,
  resolveStructuralElevationSnap,
} from '../../lib/elevation-guides'
import { useRoomHandleDrag, wallPushHandles } from '../../lib/room-handle-drag'
import useEditor, { isGridSnapActive, isMagneticSnapActive } from '../../store/use-editor'
import useInteractionScope, {
  useIsCurveReshape,
  useMovingNode,
} from '../../store/use-interaction-scope'
import { resolveResizeSnapValue } from './handles/resize-snap'
import { type HandleDragControls, useHandleDrag } from './handles/use-handle-drag'
import { ARROW_COLOR, ARROW_HOVER_COLOR, HandleArrow } from './node-arrow-handles'
import { WallPushArrow } from './wall-push-arrow'

const CORNER_DASH_SIZE = 0.1
const CORNER_GAP_SIZE = 0.07
const CORNER_DASH_THICKNESS = 0.006

export function WallMoveSideHandles() {
  const selectedIds = useViewer((state) => state.selection.selectedIds)
  const mode = useEditor((state) => state.mode)
  const isFloorplanHovered = useEditor((state) => state.isFloorplanHovered)
  const movingNode = useMovingNode()
  const isCurveReshape = useIsCurveReshape()
  const isPushing = useRoomHandleDrag((state) => state.drag?.kind === 'push')

  const selectedId = selectedIds.length === 1 ? selectedIds[0] : null
  // A wall's base height, push and pull grips. The rest of its handles are its registry handles.
  const selectedNode = useScene((state) => {
    const node = selectedId ? state.nodes[selectedId as AnyNodeId] : null
    return isNativeWall(node) ? node : null
  })

  const shouldRender =
    Boolean(selectedNode) &&
    !isFloorplanHovered &&
    mode !== 'delete' &&
    !movingNode &&
    !isCurveReshape &&
    !isPushing

  if (!(shouldRender && selectedNode)) return null

  return <WallMoveSideHandlesForWall wall={selectedNode} />
}

function WallMoveSideHandlesForWall({ wall }: { wall: WallNode }) {
  const nodes = useScene((state) => state.nodes)
  // Merge the in-flight drag override so every handle (side-move arrows,
  // height arrow, corner leaders) tracks the live height in real time
  // during a height drag — the scene store stays at the pre-drag value
  // until commit, so reading `wall` alone would freeze them. Same pattern
  // as node-arrow-handles.
  const liveOverride = useLiveNodeOverrides((state) => state.overrides.get(wall.id))
  const effectiveWall = useMemo(
    () => (liveOverride ? ({ ...wall, ...liveOverride } as WallNode) : wall),
    [wall, liveOverride],
  )

  const [levelObject, setLevelObject] = useState<Object3D | null>(() =>
    wall.parentId ? (sceneRegistry.nodes.get(wall.parentId) ?? null) : null,
  )

  useEffect(() => {
    let frameId = 0

    const resolveLevelObject = () => {
      const nextLevelObject = wall.parentId
        ? (sceneRegistry.nodes.get(wall.parentId) ?? null)
        : null
      setLevelObject((currentLevelObject) => {
        if (currentLevelObject === nextLevelObject) {
          return currentLevelObject
        }
        return nextLevelObject
      })

      if (!nextLevelObject) {
        frameId = window.requestAnimationFrame(resolveLevelObject)
      }
    }

    resolveLevelObject()

    return () => {
      if (frameId) {
        window.cancelAnimationFrame(frameId)
      }
    }
  }, [wall.parentId])

  const baseElevation = getWallBaseElevationForNodes(effectiveWall, nodes)
  const handles = useMemo(() => wallPushHandles(effectiveWall, nodes), [effectiveWall, nodes])

  const levelId = wall.parentId
  if (!(levelObject && levelId) || handles.length === 0) return null

  return createPortal(
    <>
      {handles.map((handle) => (
        <WallPushArrow handle={handle} key={handle.key} levelId={levelId} />
      ))}
      <WallBaseElevationHandle
        baseElevation={baseElevation}
        levelObject={levelObject}
        wall={effectiveWall}
      />
    </>,
    levelObject,
  )
}

function buildDashedVerticalGeometry(height: number) {
  if (!(Number.isFinite(height) && height > 0)) return new BufferGeometry()

  // Build each dash as a thin cylinder section so thickness is
  // controllable — native `lineSegments` lock to 1px on WebGL/WebGPU.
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
  const merged =
    dashes.length > 0
      ? (mergeGeometries(dashes, false) ?? new BufferGeometry())
      : new BufferGeometry()
  for (const dash of dashes) dash.dispose()
  return merged
}

function WallBaseElevationHandle({
  wall,
  baseElevation,
  levelObject,
}: {
  wall: WallNode
  baseElevation: number
  levelObject: Object3D
}) {
  const [isHovered, setIsHovered] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const { camera } = useThree()
  const zoom = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  const curveFrame = isCurvedWall(wall) ? getWallCurveFrameAt(wall, 0.5) : null
  const midpoint: [number, number] = curveFrame
    ? [curveFrame.point.x, curveFrame.point.y]
    : [(wall.start[0] + wall.end[0]) / 2, (wall.start[1] + wall.end[1]) / 2]
  const elevationGuideSource = {
    nodeId: wall.id,
    levelId: wall.parentId,
    anchor: midpoint,
  }
  const leaderBottom = Math.min(0, baseElevation)
  const leaderHeight = Math.abs(baseElevation)
  const dashedGeometry = useMemo(
    () => (leaderHeight > 0.0001 ? buildDashedVerticalGeometry(leaderHeight) : null),
    [leaderHeight],
  )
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

  const isActive = isHovered || isDragging
  useEffect(() => {
    dashMaterial.color.set(isActive ? ARROW_HOVER_COLOR : ARROW_COLOR)
  }, [dashMaterial, isActive])
  useEffect(() => () => dashedGeometry?.dispose(), [dashedGeometry])
  useEffect(() => () => dashMaterial.dispose(), [dashMaterial])
  const dragControls = useMemo<HandleDragControls>(
    () => ({
      onStart: () => {},
      onEnd: () => {},
    }),
    [],
  )

  const activateElevationMove = useHandleDrag({
    kind: 'drag',
    cursor: 'ns-resize',
    dragControls,
    handleIndex: 0,
    node: wall,
    rideObject: levelObject,
    setIsDragging,
    onStart: ({ event, initialNode, intersectPlane, nodeId, sceneApi }) => {
      if (!isNativeWall(initialNode)) return null

      levelObject.updateWorldMatrix(true, false)
      const initialBase = getWallBaseElevationForNodes(initialNode, sceneApi.nodes())
      const supportBase = initialBase - (initialNode.supportOffset ?? 0)
      const initialHeight = getWallEffectiveHeightForNodes(initialNode, sceneApi.nodes(), 0)
      const midpointWorld = new Vector3(midpoint[0], initialBase, midpoint[1]).applyMatrix4(
        levelObject.matrixWorld,
      )
      const planeNormal = new Vector3()
        .subVectors(camera.getWorldPosition(new Vector3()), midpointWorld)
        .setY(0)
      if (planeNormal.lengthSq() === 0) return null
      planeNormal.normalize()
      const plane = new Plane().setFromNormalAndCoplanarPoint(planeNormal, midpointWorld)
      const initialHit = new Vector3()
      if (
        !intersectPlane(event.nativeEvent.clientX, event.nativeEvent.clientY, plane, initialHit)
      ) {
        return null
      }
      const initialPointerY = levelObject.worldToLocal(initialHit).y

      return {
        onBegin: () => {
          useInteractionScope.getState().begin({ kind: 'handle-drag', nodeId, handle: 'elevation' })
        },
        onEnd: () => {
          useInteractionScope.getState().endIf((scope) => scope.kind === 'handle-drag')
          clearStructuralElevationGuide(initialNode.id)
        },
        move: ({ event: moveEvent, intersectPlane: intersectMovePlane }) => {
          const hit = new Vector3()
          if (!intersectMovePlane(moveEvent.clientX, moveEvent.clientY, plane, hit)) return null
          const pointerY = levelObject.worldToLocal(hit).y
          const nextBase = resolveResizeSnapValue({
            rawValue: initialBase + pointerY - initialPointerY,
            gridSnapEnabled: true,
            gridSnapActive: isGridSnapActive(),
            gridSnapStep: useEditor.getState().gridSnapStep,
            magneticSnapActive: isMagneticSnapActive(),
            magneticSnap: (value) =>
              resolveStructuralElevationSnap(elevationGuideSource, value, sceneApi.nodes()),
          })
          publishStructuralElevationGuide(elevationGuideSource, nextBase, sceneApi.nodes())
          if (Math.abs(nextBase - initialBase) < 1e-6) {
            return {
              supportOffset: initialNode.supportOffset,
              height: initialNode.height,
            }
          }
          const nextOffset = nextBase - supportBase
          return {
            supportOffset: Math.abs(nextOffset) < 1e-6 ? undefined : nextOffset,
            height: initialHeight,
          }
        },
      }
    },
  })

  return (
    <>
      {dashedGeometry ? (
        <mesh
          frustumCulled={false}
          geometry={dashedGeometry}
          material={dashMaterial}
          position={[midpoint[0], leaderBottom, midpoint[1]]}
          renderOrder={1001}
        />
      ) : null}
      <HandleArrow
        cursor="ns-resize"
        hover={isActive}
        hoverScale={1.25}
        onHoverChange={setIsHovered}
        onPointerDown={activateElevationMove}
        placement={{
          position: [midpoint[0], baseElevation, midpoint[1]],
          baseScale: zoom,
        }}
        shape="tracker"
      />
    </>
  )
}
