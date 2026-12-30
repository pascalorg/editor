import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  type AnyNode,
  CeilingNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  SiteNode,
  SlabNode,
  WallNode,
} from '@pascal-app/core'
import { ProceduralItemNode, parseRecipe } from '@pascal-app/core/procedural-items'
import { publishedKind, viewerContribution } from '@pascal-app/viewer'
import { Group, Mesh, MeshStandardMaterial, PlaneGeometry } from 'three'
import { builtinPlugin } from '../index'

let restoreKinds = () => {}
beforeAll(() => {
  restoreKinds = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes!) nodeRegistry._register(definition)
})
afterAll(() => restoreKinds())

const outline: [number, number][] = [
  [-5, -5],
  [5, -5],
  [5, 5],
  [-5, 5],
]
const inStorey = (node: AnyNode) => {
  const level = LevelNode.parse({ id: 'level_0', level: 0, height: 3.6, children: [node.id] })
  return { level_0: level, [node.id]: node } as Record<string, AnyNode>
}
const ceiling = (more: object = {}) =>
  CeilingNode.parse({ parentId: 'level_0', polygon: outline, height: 2.2, ...more })
const slab = (more: object) => SlabNode.parse({ parentId: 'level_0', polygon: outline, ...more })

test('a ceiling keeps the rain off from where it hangs, not from the top of its storey', () => {
  const plateOf = (node: AnyNode) => {
    const { rainShelter } = viewerContribution(node)!
    return typeof rainShelter === 'function' ? rainShelter(node, inStorey(node)) : null
  }
  // The plenum over it is open to the rain: nothing covers the 1.4 m up to the next floor.
  expect(plateOf(ceiling())).toMatchObject({ outline, low: 2.2, high: 2.2 })
  // A build-up lifts its upper face by what it is made of.
  const buildUp = { finish: { thickness: 0.0125 }, decking: { thickness: 0.018 } }
  const built = plateOf({ ...ceiling(), buildUp } as never)!
  expect([built.low, built.high]).toEqual([2.2, expect.closeTo(2.2305, 6)])
})

test('a ceiling and a slab are solids as thick as they are built', () => {
  const plateOf = (node: AnyNode) => viewerContribution(node)!.solidPlate!(node, inStorey(node))
  const buildUp = { finish: { thickness: 0.05 }, decking: { thickness: 0.15 } }
  expect(plateOf({ ...ceiling(), buildUp } as never)).toMatchObject({
    ...{ outline, low: 2.2, high: expect.closeTo(2.4, 6), face: 'bottom' },
  })
  expect(plateOf(slab({ elevation: 0.1, thickness: 0.4 }))).toMatchObject({
    ...{ outline, low: expect.closeTo(-0.3, 6), high: 0.1, face: 'top', floor: true, pool: false },
  })
  expect(plateOf(slab({ elevation: -1.4, thickness: 0.2, recessed: true }))).toMatchObject({
    ...{ low: expect.closeTo(-1.6, 6), high: -1.4, face: 'top', floor: false, pool: true },
  })
})

const thing = (asset: object, more: object = {}) =>
  ItemNode.parse({
    ...{ id: 'item_thing', parentId: 'l0', position: [2, 0, 2], ...more },
    asset: {
      ...{ id: 'thing', name: 'Thing', category: 'furniture', thumbnail: '' },
      ...{ src: 'https://example.com/thing.glb', dimensions: [0.7, 1.4, 0.8], ...asset },
    },
  })

const isPlant = (node: AnyNode) => publishedKind(node).foliage

test('an item is a plant by its name, the one it is called, its category and both its tags', () => {
  for (const plant of [
    thing({ name: 'Potted olive' }),
    thing({}, { name: 'Potted ficus' }),
    thing({ category: 'indoor-plants' }),
    thing({ category: 'decor', tags: ['plant'] }),
    thing({ category: 'decor', functionTags: ['indoor-plants'] }),
  ])
    expect(isPlant(plant)).toBe(true)
  for (const solid of [thing({}), thing({ name: 'Olive', category: 'sofas' })])
    expect(isPlant(solid)).toBe(false)
})

test('a recipe is one by its name, its classification and its parts', () => {
  const recipe = (name: string, labels = ['Body'], classification?: object) =>
    ProceduralItemNode.parse({
      id: 'procedural-item_thing',
      recipe: parseRecipe({
        ...{ version: 1, name, description: 'A piece.', constraints: [] },
        ...(classification && { classification }),
        parameters: [
          { id: 'height', label: 'Height', default: 1, min: 1, max: 2, step: 0.1, unit: 'm' },
        ],
        slots: [{ id: 'body', label: 'Body', color: '#805030' }],
        parts: labels.map((label, i) => ({
          ...{ id: `part_${i}`, label, count: 1 },
          shapes: [
            {
              ...{ id: 'box', primitive: 'box', slot: 'body' },
              ...{ size: [0.6, 'height', 0.6], position: [0, 0.5, 0] },
            },
          ],
        })),
      }),
    })
  const filed = { category: 'decor', functionTags: ['indoor-plants'], tags: [] }
  expect(isPlant(recipe('Lyrata', ['Body'], filed))).toBe(true)
  expect(isPlant(recipe('Potted olive'))).toBe(true)
  expect(isPlant(recipe('Corner piece', ['Pot', 'Foliage']))).toBe(true)
  expect(isPlant(recipe('Corner piece', ['Pot', 'Lid']))).toBe(false)
})

test('the meshes of an item are its solid where the document gives it none', () => {
  expect(viewerContribution(thing({}))!.solidMeshes).toBe(true)
})

test('an item is furniture of its scaled size and its main finish, unless it hangs', () => {
  const furniture = (node: AnyNode) => viewerContribution(node)!.furniture!(node)
  const slots = [
    { color: '#000000', transparent: true },
    { color: '#ffffff' },
    { color: '#805030' },
    { color: '#101010', emissive: true },
  ]
  const chair = { ...thing({}, { scale: [2, 1, 1] }), source: { manifest: { slots } } }
  expect(furniture(chair as never)).toEqual({ size: [1.4, 1.4, 0.8], color: '#805030' })
  expect(furniture(thing({}))).toEqual({ size: [0.7, 1.4, 0.8], color: undefined })
  expect(furniture(thing({ attachTo: 'ceiling' }))).toBeNull()
})

test('the ground of a site ends at its property line', () => {
  const site = SiteNode.parse({ polygon: { type: 'polygon', points: outline } })
  expect(viewerContribution(site)!.lot!(site)).toEqual(outline)
})

test('a site exposes its coastal and pond water sheets via waterBodies', () => {
  const site = SiteNode.parse({
    polygon: { type: 'polygon', points: outline },
    water: { enabled: true, levelM: -0.5 },
  })
  const group = new Group()
  const pond = new Mesh(new PlaneGeometry(2, 2), new MeshStandardMaterial())
  pond.name = 'site-water'
  const coastMat = new MeshStandardMaterial()
  coastMat.userData.noRooms = true
  const coast = new Mesh(new PlaneGeometry(10, 10), coastMat)
  coast.position.y = -0.5
  const dry = new Mesh(new PlaneGeometry(4, 4), new MeshStandardMaterial())
  group.add(pond, coast, dry)

  const bodies = viewerContribution(site)!.waterBodies!(site, group)
  expect(bodies).toEqual([
    { mesh: pond, open: true },
    { mesh: coast, open: true },
  ])
})

test('a wall declares its preferred interior albedo side', () => {
  const frontOut = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    frontSide: 'exterior',
    backSide: 'interior',
  })
  const backOut = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    frontSide: 'interior',
    backSide: 'exterior',
  })
  const interior = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    frontSide: 'interior',
    backSide: 'interior',
  })
  expect(viewerContribution(frontOut)!.albedoSide!(frontOut)).toBe(-1)
  expect(viewerContribution(backOut)!.albedoSide!(backOut)).toBe(1)
  expect(viewerContribution(interior)!.albedoSide!(interior)).toBe(0)
})
