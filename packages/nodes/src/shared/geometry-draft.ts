import type { MaterialSchema } from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryGroup,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { type BufferGeometry, DoubleSide, Object3D } from 'three'
import { copyPlainMeshPart } from './plain-geometry'

/** Construction-time appearance data, never a renderer material. */
export class GeometryMaterial {
  side = 0
  constructor(public descriptor: Omit<MaterialSlotDescriptor, 'slotId'> = {}) {}
  clone(): GeometryMaterial {
    const copy = new GeometryMaterial(structuredClone(this.descriptor))
    copy.side = this.side
    return copy
  }
}

export function standardMaterial(parameters: Record<string, string | number | boolean> = {}) {
  const color = parameters.color ?? '#ffffff'
  const material = new GeometryMaterial({
    shader: 'standard',
    default: {
      color: typeof color === 'number' ? `#${color.toString(16).padStart(6, '0')}` : String(color),
      metalness: Number(parameters.metalness ?? 0),
      roughness: Number(parameters.roughness ?? 1),
      opacity: Number(parameters.opacity ?? 1),
      transparent: Boolean(parameters.transparent ?? false),
    },
    parameters,
  })
  material.side = Number(parameters.side ?? 0)
  return material
}

export function basicMaterial(parameters: Record<string, string | number | boolean> = {}) {
  const material = standardMaterial(parameters)
  material.descriptor.shader = 'basic'
  return material
}

export function slotMaterial(
  defaultRef: string,
  roughness: number,
  materialRef?: string,
  material?: MaterialSchema,
  presetRef?: string,
  surfaceRole?: string,
): GeometryMaterial {
  return new GeometryMaterial({
    shader: 'default',
    defaultRef,
    materialRef,
    material,
    presetRef,
    surfaceRole,
    default: {
      color: defaultRef.startsWith('#') ? defaultRef : '#ffffff',
      metalness: 0,
      roughness,
    },
  })
}

/** Transformable shape draft. Only the adapter constructs renderable meshes. */
export class GeometryMesh extends Object3D {
  readonly isMesh = true
  constructor(
    public geometry: BufferGeometry,
    public material: GeometryMaterial,
  ) {
    super()
  }
}

/** Consumes temporary geometries; all returned buffers and metadata have independent ownership. */
export function finishGeometryDraft(
  root: Object3D,
  input: PlainGeometryInput<{ type: string }>,
  origin: readonly number[] = [0, 0, 0],
): PlainGeometryResult {
  const parts: PlainMeshPart[] = []
  const groups: PlainGeometryGroup[] = []
  const slots = new Map<string, MaterialSlotDescriptor>()
  const ids = new Map<Object3D, string>()
  const geometries = new Set<BufferGeometry>()
  root.updateMatrixWorld(true)
  root.traverse((object) => {
    ids.set(object, `object-${ids.size}`)
    if (object instanceof GeometryMesh) geometries.add(object.geometry)
  })
  try {
    root.traverse((object) => {
      const parentId = object.parent ? ids.get(object.parent) : undefined
      const metadata = structuredClone(object.userData) as Record<string, JsonValue>
      if (!(object instanceof GeometryMesh)) {
        groups.push({
          id: ids.get(object)!,
          parentId,
          name: object.name,
          matrix: [...object.matrix.elements],
          rotation: [object.rotation.x, object.rotation.y, object.rotation.z],
          metadata,
          visible: object.visible,
        })
        return
      }
      if (!object.geometry.getAttribute('position')?.count) return
      if (!object.geometry.getAttribute('normal')) object.geometry.computeVertexNormals()
      const descriptor = {
        ...object.material.descriptor,
        variant: object.userData.cabinetFlameMaterialPulse
          ? JSON.stringify(object.userData.cabinetFlameMaterialPulse)
          : undefined,
      }
      const slotId = String(
        object.userData.slotId ?? (object.parent?.name === 'auto-hangers' ? 'hanger' : 'body'),
      )
      // One paint slot can contain several authored finishes (appliance trim, glass, lamps).
      const key = `${slotId}:${JSON.stringify(descriptor)}`
      let slot = slots.get(key)
      if (!slot) {
        slot = {
          ...structuredClone(descriptor),
          slotId: [...slots.values()].some((s) => s.slotId === slotId)
            ? `${slotId}:${slots.size}`
            : slotId,
        }
        slots.set(key, slot)
      }
      const part = copyPlainMeshPart(
        object.geometry,
        ids.get(object)!,
        slot.slotId,
        object.matrixWorld,
      )
      parts.push({
        ...part,
        name: object.name,
        parentId,
        metadata,
        geometryMetadata: structuredClone(object.geometry.userData),
        pickRanges: object.geometry.userData.blockFaces?.map(
          (range: { start: number; count: number; faceId: string }) => ({
            start: range.start,
            count: range.count,
            subId: range.faceId,
          }),
        ),
        mutable: !!object.userData.cabinetFlameJet,
        visible: object.visible,
        renderOrder: object.renderOrder,
        castShadow: object.castShadow,
        receiveShadow: object.receiveShadow,
        side: object.material.side === DoubleSide ? 'double' : 'front',
        occluder: !(descriptor.default?.transparent ?? false),
      })
    })
  } finally {
    for (const geometry of geometries) geometry.dispose()
  }
  const shape = parts.map((part) => ({
    buffers: geometryBufferHash(part),
    matrix: Array.from(part.localMatrix!, (value, i) =>
      i >= 12 && i <= 14 ? value - origin[i - 12]! : value,
    ),
  }))
  return {
    parts,
    groups,
    materialSlots: [...slots.values()],
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: input.node.type,
      builderVersion: 2,
      detail: input.detail,
      geometry: shape,
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
