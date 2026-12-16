import {
  type AnyNode,
  type DormerNode,
  getEffectiveDormerSurfaceMaterial,
  type RoofSegmentNode,
  type WindowNode,
} from '@pascal-app/core'
import {
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
} from '@pascal-app/core/geometry'
import { groupedGeometryToPlain } from '@pascal-app/viewer/geometry'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { clipGeometryByHostSegmentTrim, segmentHasTrim } from '../shared/segment-trim-clip'
import { buildDormerFallbackGeometry, generateDormerGeometry } from './csg-geometry'

export type DormerGeometryDeps = {
  segment?: JsonValue
  windows?: readonly JsonValue[]
  hostNodes?: Record<string, JsonValue>
}

const yAxis = new Vector3(0, 1, 0)

export function dormerSegmentLocalPose(node: Pick<DormerNode, 'position' | 'rotation'>) {
  const position: [number, number, number] = [
    node.position[0] ?? 0,
    node.position[1] ?? 0,
    node.position[2] ?? 0,
  ]
  const rotationY = node.rotation ?? 0
  const matrix = new Matrix4().compose(
    new Vector3(...position),
    new Quaternion().setFromAxisAngle(yAxis, rotationY),
    new Vector3(1, 1, 1),
  )
  return { position, rotationY, matrix }
}

export function dormerMaterialSlots(node: DormerNode): MaterialSlotDescriptor[] {
  const top = getEffectiveDormerSurfaceMaterial(node, 'top')
  const side = getEffectiveDormerSurfaceMaterial(node, 'side')
  const wall = getEffectiveDormerSurfaceMaterial(node, 'wall')
  const toSlot = (
    slotId: string,
    spec: { material?: DormerNode['material']; materialPreset?: string },
    surfaceRole: 'wall' | 'roof',
  ): MaterialSlotDescriptor => ({
    slotId,
    presetRef: spec.materialPreset,
    material: spec.materialPreset ? undefined : spec.material,
    surfaceRole,
    shader: 'default',
  })
  // 0=Wall, 1=Deck/side, 2=Interior, 3=Roof shingle, 4=Gable wall, 5=Flashing (opt-in).
  const slots: MaterialSlotDescriptor[] = [
    toSlot('wall', wall, 'wall'),
    toSlot('side', side, 'roof'),
    toSlot('interior', wall, 'wall'),
    toSlot('top', top, 'roof'),
    toSlot('gable', wall, 'wall'),
  ]
  if (node.flashing) {
    slots.push(
      node.sideMaterialPreset || node.sideMaterial
        ? {
            slotId: 'flashing',
            presetRef: node.sideMaterialPreset,
            material: node.sideMaterialPreset ? undefined : node.sideMaterial,
            surfaceRole: 'roof',
            shader: 'default',
          }
        : {
            slotId: 'flashing',
            material: {
              preset: 'metal',
              properties: {
                color: '#777b80',
                roughness: 0.65,
                metalness: 0.65,
                opacity: 1,
                transparent: false,
                side: 'double',
              },
            },
            surfaceRole: 'roof',
            shader: 'default',
          },
    )
  }
  return slots
}

export const buildPlainDormerGeometry: PlainGeometryBuilder<DormerNode, DormerGeometryDeps> = (
  input,
) => {
  const slots = dormerMaterialSlots(input.node)
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  if (!segment && input.detail !== 'low') {
    return {
      parts: [],
      materialSlots: slots,
      bounds: [0, 0, 0, 0, 0, 0],
      geometryHash: geometryHash({
        builderId: 'dormer',
        builderVersion: 1,
        detail: input.detail,
        geometry: [],
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  }
  const windows = (input.deps?.windows ?? []) as readonly WindowNode[]
  const hostNodes = input.deps?.hostNodes as Record<string, AnyNode> | undefined
  const raw =
    input.detail === 'low' || !segment
      ? buildDormerFallbackGeometry(input.node)
      : generateDormerGeometry(input.node, segment, windows, hostNodes)
  let active = raw
  if (segment && segmentHasTrim(segment)) {
    const pose = dormerSegmentLocalPose(input.node)
    const clipped = clipGeometryByHostSegmentTrim(raw, segment, pose.matrix)
    if (clipped) {
      raw.dispose()
      active = clipped
    }
  }
  try {
    return groupedGeometryToPlain(active, input, slots, (materialIndex) => ({
      name: 'dormer-body',
      surfaceRole:
        materialIndex === 1 || materialIndex === 3 || materialIndex === 5 ? 'roof' : 'wall',
      occluder: true,
    }))
  } finally {
    active.dispose()
  }
}
