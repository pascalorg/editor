'use client'

import {
  type AnyNodeId,
  type BoxVentNode,
  type RoofSegmentNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { slopeSeatedSegmentLocalPose } from '../shared/roof-accessory-plain'
import { segmentHasTrim, segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainGroupedBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import { boxVentMaterialSlots, buildPlainBoxVentGeometry } from './plain-geometry'

/**
 * Box vent renderer. Builds geometry through the plain-buffer contract and
 * resolves paint slots through the viewer's cached material library.
 */
const BoxVentRenderer = ({ node: storeNode }: { node: BoxVentNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'box-vent', ref)
  const handlers = useNodeEvents(storeNode, 'box-vent')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const overrides = useLiveNodeOverrides(
    (s) => s.get(storeNode.id as AnyNodeId) as Partial<BoxVentNode> | undefined,
  )
  const node: BoxVentNode = overrides ? ({ ...storeNode, ...overrides } as BoxVentNode) : storeNode

  const segment = useScene((state) =>
    node.roofSegmentId
      ? (state.nodes[node.roofSegmentId as AnyNodeId] as RoofSegmentNode | undefined)
      : undefined,
  )
  const segmentOverrides = useLiveNodeOverrides((s) =>
    node.roofSegmentId
      ? (s.get(node.roofSegmentId as AnyNodeId) as Partial<RoofSegmentNode> | undefined)
      : undefined,
  )
  const effectiveSegment: RoofSegmentNode | undefined = segment
    ? segmentOverrides
      ? ({ ...segment, ...segmentOverrides } as RoofSegmentNode)
      : segment
    : undefined

  const hasTrim = Boolean(effectiveSegment && segmentHasTrim(effectiveSegment))
  const trimKey = hasTrim ? segmentTrimKey(effectiveSegment) : 'none'

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps list shape inputs (and trim inputs only when host segment has trim) so paint edits never rebuild vertices.
  const plainResult = useMemo(
    () =>
      buildPlainBoxVentGeometry({
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        deps: hasTrim ? { segment: effectiveSegment as unknown as JsonValue } : {},
        depsVersion: trimKey,
      }),
    [
      node.style,
      node.width,
      node.depth,
      node.height,
      node.hoodOverhang,
      node.topTaper,
      node.capHeight,
      node.capGap,
      node.domeCurvature,
      node.baseInset,
      node.baseHeight,
      node.cornerBevel,
      hasTrim,
      trimKey,
      hasTrim ? node.position[0] : 0,
      hasTrim ? node.position[1] : 0,
      hasTrim ? node.position[2] : 0,
      hasTrim ? node.rotation : 0,
      hasTrim ? effectiveSegment : undefined,
    ],
  )
  const geometry = usePlainGroupedBuffer(plainResult)

  const materialSlots = useMemo(
    () => boxVentMaterialSlots(node),
    [node.slots, node.material, node.materialPreset],
  )
  const materials = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })

  const pose = useMemo(
    () =>
      effectiveSegment
        ? slopeSeatedSegmentLocalPose(node.position, node.rotation, effectiveSegment)
        : null,
    [effectiveSegment, node.position[0], node.position[1], node.position[2], node.rotation],
  )

  const segPos = effectiveSegment?.position ?? [0, 0, 0]
  const segRotY = effectiveSegment?.rotation ?? 0
  const poseKey = pose
    ? `${segPos.join(',')}|${segRotY}|${pose.position.join(',')}|${pose.quaternion.toArray().join(',')}|${node.visible !== false}`
    : 'none'
  useNotifyBatchOnChange(storeNode.id, Boolean(effectiveSegment && geometry && pose), [
    geometry,
    materials[0],
    materials[1],
    poseKey,
  ])

  if (!effectiveSegment || !pose) return null

  return (
    <group position={segPos} rotation-y={segRotY}>
      <group position={pose.position} quaternion={pose.quaternion} ref={ref} visible={node.visible}>
        {geometry && (
          <mesh
            castShadow
            geometry={geometry}
            material={materials}
            name="box-vent-surface"
            receiveShadow
            {...handlers}
          />
        )}
      </group>
    </group>
  )
}

export default BoxVentRenderer
