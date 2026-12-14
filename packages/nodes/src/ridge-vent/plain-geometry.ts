import {
  isGlazedRoofSegment,
  type RidgeVentNode,
  type RoofNode,
  type RoofSegmentNode,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { roofMaterialSlots } from '@pascal-app/viewer/geometry'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import { RIDGE_LIFT, resolveRidgeSnap } from '../shared/ridge-snap'
import { getRoofTopSurfaceY } from '../shared/roof-surface'
import { clipGeometryByHostSegmentTrim, segmentHasTrim } from '../shared/segment-trim-clip'
import { buildRidgeVentGeometry } from './geometry'

export type RidgeVentGeometryDeps = {
  segment?: JsonValue
  parentRoof?: JsonValue
}

const yAxis = new Vector3(0, 1, 0)

export function ridgeVentSegmentLocalPose(node: RidgeVentNode, segment?: RoofSegmentNode) {
  const nodePosition = node.position ?? [0, 0, 0]
  const rotationY = node.rotation ?? 0
  const snap =
    segment && !node.surfaceBinding && Math.abs(rotationY) < 1e-5
      ? resolveRidgeSnap(segment, nodePosition[0] ?? 0, nodePosition[2] ?? 0)
      : null
  const ridgeX = snap ? snap.localX : (nodePosition[0] ?? 0)
  const ridgeZ = snap ? snap.localZ : (nodePosition[2] ?? 0)
  const baseY = segment ? getRoofTopSurfaceY(ridgeX, ridgeZ, segment) : 0
  const yOffset = Math.max(-2, Math.min(2, nodePosition[1] ?? 0))
  const ridgeY = node.surfaceBinding
    ? nodePosition[1] + RIDGE_LIFT
    : segment
      ? baseY + RIDGE_LIFT + yOffset
      : yOffset
  const position: [number, number, number] = [ridgeX, ridgeY, ridgeZ]
  const effectiveNode: RidgeVentNode = {
    ...node,
    position: [ridgeX, nodePosition[1] ?? 0, ridgeZ],
  }
  const matrix = new Matrix4().compose(
    new Vector3(...position),
    new Quaternion().setFromAxisAngle(yAxis, rotationY),
    new Vector3(1, 1, 1),
  )
  return { position, rotationY, effectiveNode, matrix }
}

export function ridgeVentMaterialSlots(
  node: RidgeVentNode,
  segment?: RoofSegmentNode,
  parentRoof?: RoofNode,
): MaterialSlotDescriptor[] {
  const slots = (node as { slots?: { surface?: string } }).slots
  const slotRef = slots?.surface
  const roofTopSlot =
    segment && !isGlazedRoofSegment(segment)
      ? roofMaterialSlots(segment, parentRoof)[3]
      : parentRoof
        ? roofMaterialSlots(parentRoof)[3]
        : undefined
  const hasOwnMaterial = Boolean(node.material)

  const slot: MaterialSlotDescriptor = {
    slotId: 'surface',
    materialRef: slotRef ?? (hasOwnMaterial ? undefined : node.materialPreset),
    // Never let an inherited roof ref override the vent's own explicit material.
    fallbackRef: hasOwnMaterial
      ? undefined
      : (roofTopSlot?.materialRef ?? roofTopSlot?.fallbackRef),
    material: node.material ?? roofTopSlot?.material,
    defaultRef: roofTopSlot?.defaultRef,
    surfaceRole: 'roof',
    shader: 'default',
  }
  return [slot]
}

export const buildPlainRidgeVentGeometry: PlainGeometryBuilder<
  RidgeVentNode,
  RidgeVentGeometryDeps
> = (input) => {
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  const parentRoof = input.deps?.parentRoof as RoofNode | undefined
  const slots = ridgeVentMaterialSlots(input.node, segment, parentRoof)
  const pose = ridgeVentSegmentLocalPose(input.node, segment)
  const raw = buildRidgeVentGeometry(pose.effectiveNode, segment)
  let active = raw
  if (segment && segmentHasTrim(segment)) {
    const clipped = clipGeometryByHostSegmentTrim(raw, segment, pose.matrix)
    if (clipped) {
      raw.dispose()
      active = clipped
    }
  }
  try {
    const parts: PlainMeshPart[] = []
    const pos = active.getAttribute('position')
    const isDegenerateZero =
      active.userData?.placeholder === true ||
      !pos ||
      pos.count === 0 ||
      (pos.count === 3 &&
        pos.getX(0) === 0 &&
        pos.getY(0) === 0 &&
        pos.getZ(0) === 0 &&
        pos.getX(1) === 0 &&
        pos.getY(1) === 0 &&
        pos.getZ(1) === 0 &&
        pos.getX(2) === 0 &&
        pos.getY(2) === 0 &&
        pos.getZ(2) === 0)
    if (!isDegenerateZero) {
      if (!active.getAttribute('normal')) active.computeVertexNormals()
      const part = copyPlainMeshPart(active, 'ridge-vent', 'surface')
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: 'ridge-vent-surface',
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
        builderId: 'ridge-vent',
        builderVersion: 1,
        detail: input.detail,
        geometry: parts.map((part) => part.bufferHash ?? geometryBufferHash(part)),
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  } finally {
    active.dispose()
  }
}
