import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  ItemNode,
  nodeRegistry,
  registerNode,
  subscribeSceneCommits,
  toggleMechanism,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { toggleHouseLights } from '@pascal-app/editor'
import { itemDefinition } from '../item/definition'
import { proceduralItemDefinition } from '../procedural-item/definition'
import {
  itemHasLights,
  itemLighting,
  itemLightsOn,
  itemMechanism,
  proceduralMechanism,
  toggleItemLights,
} from './item-interactions'

const catalogItem = (id: string, interactive: unknown) =>
  ({ id, type: 'item', asset: { interactive } }) as unknown as AnyNode

const proceduralItem = (id: string, parts: unknown[]) =>
  ({ id, type: 'procedural-item', recipe: { parts } }) as unknown as AnyNode

const ids: string[] = []
afterEach(() => {
  const state = useInteractive.getState()
  for (const id of ids.splice(0)) {
    state.removeItem(id as never)
    state.removeProcedural(id as never)
  }
})

test('item and procedural item declare their mechanisms through the registry capability', () => {
  expect(itemDefinition.capabilities.mechanism).toBe(itemMechanism)
  expect(proceduralItemDefinition.capabilities.mechanism).toBe(proceduralMechanism)
})

test('a catalog lamp with an animated part splits its first toggle off as the light', () => {
  const node = catalogItem('item_lamp_fan', {
    controls: [{ kind: 'toggle' }, { kind: 'toggle' }],
    effects: [
      { kind: 'light', color: '#fff', intensityRange: [0, 1], offset: [0, 0, 0] },
      { kind: 'animation', clips: { on: 'Spin' } },
    ],
  })
  ids.push(node.id)
  expect(itemHasLights(node)).toBe(true)
  expect(itemMechanism.has(node)).toBe(true)

  toggleMechanism(itemMechanism, node)
  expect(useInteractive.getState().items[node.id as never]?.controlValues).toEqual([false, true])
  expect(itemMechanism.isOn(node, useInteractive.getState())).toBe(true)
  expect(itemLightsOn(node, useInteractive.getState())).toBe(false)

  toggleItemLights(node)
  expect(useInteractive.getState().items[node.id as never]?.controlValues).toEqual([true, true])

  toggleMechanism(itemMechanism, node)
  expect(useInteractive.getState().items[node.id as never]?.controlValues).toEqual([true, false])
})

test('a catalog item without an animation effect has no mechanisms', () => {
  const node = catalogItem('item_plain_lamp', {
    controls: [{ kind: 'toggle' }, { kind: 'slider', label: 'Intensity', min: 0, max: 1 }],
    effects: [{ kind: 'light', color: '#fff', intensityRange: [0, 1], offset: [0, 0, 0] }],
  })
  expect(itemMechanism.has(node)).toBe(false)
  expect(itemHasLights(node)).toBe(true)
})

test('procedural motion parts toggle together: any running stops all, else starts all', () => {
  const node = proceduralItem('procedural_cabinet', [
    { id: 'door', motion: { kind: 'hinge' } },
    { id: 'drawer', motion: { kind: 'slide' } },
    { id: 'bulb', light: {} },
  ])
  ids.push(node.id)
  expect(proceduralMechanism.has(node)).toBe(true)
  expect(itemHasLights(node)).toBe(true)

  useInteractive.getState().setProceduralParts(node.id as never, ['door'], true)
  toggleMechanism(proceduralMechanism, node)
  expect(useInteractive.getState().procedural[node.id as never]?.parts).toEqual({
    door: false,
    drawer: false,
  })
  toggleMechanism(proceduralMechanism, node)
  expect(proceduralMechanism.isOn(node, useInteractive.getState())).toBe(true)

  const lit = itemLightsOn(node, useInteractive.getState())
  toggleItemLights(node)
  expect(itemLightsOn(node, useInteractive.getState())).toBe(!lit)
})

test('a light-only procedural item has no mechanism', () => {
  const node = proceduralItem('procedural_pendant', [{ id: 'bulb', light: {} }])
  expect(proceduralMechanism.has(node)).toBe(false)
  expect(itemHasLights(node)).toBe(true)
})

test('item and procedural item declare their lights through the registry capability', () => {
  expect(itemDefinition.capabilities.lighting).toBe(itemLighting)
  expect(proceduralItemDefinition.capabilities.lighting).toBe(itemLighting)
})

// A real catalog lamp: one light toggle, starting from the shared lamp default.
const catalogLamp = (id: string, toggle: Record<string, unknown> = {}) =>
  ItemNode.parse({
    id,
    asset: {
      id: 'floor-lamp',
      category: 'furniture',
      name: 'Floor Lamp',
      src: '/items/floor-lamp/model.glb',
      thumbnail: '/items/floor-lamp/thumbnail.webp',
      dimensions: [0.7, 1.86, 0.69],
      interactive: {
        controls: [{ kind: 'toggle', label: 'Light', ...toggle }],
        effects: [{ kind: 'light', color: '#ffd9a3', intensityRange: [0, 1], offset: [0, 1.6, 0] }],
      },
    },
  }) as AnyNode

test('an untouched lamp shows the state it starts from', () => {
  const state = { ...useInteractive.getState(), lampDefault: false }
  expect(itemLighting.isOn(catalogLamp('item_lamp_plain'), state)).toBe(false)
  expect(itemLighting.isOn(catalogLamp('item_lamp_plain'), { ...state, lampDefault: true })).toBe(
    true,
  )
  // A toggle with its own default starts there, whatever the lamp default.
  expect(itemLighting.isOn(catalogLamp('item_lamp_lit', { default: true }), state)).toBe(true)
})

test('in daylight, one lamp switched on makes the all-lights switch turn every light off', () => {
  const restore = nodeRegistry._snapshot()
  registerNode(itemDefinition as unknown as AnyNodeDefinition)
  registerNode(proceduralItemDefinition as unknown as AnyNodeDefinition)
  const lamps = [catalogLamp('item_lamp_a'), catalogLamp('item_lamp_b')]
  const bulb = proceduralItem('procedural_bulb', [{ id: 'bulb', light: {} }])
  ids.push(...lamps.map((lamp) => lamp.id), bulb.id)
  const nodes = Object.fromEntries([...lamps, bulb].map((n) => [n.id, n])) as Record<
    AnyNodeId,
    AnyNode
  >
  useScene.setState({ nodes, readOnly: false })
  useScene.temporal.getState().clear()
  const saved = useScene.getState().nodes
  useInteractive.setState({ lampDefault: false })
  const lit = () => [...lamps, bulb].map((n) => itemLightsOn(n, useInteractive.getState()))
  const commits: unknown[] = []
  const stop = subscribeSceneCommits((commit) => commits.push(commit))
  try {
    toggleItemLights(lamps[0]!)
    expect(lit()).toEqual([true, false, false])

    expect(toggleHouseLights()).toBe(false)
    expect(lit()).toEqual([false, false, false])
    expect(toggleHouseLights()).toBe(true)
    expect(lit()).toEqual([true, true, true])

    // Viewing only: the saved lamps are untouched, with nothing to undo or autosave.
    expect(useScene.getState().nodes).toBe(saved)
    expect(useScene.temporal.getState().pastStates.length).toBe(0)
    expect(commits).toEqual([])
  } finally {
    stop()
    restore()
  }
})
