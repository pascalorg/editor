import { expect, test } from 'bun:test'
import { emitter, sceneRegistry } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial, Vector3 } from 'three'
import { RenderCompiler } from '../engine/compiler/render-compiler'
import { createNodeEventHandlers } from './use-node-events'

const box = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: box.attributes.position!.array as Float32Array,
  normals: box.attributes.normal!.array as Float32Array,
  indices: box.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
}

test('a pointer over a compiled element reports its local point without materializing it', () => {
  const revision = { epoch: 'test', sequence: 1 }
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  compiler.root.position.set(5, 0, 0)
  const material = new MeshStandardMaterial()
  const received: { localPosition: number[] }[] = []
  const listen = (payload: { localPosition: number[] }) => received.push(payload)
  emitter.on('element:enter' as never, listen as never)
  try {
    compiler.apply({
      revision,
      upsert: [0, 1].map((row) => ({
        key: `element_hover#${row}/body`,
        address: `element_hover#${row}/body`,
        nodeId: 'element_hover',
        storeyId: 'level_hover',
        part,
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeTranslation(row * 2, 0, 0),
      })),
    })
    const standIn = compiler.standIns.get('element_hover')!
    standIn.position.set(1, 2, 3)
    standIn.updateMatrix()
    const handlers = createNodeEventHandlers(
      { id: 'element_hover', type: 'element' } as never,
      'element' as never,
    )
    const point = new Vector3(4, 4, 4)
    handlers.onPointerEnter({ object: standIn, point, stopPropagation() {} } as never)
    expect(standIn.children).toHaveLength(0)
    standIn.updateMatrixWorld(true)
    const expected = point.clone().applyMatrix4(standIn.matrixWorld.clone().invert())
    expect(received[0]!.localPosition).toEqual(expected.toArray())
  } finally {
    emitter.off('element:enter' as never, listen as never)
    compiler.clear()
    material.dispose()
  }
})
