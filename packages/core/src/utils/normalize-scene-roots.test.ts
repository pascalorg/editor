import { expect, test } from 'bun:test'
import { ElementNode, ElementTypeNode, SiteNode } from '../schema'
import { prepareSceneSnapshot } from '../store/use-scene'
import { normalizeSceneRoots } from './scene-migrations'

const site = SiteNode.parse({ id: 'site_roots' })
const type = ElementTypeNode.parse({
  id: 'element-type_roots',
  bimClass: 'column',
  shapeSource: { kind: 'none' },
})
const element = ElementNode.parse({
  id: 'element_roots',
  bimClass: 'column',
  containedIn: null,
  typeId: type.id,
})
const nodes = { [site.id]: site, [type.id]: type, [element.id]: element }

test('site roots keep independent typed elements and their definitions without registration', () => {
  const roots = [type.id, site.id, element.id]
  const before = structuredClone(nodes)
  expect(normalizeSceneRoots(nodes, roots)).toEqual([type.id, site.id, element.id])
  const loaded = prepareSceneSnapshot(nodes, roots)
  const { bimClass, ...occurrence } = element
  expect(loaded.nodes).toEqual({ ...nodes, [element.id]: { ...occurrence, type: bimClass } })
  expect(loaded.rootNodeIds).toEqual([type.id, site.id, element.id])
  expect(nodes).toEqual(before)
  expect(roots).toEqual([type.id, site.id, element.id])
})

test('missing roots and non-root entries are removed, with or without a site', () => {
  const extra = {
    ...nodes,
    building_a: { type: 'building', parentId: null },
    element_child: { type: 'element', parentId: site.id },
  }
  expect(normalizeSceneRoots(extra, ['missing', 'building_a', 'element_child', type.id])).toEqual([
    'building_a',
    type.id,
    element.id,
  ])
  expect(
    normalizeSceneRoots(extra, ['missing', 'building_a', site.id, 'element_child', type.id]),
  ).toEqual([site.id, type.id, element.id])
})

test('root normalization deduplicates entries', () => {
  expect(normalizeSceneRoots(nodes, [site.id, type.id, site.id, type.id])).toEqual([
    site.id,
    type.id,
    element.id,
  ])
  expect(normalizeSceneRoots(nodes, [type.id, type.id])).toEqual([type.id, element.id])
})

test('root normalization ignores inherited properties', () => {
  const inherited = Object.create({ inherited: { type: 'element-type', parentId: null } })
  inherited[type.id] = type
  expect(normalizeSceneRoots(inherited, ['inherited', 'toString', type.id])).toEqual([type.id])
})

test('a parented site is never a root', () => {
  const parented = { ...nodes, [site.id]: { ...site, parentId: 'building_parent' } }
  expect(normalizeSceneRoots(parented, [site.id, type.id])).toEqual([type.id, element.id])
})

for (const withSite of [false, true]) {
  test(`missing independent roots are appended in id order (site=${withSite})`, () => {
    const extra = {
      ...nodes,
      'element-type_z': { ...type, id: 'element-type_z' },
      'element-type_a': { ...type, id: 'element-type_a' },
      element_child: { ...element, id: 'element_child', parentId: site.id },
    }
    const roots = withSite ? [element.id, site.id, type.id] : [element.id, type.id]
    const expected = [...roots, 'element-type_a', 'element-type_z']
    expect(normalizeSceneRoots(extra, roots)).toEqual(expected)
    expect(normalizeSceneRoots(extra, expected)).toEqual(expected)
  })
}
