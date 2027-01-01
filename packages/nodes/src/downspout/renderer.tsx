'use client'
import {
  type AnyNodeId,
  type DownspoutNode,
  downspoutMount,
  type GutterNode,
  type RoofSegmentNode,
  resolveGutterOutletById,
  useDrawnOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { useGutterEaveY } from '../gutter/use-gutter-eave-y'
import { segmentHasTrim, segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import {
  buildPlainDownspoutGeometry,
  downspoutMaterialSlots,
  downspoutSegmentLocalPose,
} from './plain-geometry'
import { computeDownspoutRouting } from './routing'

/**
 * Downspout renderer. Mount chain mirrors the gutter's, then places the
 * registered ref at the outlet's segment-local pose so `NodeArrowHandles`
 * reads downspout-local coords directly.
 */
const DownspoutRenderer = ({ node: storeNode }: { node: DownspoutNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'downspout', ref)
  const handlers = useNodeEvents(storeNode, 'downspout')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const overrides = useDrawnOverrides(
    (s) => s.get(storeNode.id as AnyNodeId) as Partial<DownspoutNode> | undefined,
  )
  const node: DownspoutNode = overrides
    ? ({ ...storeNode, ...overrides } as DownspoutNode)
    : storeNode

  const { gutterId, outletId } = downspoutMount(node)
  const gutter = useScene((s) =>
    gutterId ? (s.nodes[gutterId as AnyNodeId] as GutterNode | undefined) : undefined,
  )
  const gutterOverrides = useDrawnOverrides((s) =>
    gutterId ? (s.get(gutterId as AnyNodeId) as Partial<GutterNode> | undefined) : undefined,
  )
  const effectiveGutter: GutterNode | undefined = gutter
    ? gutterOverrides
      ? ({ ...gutter, ...gutterOverrides } as GutterNode)
      : gutter
    : undefined

  const segment = useScene((s) =>
    effectiveGutter?.roofSegmentId
      ? (s.nodes[effectiveGutter.roofSegmentId as AnyNodeId] as RoofSegmentNode | undefined)
      : undefined,
  )
  const segmentOverrides = useDrawnOverrides((s) =>
    effectiveGutter?.roofSegmentId
      ? (s.get(effectiveGutter.roofSegmentId as AnyNodeId) as Partial<RoofSegmentNode> | undefined)
      : undefined,
  )
  const effectiveSegment: RoofSegmentNode | undefined = segment
    ? segmentOverrides
      ? ({ ...segment, ...segmentOverrides } as RoofSegmentNode)
      : segment
    : undefined

  const outletsKey = effectiveGutter ? JSON.stringify(effectiveGutter.outlets) : undefined
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const routing = useMemo(
    () =>
      effectiveGutter && effectiveSegment
        ? computeDownspoutRouting(effectiveGutter, effectiveSegment, outletId)
        : null,
    [
      effectiveGutter?.profile,
      effectiveGutter?.size,
      outletsKey,
      effectiveSegment?.overhang,
      outletId,
    ],
  )

  const outlet = useMemo(
    () => (effectiveGutter ? resolveGutterOutletById(effectiveGutter, outletId) : null),
    [effectiveGutter, outletId],
  )
  const sharedEaveY = useGutterEaveY(effectiveGutter, effectiveSegment)
  const pose = useMemo(
    () =>
      effectiveGutter && effectiveSegment && outlet
        ? downspoutSegmentLocalPose(effectiveGutter, effectiveSegment, outlet, sharedEaveY)
        : null,
    [effectiveGutter, effectiveSegment, outlet, sharedEaveY],
  )

  const trimKey = segmentTrimKey(effectiveSegment)
  const hasTrim = segmentHasTrim(effectiveSegment)

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const plainResult = useMemo(
    () =>
      buildPlainDownspoutGeometry({
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        depsVersion: trimKey,
        deps: {
          routing: (routing ?? null) as unknown as JsonValue | null,
          ...(hasTrim && effectiveSegment && effectiveGutter && outlet
            ? {
                segment: effectiveSegment as unknown as JsonValue,
                gutter: effectiveGutter as unknown as JsonValue,
                outlet: { x: outlet.x, y: outlet.y, z: outlet.z },
                ...(sharedEaveY !== undefined ? { sharedEaveY } : {}),
              }
            : {}),
        },
      }),
    [
      node.length,
      node.diameter,
      node.standoff,
      node.shape,
      node.strapStyle,
      node.strapSpacing,
      node.terminal,
      routing,
      hasTrim ? pose?.position[0] : 0,
      hasTrim ? pose?.position[1] : 0,
      hasTrim ? pose?.position[2] : 0,
      hasTrim ? pose?.rotationY : 0,
      trimKey,
    ],
  )

  const geometry = usePlainPartBuffer(plainResult.parts[0])
  const materialSlots = useMemo(
    () => downspoutMaterialSlots(node),
    [node.slots?.surface, node.material, node.materialPreset],
  )
  const [material] = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })

  useNotifyBatchOnChange(
    storeNode.id,
    Boolean(effectiveGutter && effectiveSegment && pose && geometry),
    [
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
    ],
  )

  if (!effectiveGutter || !effectiveSegment || !pose) return null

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
            name="downspout-surface"
            receiveShadow
            {...handlers}
          />
        )}
      </group>
    </group>
  )
}

export default DownspoutRenderer
