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
  /** The nodes its host's solid is made from (`dormerHostInputs`). */
  hosts?: readonly JsonValue[]
  windows?: readonly JsonValue[]
}

const yAxis = new Vector3(0, 1, 0)

const FLASHING_METAL: NonNullable<DormerNode['material']> = {
  preset: 'metal',
  properties: {
    color: '#777b80',
    roughness: 0.65,
    metalness: 0.65,
    opacity: 1,
    transparent: false,
    side: 'double',
  },
}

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
  // 0=Wall, 1=Deck/side, 2=Interior, 3=Roof shingle, 4=Gable wall, 5=Flashing.
  return [
    toSlot('wall', wall, 'wall'),
    toSlot('side', side, 'roof'),
    toSlot('interior', wall, 'wall'),
    toSlot('top', top, 'roof'),
    toSlot('gable', wall, 'wall'),
    ...(node.flashing
      ? [
          toSlot(
            'flashing',
            {
              material: node.sideMaterial ?? FLASHING_METAL,
              materialPreset: node.sideMaterialPreset,
            },
            'roof',
          ),
        ]
      : []),
  ]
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
  const windows = (input.deps?.windows ?? []) as unknown as readonly WindowNode[]
  const hosts = (input.deps?.hosts ?? []) as unknown as readonly AnyNode[]
  const raw =
    input.detail === 'low' || !segment
      ? buildDormerFallbackGeometry(input.node)
      : generateDormerGeometry(
          input.node,
          segment,
          windows,
          Object.fromEntries(hosts.map((host) => [host.id, host])),
        )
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
      surfaceRole: [1, 3, 5].includes(materialIndex) ? 'roof' : 'wall',
      occluder: true,
    }))
  } finally {
    active.dispose()
  }
}
