import type { MaterialSchema, RoofSegmentNode } from '@pascal-app/core'
import type { MaterialSlotDescriptor } from '@pascal-app/core/geometry'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { getAnalyticalNormal, surfaceQuatFromNormal } from './roof-surface'

const yAxis = new Vector3(0, 1, 0)

export function slopeSeatedSegmentLocalPose(
  position: readonly [number, number, number] | readonly number[],
  rotation: number | undefined,
  segment: RoofSegmentNode,
) {
  const normal = getAnalyticalNormal(position[0] ?? 0, position[2] ?? 0, segment)
  const surfaceQuat = surfaceQuatFromNormal(normal, new Quaternion())
  const yawQuat = new Quaternion().setFromAxisAngle(yAxis, rotation ?? 0)
  const quaternion = surfaceQuat.clone().multiply(yawQuat)
  const pos: [number, number, number] = [position[0] ?? 0, position[1] ?? 0, position[2] ?? 0]
  const matrix = new Matrix4().compose(new Vector3(...pos), quaternion, new Vector3(1, 1, 1))
  return { position: pos, quaternion, matrix }
}

export function roofAccessorySlotDescriptor(
  slotId: string,
  slotRef: string | undefined,
  node: { material?: MaterialSchema; materialPreset?: string },
  fallback: { color: string; roughness: number; metalness: number },
  surfaceRole: 'roof' | 'wall' = 'roof',
): MaterialSlotDescriptor {
  return {
    slotId,
    materialRef: slotRef,
    material: node.material,
    presetRef: node.material ? undefined : node.materialPreset,
    surfaceRole,
    shader: node.material || node.materialPreset ? 'standard' : 'default',
    default: fallback,
  }
}
