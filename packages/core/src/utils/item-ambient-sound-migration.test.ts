import { expect, test } from 'bun:test'
import { normalizeScene } from '../ingress/normalize-scene'
import { ItemNode, LevelNode } from '../schema'
import { migrateItemAmbientSound } from './item-ambient-sound-migration'

const savedFan = (asset: Record<string, unknown> = {}) =>
  ItemNode.parse({
    id: 'item_saved-ceiling-fan',
    asset: {
      id: 'ceiling-fan',
      category: 'appliance',
      name: 'Ceiling fan',
      src: '/ceiling-fan.glb',
      thumbnail: '',
      interactive: {
        controls: [{ kind: 'toggle' }],
        effects: [{ kind: 'animation', clips: { on: 'On' } }],
      },
      ...asset,
    },
  })

const sounds = (node: ItemNode) =>
  node.asset.interactive?.effects.map((effect) =>
    effect.kind === 'animation' ? effect.sound : effect.kind,
  )

test('a ceiling fan saved before clips could hum hums once loaded', () => {
  const level = LevelNode.parse({ id: 'level_fan' })
  const fan = { ...savedFan(), parentId: level.id }
  level.children = [fan.id]
  const { scene } = normalizeScene({
    nodes: { [level.id]: level, [fan.id]: fan },
    rootNodeIds: [level.id],
  })
  expect(sounds(scene.nodes[fan.id] as ItemNode)).toEqual(['hum'])
  // Loading it again changes nothing more.
  expect(normalizeScene(scene).scene.nodes[fan.id]).toEqual(scene.nodes[fan.id])
})

test('only the library fan and only its own clip gain the sound', () => {
  // Another library item, a fan someone published or authored, and an asset whose clips already
  // say what they sound like are left as they are.
  for (const node of [
    savedFan({ id: 'wall-clock' }),
    savedFan({ source: 'community' }),
    savedFan({
      interactive: {
        controls: [{ kind: 'toggle' }],
        effects: [{ kind: 'animation', clips: { on: 'Spin' } }],
      },
    }),
    savedFan({
      interactive: {
        controls: [{ kind: 'toggle' }, { kind: 'toggle' }],
        effects: [
          { kind: 'animation', clips: { on: 'On' } },
          { kind: 'animation', control: 1, clips: { on: 'Wobble' }, sound: 'hum' },
        ],
      },
    }),
  ]) {
    expect(migrateItemAmbientSound(node)).toBe(node)
  }
  const level = { id: 'level_x', type: 'level' }
  expect(migrateItemAmbientSound(level)).toBe(level)
  expect(sounds(migrateItemAmbientSound(savedFan()))).toEqual(['hum'])
})
