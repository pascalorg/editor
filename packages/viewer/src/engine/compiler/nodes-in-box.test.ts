import { afterEach, describe, expect, test } from 'bun:test'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { Box3, BoxGeometry, Group, Matrix4, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { nodesInBox } from './nodes-in-box'
import { RenderCompiler } from './render-compiler'
import type { CompilerPrimitive } from './types'

const revision = { epoch: 'test', sequence: 1 }
const cube = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: cube.attributes.position!.array as Float32Array,
  normals: cube.attributes.normal!.array as Float32Array,
  indices: cube.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
}
const material = new MeshBasicMaterial()
let compiler: RenderCompiler
afterEach(() => compiler.clear())

/** Cubes 2 m apart along X, of two parts each, one over the other. */
function build(count: number) {
  compiler = new RenderCompiler(new Group())
  compiler.expectRevision(revision)
  const upsert = Array.from({ length: count * 2 }, (_, i): CompilerPrimitive => {
    const [nodeId, up] = [`post_${i >> 1}`, i % 2]
    const key = `${nodeId}#${up}`
    const matrix = new Matrix4().makeTranslation((i >> 1) * 2, up * 1.5, 0)
    const at = { key, address: key, nodeId, storeyId: 'level_a' }
    return { ...at, part, geometryHash: 'box', material, matrix }
  })
  compiler.apply({ revision, upsert })
}
const around = (x: number, y = 0, half = 0.6) =>
  new Box3(new Vector3(x - half, y - half, -3), new Vector3(x + half, y + half, 3))

describe('the nodes in a box', () => {
  test('are those with a part that reaches into it', () => {
    build(50)
    expect(nodesInBox(compiler, around(40))).toEqual(new Set(['post_20']))
    expect(nodesInBox(compiler, around(41, 0, 0.7))).toEqual(new Set(['post_20', 'post_21']))
    expect(nodesInBox(compiler, around(40, 6))).toEqual(new Set())
    expect(nodesInBox(compiler, around(41, 0, 0.7), new Set(['post_21']))).toEqual(
      new Set(['post_21']),
    )
  })

  test('are where a preview and the storey have them', () => {
    build(4)
    compiler.preview('post_1#0', new Matrix4().makeTranslation(30, 0, 0))
    expect(nodesInBox(compiler, around(30))).toEqual(new Set(['post_1']))
    compiler.storeys.get('level_a')!.position.y = 10
    compiler.storeys.get('level_a')!.updateMatrix()
    expect(nodesInBox(compiler, around(30))).toEqual(new Set())
    expect(nodesInBox(compiler, around(30, 10))).toEqual(new Set(['post_1']))
  })

  test('are all that a pick in the box can hit, and a pick among them leaves the others', () => {
    build(30)
    for (let x = -1; x < 60; x += 0.25) {
      const ray = new Raycaster(new Vector3(x, 0.1, 2.9), new Vector3(0, 0, -1), 0, 5.8)
      const hits = compiler.pick(ray).map(({ distance }) => distance)
      const few = nodesInBox(compiler, around(x, 0.1, 0.01))
      expect(compiler.pick(ray, undefined, few).map(({ distance }) => distance)).toEqual(hits)
      expect(compiler.pick(ray, undefined, new Set())).toEqual([])
      expect(few!.size).toBe(hits.length ? 1 : 0)
    }
  })
})
