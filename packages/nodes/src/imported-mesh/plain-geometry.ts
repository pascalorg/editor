import type { ImportedMeshNode } from '@pascal-app/core'
import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { BufferGeometry, Float32BufferAttribute, Group } from 'three'
import {
  finishGeometryDraft,
  GeometryMesh as Mesh,
  standardMaterial,
} from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'

/** Build serialized imported triangle buffers without source-format coupling. */
function importedMeshDraft(node: ImportedMeshNode): Group {
  const group = new Group()
  for (const [primitiveIndex, primitive] of node.primitives.entries()) {
    if (primitive.positions.length < 9) continue
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(primitive.positions, 3))
    // The index must be set first: computeVertexNormals reads triangles from it when present.
    if (primitive.indices.length >= 3) geometry.setIndex(primitive.indices)
    if (primitive.normals?.length === primitive.positions.length) {
      geometry.setAttribute('normal', new Float32BufferAttribute(primitive.normals, 3))
    } else {
      geometry.computeVertexNormals()
    }
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()

    const mesh = new Mesh(
      geometry,
      standardMaterial({
        color: primitive.color,
        opacity: primitive.opacity,
        transparent: primitive.opacity < 1,
        depthWrite: primitive.opacity >= 1,
        metalness: 0.05,
        roughness: 0.8,
      }),
    )
    mesh.name = `${node.name ?? 'Imported mesh'} primitive ${primitiveIndex + 1}`
    group.add(mesh)
  }
  return group
}

export const buildPlainImportedMeshGeometry: PlainGeometryBuilder<
  ImportedMeshNode,
  RecipeDependencies
> = (input) => finishGeometryDraft(importedMeshDraft(input.node), input)
