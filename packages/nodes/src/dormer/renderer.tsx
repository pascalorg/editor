'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type DormerNode,
  type DormerWallFace,
  getDormerWallFaceFrame,
  type RoofSegmentNode,
  useLiveNode,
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

function dormerHostInputs(
  nodes: Readonly<Record<string, AnyNode>>,
  overrides: ReadonlyMap<string, Record<string, unknown>>,
  segmentId: string | undefined,
): AnyNode[] {
  const storedHost = segmentId ? nodes[segmentId] : undefined
  if (storedHost?.type !== 'roof-segment') return []
  const host = { ...storedHost, ...overrides.get(storedHost.id) }
  const inputs = new Map<string, AnyNode>([[storedHost.id, storedHost]])
  const includeParent = (segment: RoofSegmentNode) => {
    const parent = segment.parentId ? nodes[segment.parentId] : undefined
    if (parent?.type === 'roof') inputs.set(parent.id, parent)
  }
  includeParent(host)
  // Native pieced-shed surfaces elect neighbors by these stored ownership
  // rules before testing their edges. Other host solids read no joint inputs.
  if (host.roofType === 'shed') {
    const neighbors = host.shedJointNeighborIds
    for (const stored of Object.values(nodes)) {
      if (stored.type !== 'roof-segment' || stored.id === host.id) continue
      const candidate = { ...stored, ...overrides.get(stored.id) }
      if (
        candidate.roofType !== 'shed' ||
        !(
          (host.parentId && candidate.parentId === host.parentId) ||
          (host.shedJointScopeId && candidate.shedJointScopeId === host.shedJointScopeId)
        ) ||
        (neighbors?.length &&
          (candidate.shedJointOwnerId === undefined ||
            !neighbors.includes(candidate.shedJointOwnerId)))
      ) {
        continue
      }
      inputs.set(stored.id, stored)
      includeParent(candidate)
    }
  }
  return [...inputs.values()]
}

const DormerRenderer = ({ node: storeNode }: { node: DormerNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'dormer', ref)
  const handlers = useNodeEvents(storeNode, 'dormer')

  const liveOverrides = useLiveNodeOverrides((state) => state.get(storeNode.id as AnyNodeId))
  const isLiveDrag = !!liveOverrides && Object.keys(liveOverrides).length > 0
  const node = useLiveNode(storeNode)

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

  const roofingNodes = useScene(
    useShallow((state) =>
      dormerHostInputs(state.nodes, useLiveNodeOverrides.getState().overrides, node.roofSegmentId),
    ),
  )
  const roofingOverrides = useLiveNodeOverrides(
    useShallow((state) =>
      Object.fromEntries(
        dormerHostInputs(useScene.getState().nodes, state.overrides, node.roofSegmentId).map(
          (candidate) => [candidate.id, state.overrides.get(candidate.id)],
        ),
      ),
    ),
  )
  const hostNodes = useMemo(
    () =>
      Object.fromEntries(
        roofingNodes.map((candidate) => [
          candidate.id,
          roofingOverrides[candidate.id]
            ? { ...candidate, ...roofingOverrides[candidate.id] }
            : candidate,
        ]),
      ) as Record<string, AnyNode>,
    [roofingNodes, roofingOverrides],
  )
  const hasLiveHostPreview = Object.values(roofingOverrides).some(
    (override) => override !== undefined && Object.keys(override).length > 0,
  )
  const segmentStore = useScene((state) =>
    node.roofSegmentId
      ? (state.nodes[node.roofSegmentId as AnyNodeId] as RoofSegmentNode | undefined)
      : undefined,
  )
  const segment: RoofSegmentNode | undefined = useLiveNode(segmentStore)

  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const detail = isLiveDrag || hasLiveWindowPreview || hasLiveHostPreview ? 'low' : 'high'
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
        hostNodes: hostNodes as unknown as Record<string, JsonValue>,
      },
    })
  }, [
    detail,
    segment,
    hostNodes,
    node.id,
    node.roofType,
    node.shedHighSide,
    node.width,
    node.depth,
    node.height,
    node.roofHeight,
    node.wallSkirtHeight,
    node.flashing,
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
      node.flashing,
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
