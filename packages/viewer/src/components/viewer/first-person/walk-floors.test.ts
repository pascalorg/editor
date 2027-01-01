import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { BoxGeometry, Group, Mesh, Vector3 } from 'three'
import type { ViewerEngine } from '../../../engine'
import type { ViewerContribution, WalkFloor } from '../../../lib/viewer-contribution'
import { useFirstPersonHud } from '../../../store/use-first-person-hud'
import { standIn } from './__tests__/car-kinds.fixture'
import { square } from './__tests__/walk-world.fixture'
import { WalkFloors } from './walk-floors'

const PLUGIN = 'acme:decks'
const restore = nodeRegistry._snapshot()
const walkFloor = (node: AnyNode) => (node as never as { told: WalkFloor }).told

beforeEach(() =>
  loadPlugin({
    id: PLUGIN,
    apiVersion: 1,
    nodes: [
      {
        kind: 'acme:deck',
        schema: { parse: (node: unknown) => node },
        schemaVersion: 1,
        category: 'structure',
        capabilities: {},
        extensions: { 'pascal:viewer': { walkFloor } satisfies ViewerContribution },
      },
    ],
  } as never),
)
afterEach(() => {
  restore()
  sceneRegistry.clear()
  useFirstPersonHud.getState().setHud({ floorLabel: null, zoneLabel: null })
  useScene.setState({ nodes: {}, rootNodeIds: [], installedPlugins: [] })
})

/** A storey that draws 20 m across, with what its `acme:deck`s tell of it. */
function storey(...told: WalkFloor[]) {
  const building = BuildingNode.parse({ id: 'building_a', children: ['level_a'] })
  const level = LevelNode.parse({ id: 'level_a', parentId: building.id, level: 0, name: 'Deck' })
  const decks = told.map((tells, i) => standIn('acme:deck', `deck_${i}`, tells as never, level.id))
  useScene.setState({
    nodes: Object.fromEntries([building, level, ...decks].map((node) => [node.id, node])),
    rootNodeIds: [building.id],
    installedPlugins: [PLUGIN],
  })
  sceneRegistry.nodes.set(building.id, new Group())
  sceneRegistry.nodes.set(level.id, new Group().add(new Mesh(new BoxGeometry(20, 3, 20))))
}
const at = (x: number, z = 0) => new Vector3(x, 1.6, z)

test('a plate of any kind carries the walker, up to its edge and around its holes', () => {
  storey({ plate: { outline: square(5), holes: [square(1)] } })
  const floors = new WalkFloors(null)
  expect(floors.levelIdAt(at(3))).toBe('level_a')
  expect(floors.levelIdAt(at(0))).toBeNull()
  expect(floors.levelIdAt(at(7))).toBeNull()
})

test('a room of any kind names where the walker is', () => {
  storey({ room: { outline: square(2), name: 'Wheelhouse' } })
  const floors = new WalkFloors(null)
  const label = (x: number) => {
    floors.update(at(x))
    return useFirstPersonHud.getState().zoneLabel
  }
  expect(label(1)).toBe('Wheelhouse')
  expect(useFirstPersonHud.getState().floorLabel).toBe('Deck')
  expect(label(4)).toBeNull()
})

test('a kind whose plugin the scene does not have says nothing of its floors', () => {
  storey({ plate: { outline: square(5), holes: [] }, room: { outline: square(5), name: 'Hold' } })
  const floors = new WalkFloors(null)
  const here = () => [floors.update(at(7)), floors.update(at(3)), zone()]
  const zone = () => useFirstPersonHud.getState().zoneLabel
  expect(here()).toEqual([null, 'level_a', 'Hold'])
  useScene.setState({ installedPlugins: [] })
  // Without a plate, the storey is as wide as what it draws.
  expect(here()).toEqual(['level_a', 'level_a', null])
  useScene.setState({ installedPlugins: [PLUGIN] })
  expect(here()).toEqual([null, 'level_a', 'Hold'])
})

test('what a kind opens lets one see the other storeys', () => {
  const residency = (open: boolean) => {
    storey({ plate: { outline: square(5), holes: [] }, open })
    const asked: unknown[] = []
    const engine = {
      residency: {
        epoch: {},
        setActiveFloorWindow: () => {},
        clearActiveFloorWindow: () => {},
        floorPriority: (_building: string, _y: number, seen: boolean) => {
          asked.push(seen)
          return 0
        },
        pinFloorPages: () => undefined,
      },
      viewRequest: {},
      compiler: { pages: new Map() },
    } as never as ViewerEngine
    new WalkFloors(engine).update(at(3))
    return asked
  }
  expect(residency(true)).toEqual([true])
  expect(residency(false)).toEqual([false])
})
