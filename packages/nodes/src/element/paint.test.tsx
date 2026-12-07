import { expect, test } from 'bun:test'
import type { ElementLike } from '@pascal-app/core'
import { ClassElementNode, ElementNode, ElementTypeNode, useScene } from '@pascal-app/core'
import { plainGeometryToObject3D } from '@pascal-app/viewer'
import { InstancedMesh, Matrix4, type MeshStandardMaterial } from 'three'
import { installMountedScene } from '../__tests__/harness'
import { isSlotPaintPreviewActive } from '../shared/slot-paint'
import { box } from './box'
import { elementPaint } from './paint'
import { buildPlainElementGeometry } from './plain-geometry'

installMountedScene()

const shape = { kind: 'recipe', recipeId: 'pascal:box', version: 1 } as const
const build = (node: ElementLike, nodes = {}) =>
  buildPlainElementGeometry({
    node,
    deps: { nodes },
    detail: 'high',
    depsVersion: '',
  })

test('saved assemblies retain glass and metal defaults beneath explicit element, row and part finishes', () => {
  const glass = ElementTypeNode.parse({
    id: 'element-type_glass',
    bimClass: 'building-element-proxy',
    shapeSource: shape,
    slots: { body: 'scene:mat_glass' },
  })
  const metal = ElementTypeNode.parse({
    id: 'element-type_metal',
    bimClass: 'building-element-proxy',
    shapeSource: shape,
    slots: { body: 'scene:mat_metal' },
  })
  const assembly = ElementTypeNode.parse({
    id: 'element-type_assembly',
    bimClass: 'assembly',
    shapeSource: { kind: 'none' },
    slots: { body: 'scene:mat_parent_default' },
    parts: [glass, metal].map((type, index) => ({
      partId: index ? 'frame' : 'pane',
      typeId: type.id,
      namePattern: type.id,
      bimClass: 'building-element-proxy',
      localPosition: [index * 2, 0, 0],
      localRotation: [0, 0, 0],
    })),
  })
  const saved = JSON.stringify({
    id: 'element_saved',
    type: 'assembly',
    containedIn: null,
    typeId: assembly.id,
    placements: {
      generator: { kind: 'explicit' },
      rows: [{ placementId: 'one', pose: [0, 0, 0, 0, 0, 0] }],
    },
  })
  const node = ClassElementNode.parse(JSON.parse(saved))
  const nodes = Object.fromEntries([glass, metal, assembly].map((n) => [n.id, n]))
  const finishes = (n: ElementLike) => {
    const result = build(n, nodes)
    return Object.fromEntries(
      result.parts.flatMap((p) =>
        p.instanceKeys!.map((key) => [
          key.split('/').at(-1),
          result.materialSlots.find((s) => s.slotId === p.materialSlot)!.materialRef,
        ]),
      ),
    )
  }
  expect(finishes(node)).toEqual({ pane: 'scene:mat_glass', frame: 'scene:mat_metal' })
  node.slots.body = 'scene:mat_element'
  expect(finishes(node)).toEqual({ pane: 'scene:mat_element', frame: 'scene:mat_element' })
  node.placements!.rows[0]!.slotOverrides = { body: 'scene:mat_row' }
  expect(finishes(node)).toEqual({ pane: 'scene:mat_row', frame: 'scene:mat_row' })
  node.placements!.rows[0]!.partOverrides = { pane: { slotOverrides: { body: 'scene:mat_part' } } }
  expect(finishes(node)).toEqual({ pane: 'scene:mat_part', frame: 'scene:mat_row' })
})

test('island hits address one instance for eyedropper, preview, commit and erase', () => {
  const node = ElementNode.parse({
    id: 'element_island',
    bimClass: 'building-element-proxy',
    containedIn: null,
    shapeSource: shape,
    placements: {
      generator: { kind: 'explicit' },
      rows: [
        { placementId: 'one', pose: [0, 0, 0, 0, 0, 0] },
        { placementId: 'two', pose: [2, 0, 0, 0, 0, 0] },
      ],
    },
  })
  useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
  const root = plainGeometryToObject3D(build(node), node.id)
  const mesh = root.children[0] as InstancedMesh
  expect(mesh).toBeInstanceOf(InstancedMesh)
  const role = elementPaint.resolveRole({ node, hitObject: mesh, materialIndex: 0, instanceId: 1 })!
  expect(JSON.parse(role)).toEqual([`${node.id}#two`, 'body'])
  expect(
    elementPaint.getEffectiveMaterial!({ node, role, nodes: { [node.id]: node } }),
  ).not.toBeNull()
  const args = {
    node,
    role,
    root,
    material: { properties: { color: '#ff0000' } },
    materialPreset: undefined,
  }
  const original = new Matrix4()
  mesh.getMatrixAt(1, original)
  const restore = elementPaint.applyPreview(args)!
  expect(isSlotPaintPreviewActive(node.id)).toBe(true)
  expect(mesh.children).toHaveLength(1)
  expect((mesh.children[0] as InstancedMesh).material).not.toBe(mesh.material)
  const zero = new Matrix4()
  mesh.getMatrixAt(1, zero)
  expect(zero.elements[0]).toBe(0)
  restore()
  expect(isSlotPaintPreviewActive(node.id)).toBe(false)
  expect(mesh.children).toHaveLength(0)
  mesh.getMatrixAt(1, zero)
  expect(zero).toEqual(original)
  elementPaint.commit!(args)
  const current = useScene.document.get(node.id) as ElementLike
  expect(current.placements!.rows[0]!.slotOverrides).toBeUndefined()
  expect(current.placements!.rows[1]!.slotOverrides!.body).toMatch(/^scene:/)
  const erase = { ...args, node: current, material: undefined }
  const reset = elementPaint.applyPreview(erase)!
  expect(reset).toBeTypeOf('function')
  reset()
  elementPaint.commit!(erase)
  expect(
    (useScene.document.get(node.id) as ElementLike).placements!.rows[1]!.slotOverrides?.body,
  ).toBeUndefined()
})

test('placementless assemblies preview and commit the same whole-element slot', () => {
  const type = ElementTypeNode.parse({
    id: 'element-type_pair',
    bimClass: 'assembly',
    shapeSource: { kind: 'none' },
    parts: ['left', 'right'].map((partId, index) => ({
      partId,
      namePattern: partId,
      bimClass: 'building-element-proxy',
      shape,
      localPosition: [index * 2, 0, 0],
      localRotation: [0, 0, 0],
    })),
  })
  const node = ClassElementNode.parse({
    id: 'element_pair',
    type: 'assembly',
    containedIn: null,
    typeId: type.id,
  })
  const nodes = { [node.id]: node, [type.id]: type }
  useScene.setState({ nodes, rootNodeIds: [node.id] })
  const root = plainGeometryToObject3D(build(node, nodes), node.id)
  const mesh = root.children[0] as InstancedMesh
  const role = elementPaint.resolveRole({ node, hitObject: mesh, materialIndex: 0, instanceId: 0 })!
  expect(JSON.parse(role)[0]).toBe(node.id)
  const args = {
    node,
    role,
    root,
    material: { properties: { color: '#ff0000' } },
    materialPreset: undefined,
  }
  const restore = elementPaint.applyPreview(args)!
  expect((mesh.material as MeshStandardMaterial).color.getHexString()).toBe('ff0000')
  elementPaint.commit!(args)
  ;(restore as typeof restore & { commit(): void }).commit()
  const current = useScene.document.get(node.id) as ElementLike
  const result = build(current, nodes)
  expect(result.parts.flatMap((p) => p.instanceKeys)).toHaveLength(2)
  expect(result.materialSlots.every((s) => s.materialRef === current.slots.body)).toBe(true)
})

test('object scope previews and commits every raw slot on a multi-slot element', () => {
  const geometry = box(1, 1, 1)
  const node = ElementNode.parse({
    id: 'element_slots',
    bimClass: 'building-element-proxy',
    containedIn: null,
    shapeSource: {
      kind: 'mesh',
      plainGeometry: {
        geometryHash: 'two-slots',
        bounds: geometry.bounds,
        parts: ['frame', 'glass'].map((slot) => ({
          partId: slot,
          materialSlot: slot,
          positions: Array.from(geometry.positions),
          normals: Array.from(geometry.normals),
          indices: Array.from(geometry.indices),
          uvs: Array.from(geometry.uvs),
        })),
        materialSlots: ['frame', 'glass'].map((slotId) => ({
          slotId,
          default: { color: '#ffffff', roughness: 0.5, metalness: 0 },
        })),
      },
    },
  })
  useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
  const root = plainGeometryToObject3D(build(node), node.id)
  expect(root.children).toHaveLength(2)
  const restores: (() => void)[] = []
  for (const role of ['frame', 'glass']) {
    const args = {
      node,
      role,
      root,
      material: { properties: { color: '#ff0000' } },
      materialPreset: undefined,
    }
    expect(elementPaint.roleLabel!(node, role)).toBe(role)
    expect(elementPaint.buildPatch({ ...args, materialPreset: 'scene:mat_test' }).slots).toEqual({
      [role]: 'scene:mat_test',
    })
    restores.push(elementPaint.applyPreview(args)!)
    elementPaint.commit!(args)
  }
  for (const mesh of root.children as InstancedMesh[]) {
    expect((mesh.material as MeshStandardMaterial).color.getHexString()).toBe('ff0000')
  }
  for (const restore of restores) restore()
  const current = useScene.document.get(node.id) as ElementLike
  expect(Object.keys(current.slots).sort()).toEqual(['frame', 'glass'])
  for (const role of ['frame', 'glass']) {
    expect(
      elementPaint.getEffectiveMaterial!({
        node: current,
        role,
        nodes: {},
        materials: useScene.getState().materials,
      })!.material!.properties!.color,
    ).toBe('#ff0000')
  }
})
