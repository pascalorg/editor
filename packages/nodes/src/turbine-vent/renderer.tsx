'use client'

import {
  type AnyNodeId,
  type RoofSegmentNode,
  type TurbineVentNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { slopeSeatedSegmentLocalPose } from '../shared/roof-accessory-plain'
import { segmentHasTrim, segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import {
  buildPlainTurbineVentGeometry,
  turbineVentMaterialSlots,
  turbineVentNeckHeight,
} from './plain-geometry'

/**
 * Turbine vent renderer. Splits into static base and optionally spinning head
 * leased from the plain-buffer cache; paused turbines (`spinSpeed === 0`)
 * batch statically while spinning turbines draw themselves.
 */
const TurbineVentRenderer = ({ node: storeNode }: { node: TurbineVentNode }) => {
  const ref = useRef<THREE.Group>(null!)
  const headRef = useRef<THREE.Group>(null)
  useRegistry(storeNode.id, 'turbine-vent', ref)
  const handlers = useNodeEvents(storeNode, 'turbine-vent')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const overrides = useLiveNodeOverrides(
    (s) => s.get(storeNode.id as AnyNodeId) as Partial<TurbineVentNode> | undefined,
  )
  const node: TurbineVentNode = overrides
    ? ({ ...storeNode, ...overrides } as TurbineVentNode)
    : storeNode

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

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps list shape inputs (and trim inputs only when host segment has trim) so paint/spin edits never rebuild vertices.
  const plainResult = useMemo(
    () =>
      buildPlainTurbineVentGeometry({
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        deps: hasTrim ? { segment: effectiveSegment as unknown as JsonValue } : {},
        depsVersion: trimKey,
      }),
    [
      node.style,
      node.diameter,
      node.height,
      node.neckHeight,
      node.baseOverhang,
      node.vaneCount,
      hasTrim,
      trimKey,
      hasTrim ? node.position[0] : 0,
      hasTrim ? node.position[1] : 0,
      hasTrim ? node.position[2] : 0,
      hasTrim ? node.rotation : 0,
      hasTrim ? effectiveSegment : undefined,
    ],
  )
  const basePart = plainResult.parts.find((part) => part.partId === 'base')
  const headPart = plainResult.parts.find((part) => part.partId === 'head')
  const baseGeometry = usePlainPartBuffer(basePart)
  const headGeometry = usePlainPartBuffer(headPart)

  const spin = node.spinSpeed ?? 0
  useFrame((_, delta) => {
    if (headRef.current && spin !== 0) {
      headRef.current.rotation.y += spin * delta
    }
  })

  const materialSlots = useMemo(
    () => turbineVentMaterialSlots(node),
    [node.slots, node.material, node.materialPreset],
  )
  const [baseMaterial, headMaterial] = usePlainSlotMaterials(materialSlots, {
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

  const neckH = turbineVentNeckHeight(node)
  const segPos = effectiveSegment?.position ?? [0, 0, 0]
  const segRotY = effectiveSegment?.rotation ?? 0
  const poseKey = pose
    ? `${segPos.join(',')}|${segRotY}|${pose.position.join(',')}|${pose.quaternion.toArray().join(',')}|${neckH}|${spin !== 0}|${node.visible !== false}`
    : 'none'
  useNotifyBatchOnChange(
    storeNode.id,
    Boolean(effectiveSegment && (baseGeometry || headGeometry) && pose),
    [baseGeometry, headGeometry, baseMaterial, headMaterial, poseKey],
  )

  if (!effectiveSegment || !pose) return null

  return (
    <group position={segPos} rotation-y={segRotY}>
      <group position={pose.position} quaternion={pose.quaternion} ref={ref} visible={node.visible}>
        {baseGeometry && baseMaterial && (
          <mesh
            castShadow
            geometry={baseGeometry}
            material={baseMaterial}
            name="turbine-vent-base"
            receiveShadow
            {...handlers}
          />
        )}
        <group position={[0, neckH, 0]} ref={headRef}>
          {headGeometry && headMaterial && (
            <mesh
              castShadow
              geometry={headGeometry}
              material={headMaterial}
              name="turbine-vent-head"
              receiveShadow
              {...handlers}
            />
          )}
        </group>
      </group>
    </group>
  )
}

export default TurbineVentRenderer
