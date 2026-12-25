import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  createZone,
  generateId,
  initSpaceDetectionSync,
  LevelNode,
  levelFootprints,
  type SlabNode,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { applyFloorFoundation, footprintPreset } from '../../../lib/floor-footprints'
import { cancelGestures } from '../../../lib/gesture-lifecycle'
import { useInspectorExpanded } from '../../../lib/inspector-expanded'
import { applyRoomPlan } from '../../../lib/room-structure-commands'
import { FloorFoundationPanel } from './floor-foundation-panel'

const LEVELS = ['level_scrub_0', 'level_scrub_1'] as const
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const steps = () => useScene.temporal.getState().pastStates.length
const plateOf = (levelId: string) => levelFootprints(nodes(), levelId)[0] as SlabNode
let dom: Window
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

beforeEach(async () => {
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const inspector = useInspectorExpanded.getState()
  dom = new Window({ url: 'http://localhost/' })
  Object.assign(dom.HTMLElement.prototype, {
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
  })
  const replaced: Record<string, unknown> = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  }
  const g = globalThis as Record<string, unknown>
  const globals = Object.fromEntries(Object.keys(replaced).map((key) => [key, g[key]]))
  Object.assign(globalThis, replaced)

  const building = BuildingNode.parse({ id: 'building_scrub', children: [...LEVELS] })
  const levels = LEVELS.map((id, level) => LevelNode.parse({ id, parentId: building.id, level }))
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels].map((node) => [node.id, node])) as never,
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  useScene.temporal.getState().resume()
  const stop = initSpaceDetectionSync(useScene, {
    getState: () => ({ spaces: {}, setSpaces: () => {} }),
  })
  for (const levelId of LEVELS)
    applyRoomPlan(
      createZone(nodes(), {
        levelId,
        polygon: [
          [0, 0],
          [6, 0],
          [6, 5],
          [0, 5],
        ],
        enclose: true,
        mintId: generateId,
        name: 'Room',
      }),
    )
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  restore = async () => {
    cancelGestures('unmount')
    await act(async () => root.unmount())
    stop()
    clearSceneHistory()
    useScene.setState(scene)
    useViewer.setState(viewer, true)
    useInspectorExpanded.setState(inspector, true)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})
afterEach(async () => restore())

const handle = (label: string) =>
  [...container.querySelectorAll<HTMLElement>('.cursor-ew-resize')].find((element) =>
    element.textContent?.includes(label),
  )!
const point = (type: string, clientX: number) =>
  new dom.PointerEvent(type, { bubbles: true, clientX, pointerId: 1 }) as unknown as Event

const sliders = [
  ['Slab thickness', LEVELS[0]],
  ['Foundation height', LEVELS[0]],
  ['Floor thickness', LEVELS[1]],
] as const
const ends = {
  Escape: () =>
    act(async () => {
      dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape' }) as never)
    }),
  'a lost window': () =>
    act(async () => {
      dom.dispatchEvent(new dom.Event('blur') as never)
    }),
  'the panel going away': () => act(async () => root.render(null)),
}
for (const [label, levelId] of sliders)
  for (const [how, end] of Object.entries(ends))
    test(`${label}: ${how} takes the building back and lets undo go on`, async () => {
      if (label === 'Foundation height') {
        const raised = applyFloorFoundation(plateOf(levelId).id, {
          foundation: { type: 'solid' },
          foundationHeight: 0.3,
        })
        expect(raised).toBeNull()
        expect(footprintPreset(nodes(), plateOf(levelId))).toBe('raised')
      }
      const plate = plateOf(levelId)
      await act(async () => root.render(<FloorFoundationPanel node={plate} onClose={() => {}} />))
      clearSceneHistory()
      const before = nodes()

      await act(async () => void handle(label).dispatchEvent(point('pointerdown', 0)))
      await act(async () => void handle(label).dispatchEvent(point('pointermove', 24)))
      expect(nodes()[plate.id]).not.toEqual(before[plate.id])
      await end()

      expect(nodes()).toEqual(before)
      expect(steps()).toBe(0)
      useScene.getState().updateNode(plate.id as AnyNodeId, { name: 'House' })
      expect(steps()).toBe(1)
      useScene.temporal.getState().undo()
      expect(nodes()[plate.id]?.name).toBe(before[plate.id]?.name)
    })

test('a scrub let go lands once, after one that was dropped', async () => {
  const plate = plateOf(LEVELS[0])
  await act(async () => root.render(<FloorFoundationPanel node={plate} onClose={() => {}} />))
  clearSceneHistory()
  const start = plate.thickness
  const before = nodes()
  const scrub = async () => {
    await act(async () => void handle('Slab thickness').dispatchEvent(point('pointerdown', 0)))
    await act(async () => void handle('Slab thickness').dispatchEvent(point('pointermove', 24)))
  }
  await scrub()
  await ends.Escape()
  await scrub()
  await act(async () => void handle('Slab thickness').dispatchEvent(point('pointerup', 24)))
  expect(plateOf(LEVELS[0]).thickness).toBeCloseTo(start + 0.06)
  expect(steps()).toBe(1)
  useScene.temporal.getState().undo()
  expect(nodes()).toEqual(before)
})
