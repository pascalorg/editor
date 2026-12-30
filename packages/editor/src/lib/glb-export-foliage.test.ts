import { afterEach, expect, test } from 'bun:test'
import { type AnyNode, ItemNode, sceneRegistry } from '@pascal-app/core'
import { ProceduralItemNode, parseRecipe } from '@pascal-app/core/procedural-items'
import * as THREE from 'three'
import { prepareSceneForExport } from './glb-export'

const ids: string[] = []
afterEach(() => {
  for (const id of ids.splice(0)) sceneRegistry.nodes.delete(id)
})

/** What the export writes on the object of a node. */
function extrasOf(node: AnyNode) {
  const [root, object] = [new THREE.Group(), new THREE.Group()]
  object.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()))
  root.add(object)
  sceneRegistry.nodes.set(node.id, object)
  ids.push(node.id)
  const { scene } = prepareSceneForExport(root, { [node.id]: node })
  return scene.getObjectByProperty('name', node.id)?.userData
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

test('a published item says whether it is a plant, whatever it is called', () => {
  expect(extrasOf(item('Indoor Plant', 'Corner 01', ['plant']))).toMatchObject({
    kind: 'item',
    label: 'Corner 01',
    foliage: true,
  })
  expect(extrasOf(item('Sofa', 'Olive'))).toMatchObject({ label: 'Olive', foliage: false })
  expect(extrasOf(recipe(['pot', 'foliage']))).toMatchObject({
    kind: 'procedural-item',
    foliage: true,
  })
  expect(extrasOf(recipe(['body', 'lid']))).toMatchObject({ foliage: false })
})

test('a thing that lost its asset is still exported', () => {
  const lost = { ...item('Sofa', 'Fern'), asset: undefined } as unknown as AnyNode
  expect(extrasOf(lost)).toMatchObject({ kind: 'item', foliage: true })
})
