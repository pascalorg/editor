import { afterEach, expect, test } from 'bun:test'
import { SceneMaterial, ShelfNode, toSceneMaterialRef, useScene } from '@pascal-app/core'
import { shelfPaint } from './paint'

const previous = useScene.getState().materials
afterEach(() => useScene.setState({ materials: previous }))

test("a slot's shared finish reads from the palette it is handed, not the editor's", () => {
  const handed = SceneMaterial.parse({
    id: 'mat_shelf_handed',
    name: 'Handed',
    material: { properties: { color: '#ff0000' } },
  })
  useScene.setState({
    materials: { [handed.id]: { ...handed, material: { properties: { color: '#0000ff' } } } },
  })
  const shelf = ShelfNode.parse({ slots: { board: toSceneMaterialRef(handed.id) } })
  expect(
    shelfPaint.getEffectiveMaterial?.({
      node: shelf,
      role: 'board',
      nodes: { [shelf.id]: shelf },
      materials: { [handed.id]: handed },
    })?.material?.properties?.color,
  ).toBe('#ff0000')
})
