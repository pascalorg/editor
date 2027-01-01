import { afterEach, expect, test } from 'bun:test'
import { sceneRegistry } from '@pascal-app/core'
import { Box3, BoxGeometry, Group, Matrix4, MeshBasicMaterial, Vector3 } from 'three'
import { RenderCompiler } from '../../../engine/compiler/render-compiler'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import type { CompilerPrimitive } from '../../../engine/compiler/types'
import { compiledMeshes, drawnPartCount, ownBounds } from './compiled-parts'

const box = new BoxGeometry()
const material = new MeshBasicMaterial()
let compiler: RenderCompiler | undefined

afterEach(() => {
  compiler?.clear()
  compiler = undefined
  sceneRegistry.clear()
})

type Part = { id: string; x: number; part?: object; pickOnly?: true }

function compiled(...parts: Part[]) {
  compiler = new RenderCompiler(new Group())
  const revision = { epoch: 'parts', sequence: 1 }
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  compiler.apply({
    revision,
    upsert: parts.map(({ id, x, part, pickOnly }) => ({
      key: `thing_a:${id}`,
      address: `thing_a:${id}`,
      nodeId: 'thing_a',
      storeyId: 'level_a',
      geometryHash: 'box',
      material,
      pickOnly,
      matrix: new Matrix4().makeTranslation(x, 0, 0),
      part: {
        partId: id,
        materialSlot: 'body',
        bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
        positions: box.attributes.position!.array as Float32Array,
        normals: box.attributes.normal!.array as Float32Array,
        indices: box.index!.array as Uint16Array,
        ...part,
      },
    })) as CompilerPrimitive[],
  })
  return sceneRegistry.nodes.get('thing_a') as CompilerStandIn
}

const standing = (root: CompilerStandIn) =>
  Array.from(compiledMeshes(root), (mesh) =>
    Math.round(new Vector3().setFromMatrixPosition(mesh.matrixWorld).x),
  )

test('what moves, is hidden or is only there to be picked holds nobody', () => {
  const root = compiled(
    { id: 'body', x: 1 },
    { id: 'leaf', x: 2, part: { metadata: { proceduralMotion: true } } },
    { id: 'shadow', x: 3, part: { metadata: { shadowOnly: true } } },
    { id: 'hidden', x: 4, part: { visible: false } },
    { id: 'volume', x: 5, pickOnly: true },
  )
  expect(root).toBeInstanceOf(CompilerStandIn)
  expect(root.children).toHaveLength(0)
  expect(standing(root)).toEqual([1])
})

test('parts are read as they are posed now, on a storey that is not shown too', () => {
  const root = compiled({ id: 'body', x: 1 })
  compiler!.preview('thing_a:body', new Matrix4().makeTranslation(7, 0, 0))
  compiler!.root.traverse((object) => {
    if (object !== compiler!.root) object.visible = false
  })
  expect(standing(root)).toEqual([7])
})

test('a root counts its parts, and is empty while it has only been mounted', () => {
  expect(drawnPartCount(undefined)).toBe(0)
  expect(drawnPartCount(new Group())).toBe(0)
  expect(drawnPartCount(new Group().add(new Group()))).toBe(1)
  const root = compiled({ id: 'body', x: 1 }, { id: 'top', x: 3 })
  expect(drawnPartCount(root)).toBe(2)
  expect(ownBounds(root)).toEqual(
    new Box3(new Vector3(0.5, -0.5, -0.5), new Vector3(3.5, 0.5, 0.5)),
  )
})
