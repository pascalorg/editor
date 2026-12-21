import { sceneRegistry } from '@pascal-app/core'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { BoxGeometry, Group, Matrix4, MeshBasicMaterial } from 'three'

/** Real compiler pages and semantic stand-in, without a GPU renderer. */
export function compiledNode(id: string, nodeType: string, storeyId: string) {
  const geometry = new BoxGeometry(1, 1, 1)
  const material = new MeshBasicMaterial()
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  const revision = { epoch: 'gesture-test', sequence: 1 }
  compiler.expectRevision(revision)
  compiler.apply({
    revision,
    upsert: Array.from({ length: 32 }, (_, index) => ({
      key: `${id}/part-${index}`,
      address: `${id}/part-${index}`,
      nodeId: id,
      nodeType,
      storeyId,
      geometryHash: 'gesture-box',
      material,
      matrix: new Matrix4().makeTranslation(index, 0, 0),
      part: {
        partId: `part-${index}`,
        materialSlot: 'body',
        positions: geometry.attributes.position!.array as Float32Array,
        normals: geometry.attributes.normal!.array as Float32Array,
        indices: geometry.index!.array as Uint16Array,
        bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as const,
      },
    })),
  })
  const object = compiler.standIns.get(id)!
  let materializations = 0
  const materialize = object.materialize.bind(object)
  object.materialize = () => {
    materializations++
    materialize()
  }
  return {
    object,
    materializations: () => materializations,
    dispose: () => {
      compiler.clear()
      geometry.dispose()
      material.dispose()
    },
  }
}
