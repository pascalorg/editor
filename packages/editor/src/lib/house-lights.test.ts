import { afterAll, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BaseNode,
  type LightingCapability,
  nodeRegistry,
  objectId,
  registerNode,
  subscribeSceneCommits,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { areHouseLightsOn, isHouseLightsKey, setHouseLights, toggleHouseLights } from './house-lights'

// A kind that declares its lights: a switch kept in `useInteractive.lights` over a saved state.
const lighting: LightingCapability = {
  has: () => true,
  isOn: (node, state) =>
    state.lights[node.id as AnyNodeId] ?? Boolean((node as { lightOn?: boolean }).lightOn),
  set: (node, on) => useInteractive.getState().setLight(node.id as AnyNodeId, on),
}
const kind = (type: string, capabilities: Record<string, unknown>) =>
  ({
    kind: type,
    schemaVersion: 1,
    schema: BaseNode.extend({ id: objectId(type) }),
    category: 'utility',
    defaults: () => ({}),
    capabilities,
  }) as unknown as AnyNodeDefinition
const restoreRegistry = nodeRegistry._snapshot()
registerNode(kind('test-lamp', { lighting }))
// A kind with a `lightOn` of its own, but no lighting capability: never the switch's to touch.
registerNode(kind('test-unrelated', {}))
afterAll(restoreRegistry)

const node = (id: string, type: string, lightOn: boolean) =>
  ({ object: 'node', id, type, parentId: null, visible: true, metadata: {}, lightOn }) as unknown as AnyNode
const lampOff = node('test-lamp_off', 'test-lamp', false)
const lampOn = node('test-lamp_on', 'test-lamp', true)
const unrelated = node('test-unrelated_a', 'test-unrelated', true)

beforeEach(() => {
  useInteractive.setState({ lights: {}, lampDefault: false })
  useScene.setState({
    readOnly: false,
    nodes: { [lampOff.id]: lampOff, [lampOn.id]: lampOn, [unrelated.id]: unrelated } as Record<
      AnyNodeId,
      AnyNode
    >,
  })
  useScene.temporal.getState().clear()
})

const shown = () => {
  const state = useInteractive.getState()
  return [lampOff, lampOn].map((lamp) => lighting.isOn(lamp, state))
}

test('one light lit counts as on, so the toggle turns every light off', () => {
  expect(areHouseLightsOn()).toBe(true)
  expect(toggleHouseLights()).toBe(false)
  expect(shown()).toEqual([false, false])
  expect(toggleHouseLights()).toBe(true)
  expect(shown()).toEqual([true, true])
})

test('kinds without the lighting capability are never touched, whatever fields they have', () => {
  const before = useScene.getState().nodes[unrelated.id as AnyNodeId]
  setHouseLights(false)
  expect(useScene.getState().nodes[unrelated.id as AnyNodeId]).toBe(before)
  // Its saved `lightOn: true` does not count as a light being lit either.
  expect(areHouseLightsOn()).toBe(false)
})

test('the switch never writes the scene: no undo step, nothing for autosave', () => {
  const nodes = useScene.getState().nodes
  const commits: unknown[] = []
  const stop = subscribeSceneCommits((commit) => commits.push(commit))
  toggleHouseLights()
  toggleHouseLights()
  stop()
  expect(useScene.getState().nodes).toBe(nodes)
  expect(useScene.temporal.getState().pastStates.length).toBe(0)
  expect(commits).toEqual([])
})

test('a read-only scene can be switched too, as it is only viewing', () => {
  useScene.setState({ readOnly: true })
  setHouseLights(false)
  expect(shown()).toEqual([false, false])
})

test('L is the key: not in a field, not Ctrl/Cmd/Alt+L, not paused or mid-snapshot', () => {
  const free = { typing: false, suspended: false, capturing: false }
  const press = (overrides: Partial<KeyboardEvent> = {}) =>
    ({ code: 'KeyL', repeat: false, ctrlKey: false, metaKey: false, altKey: false, ...overrides }) as KeyboardEvent
  expect(isHouseLightsKey(press(), free)).toBe(true)
  // Shift is the walkthrough's run key: L still works while running.
  expect(isHouseLightsKey(press({ shiftKey: true }), free)).toBe(true)
  expect(isHouseLightsKey(press({ ctrlKey: true }), free)).toBe(false)
  expect(isHouseLightsKey(press({ metaKey: true }), free)).toBe(false)
  expect(isHouseLightsKey(press({ altKey: true }), free)).toBe(false)
  expect(isHouseLightsKey(press({ repeat: true }), free)).toBe(false)
  expect(isHouseLightsKey(press({ code: 'KeyK' }), free)).toBe(false)
  expect(isHouseLightsKey(press(), { ...free, typing: true })).toBe(false)
  expect(isHouseLightsKey(press(), { ...free, suspended: true })).toBe(false)
  expect(isHouseLightsKey(press(), { ...free, capturing: true })).toBe(false)
})
