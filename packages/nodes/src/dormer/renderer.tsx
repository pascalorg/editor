'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type DormerNode,
  type DormerWallFace,
  getDormerWallFaceFrame,
  type RoofSegmentNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
  type WindowNode,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, NodeRenderer, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { type ReactNode, useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { useShallow } from 'zustand/react/shallow'
import { segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainGroupedBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import { DORMER_GABLE_MATERIAL_INDEX } from './csg-geometry'
import {
  buildPlainDormerGeometry,
  dormerMaterialSlots,
  dormerSegmentLocalPose,
} from './plain-geometry'

const DormerRenderer = ({ node: storeNode }: { node: DormerNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'dormer', ref)
  const handlers = useNodeEvents(storeNode, 'dormer')

  const liveOverrides = useLiveNodeOverrides((state) => state.get(storeNode.id as AnyNodeId))
  const isLiveDrag = !!liveOverrides && Object.keys(liveOverrides).length > 0
  const node = useMemo(
    () => (liveOverrides ? ({ ...storeNode, ...liveOverrides } as DormerNode) : storeNode),
    [storeNode, liveOverrides],
  )

  const childNodes = useScene(
    useShallow((state) =>
      (node.children ?? [])
        .map((childId) => state.nodes[childId as AnyNodeId])
        .filter((child): child is AnyNode => child !== undefined),
    ),
  )
  const hostedWindowNodes = useMemo(
    () => childNodes.filter((child): child is WindowNode => child.type === 'window'),
    [childNodes],
  )
  const hostedWindowIds = useMemo(
    () => hostedWindowNodes.map((window) => window.id),
    [hostedWindowNodes],
  )
  const liveWindowOverrides = useLiveNodeOverrides(
    useShallow((state) => hostedWindowIds.map((windowId) => state.overrides.get(windowId))),
  )
  const hostedWindows = useMemo(
    () =>
      hostedWindowNodes.map((window, index) => {
        const override = liveWindowOverrides[index]
        return override ? ({ ...window, ...override } as WindowNode) : window
      }),
    [hostedWindowNodes, liveWindowOverrides],
  )
  const hasLiveWindowPreview = liveWindowOverrides.some((override) => override !== undefined)

  const segmentStore = useScene((state) =>
    node.roofSegmentId
      ? (state.nodes[node.roofSegmentId as AnyNodeId] as RoofSegmentNode | undefined)
      : undefined,
  )
  const segmentOverrides = useLiveNodeOverrides((s) =>
    node.roofSegmentId
      ? (s.get(node.roofSegmentId as AnyNodeId) as Partial<RoofSegmentNode> | undefined)
      : undefined,
  )
  const segment = useMemo<RoofSegmentNode | undefined>(
    () =>
      segmentStore
        ? segmentOverrides
          ? ({ ...segmentStore, ...segmentOverrides } as RoofSegmentNode)
          : segmentStore
        : undefined,
    [segmentStore, segmentOverrides],
  )

  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const detail = isLiveDrag || hasLiveWindowPreview ? 'low' : 'high'
  const trimKey = segmentTrimKey(segment)

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const plainResult = useMemo(() => {
    if (!segment) return null
    return buildPlainDormerGeometry({
      node,
      detail,
      depsVersion: trimKey,
      deps: {
        segment: segment as unknown as JsonValue,
        windows: hostedWindows as unknown as readonly JsonValue[],
      },
    })
  }, [
    detail,
    segment,
    node.id,
    node.roofType,
    node.shedHighSide,
    node.width,
    node.depth,
    node.height,
    node.roofHeight,
    node.wallSkirtHeight,
    node.position[0],
    node.position[1],
    node.position[2],
    node.rotation,
    hostedWindows,
    trimKey,
  ])

  const geometry = usePlainGroupedBuffer(plainResult)
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the appearance fields so shape-only edits keep resolved slots stable.
  const materialSlots = useMemo(
    () => dormerMaterialSlots(node),
    [
      node.material,
      node.materialPreset,
      node.topMaterial,
      node.topMaterialPreset,
      node.sideMaterial,
      node.sideMaterialPreset,
      node.wallMaterial,
      node.wallMaterialPreset,
    ],
  )
  const material = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })

  const pose = useMemo(
    () => dormerSegmentLocalPose(node),
    [node.position[0], node.position[1], node.position[2], node.rotation],
  )

  useNotifyBatchOnChange(storeNode.id, Boolean(segment && geometry), [
    geometry,
    material,
    node.visible,
    pose.position[0],
    pose.position[1],
    pose.position[2],
    pose.rotationY,
    segment?.position?.[0],
    segment?.position?.[1],
    segment?.position?.[2],
    segment?.rotation,
  ])

  if (!segment) return null

  return (
    <group position={segment.position} rotation-y={segment.rotation ?? 0} visible={node.visible}>
      <group position={pose.position} ref={ref} rotation-y={pose.rotationY}>
        {geometry && (
          <mesh
            castShadow
            geometry={geometry}
            material={material}
            name="dormer-body"
            receiveShadow
            {...handlers}
          />
        )}
        {hostedWindows.map((window) => (
          <DormerWindowHostFrame
            dormer={node}
            face={window.dormerFace ?? 'front'}
            key={`${node.id}:${window.id}`}
          >
            <NodeRenderer nodeId={window.id} />
          </DormerWindowHostFrame>
        ))}
      </group>
    </group>
  )
}

function DormerWindowHostFrame({
  dormer,
  face,
  children,
}: {
  dormer: DormerNode
  face: DormerWallFace
  children: ReactNode
}) {
  const frame = getDormerWallFaceFrame(dormer, face)
  return (
    <group position={frame.origin} rotation-y={frame.yaw}>
      {children}
    </group>
  )
}

export { DORMER_GABLE_MATERIAL_INDEX }

export default DormerRenderer
