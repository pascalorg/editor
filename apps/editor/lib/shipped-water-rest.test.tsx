import { afterEach, expect, test } from 'bun:test'
import { type AnyNode, useScene } from '@pascal-app/core'
import { BuildingNode, LevelNode, SiteNode } from '@pascal-app/core/schema'
import { act, createRoot, type ReconcilerRoot, type RootState } from '@react-three/fiber'
import { Window } from 'happy-dom'
import type { ComponentType } from 'react'

/**
 * The editor stops drawing at rest, and wind, fans and water hold still until something moves
 * ("Keep motion on" in the settings draws every frame). Shipped water used to ask for the next
 * frame from inside each frame, so one pond or pool kept the whole scene drawing.
 */
const source = (plugin: string, file: string) =>
  import(new URL(file, import.meta.resolve(plugin)).href) as Promise<Record<string, any>>

const kinds = [
  ['pond', '@pascal-app/plugin-landscape', 'pond/renderer.tsx', 'pond/schema.ts', 'PondNode'],
  ['pool', '@pascal-app/plugin-pool', 'editor/renderer.tsx', 'index.ts', 'PoolNode'],
] as const

const window = new Window()
const globals = {
  document: window.document,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  IS_REACT_ACT_ENVIRONMENT: true,
}
const saved = Object.fromEntries(
  Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
)
let root: ReconcilerRoot<HTMLCanvasElement> | null = null

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  for (const [key, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

/** Mounts one part, steps five frames and counts the frames it asked for. */
async function framesAsked(
  Renderer: ComponentType<{ node: AnyNode }>,
  node: AnyNode,
  frameloop: 'never' | 'demand',
) {
  const canvas = window.document.createElement('canvas') as unknown as HTMLCanvasElement
  const nothing = () => {}
  const gl = {
    domElement: canvas,
    isWebGPURenderer: true,
    getRenderTarget: () => null,
    render: nothing,
    setPixelRatio: nothing,
    setRenderTarget: nothing,
    setSize: nothing,
  }
  root = createRoot(canvas)
  await root.configure({
    camera: { position: [8, 8, 8] },
    frameloop,
    gl: gl as never,
    size: { width: 800, height: 600, top: 0, left: 0 },
  })
  let store!: { getState(): RootState; setState(state: Partial<RootState>): void }
  await act(async () => {
    store = root!.render(<Renderer node={node} />)
  })
  let asked = 0
  store.setState({
    invalidate: () => {
      asked += 1
    },
  })
  await act(async () => {})
  asked = 0
  for (let frame = 1; frame <= 5; frame += 1) store.getState().advance(frame / 50, false)
  return asked
}

for (const [name, plugin, renderer, schema, parser] of kinds) {
  test(`${name} water lets the viewer rest, and still runs a plain demand loop`, async () => {
    const { default: Renderer } = await source(plugin, renderer)
    const site = SiteNode.parse({ id: 'site_a' })
    const building = BuildingNode.parse({ id: 'building_a', parentId: site.id })
    const level = LevelNode.parse({ id: 'level_a', parentId: building.id })
    const node = (await source(plugin, schema))[parser].parse({ parentId: level.id })
    Object.assign(site, { children: [building.id] })
    Object.assign(building, { children: [level.id] })
    Object.assign(level, { children: [node.id] })
    useScene.setState({
      nodes: Object.fromEntries([site, building, level, node].map((entry) => [entry.id, entry])),
      rootNodeIds: [site.id],
    } as never)
    for (const [key, value] of Object.entries(globals))
      Object.defineProperty(globalThis, key, { configurable: true, value, writable: true })

    expect(await framesAsked(Renderer, node, 'never')).toBe(0)
    await act(async () => root?.unmount())
    expect(await framesAsked(Renderer, node, 'demand')).toBeGreaterThanOrEqual(5)
  })
}
