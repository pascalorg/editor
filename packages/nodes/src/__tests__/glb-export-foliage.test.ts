import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { type AnyNode, ItemNode, nodeRegistry, sceneRegistry } from '@pascal-app/core'
import { ProceduralItemNode, parseRecipe } from '@pascal-app/core/procedural-items'
import { exportSceneToGlb } from '@pascal-app/editor'
import * as THREE from 'three'
import { builtinPlugin } from '../index'

/** What of a FileReader the exporter needs, which Bun does not have. */
class BlobReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  async readAsArrayBuffer(blob: Blob) {
    this.result = await blob.arrayBuffer()
    this.onloadend?.()
  }
}

const reader = Object.getOwnPropertyDescriptor(globalThis, 'FileReader')
let restoreKinds = () => {}
beforeAll(() => {
  restoreKinds = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes!) nodeRegistry._register(definition)
  Object.assign(globalThis, { FileReader: BlobReader })
})
afterAll(() => {
  restoreKinds()
  if (reader) Object.defineProperty(globalThis, 'FileReader', reader)
  else Reflect.deleteProperty(globalThis, 'FileReader')
})

const ids: string[] = []
afterEach(() => {
  for (const id of ids.splice(0)) sceneRegistry.nodes.delete(id)
})

/** What the published file says of a node. */
async function extrasOf(node: AnyNode) {
  const [root, object] = [new THREE.Group(), new THREE.Group()]
  object.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()))
  root.add(object)
  sceneRegistry.nodes.set(node.id, object)
  ids.push(node.id)
  const glb = Buffer.from(await exportSceneToGlb(root, { [node.id]: node }))
  const json = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)))
  return json.nodes.find(({ name }: { name?: string }) => name === node.id)?.extras
}

const item = (name: string, called: string, tags: string[] = []) =>
  ItemNode.parse({
    id: 'item_thing',
    name: called,
    asset: {
      id: 'thing',
      name,
      category: 'furniture',
      tags,
      thumbnail: '',
      src: 'https://example.com/thing.glb',
      dimensions: [0.7, 1.6, 0.8],
    },
  })

const recipe = (parts: string[]) =>
  ProceduralItemNode.parse({
    id: 'procedural-item_thing',
    recipe: parseRecipe({
      version: 1,
      name: 'Piece',
      description: 'A piece.',
      parameters: [
        { id: 'height', label: 'Height', default: 1, min: 1, max: 2, step: 0.1, unit: 'm' },
      ],
      slots: [{ id: 'body', label: 'Body', color: '#805030' }],
      parts: parts.map((id) => ({
        id,
        label: id,
        count: 1,
        shapes: [
          {
            id: 'box',
            primitive: 'box',
            slot: 'body',
            size: [0.6, 'height', 0.6],
            position: [0, 0.5, 0],
          },
        ],
      })),
      constraints: [],
    }),
  })

test('a published item says whether it is a plant, whatever it is called', async () => {
  expect(await extrasOf(item('Indoor Plant', 'Corner 01', ['plant']))).toMatchObject({
    kind: 'item',
    label: 'Corner 01',
    foliage: true,
  })
  expect(await extrasOf(item('Sofa', 'Olive'))).toMatchObject({ label: 'Olive', foliage: false })
  expect(await extrasOf(recipe(['pot', 'foliage']))).toMatchObject({
    kind: 'procedural-item',
    foliage: true,
  })
  expect(await extrasOf(recipe(['body', 'lid']))).toMatchObject({ foliage: false })
})

test('a thing that lost its asset is still exported', async () => {
  const lost = { ...item('Sofa', 'Fern'), asset: undefined } as unknown as AnyNode
  expect(await extrasOf(lost)).toMatchObject({ kind: 'item', foliage: true })
})
