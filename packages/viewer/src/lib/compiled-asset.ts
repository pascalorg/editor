import {
  type AnyNode,
  type AnyNodeId,
  createElementTransformResolver,
  type GeometryContext,
  getFloorStackedPosition,
} from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { type BufferGeometry, type InstancedMesh, Matrix4, type Mesh, type Object3D } from 'three'
import type { CompilerPrimitive } from '../engine/compiler/types'
import { groupedGeometryToPlain } from './grouped-plain-geometry'

const assetBuffers = new WeakMap<BufferGeometry, Map<boolean, PlainGeometryResult>>()

/** Resolve an asset's ordinary node pose with the same ancestor frames as elements. */
export function compiledAssetMatrix(node: AnyNode, ctx: GeometryContext): Matrix4 {
  const position =
    'position' in node
      ? getFloorStackedPosition({
          node,
          nodes: ctx.sceneNodes as Record<AnyNodeId, AnyNode>,
          position: node.position as [number, number, number],
        })
      : [0, 0, 0]
  const synthetic = {
    ...node,
    position,
    type: 'element',
    id: 'element_compiler_asset_frame',
  } as unknown as AnyNode
  return new Matrix4().fromArray(
    createElementTransformResolver({
      get: (id) => (id === synthetic.id ? synthetic : ctx.resolve(id)),
      query: () => Object.values(ctx.sceneNodes ?? {}),
      view: () => ({ nodes: ctx.sceneNodes as Record<AnyNodeId, AnyNode> }),
    }).resolve({ nodeId: synthetic.id as `element_${string}` }),
  )
}

export function compileAssetPrimitives(
  root: Object3D,
  node: AnyNode,
  storeyId: string,
  world: Matrix4,
  visualLevel?: 0 | 1 | 2,
): CompilerPrimitive[] {
  const primitives: CompilerPrimitive[] = []
  let meshIndex = 0
  root.updateMatrixWorld(true)
  root.traverseVisible((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    const slots = materials.map((_, index) => ({ slotId: String(index) }))
    const multiMaterial = Array.isArray(mesh.material)
    let variants = assetBuffers.get(mesh.geometry)
    if (!variants) {
      variants = new Map()
      assetBuffers.set(mesh.geometry, variants)
    }
    let geometry = variants.get(multiMaterial)
    if (!geometry) {
      // Three ignores groups for a scalar material; the compiler must use that same draw range.
      const source = multiMaterial ? mesh.geometry : mesh.geometry.clone()
      if (!multiMaterial) source.clearGroups()
      try {
        geometry = groupedGeometryToPlain(
          source,
          { node, deps: {}, depsVersion: 'asset', detail: 'high' },
          slots,
        )
      } finally {
        if (!multiMaterial) source.dispose()
      }
      variants.set(multiMaterial, geometry)
    }
    const baseMatrix = new Matrix4().multiplyMatrices(world, mesh.matrixWorld)
    const instanced = mesh as InstancedMesh
    const matrices: Array<{ keyPrefix: string; matrix: Matrix4 }> = []
    if (instanced.isInstancedMesh) {
      const instanceMatrix = new Matrix4()
      for (let instanceIndex = 0; instanceIndex < instanced.count; instanceIndex++) {
        instanced.getMatrixAt(instanceIndex, instanceMatrix)
        matrices.push({
          keyPrefix: `${node.id}\0${meshIndex}\0${instanceIndex}`,
          matrix: new Matrix4().multiplyMatrices(baseMatrix, instanceMatrix),
        })
      }
    } else {
      matrices.push({
        keyPrefix: `${node.id}\0${meshIndex}`,
        matrix: baseMatrix,
      })
    }
    for (const { keyPrefix, matrix } of matrices) {
      for (const part of geometry.parts) {
        const materialIndex = Number(part.materialSlot)
        const authoredSlot = Array.isArray(mesh.userData.slotId)
          ? mesh.userData.slotId[materialIndex]
          : mesh.userData.slotId
        primitives.push({
          key: `${keyPrefix}\0${part.partId}`,
          address: node.id,
          visualLevel,
          nodeId: node.id,
          parentId: node.parentId,
          nodeType: node.type,
          nodeVisible: node.visible !== false,
          frame: world,
          storeyId,
          part: {
            ...part,
            materialSlot: authoredSlot ?? part.materialSlot,
            metadata: { ...part.metadata, slotId: authoredSlot ?? null },
            castShadow: mesh.castShadow,
            receiveShadow: mesh.receiveShadow,
            visible: node.visible !== false,
            renderOrder: mesh.renderOrder,
          },
          geometryHash: part.bufferHash!,
          material: materials[materialIndex]!,
          matrix,
        })
      }
    }
    meshIndex++
  })
  return primitives
}
