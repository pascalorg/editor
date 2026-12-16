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
import {
  areHouseLightsOn,
  isHouseLightsKey,
  setHouseLights,
  toggleHouseLights,
} from './house-lights'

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
  ({
    object: 'node',
    id,
    type,
    parentId: null,
    visible: true,
    metadata: {},
    lightOn,
  }) as unknown as AnyNode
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

test('lights of a kind that registers after a press follow the last press', () => {
  // Plugin kinds register asynchronously: this one is not known yet when the switch is pressed.
  const late = node('test-late_a', 'test-late', true)
  const gone = node('test-late_b', 'test-late', true)
  useScene.setState({
    nodes: { ...useScene.getState().nodes, [late.id]: late, [gone.id]: gone } as Record<
      AnyNodeId,
      AnyNode
    >,
  })
  setHouseLights(true)
  setHouseLights(false)
  expect(useInteractive.getState().lights[late.id as AnyNodeId]).toBeUndefined()
  // A light removed before its kind arrives is left alone.
  const { [gone.id as AnyNodeId]: _, ...rest } = useScene.getState().nodes
  useScene.setState({ nodes: rest })

  registerNode(kind('test-late', { lighting }))
  const state = useInteractive.getState()
  expect(lighting.isOn(late, state)).toBe(false)
  expect(gone.id in state.lights).toBe(false)
  expect(shown()).toEqual([false, false])

  // Followed once: a later registration doesn't switch it again.
  useInteractive.getState().setLight(late.id as AnyNodeId, true)
  registerNode(kind('test-later', {}))
  expect(useInteractive.getState().lights[late.id as AnyNodeId]).toBe(true)
})

test("a press waiting for a kind is dropped when another scene loads, so it can't replay there", () => {
  const waiting = node('test-pending_a', 'test-pending', true)
  useScene.setState({
    nodes: { ...useScene.getState().nodes, [waiting.id]: waiting } as Record<AnyNodeId, AnyNode>,
  })
  setHouseLights(false)
  // Another scene loads (a new hydration): the same node id, the plugin kind arriving only now.
  useScene.setState({ hydrationId: {} } as never)
  registerNode(kind('test-pending', { lighting }))
  expect(useInteractive.getState().lights[waiting.id as AnyNodeId]).toBeUndefined()
})

test('a press waiting for a kind is dropped by a document load too (no new hydration)', () => {
  const waiting = { ...node('test-doc_a', 'test-doc', true), parentId: null }
  const document = useScene.document
  const before = document.revision().epoch
  // No hydration before or after: only the document's epoch tells the scenes apart.
  useScene.setState({
    hydrationId: null,
    nodes: { ...useScene.getState().nodes, [waiting.id]: waiting } as Record<AnyNodeId, AnyNode>,
  } as never)
  setHouseLights(false)
  // Another scene replaces it through the document (unload, then the default scene).
  useScene.getState().clearScene()
  expect(document.revision().epoch).not.toBe(before)
  expect(useScene.getState().hydrationId).toBeNull()
  registerNode(kind('test-doc', { lighting }))
  expect(useInteractive.getState().lights[waiting.id as AnyNodeId]).toBeUndefined()
})

test("a legacy scene that never saved its plugins counts every loaded plugin's lights", () => {
  // Saved before plugin state was kept: an empty list, not "none installed".
  useScene.setState({ installedPlugins: [], hasExplicitPluginInstallState: false } as never)
  expect(areHouseLightsOn()).toBe(true)
})

test('a hidden light, or one whose plugin is not installed, does not count as lit', () => {
  // Only the saved-on lamp is lit: hidden, nothing in the project is.
  useScene.setState({
    nodes: { ...useScene.getState().nodes, [lampOn.id]: { ...lampOn, visible: false } } as Record<
      AnyNodeId,
      AnyNode
    >,
  })
  expect(areHouseLightsOn()).toBe(false)
  // So the toggle lights everything, rather than "turning off" lights no one can see.
  expect(toggleHouseLights()).toBe(true)

  // Shown again, inside a hidden level: still not drawn.
  useInteractive.setState({ lights: {} })
  const level = { ...node('level_hidden', 'level', false), visible: false }
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      [level.id]: level,
      [lampOn.id]: { ...lampOn, parentId: level.id },
    } as Record<AnyNodeId, AnyNode>,
  })
  expect(areHouseLightsOn()).toBe(false)
})

test('the lamp default (dusk, dawn) takes back what the switch set', () => {
  setHouseLights(false)
  expect(shown()).toEqual([false, false])
  useInteractive.getState().setLampDefault(true, true)
  // Each light shows its saved state again.
  expect(shown()).toEqual([false, true])
})

test('L is the key: not in a field, not Ctrl/Cmd/Alt+L, not paused or mid-snapshot', () => {
  const free = { typing: false, suspended: false, capturing: false }
  const press = (overrides: Partial<KeyboardEvent> = {}) =>
    ({
      code: 'KeyL',
      repeat: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      ...overrides,
    }) as KeyboardEvent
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
