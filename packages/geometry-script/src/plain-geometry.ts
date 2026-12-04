import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type MaterialSlotDescriptor,
  type PlainGeometryGroup,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import {
  type InstancedMesh,
  type Mesh,
  type MeshStandardMaterial,
  type Object3D,
  SRGBColorSpace,
} from 'three'

/** A snapshot of the worker's evaluated result. No script is rerun by a renderer or exporter. */
export function scriptPlainGeometry(root: Object3D): PlainGeometryResult | undefined {
  const parts: PlainMeshPart[] = [],
    slots: MaterialSlotDescriptor[] = []
  let unsupported = false
  root.updateMatrixWorld(true)
  const ids = new Map<Object3D, string>(),
    groups: PlainGeometryGroup[] = []
  root.traverse((object) => ids.set(object, `object-${ids.size}`))
  root.traverse((object) =>
    groups.push({
      id: ids.get(object)!,
      parentId: object.parent ? ids.get(object.parent) : undefined,
      name: object.name,
      matrix: [...object.matrix.elements],
      visible: object.visible,
      metadata: structuredClone(object.userData),
    }),
  )
  root.traverseVisible((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    // Deformed surfaces need a pose evaluator; transform clips keep this rest snapshot.
    if (
      (mesh as Mesh & { isSkinnedMesh?: boolean }).isSkinnedMesh ||
      mesh.morphTargetInfluences?.length
    ) {
      unsupported = true
      return
    }
    for (let p: Object3D | null = mesh; p; p = p.parent)
      if (/^(cutout|cut:(wall|ceiling|slab))$/.test(p.name) || p.name === 'collider') return
    const geometry = mesh.geometry,
      materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
    const groups =
      Array.isArray(mesh.material) && geometry.groups.length
        ? geometry.groups
        : [
            {
              start: 0,
              count: geometry.index?.count ?? geometry.getAttribute('position').count,
              materialIndex: 0,
            },
          ]
    for (const group of groups) {
      const material = materials[group.materialIndex ?? 0] as MeshStandardMaterial | undefined
      if (!material?.visible) continue
      const start = Math.max(group.start, geometry.drawRange.start),
        end = Math.min(
          group.start + group.count,
          geometry.drawRange.start + geometry.drawRange.count,
        )
      const vertices = new Map<number, number>(),
        indices: number[] = []
      for (let i = start; i < end; i++) {
        const v = geometry.index?.getX(i) ?? i
        if (!vertices.has(v)) vertices.set(v, vertices.size)
        indices.push(vertices.get(v)!)
      }
      if (!indices.length) continue
      const attr = (name: string, size: number) => {
        const source = geometry.getAttribute(name)
        if (!source) return undefined
        return Float32Array.from(
          [...vertices.keys()].flatMap((v) =>
            Array.from({ length: size }, (_, c) => source.getComponent(v, c)),
          ),
        )
      }
      const slotId = `material-${slots.length}`
      slots.push({
        slotId,
        shader: 'standard',
        default: {
          color: `#${material.color?.getHexString(SRGBColorSpace) ?? 'ffffff'}`,
          roughness: material.roughness ?? 1,
          metalness: material.metalness ?? 0,
          transparent: material.transparent,
          opacity: material.opacity,
        },
        parameters: {
          vertexColors: material.vertexColors,
          depthWrite: material.depthWrite,
          emissive: `#${material.emissive?.getHexString(SRGBColorSpace) ?? '000000'}`,
          emissiveIntensity: material.emissiveIntensity ?? 0,
        },
      })
      const instance = mesh as InstancedMesh
      const positions = attr('position', 3)!,
        normals = attr('normal', 3)!
      const part: PlainMeshPart = {
        partId: `mesh-${parts.length}`,
        name: mesh.name,
        parentId: ids.get(mesh),
        materialSlot: slotId,
        positions,
        normals,
        colors: attr('color', 3),
        uvs: attr('uv', 2),
        uvs2: attr('uv2', 2),
        indices: vertices.size > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
        localMatrix: new Float64Array(mesh.matrixWorld.elements),
        bounds: [0, 0, 0, 0, 0, 0],
        side: material.side === 2 ? 'double' : 'front',
        castShadow: mesh.castShadow,
        receiveShadow: mesh.receiveShadow,
        metadata: structuredClone(mesh.userData),
        instanceMatrices: instance.isInstancedMesh
          ? new Float32Array(instance.instanceMatrix.array.slice(0, instance.count * 16))
          : undefined,
        instanceColors:
          instance.isInstancedMesh && instance.instanceColor
            ? new Float32Array(instance.instanceColor.array.slice(0, instance.count * 3))
            : undefined,
      }
      part.bounds = geometryBounds([
        { ...part, localMatrix: undefined, instanceMatrices: undefined },
      ])
      parts.push(part)
    }
  })
  if (unsupported) return undefined
  return {
    parts,
    groups,
    materialSlots: slots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'geometry-script',
      builderVersion: 1,
      detail: 'high',
      geometry: parts.map((part) => ({
        buffers: geometryBufferHash(part),
        matrix: Array.from(part.localMatrix!),
        instances: part.instanceMatrices ? Array.from(part.instanceMatrices) : null,
      })),
    }),
    detail: 'high',
    depsVersion: 'compiled',
  }
}
