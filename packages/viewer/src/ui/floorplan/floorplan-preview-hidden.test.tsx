import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { type FloorplanGeometry, LevelNode, nodeRegistry, WallNode } from '@pascal-app/core'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { FloorplanPreview, type FloorplanPreviewScene } from './floorplan-preview'

const KEYS = ['window', 'document', 'HTMLElement', 'Node', 'IS_REACT_ACT_ENVIRONMENT']
const originals = KEYS.map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)
let dom: Window
let container: HTMLElement
let root: Root

beforeEach(() => {
  dom = new Window()
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Node: dom.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  for (const [key, original] of originals) {
    if (original) Object.defineProperty(globalThis, key, original)
    else Reflect.deleteProperty(globalThis, key)
  }
  await dom.happyDOM.close()
})

test('a hidden plan keeps its zoom and draws nothing until it is shown again', async () => {
  const wall = WallNode.parse({
    id: 'wall_w',
    type: 'wall',
    parentId: 'level_l',
    start: [0, 0],
    end: [4, 0],
  })
  const level = LevelNode.parse({ id: 'level_l', type: 'level', children: [wall.id] })
  const scene = (thickness: number): FloorplanPreviewScene => ({
    nodes: { [level.id]: level, [wall.id]: { ...wall, thickness } },
  })
  let builds = 0
  const get = nodeRegistry.get.bind(nodeRegistry)
  const definitions = spyOn(nodeRegistry, 'get').mockImplementation((kind: string) =>
    kind === 'wall'
      ? ({
          kind,
          floorplan: () => {
            builds++
            return {
              kind: 'line',
              x1: 0,
              y1: 0,
              x2: 4,
              y2: 0,
              stroke: '#334155',
            } satisfies FloorplanGeometry
          },
        } as never)
      : get(kind),
  )
  const show = (navigationVisible: boolean, drawn: FloorplanPreviewScene) =>
    act(async () =>
      root.render(
        <FloorplanPreview
          navigationVisible={navigationVisible}
          scene={drawn}
          showCompass={false}
          showLevelSelector={false}
        />,
      ),
    )
  const viewBox = () =>
    container
      .querySelector(`[data-floorplan-node-id="${wall.id}"]`)
      ?.closest('svg')
      ?.getAttribute('viewBox')
  try {
    const before = scene(0.1)
    await show(true, before)
    const fitted = viewBox()
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click(),
    )
    const zoomed = viewBox()
    expect(zoomed).not.toBe(fitted)
    const drawn = builds

    await show(false, before)
    await show(true, before)
    expect(viewBox()).toBe(zoomed)
    expect(builds).toBe(drawn)

    await show(false, before)
    await show(false, scene(0.2))
    await show(false, scene(0.3))
    expect(builds).toBe(drawn)
    await show(true, scene(0.4))
    expect(builds).toBe(drawn + 1)
  } finally {
    definitions.mockRestore()
  }
})
