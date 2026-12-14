import type { RoofSegmentNode, TurbineVentNode } from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { Matrix4 } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import {
  roofAccessorySlotDescriptor,
  slopeSeatedSegmentLocalPose,
} from '../shared/roof-accessory-plain'
import { clipGeometryByHostSegmentTrim, segmentHasTrim } from '../shared/segment-trim-clip'
import { buildTurbineVentBase, buildTurbineVentHead } from './geometry'

export type TurbineVentGeometryDeps = {
  segment?: JsonValue
}

const DEFAULT_FALLBACK = { color: '#ffffff', roughness: 0.6, metalness: 0.35 }

export function turbineVentNeckHeight(
  node: Pick<TurbineVentNode, 'neckHeight' | 'height'>,
): number {
  return Math.max(0.02, Math.min(node.neckHeight ?? 0.09, Math.max(0.12, node.height) * 0.5))
}

export function turbineVentMaterialSlots(
  node: Pick<TurbineVentNode, 'slots' | 'material' | 'materialPreset'>,
): MaterialSlotDescriptor[] {
  return [
    roofAccessorySlotDescriptor('base', node.slots?.base, node, DEFAULT_FALLBACK),
    roofAccessorySlotDescriptor('head', node.slots?.head, node, DEFAULT_FALLBACK),
  ]
}

export const buildPlainTurbineVentGeometry: PlainGeometryBuilder<
  TurbineVentNode,
  TurbineVentGeometryDeps
> = (input) => {
  const slots = turbineVentMaterialSlots(input.node)
  const neckH = turbineVentNeckHeight(input.node)
  const rawBase = buildTurbineVentBase(input.node)
  const rawHead = buildTurbineVentHead(input.node)
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  let activeBase = rawBase
  let activeHead = rawHead
  if (segment && segmentHasTrim(segment)) {
    const pose = slopeSeatedSegmentLocalPose(input.node.position, input.node.rotation, segment)
    const clippedBase = clipGeometryByHostSegmentTrim(rawBase, segment, pose.matrix)
    if (clippedBase) {
      rawBase.dispose()
      activeBase = clippedBase
    }
    const headMatrix = pose.matrix.clone().multiply(new Matrix4().makeTranslation(0, neckH, 0))
    const clippedHead = clipGeometryByHostSegmentTrim(rawHead, segment, headMatrix)
    if (clippedHead) {
      rawHead.dispose()
      activeHead = clippedHead
    }
  }
  try {
    const parts: PlainMeshPart[] = []
    if (
      activeBase.userData?.placeholder !== true &&
      (activeBase.getAttribute('position')?.count ?? 0) > 0
    ) {
      const part = copyPlainMeshPart(activeBase, 'base', 'base')
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: 'turbine-vent-base',
        surfaceRole: 'roof',
        castShadow: true,
        receiveShadow: true,
        occluder: true,
      })
    }
    if (
      activeHead.userData?.placeholder !== true &&
      (activeHead.getAttribute('position')?.count ?? 0) > 0
    ) {
      const headMatrix = new Matrix4().makeTranslation(0, neckH, 0)
      const part = copyPlainMeshPart(activeHead, 'head', 'head', headMatrix)
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: 'turbine-vent-head',
        surfaceRole: 'roof',
        castShadow: true,
        receiveShadow: true,
        occluder: true,
      })
    }
    return {
      parts,
      materialSlots: slots,
      bounds: geometryBounds(parts),
      geometryHash: geometryHash({
        builderId: 'turbine-vent',
        builderVersion: 1,
        detail: input.detail,
        geometry: parts.map((part) => ({
          id: part.partId,
          buffers: part.bufferHash ?? geometryBufferHash(part),
          y: part.partId === 'head' ? Math.round(neckH * 1e6) : 0,
        })),
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  } finally {
    activeBase.dispose()
    activeHead.dispose()
  }
}
