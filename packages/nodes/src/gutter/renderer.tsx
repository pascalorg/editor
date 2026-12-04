'use client'

import {
  type AnyNodeId,
  type GutterNode,
  type RoofSegmentNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { type ColorPreset, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { useShallow } from 'zustand/react/shallow'
import { segmentHasTrim, segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import { computeGutterMitres, type GutterWithSegment, NO_MITRES } from './corner-mitre'
import { computeSharedEaveY } from './eave-align'
import {
  buildPlainGutterGeometry,
  gutterMaterialSlots,
  gutterSegmentLocalPose,
  leanToJointMitres,
} from './plain-geometry'
import { segmentForGutterTrimClip } from './trim-clip'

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

  const overrides = useLiveNodeOverrides(
    (s) => s.get(storeNode.id as AnyNodeId) as Partial<GutterNode> | undefined,
  )
  const node: GutterNode = overrides ? ({ ...storeNode, ...overrides } as GutterNode) : storeNode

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

  const mitreNodes = useScene(
    useShallow((state) => {
      const segmentId = node.roofSegmentId as AnyNodeId | undefined
      const seg = segmentId ? (state.nodes[segmentId] as RoofSegmentNode | undefined) : undefined
      const roofId = seg?.parentId as AnyNodeId | undefined
      const roof = roofId
        ? (state.nodes[roofId] as { children?: readonly string[] } | undefined)
        : undefined
      if (!roof) return [] as (GutterNode | RoofSegmentNode)[]
      const out: (GutterNode | RoofSegmentNode)[] = []
      const managedByLeanTo =
        typeof (node.metadata as Record<string, unknown> | undefined)?.managedByLeanTo === 'string'
          ? ((node.metadata as Record<string, unknown>).managedByLeanTo as string)
          : null
      for (const sid of roof.children ?? []) {
        const s = state.nodes[sid as AnyNodeId]
        if (s?.type !== 'roof-segment') continue
        out.push(s as RoofSegmentNode)
        for (const gid of (s as RoofSegmentNode).children ?? []) {
          const g = state.nodes[gid as AnyNodeId]
          if (g?.type === 'gutter' && g.id !== storeNode.id) out.push(g as GutterNode)
        }
      }
      if (managedByLeanTo) {
        for (const candidate of Object.values(state.nodes)) {
          if (candidate?.type !== 'gutter' || candidate.id === storeNode.id) continue
          const candidateMetadata = candidate.metadata as Record<string, unknown> | undefined
          if (typeof candidateMetadata?.managedByLeanTo !== 'string') continue
          const seg2 = candidate.roofSegmentId
            ? (state.nodes[candidate.roofSegmentId as AnyNodeId] as RoofSegmentNode | undefined)
            : undefined
          if (!seg2 || out.some((entry) => entry.id === seg2.id)) continue
          out.push(seg2, candidate as GutterNode)
        }
      }
      return out
    }),
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const { mitres, sharedEaveY } = useMemo(() => {
    if (!effectiveSegment) return { mitres: NO_MITRES, sharedEaveY: undefined }
    const segById = new Map<string, RoofSegmentNode>()
    for (const n of mitreNodes) {
      if (n.type === 'roof-segment') segById.set(n.id, n as RoofSegmentNode)
    }
    const siblings: GutterWithSegment[] = []
    for (const n of mitreNodes) {
      if (n.type !== 'gutter') continue
      const g = n as GutterNode
      const seg = g.roofSegmentId ? segById.get(g.roofSegmentId) : undefined
      if (seg) siblings.push({ gutter: g, segment: seg })
    }
    return {
      mitres: computeGutterMitres(node, effectiveSegment, siblings),
      sharedEaveY: computeSharedEaveY(
        node,
        effectiveSegment,
        siblings as unknown as Parameters<typeof computeSharedEaveY>[2],
      ),
    }
  }, [
    node.position[0],
    node.position[1],
    node.position[2],
    node.rotation,
    node.length,
    effectiveSegment?.position?.[0],
    effectiveSegment?.position?.[2],
    effectiveSegment?.rotation,
    effectiveSegment?.wallHeight,
    effectiveSegment?.overhang,
    effectiveSegment?.pitch,
    effectiveSegment?.roofType,
    mitreNodes,
  ])
  const jointMitres = leanToJointMitres(node)
  const renderedMitres = {
    left: jointMitres.left || mitres.left,
    right: jointMitres.right || mitres.right,
  }

  const clipSegment = segmentForGutterTrimClip(node, effectiveSegment)
  const trimKey = segmentTrimKey(clipSegment)
  const hasTrim = segmentHasTrim(clipSegment)
  const pose = useMemo(
    () => (effectiveSegment ? gutterSegmentLocalPose(node, effectiveSegment, sharedEaveY) : null),
    [effectiveSegment, node.position[0], node.position[2], node.rotation, sharedEaveY],
  )
  const outletsKey = JSON.stringify(node.outlets)

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const plainResult = useMemo(
    () =>
      buildPlainGutterGeometry({
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        depsVersion: `${renderedMitres.left}|${renderedMitres.right}|${trimKey}`,
        deps: {
          mitres: renderedMitres,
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
      renderedMitres.left,
      renderedMitres.right,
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

  useNotifyBatchOnChange(storeNode.id, Boolean(segment && effectiveSegment && geometry), [
    geometry,
    material,
    node.visible,
    pose?.position[0],
    pose?.position[1],
    pose?.position[2],
    pose?.rotationY,
    segment?.position?.[0],
    segment?.position?.[1],
    segment?.position?.[2],
    segment?.rotation,
  ])

  if (!segment || !effectiveSegment || !pose) return null

  const segPos = segment.position ?? [0, 0, 0]
  const segRotY = segment.rotation ?? 0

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
