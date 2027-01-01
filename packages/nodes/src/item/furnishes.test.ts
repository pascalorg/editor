import { beforeAll, expect, test } from 'bun:test'
import { type AnyNode, furnishingOf, loadPlugin, nodeRegistry } from '@pascal-app/core'
import { ProceduralItemNode, shelfRecipe } from '@pascal-app/core/procedural-items'
import { renderPlugin } from '../render'
import { ItemNode } from './schema'

beforeAll(async () => {
  if (!nodeRegistry.has('item')) await loadPlugin(renderPlugin)
})

const item = (category: string, asset: object = {}, extra: object = {}) =>
  ItemNode.parse({
    id: 'item_piece',
    parentId: null,
    asset: {
      id: 'piece',
      name: 'Piece',
      category,
      thumbnail: '/t.png',
      src: '/m.glb',
      dimensions: [1, 2, 0.5],
      ...asset,
    },
    ...extra,
  })

test('the catalog says which items are furniture, and how they stand', () => {
  const read = (category: string) => {
    const { indoor, onFloor, still, prop } = furnishingOf(item(category))!
    return { indoor, onFloor, still, prop }
  }
  const none = { indoor: undefined, onFloor: undefined, still: undefined, prop: undefined }
  const indoor = { ...none, indoor: true }
  const onFloor = { ...indoor, onFloor: true }
  const still = { ...onFloor, still: true }
  for (const [category, expected] of [
    ['chair', { ...still, prop: 'decor' }],
    ['rugs', { ...still, prop: 'decor' }],
    ['clutter', { ...still, prop: 'clutter' }],
    ['bathtubs', still],
    ['plant', onFloor],
    ['wall art', indoor],
    ['chandelier', indoor],
    // A scripted asset of any size may be called so.
    ['curtain-wall', none],
    ['structure', none],
    ['misc', none],
  ] as const)
    expect([category, read(category)]).toEqual([category, expected])
})

test('an item is as big as the larger of its catalog size and its model, scaled', () => {
  const plain = furnishingOf(item('chair', {}, { scale: [-3, 1, 1] }))!
  expect(plain).toMatchObject({ size: [3, 2, 0.5], extent: 3 })
  expect(plain).toMatchObject({ interactive: false, animated: false, hung: false })
  const node = item('chair', {}, { scale: [2, 1, 1] })
  const source = { manifest: { bounds: { min: [-1, 0, 0], max: [1, 1, 1] }, animations: [{}] } }
  const modelled = furnishingOf({ ...node, source } as unknown as AnyNode)!
  expect(modelled).toMatchObject({ size: [2, 2, 0.5], extent: 4, animated: true })
})

test('a switch makes an item interactive, a clip makes it animated, a host makes it hang', () => {
  const effects = (kind: string) => ({ interactive: { controls: [], effects: [{ kind }] } })
  const read = (asset: object) => {
    const node = item('chair')
    return furnishingOf({ ...node, asset: { ...node.asset, ...asset } } as unknown as AnyNode)
  }
  expect(read(effects('light'))).toMatchObject({ interactive: true, animated: false })
  expect(read(effects('animation'))).toMatchObject({ interactive: true, animated: true })
  expect(read({ attachTo: 'wall' })).toMatchObject({ hung: true })
})

test('a recipe claims nothing, and a shelf or a cabinet only that it stands indoors', () => {
  const recipe = ProceduralItemNode.parse({ id: 'procedural-item_a', recipe: shelfRecipe })
  expect(furnishingOf(recipe as unknown as AnyNode)).toEqual({})
  for (const type of ['shelf', 'cabinet', 'cabinet-module'])
    expect(furnishingOf({ type } as AnyNode)).toEqual({ indoor: true })
  expect(furnishingOf({ type: 'wall' } as AnyNode)).toBeUndefined()
})
