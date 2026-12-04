'use client'

import {
  type AnyNodeId,
  normalizeRoofSegmentTrim,
  type RidgeVentNode,
  type RoofNode,
  type RoofSegmentNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useMemo, useRef } from 'react'
import type * as THREE from 'three'
import {
  useNotifyBatchOnChange,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import {
  buildPlainRidgeVentGeometry,
  ridgeVentMaterialSlots,
  ridgeVentSegmentLocalPose,
} from './plain-geometry'

function ridgeVentSegmentGeometryKey(segment: RoofSegmentNode | undefined): string {
  if (!segment) return 'none'
  const trim = normalizeRoofSegmentTrim(segment)
  return [
    segment.roofType,
    segment.width,
    segment.depth,
    segment.wallHeight,
    segment.pitch,
    segment.wallThickness,
    segment.deckThickness,
    segment.overhang,
    segment.gableOverhang,
    segment.shingleThickness,
    segment.gambrelLowerWidthRatio,
    segment.gambrelLowerHeightRatio,
    segment.mansardSteepWidthRatio,
    segment.mansardSteepHeightRatio,
    segment.dutchHipWidthRatio,
    segment.dutchHipHeightRatio,
    trim.left,
    trim.right,
    trim.front,
    trim.back,
    trim.frontLeft,
    trim.frontRight,
    trim.backLeft,
    trim.backRight,
    trim.frontLeftX,
    trim.frontLeftZ,
    trim.frontRightX,
    trim.frontRightZ,
    trim.backLeftX,
    trim.backLeftZ,
    trim.backRightX,
    trim.backRightZ,
  ].join('|')
}

/**
 * Ridge vent renderer. Sits along the ridge of a roof segment, crossing the
 * plain-buffer seam and resolving cached materials through the viewer library.
 */
const RidgeVentRenderer = ({ node: storeNode }: { node: RidgeVentNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'ridge-vent', ref)
  const handlers = useNodeEvents(storeNode, 'ridge-vent')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)

  const overrides = useLiveNodeOverrides(
    (s) => s.get(storeNode.id as AnyNodeId) as Partial<RidgeVentNode> | undefined,
  )
  const node: RidgeVentNode = overrides
    ? ({ ...storeNode, ...overrides } as RidgeVentNode)
    : storeNode
  const nodePosition = node.position ?? [0, 0, 0]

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
  const segment: RoofSegmentNode | undefined = segmentStore
    ? segmentOverrides
      ? ({ ...segmentStore, ...segmentOverrides } as RoofSegmentNode)
      : segmentStore
    : undefined
  const parentRoof = useScene((state) =>
    segmentStore?.parentId
      ? (state.nodes[segmentStore.parentId as AnyNodeId] as RoofNode | undefined)
      : undefined,
  )
  const sceneMaterials = useScene((state) => state.materials)
  const segmentGeometryKey = ridgeVentSegmentGeometryKey(segment)

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps capture the shape and segment-geometry inputs so paint changes never rebuild buffers.
  const plainResult = useMemo(
    () =>
      segment
        ? buildPlainRidgeVentGeometry({
            node,
            // i18n-ignore: geometry detail level, not display copy
            detail: 'high',
            deps: {
              segment: segment as unknown as JsonValue,
              parentRoof: parentRoof as unknown as JsonValue,
            },
            depsVersion: segmentGeometryKey,
          })
        : null,
    [
      node.length,
      node.width,
      node.height,
      node.style,
      node.endCaps,
      node.rotation,
      nodePosition[0],
      nodePosition[1],
      nodePosition[2],
      segmentGeometryKey,
      segment,
    ],
  )
  const geometry = usePlainPartBuffer(plainResult?.parts[0])

  const materialSlots = useMemo(
    () => ridgeVentMaterialSlots(node, segment, parentRoof),
    [node, segment, parentRoof],
  )
  const materials = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })
  const material = materials[0]

  // biome-ignore lint/correctness/useExhaustiveDependencies: recompute ridge pose when segment or vent placement changes.
  const pose = useMemo(
    () => (segment ? ridgeVentSegmentLocalPose(node, segment) : null),
    [segment, nodePosition[0], nodePosition[1], nodePosition[2], node.rotation],
  )

  const segPos = segment?.position ?? [0, 0, 0]
  const segRotY = segment?.rotation ?? 0
  const poseKey = pose
    ? `${segPos.join(',')}|${segRotY}|${pose.position.join(',')}|${pose.rotationY}|${node.visible !== false}`
    : 'none'
  useNotifyBatchOnChange(storeNode.id, Boolean(segment && geometry && pose && material), [
    geometry,
    material,
    poseKey,
  ])

  if (!segment || !pose) return null

  return (
    <group position={segPos} rotation-y={segRotY}>
      <group position={pose.position} ref={ref} rotation-y={pose.rotationY} visible={node.visible}>
        {geometry && material && (
          <mesh
            castShadow
            geometry={geometry}
            material={material}
            name="ridge-vent-surface"
            receiveShadow
            {...handlers}
          />
        )}
      </group>
    </group>
  )
}

export default RidgeVentRenderer
