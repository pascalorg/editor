import {
  type AnyNode,
  type AnyNodeId,
  createElementTransformResolver,
  type GeometryContext,
  getFloorStackedPosition,
} from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { type BufferGeometry, Matrix4, type Mesh, type Object3D } from 'three'
import type { CompilerPrimitive } from '../engine/compiler/types'
import { groupedGeometryToPlain } from './grouped-plain-geometry'

const assetBuffers = new WeakMap<BufferGeometry, PlainGeometryResult>()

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
): CompilerPrimitive[] {
  const primitives: CompilerPrimitive[] = []
  let meshIndex = 0
  root.updateMatrixWorld(true)
  root.traverseVisible((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    const slots = materials.map((_, index) => ({ slotId: String(index) }))
    let geometry = assetBuffers.get(mesh.geometry)
    if (!geometry) {
      geometry = groupedGeometryToPlain(
        mesh.geometry,
        { node, deps: {}, depsVersion: 'asset', detail: 'high' },
        slots,
      )
      assetBuffers.set(mesh.geometry, geometry)
    }
    for (const part of geometry.parts) {
      const materialIndex = Number(part.materialSlot)
      const authoredSlot = mesh.userData.slotId?.[materialIndex]
      const matrix = new Matrix4().multiplyMatrices(world, mesh.matrixWorld)
      primitives.push({
        key: `${node.id}\0${meshIndex}\0${part.partId}`,
        address: node.id,
        nodeId: node.id,
        storeyId,
        part: {
          ...part,
          materialSlot: authoredSlot ?? part.materialSlot,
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
    meshIndex++
  })
  return primitives
}
