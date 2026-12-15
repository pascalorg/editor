import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  type Plugin,
  type RendererSource,
  useInteractive,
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

const gardenLight = (lightOn: boolean) =>
  ({
    object: 'node',
    id: 'path-garden-light_test',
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
  return { Renderer: Renderer as ComponentType<{ node: AnyNode }>, lighting: def.capabilities!.lighting! }
}

test('the renderer draws the viewer switch, and a saved edit takes over from it', async () => {
  const { Renderer, lighting } = await switchedRenderer()
  const node = gardenLight(false)
  await act(async () => root.render(<Renderer node={node} />))
  expect(drawn.at(-1)).toBe(false)

  await act(async () => lighting.set(node, true))
  expect(drawn.at(-1)).toBe(true)

  // Saving `lightOn` (the inspector, an undo, a collaborator) drops the viewer's switch.
  await act(async () => root.render(<Renderer node={gardenLight(true)} />))
  expect(useInteractive.getState().lights).toEqual({})
  await act(async () => root.render(<Renderer node={gardenLight(false)} />))
  expect(drawn.at(-1)).toBe(false)
})
