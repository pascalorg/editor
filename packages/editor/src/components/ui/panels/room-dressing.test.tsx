import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  isNativeWall,
  LevelNode,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { DRESS_FINISH_DEFAULTS } from '@pascal-app/core/agent-operations'
import { Window } from 'happy-dom'
import { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { RoomDressing } from './room-dressing'

const savedScene = useScene.getState()
let close = async () => {}
afterEach(async () => {
  await close()
  useScene.setState(savedScene)
  clearSceneHistory()
})

const CORNERS: [number, number][] = [
  [0, 0],
  [4, 0],
  [4, 3],
  [0, 3],
]

function room() {
  const walls = CORNERS.map((start, i) =>
    WallNode.parse({
      id: `wall_${i}`,
      parentId: 'level_a',
      start,
      end: CORNERS[(i + 1) % 4],
      thickness: 0.1,
      height: 2.5,
    }),
  )
  const zone = ZoneNode.parse({
    id: 'zone_a',
    name: 'Room',
    parentId: 'level_a',
    polygon: CORNERS,
    spaceRole: 'room',
    boundaryWallIds: walls.map(({ id }) => id),
  })
  const children = [...walls.map(({ id }) => id), zone.id]
  const nodes: AnyNode[] = [
    BuildingNode.parse({ id: 'building_a', children: ['level_a'] }),
    LevelNode.parse({ id: 'level_a', parentId: 'building_a', level: 0, children }),
    ...walls,
    zone,
  ]
  useScene
    .getState()
    .setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), ['building_a' as AnyNodeId])
  clearSceneHistory()
}

async function open() {
  const dom = new Window({ url: 'http://localhost/' })
  const replaced = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    Event: dom.Event,
    KeyboardEvent: dom.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const globals = globalThis as Record<string, unknown>
  const before = Object.fromEntries(Object.keys(replaced).map((key) => [key, globals[key]]))
  Object.assign(globals, replaced)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  close = async () => {
    await act(async () => root.unmount())
    Object.assign(globals, before)
    await dom.happyDOM.close()
  }
  let renders = 0
  await act(async () =>
    root.render(
      <Profiler id="dressing" onRender={() => renders++}>
        <RoomDressing zoneId="zone_a" />
      </Profiler>,
    ),
  )
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
      (el) => el.textContent?.trim() === label || el.getAttribute('aria-label') === label,
    )
  const press = (label: string) => act(async () => button(label)!.click())
  await press('Dress room')
  await press('Add layer')
  return { button, container, press, renders: () => renders }
}

const tops = () =>
  Object.values(useScene.getState().nodes).flatMap((node) =>
    isNativeWall(node) ? (node.faceRegions ?? []).map((region) => region.v1) : [],
  )

test('a layer length is left to the room until it is edited, and can be left to it again', async () => {
  room()
  const { button, container, press } = await open()
  expect(button('Edit To')!.textContent).toBe('Existing or default')
  expect(button('Reset to default')).toBeUndefined()

  await press('Edit To')
  const input = container.querySelector<HTMLInputElement>('input[aria-label="To"]')!
  expect(input.value).toBe(DRESS_FINISH_DEFAULTS.to.wainscot!.toFixed(3))
  await act(async () => {
    input.dispatchEvent(new Event('focusin', { bubbles: true }))
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '1.05')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: '5' }))
  })
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
  })
  expect(button('Edit To')!.textContent).toBe('1.050m')
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  await press('Apply')
  expect(tops()).toEqual([1.05, 1.05, 1.05, 1.05])
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)

  await press('Reset to default')
  expect(button('Edit To')!.textContent).toBe('Existing or default')
  await press('Apply')
  expect(tops()).toEqual(Array(4).fill(DRESS_FINISH_DEFAULTS.to.wainscot))
})

test('closed, the form does not follow edits elsewhere; its layers are there on opening it again', async () => {
  room()
  const { container, press, renders } = await open()
  const rename = () =>
    act(async () => useScene.getState().updateNode('wall_0' as AnyNodeId, { name: 'North' }))
  await press('Dress room')
  const before = renders()
  await rename()
  expect(renders()).toBe(before)

  await press('Dress room')
  expect(container.querySelectorAll('[data-dress-layer]')).toHaveLength(1)
  expect(container.textContent).toContain('North')
})
