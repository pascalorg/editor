import { expect, test } from 'bun:test'
import {
  type AnyNode,
  DoorNode,
  ElevatorNode,
  getElevatorShaftDepth,
  getElevatorShaftWidth,
  ItemNode,
  LevelNode,
  resolveElevatorLevels,
  WindowNode,
} from '@pascal-app/core'
import { evaluateRecipe, ProceduralItemNode, shelfRecipe } from '@pascal-app/core/procedural-items'
import type { ViewerContribution } from '@pascal-app/viewer'
import { doorRenderDefinition } from '../door/definition.render'
import { elevatorRenderDefinition } from '../elevator/definition.render'
import { itemRenderDefinition } from '../item/definition.render'
import { proceduralItemRenderDefinition } from '../procedural-item/definition.render'
import { windowRenderDefinition } from '../window/definition.render'

type Told = { extensions?: Readonly<Record<string, unknown>> }
const boundsOf = (definition: Told, node: unknown, nodes: Record<string, AnyNode> = {}) => {
  const viewer = definition.extensions?.['pascal:viewer'] as ViewerContribution
  const box = viewer.interactBounds!(node as AnyNode, nodes)!
  return [box.min.toArray(), box.max.toArray()]
}
const about = (...max: number[]) => [
  max.map((value) => expect.closeTo(-value, 6)),
  max.map((value) => expect.closeTo(value, 6)),
]

test('a door can be reached for with its lights, and as far as its leaf swings', () => {
  const size = { id: 'door_a', width: 1, height: 2 }
  expect(boundsOf(doorRenderDefinition, DoorNode.parse(size))).toEqual(about(1.3, 2.3, 2.3))
  const lit = { ...size, sidelightLeft: 0.3, sidelightRight: 1.2, transomHeight: 0.4 }
  expect(boundsOf(doorRenderDefinition, DoorNode.parse(lit))).toEqual(about(2.8, 2.7, 2.8))
})

test('a window with its shutters', () => {
  const size = { id: 'window_a', width: 1.2, height: 1 }
  expect(boundsOf(windowRenderDefinition, WindowNode.parse(size))).toEqual(about(2.7, 1.3, 2.7))
  const shutters = WindowNode.parse({ ...size, shutterWidth: 0.5 })
  expect(boundsOf(windowRenderDefinition, shutters)).toEqual(about(2, 1.3, 2))
})

test('a lift from under its lowest storey to over its highest, with its landings', () => {
  const levels = [0, 1].map((level) =>
    LevelNode.parse({ id: `level_${level}`, level, parentId: 'building_a' }),
  )
  const lift = ElevatorNode.parse({ id: 'elevator_a', parentId: 'building_a' })
  const nodes = Object.fromEntries([...levels, lift].map((node) => [node.id, node])) as never
  const { shaftBaseY, shaftTopY } = resolveElevatorLevels(lift, nodes)
  const [x, z] = [getElevatorShaftWidth(lift) / 2 + 0.6, getElevatorShaftDepth(lift) / 2 + 0.6]
  expect(boundsOf(elevatorRenderDefinition, lift, nodes)).toEqual([
    [-x, shaftBaseY - 0.5, -z],
    [x, shaftTopY + 0.5, z],
  ])
})

test('an item by its size and its scale, whichever way that is', () => {
  const asset = { id: 'a', name: 'Lamp', category: 'lamps', thumbnail: '', src: '/a.glb' }
  const item = ItemNode.parse({
    id: 'item_a',
    scale: [2, 1, -1],
    asset: { ...asset, dimensions: [0.5, 1, 0.25] },
  })
  expect(boundsOf(itemRenderDefinition, item)).toEqual(about(1.35, 1.35, 0.6))
})

test('and one of a recipe by its parts', () => {
  const shelf = ProceduralItemNode.parse({ id: 'procedural-item_a', recipe: shelfRecipe })
  const { min, max } = evaluateRecipe(shelf.recipe, shelf.parameters)
  expect(boundsOf(proceduralItemRenderDefinition, shelf)).toEqual([
    min.map((value) => expect.closeTo(value - 0.3, 6)),
    max.map((value) => expect.closeTo(value + 0.3, 6)),
  ])
})

test('no kind answers for a node of another', () => {
  const viewer = doorRenderDefinition.extensions?.['pascal:viewer'] as ViewerContribution
  expect(viewer.interactBounds!({ id: 'item_a', type: 'item' } as AnyNode, {})).toBeNull()
})
