// @ts-expect-error Bun types are not part of the viewer declaration build.
import { expect, test } from 'bun:test'
import { type AnyNode, ItemNode, LevelNode, sceneRegistry, useScene } from '@pascal-app/core'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three'
import type { MeshStandardNodeMaterial, UniformNode } from 'three/webgpu'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import {
  bakedLevelObjects,
  lampFeeds,
  restoreLampEmitters,
  restRoomLevels,
  syncLampEmitters,
} from './room-scene'
import { daylightUniforms } from './runtime'

test('room slices reuse the level lookup and restore a lifted floor and its children', () => {
  const root = new Group()
  const level = new Group()
  level.userData.kind = 'level'
  level.position.y = 3
  const child = new Group()
  child.position.y = 2
  root.add(level)
  level.add(child)
  const levels = bakedLevelObjects(root)
  expect(bakedLevelBaseY(level)).toBe(3)
  root.traverse = () => {
    throw new Error('unexpected second traversal')
  }
  const noop = restRoomLevels(false, root, levels)
  noop()
  level.position.y = 11
  level.updateWorldMatrix(true, true)
  const reset = restRoomLevels(false, root, levels)
  expect(child.matrixWorld.elements[13]).toBe(5)
  reset()
  expect(child.matrixWorld.elements[13]).toBe(13)
})

test('a lamp with nothing that glows leaves the glow of the other lamps on its storey alone', () => {
  const lamp = (id: string, glows: boolean) => {
    const group = new Group()
    const shade = new Mesh(
      new BoxGeometry(),
      new MeshStandardMaterial({ emissive: glows ? 0xffffff : 0 }),
    )
    group.add(shade)
    return { id, group, shade }
  }
  const [plain, first, second] = [lamp('a', false), lamp('b', true), lamp('c', true)]
  const storey = new Group()
  const lit = new Set(['b'])
  const feed = {
    lights: () =>
      [first, second, plain].map(({ id }) => ({
        key: id,
        nodeId: `item_${id}`,
        color: '#fff',
        distance: 5,
        getWorldPosition: () => true,
      })),
    intensity: ({ key }: { key: string }) => (lit.has(key) ? 1 : 0),
  }
  const level = LevelNode.parse({ id: 'level_a', children: ['item_a', 'item_b', 'item_c'] })
  const nodes: Record<string, AnyNode> = { [level.id]: level }
  for (const { id } of [plain, first, second])
    nodes[`item_${id}`] = ItemNode.parse({
      id: `item_${id}`,
      parentId: level.id,
      asset: {
        id,
        category: 'lighting',
        name: id,
        thumbnail: '/lamp.webp',
        src: '/lamp.glb',
        dimensions: [1, 1, 1],
      },
    })
  useScene.getState().setScene(nodes as never, [level.id])
  sceneRegistry.nodes.set('level_a', storey)
  for (const { id, group } of [plain, first, second]) {
    storey.add(group)
    sceneRegistry.nodes.set(`item_${id}`, group)
  }
  lampFeeds.add(feed)
  const shared = new Set<unknown>(Object.values(daylightUniforms))
  /** How bright each shade is told to be; nothing for one no lamp drives. */
  const lights = () => {
    syncLampEmitters()
    return [plain, first, second].map(({ shade }) => {
      let on: unknown
      ;(shade.material as MeshStandardNodeMaterial).emissiveNode?.traverse((part) => {
        if ((part as UniformNode<'float', number>).isUniformNode && !shared.has(part))
          on = (part as UniformNode<'float', number>).value
      })
      return on
    })
  }
  try {
    expect(lights()).toEqual([undefined, 1, 0])
    lit.delete('b')
    lit.add('a')
    expect(lights()).toEqual([undefined, 0, 0])
  } finally {
    restoreLampEmitters()
    lampFeeds.delete(feed)
    sceneRegistry.nodes.clear()
    useScene.getState().unloadScene()
  }
})
