'use client'

import {
  type AnyNodeId,
  type ChimneyNode,
  type RoofSegmentNode,
  useLiveNodeOverrides,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { JsonValue, PlainGeometryResult, PlainMeshPart } from '@pascal-app/core/geometry'
import {
  type ColorPreset,
  getRoofSegmentBrushes,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { useEffect, useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { segmentTrimKey } from '../shared/segment-trim-clip'
import {
  useNotifyBatchOnChange,
  usePlainGroupedBuffer,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import {
  buildChimneyPlainResult,
  chimneyMaterialSlots,
  chimneySegmentLocalPose,
} from './plain-geometry'

function sliceGroupedPiece(
  result: PlainGeometryResult | null,
  pieceName: 'chimney-body' | 'chimney-cap' | 'chimney-flues',
): PlainGeometryResult | null {
  if (!result) return null
  const parts = result.parts.filter((part) => part.name === pieceName)
  if (parts.length === 0) return null
  return {
    ...result,
    parts,
    geometryHash: parts
      .map((part) => `${part.materialSlot}:${part.bufferHash ?? part.partId}`)
      .join('|'),
  }
}

function findSinglePiece(
  result: PlainGeometryResult | null,
  pieceName: 'chimney-cricket' | 'chimney-bands',
): PlainMeshPart | undefined {
  return result?.parts.find((part) => part.name === pieceName)
}

/**
 * Chimney renderer. Reads the parent roof-segment so the body height
 * is derived from `segment.wallHeight + roofHeight + node.heightAboveRidge`.
 */
const ChimneyRenderer = ({ node: storeNode }: { node: ChimneyNode }) => {
  const ref = useRef<THREE.Group>(null!)
  useRegistry(storeNode.id, 'chimney', ref)
  const handlers = useNodeEvents(storeNode, 'chimney')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset: ColorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const sceneMaterials = useScene((s) => s.materials)

  const overrides = useLiveNodeOverrides(
    (state) => state.get(storeNode.id as AnyNodeId) as Partial<ChimneyNode> | undefined,
  )
  const node = useMemo<ChimneyNode>(
    () => (overrides ? { ...storeNode, ...overrides } : storeNode),
    [storeNode, overrides],
  )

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
  const brushSegment = useMemo<RoofSegmentNode | undefined>(() => {
    if (!segmentStore) return undefined
    if (!segmentOverrides) return segmentStore
    const { trim: _trim, ...nonTrimOverrides } = segmentOverrides
    return Object.keys(nonTrimOverrides).length > 0
      ? ({ ...segmentStore, ...nonTrimOverrides } as RoofSegmentNode)
      : segmentStore
  }, [segmentStore, segmentOverrides])

  // Segment brushes survive chimney slider drags and trim-only roof drags (which don't alter untrimmed brushes).
  const segmentBrushes = useMemo(
    () => (brushSegment ? getRoofSegmentBrushes(brushSegment) : null),
    [brushSegment],
  )
  useEffect(
    () => () => {
      if (segmentBrushes) {
        segmentBrushes.deckSlab.geometry.dispose()
        segmentBrushes.shinSlab.geometry.dispose()
        segmentBrushes.wallBrush.geometry.dispose()
        segmentBrushes.innerBrush.geometry.dispose()
      }
    },
    [segmentBrushes],
  )

  const {
    material: _material,
    materialPreset: _materialPreset,
    topMaterial: _topMaterial,
    topMaterialPreset: _topMaterialPreset,
    visible: _visible,
    name: _name,
    metadata: _metadata,
    ...shapeFields
  } = node
  const shapeKey = JSON.stringify(shapeFields)
  const trimKey = segmentTrimKey(segment)

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on serialized shape fields + segment/brushes so paint-only edits skip CSG rebuilds.
  const plainResult = useMemo(() => {
    if (!segment) return null
    return buildChimneyPlainResult(
      {
        node,
        // i18n-ignore: geometry detail level, not display copy
        detail: 'high',
        depsVersion: trimKey,
        deps: { segment: segment as unknown as JsonValue },
      },
      segmentBrushes ?? undefined,
    )
  }, [shapeKey, segment, segmentBrushes, trimKey])

  const bodySlice = useMemo(() => sliceGroupedPiece(plainResult, 'chimney-body'), [plainResult])
  const capSlice = useMemo(() => sliceGroupedPiece(plainResult, 'chimney-cap'), [plainResult])
  const fluesSlice = useMemo(() => sliceGroupedPiece(plainResult, 'chimney-flues'), [plainResult])
  const cricketPart = useMemo(() => findSinglePiece(plainResult, 'chimney-cricket'), [plainResult])
  const bandsPart = useMemo(() => findSinglePiece(plainResult, 'chimney-bands'), [plainResult])

  const bodyGeometry = usePlainGroupedBuffer(bodySlice)
  const capGeometry = usePlainGroupedBuffer(capSlice)
  const fluesGeometry = usePlainGroupedBuffer(fluesSlice)
  const cricketGeometry = usePlainPartBuffer(cricketPart)
  const bandsGeometry = usePlainPartBuffer(bandsPart)

  const materialSlots = useMemo(
    () => chimneyMaterialSlots(node),
    [node.material, node.materialPreset, node.topMaterial, node.topMaterialPreset],
  )
  const surfaceArray = usePlainSlotMaterials(materialSlots, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })
  const surfaceMaterial = surfaceArray[0]

  const pose = useMemo(
    () => chimneySegmentLocalPose(node),
    [node.position[0], node.position[2], node.rotation],
  )

  useNotifyBatchOnChange(storeNode.id, Boolean(segment && bodyGeometry), [
    bodyGeometry,
    capGeometry,
    fluesGeometry,
    cricketGeometry,
    bandsGeometry,
    surfaceArray,
    node.visible,
    pose.position[0],
    pose.position[2],
    pose.rotationY,
    segment?.position?.[0],
    segment?.position?.[1],
    segment?.position?.[2],
    segment?.rotation,
  ])

  if (!segment || !plainResult) return null

  return (
    <group
      position={segment.position}
      rotation-y={segment.rotation}
      visible={node.visible}
      {...handlers}
    >
      <group position={pose.position} ref={ref} rotation-y={pose.rotationY}>
        {bodyGeometry && (
          <mesh
            castShadow
            geometry={bodyGeometry}
            material={surfaceArray}
            name="chimney-body"
            receiveShadow
          />
        )}
        {capGeometry && (
          <mesh
            castShadow
            geometry={capGeometry}
            material={surfaceArray}
            name="chimney-cap"
            receiveShadow
          />
        )}
        {fluesGeometry && (
          <mesh
            castShadow
            geometry={fluesGeometry}
            material={surfaceArray}
            name="chimney-flues"
            receiveShadow
          />
        )}
        {cricketGeometry && surfaceMaterial && (
          <mesh
            castShadow
            geometry={cricketGeometry}
            material={surfaceMaterial}
            name="chimney-cricket"
            receiveShadow
          />
        )}
        {bandsGeometry && surfaceMaterial && (
          <mesh
            castShadow
            geometry={bandsGeometry}
            material={surfaceMaterial}
            name="chimney-bands"
            receiveShadow
          />
        )}
      </group>
    </group>
  )
}

export default ChimneyRenderer
