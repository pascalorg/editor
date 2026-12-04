'use client'

import {
  type AnyNodeId,
  type RoofSegmentNode,
  type SolarPanelNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { segmentHasTrim, segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainGroupedBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import {
  buildPlainSolarPanelGeometry,
  solarPanelMaterialSlots,
  solarPanelSegmentLocalPose,
} from './plain-geometry'

/**
 * Solar panel renderer. Geometry crosses the plain-buffer contract and
 * material slots resolve through the viewer's cached material library
 * (including the procedural photovoltaic cell texture). The surface pose
 * derives live from the host roof segment (including in-flight overrides).
 */
const SolarPanelRenderer = ({ node: storeNode }: { node: SolarPanelNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'solar-panel', ref)
  const handlers = useNodeEvents(storeNode, 'solar-panel')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const overrides = useLiveNodeOverrides(
    (s) => s.get(storeNode.id) as Partial<SolarPanelNode> | undefined,
  )
  const node = overrides ? ({ ...storeNode, ...overrides } as SolarPanelNode) : storeNode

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
      buildPlainSolarPanelGeometry({
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        deps: hasTrim ? { segment: effectiveSegment as unknown as JsonValue } : {},
        depsVersion: trimKey,
      }),
    [
      node.rows,
      node.columns,
      node.panelWidth,
      node.panelHeight,
      node.gapX,
      node.gapY,
      node.frameThickness,
      node.frameDepth,
      node.standoffHeight,
      hasTrim,
      trimKey,
      hasTrim ? node.position[0] : 0,
      hasTrim ? node.position[2] : 0,
      hasTrim ? node.rotation : 0,
      hasTrim ? node.mountingType : 'flush',
      hasTrim ? node.tiltAngle : 0,
      hasTrim ? effectiveSegment : undefined,
    ],
  )

  const geometry = usePlainGroupedBuffer(plainResult)

  const materialSlots = useMemo(
    () => solarPanelMaterialSlots(node),
    [node.material, node.materialPreset, node.panelMaterial, node.panelMaterialPreset],
  )
  const materials = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: recompute surface pose when host segment or panel placement changes.
  const pose = useMemo(
    () => (effectiveSegment ? solarPanelSegmentLocalPose(node, effectiveSegment) : null),
    [
      effectiveSegment,
      node.position[0],
      node.position[2],
      node.rotation,
      node.mountingType,
      node.tiltAngle,
    ],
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
            name="solar-panel-surface"
            receiveShadow
            {...handlers}
          />
        )}
      </group>
    </group>
  )
}

export default SolarPanelRenderer
