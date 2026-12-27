import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  type Plugin,
  type RendererSource,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { streetscapePlugin } from '@pascal-app/plugin-streetscape'
import { Window } from 'happy-dom'
import { act, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { withStreetscapeLighting } from './streetscape-lighting'

const lightKinds = (plugin: Plugin) =>
  (plugin.nodes ?? []).filter((def) => def.capabilities?.lighting).map((def) => def.kind)

test('only the plugin kinds with a light switch of their own declare lighting', () => {
  const wrapped = withStreetscapeLighting(streetscapePlugin)
  const kinds = lightKinds(wrapped)
  expect(kinds).toContain('streetscape:street-light')
  expect(kinds).toContain('streetscape:path-garden-light')
  expect(kinds).toContain('streetscape:bollard-light')
  expect(kinds.length).toBe(21)
  // Everything else is handed through as the plugin defined it.
  for (const [index, def] of (wrapped.nodes ?? []).entries()) {
    const original = streetscapePlugin.nodes![index]!
    if (!kinds.includes(def.kind)) expect(def).toBe(original)
    else expect(def.renderer).not.toBe(original.renderer)
  }
  expect(lightKinds(streetscapePlugin)).toEqual([])
})

const gardenLight = (lightOn: boolean, id = 'path-garden-light_test') =>
  ({
    object: 'node',
    id,
    type: 'streetscape:path-garden-light',
    parentId: null,
    visible: true,
    metadata: {},
    lightOn,
  }) as unknown as AnyNode

function lighting() {
  const def = withStreetscapeLighting(streetscapePlugin).nodes!.find(
    (entry) => entry.kind === 'streetscape:path-garden-light',
  )!
  return def.capabilities!.lighting!
}

beforeEach(() => useInteractive.setState({ lights: {} }))

test('a viewer switches a light without writing it; back to its saved state clears the switch', () => {
  const { isOn, set } = lighting()
  const saved = gardenLight(false)
  expect(isOn(saved, useInteractive.getState())).toBe(false)
  set(saved, true)
  expect(useInteractive.getState().lights[saved.id as AnyNodeId]).toBe(true)
  expect(isOn(saved, useInteractive.getState())).toBe(true)
  expect((saved as { lightOn?: boolean }).lightOn).toBe(false)
  set(saved, false)
  expect(useInteractive.getState().lights).toEqual({})

  const savedOn = gardenLight(true)
  set(savedOn, false)
  expect(isOn(savedOn, useInteractive.getState())).toBe(false)
})

test('a saved edit or removal drops the switch, whether or not the light is on screen', () => {
  const { set } = lighting()
  const edited = gardenLight(false, 'path-garden-light_edited')
  const removed = gardenLight(false, 'path-garden-light_removed')
  const untouched = gardenLight(false, 'path-garden-light_untouched')
  const scene = (...nodes: AnyNode[]) =>
    useScene.setState({
      nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>,
    })
  // A switch kept by some other kind is not this adapter's to drop, even when that node goes.
  const other = { ...gardenLight(false, 'item_other'), type: 'item' } as AnyNode
  scene(edited, removed, untouched, other)
  useInteractive.getState().setLight(other.id as AnyNodeId, true)
  for (const light of [edited, removed, untouched]) set(light, true)

  // No renderer is mounted: the saved scene alone decides.
  scene({ ...edited, lightOn: true } as AnyNode, { ...untouched, name: 'renamed' } as AnyNode)
  expect(useInteractive.getState().lights).toEqual({
    ['item_other' as AnyNodeId]: true,
    [untouched.id as AnyNodeId]: true,
  })
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
})

// The renderer wrapper, around a stand-in for the plugin's renderer that records what it draws.
let dom: Window
let root: Root
let globals: Record<string, unknown>
const drawn: Array<boolean | undefined> = []

beforeEach(() => {
  dom = new Window()
  const replaced = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true }
  globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  root = createRoot(document.createElement('div'))
  drawn.length = 0
})

afterEach(async () => {
  await act(async () => root.unmount())
  Object.assign(globalThis, globals)
  await dom.happyDOM.close()
})

async function switchedRenderer() {
  const Recorder = ({ node }: { node: AnyNode }) => {
    drawn.push((node as { lightOn?: boolean }).lightOn)
    return null
  }
  const plugin = {
    id: 'test:lights',
    apiVersion: 1,
    nodes: [
      {
        kind: 'test:garden-light',
        defaults: () => ({ lightOn: false }),
        capabilities: {},
        renderer: { kind: 'parametric', module: async () => ({ default: Recorder }) },
      } as unknown as AnyNodeDefinition,
    ],
  } satisfies Plugin
  const def = withStreetscapeLighting(plugin).nodes![0]!
  const source = def.renderer as Extract<RendererSource<AnyNode>, { kind: 'parametric' }>
  const { default: Renderer } = await source.module()
  return {
    Renderer: Renderer as ComponentType<{ node: AnyNode }>,
    lighting: def.capabilities!.lighting!,
  }
}

test('the renderer draws the viewer switch over the saved one', async () => {
  const { Renderer, lighting } = await switchedRenderer()
  const node = gardenLight(false)
  await act(async () => root.render(<Renderer node={node} />))
  expect(drawn.at(-1)).toBe(false)

  await act(async () => lighting.set(node, true))
  expect(drawn.at(-1)).toBe(true)

  await act(async () => lighting.set(node, false))
  expect(drawn.at(-1)).toBe(false)
})
