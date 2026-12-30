import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, ItemNode, LevelNode } from '@pascal-app/core'
import { ProceduralItemNode, parseRecipe } from '@pascal-app/core/procedural-items'
import { BOX_CATEGORY_PROP, extractRawBoxes, RAW_BOX_STRIDE } from './ultra-sdf-extract'
import { isSparseFoliage } from './ultra-sdf-foliage'

type Filed = {
  name: string
  category?: string
  tags?: string[]
  functionTags?: string[]
  as?: string
}

const item = ({ as, name, category = 'furniture', tags, functionTags }: Filed) =>
  ItemNode.parse({
    id: 'item_thing',
    parentId: 'level_1',
    name: as,
    position: [2, 0, 2],
    asset: {
      id: 'thing',
      name,
      category,
      tags,
      functionTags,
      thumbnail: '',
      src: 'https://example.com/thing.glb',
      dimensions: [0.69, 1.63, 0.83],
    },
  })

/** The solid boxes that a node puts in the distance field, by category. */
function boxesOf(node: AnyNode): number[] {
  const nodes = [
    BuildingNode.parse({ id: 'building_1', children: ['level_1'] }),
    LevelNode.parse({ id: 'level_1', parentId: 'building_1', level: 0, children: [node.id] }),
    node,
  ]
  const { data, nodeIds } = extractRawBoxes(Object.fromEntries(nodes.map((n) => [n.id, n])))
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

const recipe = (name: string, classification?: object) =>
  ProceduralItemNode.parse({
    id: 'procedural-item_thing',
    parentId: 'level_1',
    recipe: parseRecipe({ ...RECIPE, name, ...(classification && { classification }) }),
  })

test('a procedural plant leaves no box, whether its name or its classification tells', () => {
  const filed = { category: 'decor', functionTags: ['indoor-plants'], tags: [] }
  expect(isSparseFoliage(recipe('Lyrata', filed))).toBe(true)
  expect(boxesOf(recipe('Lyrata', filed))).toEqual([])
  expect(boxesOf(recipe('Potted olive'))).toEqual([])
  expect(boxesOf(recipe('Side table'))).toEqual([BOX_CATEGORY_PROP])
})
