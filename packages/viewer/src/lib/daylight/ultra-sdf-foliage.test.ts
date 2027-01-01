import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, ItemNode, LevelNode, nodeRegistry } from '@pascal-app/core'
import { ProceduralItemNode, parseRecipe } from '@pascal-app/core/procedural-items'
import { onlyKinds } from '../__tests__/viewer-kinds'
import type { ThingLabels } from '../viewer-contribution'
import { BOX_CATEGORY_PROP, extractRawBoxes, RAW_BOX_STRIDE } from './ultra-sdf-extract'
import { isSparseFoliage } from './ultra-sdf-foliage'
import { readKinds } from './ultra-sdf-kinds'

/** A thing with a body that is told by labels of its own. */
const labelled = (node: AnyNode, labels: ThingLabels) => ({ ...node, labels }) as AnyNode
const thingLabels = (node: AnyNode) => (node as unknown as { labels: ThingLabels }).labels

let restoreKinds = () => {}
beforeAll(() => {
  restoreKinds = onlyKinds({ item: { thingLabels }, 'procedural-item': { thingLabels } })
})
afterAll(() => restoreKinds())

type Filed = {
  name: string
  category?: string
  tags?: string[]
  functionTags?: string[]
  as?: string
}

const item = ({ as, name, category = 'furniture', tags = [], functionTags = [] }: Filed) =>
  labelled(
    ItemNode.parse({
      id: 'item_thing',
      parentId: 'level_1',
      position: [2, 0, 2],
      asset: {
        id: 'thing',
        name: 'Thing',
        category: 'furniture',
        thumbnail: '',
        src: 'https://example.com/thing.glb',
        dimensions: [0.69, 1.63, 0.83],
      },
    }),
    { names: [as, name], category, tags: [...tags, ...functionTags] },
  )

/** The solid boxes that a node puts in the distance field, by category. */
function boxesOf(node: AnyNode): number[] {
  const nodes = Object.fromEntries(
    [
      BuildingNode.parse({ id: 'building_1', children: ['level_1'] }),
      LevelNode.parse({ id: 'level_1', parentId: 'building_1', level: 0, children: [node.id] }),
      node,
    ].map((each) => [each.id, each]),
  )
  // As the worker gets it: by message, and with no kind registered there.
  const message = structuredClone({ nodes, kinds: readKinds(nodes) })
  const restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  const { data, nodeIds } = extractRawBoxes(message.nodes, message.kinds)
  restore()
  return nodeIds.flatMap((id, i) => (id === node.id ? [data[i * RAW_BOX_STRIDE + 8]!] : []))
}

/** As the built-in catalog, the taxonomy, scripts and people file and name them. */
const PLANTS: Filed[] = [
  { name: 'Indoor Plant', tags: ['plant', 'foliage', 'houseplant', 'ceramic'] },
  { name: 'Small Plant', tags: ['countertop', 'decor', 'vegetation'] },
  { name: 'Fir', category: 'outdoor', tags: ['fir', 'tree', 'plant'] },
  { name: 'Bush', category: 'outdoor', tags: ['bush', 'shrub'] },
  { name: 'Tree', category: 'outdoor', tags: ['vegetation'] },
  { name: 'Lyrata 180', category: 'indoor-plants' },
  { name: 'Lyrata 180', category: 'decor', functionTags: ['indoor-plants'] },
  { name: 'Olive tree in a terracotta pot', category: 'decor' },
  { name: 'Potted olive', category: 'decor' },
  { name: 'Ficus on a wooden stand' },
  { name: 'Light green ficus' },
  { name: 'Desk plant' },
  { name: 'Vase with branches', category: 'decor' },
  { name: 'Model 12', as: 'Potted ficus' },
  { name: 'Ficus_01' },
  { name: 'potted_olive_tree_v2' },
  { name: 'FicusLarge03' },
  { name: 'IndoorPlant' },
  { name: 'Christmas tree', category: 'decor' },
]

const SOLIDS: Filed[] = [
  { name: 'Sofa', tags: ['floor', 'seating'] },
  { name: 'Olive', category: 'sofas' },
  { name: 'Olive velvet armchair' },
  { name: 'Sofa, olive' },
  { name: 'Bench with plants' },
  { name: 'Shelf and plants' },
  { name: 'Plant stand', category: 'decor', tags: ['plant', 'stand'] },
  { name: 'Plant stand', category: 'plants' },
  { name: 'Coat tree' },
  { name: 'coat_tree_02' },
  { name: 'plant_stand_01', tags: ['plant'] },
  { name: 'built_in_plant_shelf' },
  { name: 'power-plant' },
  { name: 'power_plant' },
  { name: 'PowerPlant01' },
  { name: 'Power plant', tags: ['plant', 'industrial'] },
  { name: 'treatment-plant' },
  { name: 'Water treatment plant' },
  { name: 'manufacturing-plant' },
  { name: 'Plant room' },
  { name: 'Generator', tags: ['power-plant', 'plant'] },
  { name: 'eggplant' },
  { name: 'egg_plant' },
  { name: 'Tree trunk coffee table' },
  { name: 'Palm floor lamp' },
  { name: 'Street sign' },
  { name: 'Modular Cabinet', tags: ['cabinet', 'wood'] },
  { name: 'Double Bed' },
  { name: 'Dining Table' },
  { name: 'Bathroom Sink', category: 'bathroom', tags: ['vanity'] },
  { name: 'Bathtub', category: 'bathroom' },
  { name: 'Kitchen Counter', category: 'kitchen' },
  { name: 'Fridge', category: 'appliance' },
  { name: 'Bookshelf' },
  { name: 'Column', tags: ['pillar', 'marble'] },
]

const label = (filed: Filed) => `${filed.as ?? filed.name} (${filed.category ?? 'furniture'})`

test.each(PLANTS.map((filed) => [label(filed), filed] as const))(
  'a plant leaves no box in the field: %s',
  (_, filed) => {
    expect(boxesOf(item(filed))).toEqual([])
    // The same thing by another name does.
    expect(boxesOf(item({ name: 'Thing' }))).toEqual([BOX_CATEGORY_PROP])
  },
)

test.each(SOLIDS.map((filed) => [label(filed), filed] as const))(
  'furniture keeps its box: %s',
  (_, filed) => {
    expect(boxesOf(item(filed))).toEqual([BOX_CATEGORY_PROP])
  },
)

const RECIPE = {
  version: 1,
  description: 'A box on the floor.',
  parameters: [
    { id: 'height', label: 'Height', default: 1.6, min: 1, max: 2, step: 0.1, unit: 'm' },
  ],
  slots: [{ id: 'body', label: 'Body', color: '#805030' }],
  parts: [
    {
      id: 'body',
      label: 'Body',
      count: 1,
      shapes: [
        {
          id: 'box',
          primitive: 'box',
          slot: 'body',
          size: [0.6, 'height', 0.6],
          position: [0, 0.8, 0],
        },
      ],
    },
  ],
  constraints: [],
}

const recipe = (name: string, filed?: Omit<ThingLabels, 'names'>) =>
  labelled(
    ProceduralItemNode.parse({
      id: 'procedural-item_thing',
      parentId: 'level_1',
      recipe: parseRecipe({ ...RECIPE, name }),
    }),
    { names: [name], parts: RECIPE.parts, ...filed },
  )

test('a procedural plant leaves no box, whether its name or its classification tells', () => {
  const filed = { category: 'decor', tags: ['indoor-plants'] }
  expect(isSparseFoliage(recipe('Lyrata', filed))).toBe(true)
  expect(boxesOf(recipe('Lyrata', filed))).toEqual([])
  expect(boxesOf(recipe('Potted olive'))).toEqual([])
  expect(boxesOf(recipe('Side table'))).toEqual([BOX_CATEGORY_PROP])
})

/** A recipe with a box for each of these parts, each standing on the one before. */
const grown = (name: string, labels: string[]) => {
  const parts = labels.map((label, i) => ({
    ...RECIPE.parts[0],
    id: `part_${i}`,
    label,
    ...(i && { parent: `part_${i - 1}` }),
  }))
  return labelled(
    ProceduralItemNode.parse({
      id: 'procedural-item_thing',
      parentId: 'level_1',
      recipe: parseRecipe({ ...RECIPE, version: 2, name, parts }),
    }),
    { names: [name], parts: parts.map(({ id, label }) => ({ id, label })) },
  )
}

test.each([
  ['Corner piece', ['Pot', 'Foliage']],
  ['Lyrata', ['Terracotta pot', 'Soil', 'Trunk', 'Leaves 1', 'leaves_2']],
  ['Entrance', ['Planter', 'Stems', 'Fronds']],
])('a procedural plant is told by what it is made of: %s of %p', (name, parts) => {
  expect(boxesOf(grown(name, parts))).toEqual([])
})

test.each([
  ['Bench with planter', ['Pot', 'Foliage']],
  ['Corner piece', ['Pot', 'Foliage', 'Seat']],
  ['Corner piece', ['Pot', 'Lid']],
  ['Extending piece', ['Leaf', 'Leaves', 'Legs', 'Base']],
  ['Pendant', ['Canopy', 'Stem', 'Shade']],
])('what has more to it than pot and leaves keeps its boxes: %s of %p', (name, parts) => {
  expect(boxesOf(grown(name, parts)).length).toBeGreaterThan(0)
})
