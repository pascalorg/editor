import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  clearSceneHistory,
  LevelNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { fixture, registerFixtureNodes, splitFloor } from '../../../lib/opening-review/fixtures'
import { useCommandRegistry } from '../../../store/use-command-registry'
import useEditor from '../../../store/use-editor'
import { useCommandPalette } from '../command-palette'
import OpeningData from '.'
import { OpeningActions, OpeningCommands } from './actions'
import { OpeningReviewForm } from './review'

let root: Root
let dom: Window
let restore: () => void
const first = WindowNode.parse({
  parentId: 'wall_review',
  wallId: 'wall_review',
  mark: 'W1',
  position: [1, 1.2, 0],
  width: 1.2,
  height: 0.8,
})
const second = WindowNode.parse({
  ...first,
  id: 'window_second',
  mark: 'W2',
  position: [3, 1.5, 0],
  height: 1,
})
const ids = [first.id, second.id]
const wall = WallNode.parse({
  id: first.wallId,
  parentId: 'level_review',
  start: [0, 0],
  end: [4, 0],
  height: 3,
  children: ids,
})
const level = LevelNode.parse({ id: wall.parentId, children: [wall.id], level: 0 })

beforeEach(() => {
  const unregister = registerFixtureNodes()
  const editor = useEditor.getState()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  dom = new Window({ url: 'http://localhost/' })
  const globals = {
    window: dom,
    document: dom.document,
    Node: dom.Node,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = Object.fromEntries(
    Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, globals)
  restore = () => {
    unregister()
    useEditor.setState(editor)
    useViewer.setState(viewer)
    useScene.setState(scene)
    Object.assign(globalThis, saved)
  }
  scene.setScene({ [level.id]: level, [wall.id]: wall, [first.id]: first, [second.id]: second }, [
    level.id,
  ])
  scene.invalidateHydration()
  clearSceneHistory()
  viewer.setSelection({ levelId: level.id })
  useViewer.setState({ unit: 'metric' })
  root = createRoot(document.body)
})

afterEach(async () => {
  await act(async () => root.unmount())
  useScene.document.transient.clearAll()
  restore()
  clearSceneHistory()
  await dom.happyDOM.close()
})

async function render(eligible = new Set<string>(ids), current = () => true) {
  await act(async () => {
    root.render(
      <OpeningReviewForm
        current={current}
        eligibleIds={eligible}
        field="height"
        ids={ids}
        onClose={() => root.render(null)}
        onFocusRow={() => {}}
      />,
    )
  })
}

function button(label: string) {
  return [...document.querySelectorAll('button')].find((element) => element.textContent === label)!
}

async function enter(text: string) {
  const input = document.querySelector<HTMLInputElement>('input[type=text]')!
  await act(async () => {
    input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '2', bubbles: true }) as never)
  })
  await act(async () => button('Review').click())
}

test('relative preview, comparison and Escape preserve the document and unrelated previews', async () => {
  const authored = useScene.getState().nodes
  useScene.document.transient.publish('other', { overrides: { [first.id]: { name: 'Other' } } })
  await render()
  expect(document.querySelector<HTMLInputElement>('input[type=text]')!.placeholder).toBe('Mixed')
  await enter('×2')
  const preview = () => useLiveNodeOverrides.getState().get(first.id)
  expect(preview()).toMatchObject({ name: 'Other', height: 1.6 })
  expect(useLiveNodeOverrides.getState().get(second.id)).toMatchObject({ height: 2 })
  expect(useScene.getState().nodes).toBe(authored)
  await act(async () => button('Before').click())
  expect(preview()).toEqual({ name: 'Other' })
  await act(async () => button('After').click())
  expect(preview()).toMatchObject({ height: 1.6 })
  await act(async () => {
    button('After').dispatchEvent(
      new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never,
    )
  })
  expect(preview()).toEqual({ name: 'Other' })
  expect(useScene.getState().nodes).toBe(authored)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
})

test('blocking one window requires a new explicit review before applying the remaining row', async () => {
  await render()
  await enter('2100')
  expect(button('Apply').disabled).toBe(true)
  expect(document.body.textContent).toContain('Outside the wall limits')
  expect(useLiveNodeOverrides.getState().get(first.id)).toBeUndefined()
  await act(async () =>
    document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[1]!.click(),
  )
  expect(button('Apply').disabled).toBe(true)
  await act(async () => button('Review').click())
  await act(async () => button('Apply').click())
  expect(useScene.getState().nodes[first.id]).toMatchObject({ height: 2.1 })
  expect(useScene.getState().nodes[second.id]).toMatchObject({ height: 1 })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

test('imperial input previews in metres and losing scope clears the preview and blocks apply', async () => {
  useViewer.setState({ unit: 'imperial' })
  await render()
  await enter(`5'-3"`)
  expect(useLiveNodeOverrides.getState().get(first.id)).toMatchObject({
    height: expect.closeTo(1.6002),
  })
  await render(new Set())
  expect(button('Apply').disabled).toBe(true)
  expect(button('Review').disabled).toBe(true)
  expect(useLiveNodeOverrides.getState().get(first.id)).toBeUndefined()
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
})

test('eligibility lost between render and apply leaves a recoverable draft', async () => {
  let current = true
  await render(new Set(ids), () => current)
  await enter('+50')
  expect(useLiveNodeOverrides.getState().get(first.id)).toMatchObject({
    height: expect.closeTo(0.85),
  })
  current = false
  await act(async () => button('Apply').click())
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Review again')
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(useLiveNodeOverrides.getState().get(first.id)).toBeUndefined()
  current = true
  await act(async () => button('Review').click())
  expect(button('Apply').disabled).toBe(false)
})

test('palette, plan, 3D and sorted schedule share one selection and edits retain their target', async () => {
  const { nodes, level, rear, ids } = fixture()
  try {
    useScene.getState().setScene(nodes, [level.id])
    useScene.getState().invalidateHydration()
    clearSceneHistory()
    useEditor.setState({ phase: 'building', mode: 'select' })
    useViewer.getState().setSelection({ levelId: level.id, selectedIds: [rear.id] })
    useCommandPalette.getState().setOpen(true)
    await act(async () =>
      root.render(
        <>
          <OpeningCommands />
          <OpeningData />
        </>,
      ),
    )
    const command = useCommandRegistry
      .getState()
      .actions.find((a) => a.id === 'editor.openings.wall')
    expect(command).toBeDefined()
    await act(async () => command!.execute())
    for (const view of ['2d', '3d'] as const) {
      await act(async () => useEditor.getState().setViewMode(view))
      expect(useViewer.getState().selection.selectedIds).toEqual(ids)
      expect(document.querySelectorAll('tbody tr[aria-selected=true]')).toHaveLength(9)
    }
    await act(async () => button('Selection').click())
    await act(async () => document.querySelector<HTMLButtonElement>('thead button')!.click())
    expect(document.querySelector('tbody tr')!.getAttribute('data-id')).toBe(ids[8]!)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    await act(async () =>
      document.querySelector<HTMLButtonElement>('tbody button[data-cell$=height]')!.click(),
    )
    await enter('1600mm')
    await act(async () => button('Apply').click())
    const changed = ids.filter((id) => (useScene.getState().nodes[id] as WindowNode).height === 1.6)
    expect(changed).toEqual([ids[8]!])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(document.querySelector('tbody tr')!.getAttribute('data-id')).toBe(ids[8]!)
    await act(async () => useScene.temporal.getState().undo())
    expect((useScene.getState().nodes[ids[8]!] as WindowNode).height).toBe(0.8)
  } finally {
    await act(async () => root.render(null))
    useCommandPalette.getState().setOpen(false)
  }
})

test('a new zone invalidates an open cell proposal and returning requires fresh review', async () => {
  const { nodes, level, room } = fixture()
  useScene.getState().setScene(nodes, [level.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  useEditor.setState({ phase: 'building', mode: 'select' })
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [] })
  await act(async () => root.render(<OpeningData />))
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[data-cell=window_4height]')!.click(),
  )
  await enter('1600mm')
  expect(button('Apply').disabled).toBe(false)
  await act(async () => useViewer.getState().setSelection({ zoneId: room.id }))
  expect(button('Apply').disabled).toBe(true)
  expect(useLiveNodeOverrides.getState().get('window_4')).toBeUndefined()
  await act(async () => useViewer.getState().setSelection({ zoneId: null }))
  expect(button('Apply').disabled).toBe(true)
  expect(button('Review').disabled).toBe(false)
  await act(async () => button('Review').click())
  expect(button('Apply').disabled).toBe(false)
  await act(async () => button('Cancel').click())
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
})

test('a wall alone cannot offer or reopen an unavailable Data view', async () => {
  useEditor.setState({ phase: 'building', mode: 'select' })
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [wall.id] })
  const find = '[aria-label="Find objects in Data"]'
  await act(async () => root.render(<OpeningActions />))
  expect(document.querySelector(find)).not.toBeNull()
  const host = nodeRegistry.get('wall')!
  await act(async () => {
    nodeRegistry._reset()
    registerNode(host)
  })
  expect(document.querySelector(find)).toBeNull()
})

test('the contextual window action selects the full wall and applies a reviewed batch once', async () => {
  const { nodes, level, ids, door, other, rear } = fixture()
  // The search fixture's patio door overlaps W1. Move this decoy to the other wall.
  rear.children = ids
  other.children.push(door.id)
  door.parentId = other.id
  door.wallId = other.id
  door.hostedBy = { ...door.hostedBy!, hostId: other.id }
  const scene = useScene.getState()
  scene.setScene(nodes, [level.id])
  scene.invalidateHydration()
  clearSceneHistory()
  useEditor.setState({ phase: 'building', mode: 'select' })
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [ids[2]!] })
  await act(async () =>
    root.render(
      <>
        <OpeningActions />
        <OpeningData />
      </>,
    ),
  )
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[aria-label="Select windows on this wall (9)"]')!
      .click(),
  )
  expect(useViewer.getState().selection.selectedIds).toEqual(ids)
  await act(async () => document.querySelector<HTMLButtonElement>('[data-cell=height]')!.click())
  await enter('1600mm')
  expect(document.body.textContent).toContain('9 ready')
  expect(document.body.textContent).toContain('2400mm')
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  await act(async () => button('Apply').click())
  for (const id of ids) expect(useScene.getState().nodes[id]).toMatchObject({ height: 1.6 })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

test('signed sills are absolute while -= explicitly lowers a sill', async () => {
  const { nodes, window } = splitFloor('slab_house', 2)
  useScene.getState().setScene(nodes, ['level_sill'])
  // Hydration migrates legacy floor anchors. Seat this opening on the lower slab.
  useScene.getState().updateNode(window.id, { position: [2, 0.5, 0] })
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  useEditor.setState({ phase: 'building', mode: 'select' })
  useViewer.getState().setSelection({ levelId: 'level_sill', selectedIds: [] })
  await act(async () => root.render(<OpeningData />))
  const cell = () => document.querySelector<HTMLButtonElement>(`[data-cell=${window.id}sill]`)!
  expect(cell().textContent).toBe('-600')
  await act(async () => cell().click())
  await enter('-600mm')
  expect(document.body.textContent).toContain('Unchanged')
  await enter('−400mm')
  expect(button('Apply').disabled).toBe(false)
  await act(async () => button('Apply').click())
  expect(cell().textContent).toBe('-400')
  await act(async () => cell().click())
  await enter('-=50mm')
  await act(async () => button('Apply').click())
  expect(cell().textContent).toBe('-450')
})

test('height keeps leading minus as a relative reduction', async () => {
  await render()
  await enter('-50mm')
  expect(useLiveNodeOverrides.getState().get(first.id)).toMatchObject({ height: 0.75 })
})
