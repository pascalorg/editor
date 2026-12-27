import { sceneRegistry } from '@pascal-app/core'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { BoxGeometry, Group, Matrix4, MeshBasicMaterial } from 'three'

/** Real compiler pages and semantic stand-in, without a GPU renderer. */
export function compiledNode(id: string, nodeType: string, storeyId: string) {
  return compiledNodes(
    Array.from({ length: 32 }, () => id),
    nodeType,
    storeyId,
  )
}

/** One unit box per id, `spacing` metres apart along x from the origin, in one compiler. */
export function compiledNodes(ids: string[], nodeType: string, storeyId: string, spacing = 1) {
  const id = ids[0]!
  const geometry = new BoxGeometry(1, 1, 1)
  const material = new MeshBasicMaterial()
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  const revision = { epoch: 'gesture-test', sequence: 1 }
  compiler.expectRevision(revision)
  compiler.apply({
    revision,
    upsert: ids.map((nodeId, index) => ({
      key: `${nodeId}/part-${index}`,
      address: `${nodeId}/part-${index}`,
      nodeId,
      nodeType,
      storeyId,
      geometryHash: 'gesture-box',
      material,
      matrix: new Matrix4().makeTranslation(index * spacing, 0, 0),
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
    compiler,
    object,
    materializations: () => materializations,
    dispose: () => {
      compiler.clear()
      geometry.dispose()
      material.dispose()
    },
  }
}
