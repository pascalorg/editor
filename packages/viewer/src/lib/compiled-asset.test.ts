import { expect, test } from 'bun:test'
import type { AnyNode } from '@pascal-app/core'
import { BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial, Raycaster, Vector3 } from 'three'
import { RenderCompiler } from '../engine/compiler/render-compiler'
import { compileAssetPrimitives } from './compiled-asset'

test('repeated GLB primitives share buffers and preserve authored materials, slots, transforms and ray hits', () => {
  const geometry = new BoxGeometry(1, 1, 1)
  geometry.clearGroups()
  geometry.addGroup(0, 18, 0)
  geometry.addGroup(18, 18, 1)
  const materials = [
    new MeshStandardMaterial({ color: 'red' }),
    new MeshStandardMaterial({ color: 'blue' }),
  ]
  const source = new Group()
  source.position.set(1, 2, 0)
  const mesh = new Mesh(geometry, materials)
  mesh.castShadow = true
  mesh.userData.slotId = ['paint', 'metal']
  source.add(mesh)
  const node = { id: 'item_first', type: 'item', visible: true } as AnyNode
  const first = compileAssetPrimitives(source, node, 'level_a', new Matrix4())
  const second = compileAssetPrimitives(
    source,
    { ...node, id: 'item_second' } as AnyNode,
    'level_a',
    new Matrix4().makeTranslation(3, 0, 0),
  )
  expect(first).toHaveLength(2)
  expect(first[0]!.part.positions).toBe(second[0]!.part.positions)
  expect(first[0]!.material).toBe(materials[0]!)
  expect(first[1]!.material).toBe(materials[1]!)
  expect(first[0]!.part.materialSlot).toBe('paint')
  expect(second[0]!.matrix.elements.slice(12, 15)).toEqual([4, 2, 0])
  const compiler = new RenderCompiler(new Group())
  const revision = { epoch: 'asset', sequence: 1 }
  compiler.expectRevision(revision)
  compiler.apply({ revision, upsert: [...first, ...second] })
  expect(compiler.pages.size).toBe(2)
  expect(compiler.identity.nodes.get('item_first')?.size).toBe(2)
  const hits = compiler.pick(new Raycaster(new Vector3(1, 2, 5), new Vector3(0, 0, -1)))
  expect(hits[0]!.object.userData.nodeId).toBe('item_first')
  expect(hits[0]!.object.userData.slotId).toBe('metal')
  expect(source.children).toEqual([mesh])
  compiler.clear()
  geometry.dispose()
  for (const material of materials) material.dispose()
})

test('scalar GLB materials ignore geometry groups and non-slot assets do not invent a paint role', () => {
  const source = new Group()
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  source.add(new Mesh(geometry, material))
  const node = { id: 'item_plain', type: 'item', visible: true } as AnyNode
  const primitives = compileAssetPrimitives(source, node, '', new Matrix4())
  expect(primitives).toHaveLength(1)
  expect(primitives[0]!.material).toBe(material)
  const compiler = new RenderCompiler(new Group())
  const revision = { epoch: 'scalar', sequence: 0 }
  compiler.expectRevision(revision)
  compiler.apply({ revision, upsert: primitives })
  expect(compiler.outline(node.id)[0]!.userData.slotId).toBeNull()
  compiler.clear()
  geometry.dispose()
  material.dispose()
})
