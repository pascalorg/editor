import { afterEach, expect, test } from 'bun:test'
import { ItemNode, SceneMaterial, toSceneMaterialRef, useScene } from '@pascal-app/core'
import { itemPaint } from './paint'

const previous = useScene.getState().materials
afterEach(() => useScene.setState({ materials: previous }))

test("a slot's shared finish reads from the palette it is handed, not the editor's", () => {
  const handed = SceneMaterial.parse({
    id: 'mat_item_handed',
    name: 'Handed',
    material: { properties: { color: '#ff0000' } },
  })
  useScene.setState({
    materials: { [handed.id]: { ...handed, material: { properties: { color: '#0000ff' } } } },
  })
  const item = ItemNode.parse({
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'seating',
      src: 'asset://chair',
      thumbnail: '',
      dimensions: [0.5, 0.9, 0.5],
    },
    slots: { seat: toSceneMaterialRef(handed.id) },
  })
  expect(
    itemPaint.getEffectiveMaterial?.({
      node: item,
      role: 'seat',
      nodes: { [item.id]: item },
      materials: { [handed.id]: handed },
    })?.material?.properties?.color,
  ).toBe('#ff0000')
})
