'use client'

import { type GutterNode, useRegistry, useScene } from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { segmentHasTrim, segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import { useRoofSeat } from '../shared/use-roof-seat'
import {
  buildPlainGutterGeometry,
  gutterMaterialSlots,
  gutterSegmentLocalPose,
} from './plain-geometry'
import { segmentForGutterTrimClip } from './trim-clip'
import { useGutterRun } from './use-gutter-eave-y'

/**
 * Gutter renderer. Mounts at the eave of the host roof-segment — the
 * gutter hangs level off the eave line (gravity wins; no slope tilt).
 */
const GutterRenderer = ({ node: storeNode }: { node: GutterNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'gutter', ref)
  const handlers = useNodeEvents(storeNode, 'gutter')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const [node, effectiveSegment] = useRoofSeat(storeNode)

  const { mitres, sharedEaveY } = useGutterRun(node, effectiveSegment)

  const clipSegment = segmentForGutterTrimClip(node, effectiveSegment)
  const trimKey = segmentTrimKey(clipSegment)
  const hasTrim = segmentHasTrim(clipSegment)
  const pose = useMemo(
    () => (effectiveSegment ? gutterSegmentLocalPose(node, effectiveSegment, sharedEaveY) : null),
    [effectiveSegment, node, sharedEaveY],
  )
  const outletsKey = JSON.stringify(node.outlets)

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const plainResult = useMemo(
    () =>
      buildPlainGutterGeometry({
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        depsVersion: `${mitres.left}|${mitres.right}|${trimKey}`,
        deps: {
          mitres,
          ...(sharedEaveY !== undefined ? { sharedEaveY } : {}),
          ...(hasTrim && effectiveSegment
            ? { segment: effectiveSegment as unknown as JsonValue }
            : {}),
        },
      }),
    [
      node.length,
      node.size,
      node.thickness,
      node.profile,
      node.endCapLeft,
      node.endCapRight,
      node.hangerStyle,
      node.hangerSpacing,
      node.arc?.centerX,
      node.arc?.centerZ,
      node.arc?.radius,
      outletsKey,
      mitres.left,
      mitres.right,
      hasTrim ? node.position[0] : 0,
      hasTrim ? node.position[2] : 0,
      hasTrim ? node.rotation : 0,
      hasTrim ? pose?.position[1] : 0,
      trimKey,
    ],
  )

  const geometry = usePlainPartBuffer(plainResult.parts[0])
  const materialSlots = useMemo(
    () => gutterMaterialSlots(node),
    [node.slots?.gutter, node.material, node.materialPreset],
  )
  const [material] = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })

  useNotifyBatchOnChange(storeNode.id, Boolean(effectiveSegment && geometry), [
    geometry,
    material,
    node.visible,
    pose?.position[0],
    pose?.position[1],
    pose?.position[2],
    pose?.rotationY,
    effectiveSegment?.position?.[0],
    effectiveSegment?.position?.[1],
    effectiveSegment?.position?.[2],
    effectiveSegment?.rotation,
  ])

  if (!effectiveSegment || !pose) return null

  const segPos = effectiveSegment.position ?? [0, 0, 0]
  const segRotY = effectiveSegment.rotation ?? 0

  return (
    <group position={segPos} rotation-y={segRotY}>
      <group position={pose.position} ref={ref} rotation-y={pose.rotationY} visible={node.visible}>
        {geometry && material && (
          <mesh
            castShadow
            geometry={geometry}
            material={material}
            name="gutter-surface"
            receiveShadow
            {...handlers}
          />
        )}
      </group>
    </group>
  )
}

export default GutterRenderer
