import { sceneRegistry } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { type BufferGeometry, Group, type Material, Matrix4, type Object3D } from 'three'
import { RenderCompiler } from '../../../engine/compiler/render-compiler'

/** Draws bodies as the compiler does, in the frame of a mounted storey. */
export function compiledParts(storeyId: string) {
  const compiler = new RenderCompiler(new Group())
  const disconnect = compiler.connectRegistry(sceneRegistry)
  let sequence = 0
  const apply = (patch: Pick<Parameters<RenderCompiler['apply']>[0], 'upsert' | 'remove'>) => {
    const revision = { epoch: 'fixture', sequence: ++sequence }
    compiler.expectRevision(revision)
    compiler.apply({ revision, ...patch })
    const mounted = sceneRegistry.nodes.get(storeyId)
    const storey = compiler.storeys.get(storeyId)
    if (!mounted || !storey) return
    mounted.updateWorldMatrix(true, false)
    storey.matrixAutoUpdate = false
    storey.matrix.copy(mounted.matrixWorld)
  }
  /** One part, that stands in the storey as `object` does. */
  const part = (
    nodeId: string,
    nodeType: string,
    geometry: BufferGeometry,
    material: Material,
    object: Object3D,
    { slot = 'edge', ...rest }: Partial<PlainMeshPart> & { slot?: string } = {},
  ) => {
    object.updateMatrix()
    const { position, normal } = geometry.attributes
    geometry.computeBoundingBox()
    const { min, max } = geometry.boundingBox!
    const matrix = new Matrix4().copy(object.matrix)
    apply({
      upsert: [
        {
          key: `${nodeId}#0`,
          nodeId,
          nodeType,
          storeyId,
          address: slot,
          geometryHash: geometry.uuid,
          material,
          matrix,
          frame: matrix,
          part: {
            partId: slot,
            materialSlot: slot,
            positions: new Float32Array(position!.array),
            normals: new Float32Array(normal?.array ?? position!.array.length),
            indices: geometry.index ? new Uint32Array(geometry.index.array) : undefined,
            bounds: [...min.toArray(), ...max.toArray()],
            castShadow: true,
            ...rest,
          },
        },
      ],
    })
    return compiler.standIns.get(nodeId)!
  }
  return {
    compiler,
    disconnect,
    remove: (nodeId: string) => apply({ upsert: [], remove: [`${nodeId}#0`] }),
    part,
    wall: (nodeId: string, geometry: BufferGeometry, material: Material, object: Object3D) =>
      part(nodeId, 'wall', geometry, material, object, { metadata: { paletteIndex: 0 } }),
  }
}
