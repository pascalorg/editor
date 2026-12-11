import { beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ItemNode,
  subscribeSceneCommits,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { areHouseLightsOn, setHouseLights, toggleHouseLights } from './house-lights'

// A catalog lamp follows the shared lamp default; a garden light keeps its own `lightOn`.
const lamp = ItemNode.parse({
  id: 'item_lamp',
  asset: { id: 'floor-lamp', category: 'furniture', name: 'Floor Lamp', src: '/items/floor-lamp/model.glb', thumbnail: '/items/floor-lamp/thumbnail.webp', dimensions: [0.7, 1.86, 0.69] },
})
const gardenLight = {
  object: 'node',
  id: 'path-garden-light_test',
  type: 'streetscape:path-garden-light',
  parentId: null,
  visible: true,
  metadata: {},
  lightOn: false,
} as unknown as AnyNode

beforeEach(() => {
  useInteractive.setState({ lampDefault: false })
  useScene.setState({
    readOnly: false,
    nodes: { [lamp.id]: lamp, [gardenLight.id]: gardenLight } as Record<AnyNodeId, AnyNode>,
  })
})

const gardenLightOn = () =>
  (useScene.getState().nodes[gardenLight.id as AnyNodeId] as { lightOn?: boolean }).lightOn

test('switches the lamps and every light with its own switch together', () => {
  setHouseLights(true)
  expect(areHouseLightsOn()).toBe(true)
  const light = useScene.getState().nodes[gardenLight.id as AnyNodeId] as { lightOn?: boolean }
  expect(light.lightOn).toBe(true)
  // An item without a switch of its own is left as it is.
  expect('lightOn' in useScene.getState().nodes[lamp.id as AnyNodeId]!).toBe(false)
})

test('toggles from the current state', () => {
  expect(toggleHouseLights()).toBe(true)
  expect(toggleHouseLights()).toBe(false)
  const light = useScene.getState().nodes[gardenLight.id as AnyNodeId] as { lightOn?: boolean }
  expect(light.lightOn).toBe(false)
})

test('anything lit counts as on, so the toggle turns it off', () => {
  useScene.getState().updateNodes([
    { id: gardenLight.id as AnyNodeId, data: { lightOn: true } as Partial<AnyNode> },
  ])
  expect(areHouseLightsOn()).toBe(true)
  expect(toggleHouseLights()).toBe(false)
  expect(gardenLightOn()).toBe(false)
})

test('a read-only scene is left as it is', () => {
  useScene.setState({ readOnly: true })
  expect(setHouseLights(true)).toBe(false)
  expect(useInteractive.getState().lampDefault).toBe(false)
  expect(gardenLightOn()).toBe(false)
})

test('the switch stays out of undo history, but autosave still sees it', () => {
  useScene.temporal.getState().clear()
  const commits: string[] = []
  const stop = subscribeSceneCommits((commit) => commits.push(commit.origin))
  setHouseLights(true)
  stop()
  expect(gardenLightOn()).toBe(true)
  expect(useScene.temporal.getState().pastStates.length).toBe(0)
  expect(commits).toContain('local')
})
