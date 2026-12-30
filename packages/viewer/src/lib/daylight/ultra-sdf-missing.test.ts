import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  ItemNode,
  LevelNode,
  sceneRegistry,
  WallNode,
} from '@pascal-app/core'
import { ProceduralItemNode, parseRecipe } from '@pascal-app/core/procedural-items'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D, Vector3 } from 'three'
import { onlyKinds } from '../__tests__/viewer-kinds'
import { SCENE_LAYER } from '../layers'
import type { ThingLabels } from '../viewer-contribution'
import type { RawBoxBatch } from './ultra-sdf-extract'
import { publishedKind } from './ultra-sdf-foliage'
import { AsyncSdfProducer } from './ultra-sdf-producer'
import {
  hydrateRawBoxes,
  MAX_BOXES_FAR,
  MAX_BOXES_NEAR,
  packBoxesFar,
  packBoxesNear,
  type SdfBox,
} from './ultra-sdf-scene'

/** A thing that is told by labels of its own. */
const labelled = (node: AnyNode, labels: ThingLabels) => ({ ...node, labels }) as AnyNode
const thingLabels = (node: AnyNode) => (node as unknown as { labels: ThingLabels }).labels

let restoreKinds = () => {}
beforeAll(() => {
  restoreKinds = onlyKinds({
    item: { thingLabels, solidMeshes: true },
    'procedural-item': { thingLabels },
    wall: {},
  })
})
afterAll(() => restoreKinds())

const registered = new Set<string>()
afterEach(() => {
  for (const id of registered) sceneRegistry.nodes.delete(id)
  registered.clear()
})

type Bounds = { name: string; min: number[]; max: number[] }

/** The parts of a bundled model. Their shapes are compressed, but their bounds are in its header. */
async function partsOf(model: string): Promise<Bounds[]> {
  const path = `../../../../../apps/editor/public/items/${model}/model.glb`
  const file = await Bun.file(new URL(path, import.meta.url)).arrayBuffer()
  const length = new DataView(file).getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 20, length)))
  return json.meshes.flatMap(({ primitives }: { primitives: any[] }) =>
    primitives.map(({ attributes, material }) => {
      const { min, max } = json.accessors[attributes.POSITION]
      return { name: json.materials[material].name, min, max }
    }),
  )
}

const POT: Bounds[] = [
  { name: 'pot', min: [-0.2, 0, -0.2], max: [0.2, 0.4, 0.2] },
  { name: 'foliage', min: [-0.4, 0.4, -0.4], max: [0.4, 1.6, 0.4] },
]

/** The object that draws a node, with a mesh for each of its parts. */
function draw(id: string, parts: Bounds[], parent: Object3D) {
  const object = new Group()
  for (const { min, max } of parts) {
    const [lo, hi] = [new Vector3(...min), new Vector3(...max)]
    const size = hi.clone().sub(lo)
    const mesh = new Mesh(new BoxGeometry(size.x, size.y, size.z), new MeshStandardMaterial())
    mesh.geometry.translate(...lo.add(hi).multiplyScalar(0.5).toArray())
    object.add(mesh)
  }
  parent.add(object)
  sceneRegistry.nodes.set(id, object)
  registered.add(id)
  return object
}

const item = (name: string, tags: string[] = [], id = 'item_thing', called?: string) =>
  labelled(
    ItemNode.parse({
      id,
      parentId: 'level_1',
      name: called,
      position: [2, 0, 2],
      asset: {
        id: name,
        name,
        category: 'furniture',
        tags,
        thumbnail: '',
        src: 'https://example.com/thing.glb',
        dimensions: [0.69, 1.63, 0.83],
      },
    }),
    { names: [called, name], category: 'furniture', tags },
  )

const pottedRecipe = () =>
  labelled(
    ProceduralItemNode.parse({
      id: 'procedural-item_thing',
      parentId: 'level_1',
      position: [2, 0, 2],
      recipe: parseRecipe({
        version: 2,
        name: 'Corner piece',
        description: 'A pot with leaves.',
        parameters: [
          { id: 'height', label: 'Height', default: 1.2, min: 1, max: 2, step: 0.1, unit: 'm' },
        ],
        slots: [{ id: 'body', label: 'Body', color: '#805030' }],
        parts: ['pot', 'foliage'].map((id, i) => ({
          id,
          label: id,
          count: 1,
          ...(i && { parent: 'pot' }),
          shapes: [
            {
              id: 'box',
              primitive: 'box',
              slot: 'body',
              size: [0.6, 'height', 0.6],
              position: [0, 0.6, 0],
            },
          ],
        })),
        constraints: [],
      }),
    }),
    { names: ['Corner piece'], parts: ['pot', 'foliage'].map((id) => ({ id, label: id })) },
  )

const wall = WallNode.parse({ id: 'wall_1', parentId: 'level_1', start: [0, 0], end: [4, 0] })
const house = (things: AnyNode[]) =>
  Object.fromEntries(
    [
      BuildingNode.parse({ id: 'building_1', children: ['level_1'] }),
      LevelNode.parse({
        id: 'level_1',
        parentId: 'building_1',
        level: 0,
        children: things.map(({ id }) => id) as never,
      }),
      ...things,
    ].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>

/** What the producer hands to the GPU: the boxes that both cascades pack, and whose they are. */
async function packed(nodes: Record<string, AnyNode>, scene: Object3D) {
  scene.updateMatrixWorld(true)
  const { promise, resolve } = Promise.withResolvers<readonly SdfBox[]>()
  const producer = new AsyncSdfProducer({
    createWorker: () => null,
    allowTestFallback: true,
    onSnapshot: ({ boxes, spatialIndex }) => {
      const center = new Vector3(2, 1, 2)
      const near = packBoxesNear(spatialIndex, center, new Float32Array(MAX_BOXES_NEAR * 12))
      const far = packBoxesFar(spatialIndex, center, new Float32Array(MAX_BOXES_FAR * 12))
      expect([near.count, far.count]).toEqual([boxes.length, boxes.length])
      resolve(boxes)
    },
  })
  producer.request(1, nodes as never, scene)
  const boxes = await promise
  producer.dispose()
  return boxes
}

const PLANT_TAGS = ['plant', 'foliage', 'houseplant']
const none: RawBoxBatch = {
  data: new Float32Array(),
  nodeIds: [],
  rawStripCount: 0,
  boxCount: 0,
}

test.each([
  ['Indoor Plant', async () => ({ node: item('Indoor Plant', PLANT_TAGS), model: 'indoor-plant' })],
  [
    'Small Indoor Plant',
    async () => ({ node: item('Small Indoor Plant', PLANT_TAGS), model: 'small-indoor-plant' }),
  ],
  ['Ficus_01', async () => ({ node: item('Ficus_01'), model: 'indoor-plant' })],
  ['a procedural pot with foliage', async () => ({ node: pottedRecipe(), model: null })],
])('the meshes of a plant do not come back as boxes: %s', async (_, make) => {
  const { node, model } = await make()
  const parts = model ? await partsOf(model) : POT
  expect(parts.length).toBeGreaterThan(1)
  const scene = new Group()
  draw(node.id, parts, scene)
  // With nothing else in the house the whole scene is walked, and beside a wall only the items.
  expect(await packed(house([node]), scene)).toEqual([])
  const beside = await packed(house([wall, node]), scene)
  expect(new Set(beside.map(({ id }) => id))).toEqual(new Set(['wall_1']))

  // The same meshes are found by both where they are of something else.
  const thing = item('Thing')
  draw(thing.id, parts, scene)
  const solid = house([wall, thing]) as never
  scene.updateMatrixWorld(true)
  expect(hydrateRawBoxes(none, solid).boxes.length).toBeGreaterThan(0)
  expect(hydrateRawBoxes(none, solid, scene).boxes.length).toBeGreaterThan(0)
})

test.each(['power-plant', 'power_plant', 'treatment-plant', 'manufacturing-plant', 'eggplant'])(
  'a %s is packed as the solid that it is',
  async (name) => {
    const scene = new Group()
    const node = item(name)
    draw(node.id, POT, scene)
    expect((await packed(house([node]), scene)).map(({ id }) => id)).toEqual([node.id])
    const beside = await packed(house([wall, node]), scene)
    expect(beside.filter(({ id }) => id === node.id)).toHaveLength(1)
  },
)

test('a plant on a shelf has no box, and a lamp in a planter keeps its own', () => {
  const nodes = house([
    item('Shelf', [], 'item_shelf'),
    item('Ficus_01', [], 'item_ficus'),
    item('Table lamp', [], 'item_lamp'),
  ]) as never
  const scene = new Group()
  const one = [POT[0]!]
  const shelf = draw('item_shelf', one, scene)
  const ficus = draw('item_ficus', POT, shelf)
  draw('item_lamp', one, ficus)
  scene.updateMatrixWorld(true)
  expect(hydrateRawBoxes(none, nodes, scene).boxes).toHaveLength(2)
})

test('a published scene without a document tells its plants by their labels', () => {
  const scene = new Group()
  for (const [pascalId, label] of [
    ['item_a', 'Ficus_01'],
    ['item_b', 'power-plant'],
    ['wall_c', 'Olive'],
  ] as const) {
    const object = draw(pascalId, POT, scene)
    object.userData = { pascalId, kind: pascalId.split('_')[0], label }
  }
  registered.forEach((id) => void sceneRegistry.nodes.delete(id))
  scene.updateMatrixWorld(true)
  expect(hydrateRawBoxes(none, {}, scene).boxes).toHaveLength(4)
})

test('a published plant is one by any name, and what is no plant is none by the name of one', async () => {
  const plant = await partsOf('indoor-plant')
  const boxesOf = (node: AnyNode, label: string) => {
    const scene = new Group()
    draw(node.id, plant, scene).userData = { pascalId: node.id, ...publishedKind(node), label }
    sceneRegistry.nodes.delete(node.id)
    scene.updateMatrixWorld(true)
    return hydrateRawBoxes(none, {}, scene).boxes.length
  }
  const renamed = item('Indoor Plant', PLANT_TAGS, undefined, 'Corner 01')
  expect(boxesOf(renamed, 'Corner 01')).toBe(0)
  expect(boxesOf(pottedRecipe(), 'Item')).toBe(0)
  const sofa = item('Sofa', [], undefined, 'Olive')
  expect(boxesOf(sofa, 'Olive')).toBeGreaterThan(0)
  expect(publishedKind(wall)).toEqual({ kind: 'wall' })
})

test('only what the scene pass draws is packed', () => {
  const scene = new Group()
  const thing = item('Thing')
  const mesh = draw(thing.id, [POT[0]!], scene).children[0]!
  scene.updateMatrixWorld(true)
  const boxes = () => hydrateRawBoxes(none, house([thing]) as never, scene).boxes.length
  expect(boxes()).toBe(1)
  mesh.layers.set(SCENE_LAYER + 1)
  expect(boxes()).toBe(0)
})
