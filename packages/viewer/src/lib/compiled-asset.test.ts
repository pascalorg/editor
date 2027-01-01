import { expect, test } from 'bun:test'
import { type AnyNode, areSemanticValuesEqual, type GeometryContext } from '@pascal-app/core'
import { BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial, Raycaster, Vector3 } from 'three'
import { RenderCompiler } from '../engine/compiler/render-compiler'
import { AssetTemplates, type AssetTier, compileAssetPrimitives } from './compiled-asset'
import { DocumentSupport } from './document-support'
import type { VisualLevel } from './visual-lod'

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

test('each level of detail of a model has a template of its own, and a node that changes level is made again', async () => {
  const fetched: string[] = []
  const freed: string[] = []
  const load = (mesh: string) => async () => {
    fetched.push(mesh)
    const root = new Group()
    root.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial()))
    return { root, release: () => void freed.push(mesh) }
  }
  const asset = { eligible: () => true, key: () => 'chair', load: load('model') }
  const tier = (level: VisualLevel): AssetTier => ({
    level,
    mesh: `mesh_${level}`,
    load: load(`mesh_${level}`),
  })
  const node = { id: 'item_chair', type: 'item', visible: true } as AnyNode
  const ctx = {} as GeometryContext
  const templates = new AssetTemplates(new DocumentSupport())
  const inputs = (level: VisualLevel) => templates.inputs(node, asset, ctx, 'level_a', tier(level))
  const build = async (level: VisualLevel) =>
    (await templates.build(node, asset, ctx, inputs(level), [], tier(level))).primitives

  const far = await build(2)
  expect(far.map((primitive) => primitive.visualLevel)).toEqual([2])
  expect(templates.madeLevel(node.id)).toBe(2)
  // The compiler makes a node again only when its inputs differ.
  expect(areSemanticValuesEqual(inputs(2), inputs(2))).toBe(true)
  expect(areSemanticValuesEqual(inputs(2), inputs(0))).toBe(false)

  const near = await build(0)
  expect(near.map((primitive) => primitive.visualLevel)).toEqual([0])
  expect(templates.madeLevel(node.id)).toBe(0)
  expect(near[0]!.part.positions).not.toBe(far[0]!.part.positions)
  expect(fetched).toEqual(['mesh_2', 'mesh_0'])
  expect(freed).toEqual(['mesh_2'])
  templates.clear()
  expect(freed).toEqual(['mesh_2', 'mesh_0'])
})
