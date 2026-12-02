import type { RoofSegmentNode, SolarPanelNode } from '@pascal-app/core'
import {
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
} from '@pascal-app/core/geometry'
import { SOLAR_PANEL_DEFAULT_REF } from '@pascal-app/viewer'
import {
  getRoofOuterSurfaceFrameAtPoint,
  groupedGeometryToPlain,
} from '@pascal-app/viewer/geometry'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { surfaceQuatFromNormal } from '../shared/roof-surface'
import { clipGeometryByHostSegmentTrim, segmentHasTrim } from '../shared/segment-trim-clip'
import { buildSolarPanelGeometry } from './geometry'

export type SolarPanelGeometryDeps = {
  segment?: JsonValue
}

const yAxis = new Vector3(0, 1, 0)
const xAxis = new Vector3(1, 0, 0)

export function solarPanelSegmentLocalPose(node: SolarPanelNode, segment: RoofSegmentNode) {
  const surfaceFrame = getRoofOuterSurfaceFrameAtPoint(
    segment,
    node.position[0] ?? 0,
    node.position[2] ?? 0,
  )
  const surfaceQuat = surfaceQuatFromNormal(surfaceFrame.normal, new Quaternion())
  const tiltRad = node.mountingType === 'tilted' ? (node.tiltAngle * Math.PI) / 180 : 0
  const quaternion = surfaceQuat
    .clone()
    .multiply(new Quaternion().setFromAxisAngle(yAxis, node.rotation ?? 0))
    .multiply(new Quaternion().setFromAxisAngle(xAxis, tiltRad))
  const position: [number, number, number] = [
    node.position[0] ?? 0,
    surfaceFrame.point.y,
    node.position[2] ?? 0,
  ]
  const matrix = new Matrix4().compose(new Vector3(...position), quaternion, new Vector3(1, 1, 1))
  return { position, quaternion, matrix }
}

export function solarPanelMaterialSlots(
  node: Pick<
    SolarPanelNode,
    'material' | 'materialPreset' | 'panelMaterial' | 'panelMaterialPreset'
  >,
): MaterialSlotDescriptor[] {
  const frame: MaterialSlotDescriptor = node.material
    ? {
        slotId: 'frame',
        material: node.material,
        surfaceRole: 'roof',
        shader: 'standard',
        default: { color: '#9999a6', metalness: 0.8, roughness: 0.4 },
      }
    : node.materialPreset
      ? {
          slotId: 'frame',
          presetRef: node.materialPreset,
          surfaceRole: 'roof',
          shader: 'standard',
          default: { color: '#9999a6', metalness: 0.8, roughness: 0.4 },
        }
      : {
          slotId: 'frame',
          surfaceRole: 'roof',
          shader: 'default',
          default: { color: '#9999a6', metalness: 0.8, roughness: 0.4 },
        }
  const panel: MaterialSlotDescriptor = {
    slotId: 'panel',
    material: node.panelMaterial,
    presetRef: node.panelMaterial ? undefined : node.panelMaterialPreset,
    defaultRef: SOLAR_PANEL_DEFAULT_REF,
    default: { color: '#0c0c1f', metalness: 0.35, roughness: 0.22 },
  }
  return [frame, panel]
}

export const buildPlainSolarPanelGeometry: PlainGeometryBuilder<
  SolarPanelNode,
  SolarPanelGeometryDeps
> = (input) => {
  const slots = solarPanelMaterialSlots(input.node)
  const raw = buildSolarPanelGeometry(input.node)
  if (!raw) {
    return {
      parts: [],
      materialSlots: slots,
      bounds: [0, 0, 0, 0, 0, 0],
      geometryHash: geometryHash({
        builderId: 'solar-panel',
        builderVersion: 1,
        detail: input.detail,
        geometry: [],
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  }
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  let active = raw
  if (segment && segmentHasTrim(segment)) {
    const pose = solarPanelSegmentLocalPose(input.node, segment)
    const clipped = clipGeometryByHostSegmentTrim(raw, segment, pose.matrix)
    if (clipped) {
      raw.dispose()
      active = clipped
    }
  }
  try {
    return groupedGeometryToPlain(active, input, slots, (materialIndex) => ({
      surfaceRole: materialIndex === 0 ? 'roof' : undefined,
      ifcRole: 'IfcSolarDevice',
      occluder: true,
    }))
  } finally {
    active.dispose()
  }
}
