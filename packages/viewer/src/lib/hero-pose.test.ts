import { afterEach, expect, test } from 'bun:test'
import { sceneRegistry } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { Box3, BoxGeometry, Group, Matrix4, MeshStandardMaterial } from 'three'
import { RenderCompiler } from '../engine/compiler/render-compiler'
import { unionRegisteredNodeBounds } from './hero-pose'

const box = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: box.attributes.position!.array as Float32Array,
  normals: box.attributes.normal!.array as Float32Array,
  indices: box.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
}

afterEach(() => sceneRegistry.clear())

test('framing a scene measures compiled elements without materializing them, to the same box', () => {
  const revision = { epoch: 'test', sequence: 1 }
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  compiler.root.position.set(3, 1, -2)
  const material = new MeshStandardMaterial()
  try {
    compiler.apply({
      revision,
      upsert: [0, 1, 2].map((row) => ({
        key: `element_frame#${row}/body`,
        address: `element_frame#${row}/body`,
        nodeId: 'element_frame',
        storeyId: 'level_frame',
        part,
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeRotationY(0.4).setPosition(row * 3, row, 0),
      })),
    })
    const standIn = compiler.standIns.get('element_frame')!
    const framed = unionRegisteredNodeBounds({ excludeTypes: [] })
    expect(standIn.children).toHaveLength(0)
    // Measuring the materialized proxies, as framing did, gives the same box.
    const materialized = new Box3().setFromObject(standIn)
    expect(standIn.children.length).toBeGreaterThan(0)
    expect(framed!.min.toArray().map((v) => +v.toFixed(6))).toEqual(
      materialized.min.toArray().map((v) => +v.toFixed(6)),
    )
    expect(framed!.max.toArray().map((v) => +v.toFixed(6))).toEqual(
      materialized.max.toArray().map((v) => +v.toFixed(6)),
    )
  } finally {
    compiler.clear()
    material.dispose()
  }
})
