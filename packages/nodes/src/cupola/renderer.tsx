'use client'

import {
  type AnyNodeId,
  type CupolaNode,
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
import { buildPlainCupolaGeometry, cupolaMaterialSlots } from './plain-geometry'

/**
 * Cupola renderer. Same transform stack as the box vent — the cupola is
 * parented to a roof-segment, so this reads the segment directly and
 * reproduces the segment-local transform (segment position → rotation →
 * cupola position → slope tilt → cupola yaw → mesh). No animation.
 */
const CupolaRenderer = ({ node: storeNode }: { node: CupolaNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'cupola', ref)
  const handlers = useNodeEvents(storeNode, 'cupola')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const overrides = useLiveNodeOverrides(
    (s) => s.get(storeNode.id as AnyNodeId) as Partial<CupolaNode> | undefined,
  )
  const node: CupolaNode = overrides ? ({ ...storeNode, ...overrides } as CupolaNode) : storeNode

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

  const hasTrim = Boolean(segment && segmentHasTrim(segment))
  const trimKey = hasTrim ? segmentTrimKey(segment) : 'none'
  const pose = useMemo(
    () => (segment ? slopeSeatedSegmentLocalPose(node.position, node.rotation, segment) : null),
    [segment, node.position[0], node.position[1], node.position[2], node.rotation],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const plainResult = useMemo(
    () =>
      buildPlainCupolaGeometry({
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        depsVersion: trimKey,
        deps: hasTrim && segment ? { segment: segment as unknown as JsonValue } : {},
      }),
    [
      node.width,
      node.depth,
      node.height,
      node.roofStyle,
      node.finial,
      hasTrim,
      trimKey,
      hasTrim ? node.position[0] : 0,
      hasTrim ? node.position[1] : 0,
      hasTrim ? node.position[2] : 0,
      hasTrim ? node.rotation : 0,
      hasTrim ? segment : undefined,
      hasTrim ? pose?.quaternion.x : 0,
      hasTrim ? pose?.quaternion.y : 0,
      hasTrim ? pose?.quaternion.z : 0,
      hasTrim ? pose?.quaternion.w : 1,
    ],
  )

  const geometry = usePlainGroupedBuffer(plainResult)
  const materialSlots = useMemo(
    () => cupolaMaterialSlots(node),
    [node.slots, node.material, node.materialPreset],
  )
  const material = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })

  useNotifyBatchOnChange(storeNode.id, Boolean(segment && geometry), [
    geometry,
    material,
    node.visible,
    node.position[0],
    node.position[1],
    node.position[2],
    node.rotation,
    segment?.position?.[0],
    segment?.position?.[1],
    segment?.position?.[2],
    segment?.rotation,
    pose?.quaternion.x,
    pose?.quaternion.y,
    pose?.quaternion.z,
    pose?.quaternion.w,
  ])

  if (!(segment && pose)) return null

  const segPos = segment.position ?? [0, 0, 0]
  const segRotY = segment.rotation ?? 0

  return (
    <group position={segPos} rotation-y={segRotY}>
      <group position={pose.position} quaternion={pose.quaternion} ref={ref} visible={node.visible}>
        {geometry && (
          <mesh
            castShadow
            geometry={geometry}
            material={material}
            name="cupola-surface"
            receiveShadow
            {...handlers}
          />
        )}
      </group>
    </group>
  )
}

export default CupolaRenderer
