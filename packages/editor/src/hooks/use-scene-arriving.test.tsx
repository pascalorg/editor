import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  LevelNode,
  type SceneCommit,
  subscribeSceneCommits,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { loadSceneProgressively } from '@pascal-app/core/document'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorCommands } from '../components/ui/command-palette/editor-commands'
import { SettingsPanel } from '../components/ui/sidebar/panels/settings-panel'
import { addStoreyOnTop } from '../lib/add-storey'
import { useCommandRegistry } from '../store/use-command-registry'
import { isSceneArriving, isSceneIncomplete, startSceneLoad } from './use-scene-arriving'

const NAMES = [
  'window',
  'document',
  'ResizeObserver',
  'HTMLElement',
  'HTMLFormElement',
  'Event',
  'EventTarget',
  'File',
  'FileReader',
  'Node',
  'NodeFilter',
  'Element',
  'HTMLInputElement',
  'MutationObserver',
  'CustomEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'addEventListener',
  'removeEventListener',
] as const
const globals = globalThis as Record<string, unknown>
const previous = NAMES.map((name) => globals[name])
let container: HTMLElement
let root: Root
beforeEach(() => {
  const dom = new Window()
  for (const name of NAMES) {
    const value = name === 'window' ? dom : dom[name]
    // The window's own functions, not its classes, are called on it.
    const own = typeof value === 'function' && /^[a-z]/.test(name)
    globals[name] = own ? (value as () => unknown).bind(dom) : value
  }
  globals.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  useScene.getState().unloadScene()
  for (const [index, name] of NAMES.entries()) globals[name] = previous[index]
  delete globals.IS_REACT_ACT_ENVIRONMENT
})

/** Every button of the panel that takes the whole scene, by whether it is off. */
const off = () =>
  Object.fromEntries(
    [...container.querySelectorAll('button')]
      .map((one) => [one.textContent!.trim(), one.disabled] as const)
      .filter(([label]) => /^(Save build|Load build|Clear and start new)$/.test(label)),
  )
const all = (value: boolean) => ({
  'Save build': value,
  'Load build': value,
  'Clear and start new': value,
})

const whole = () => {
  const wall = WallNode.parse({ id: 'wall_a', parentId: 'level_1', start: [0, 0], end: [3, 0] })
  const nodes = Object.fromEntries(
    [
      BuildingNode.parse({ id: 'building_a', children: ['level_0', 'level_1'] }),
      LevelNode.parse({ id: 'level_0', parentId: 'building_a', level: 0 }),
      LevelNode.parse({ id: 'level_1', parentId: 'building_a', level: 1, children: [wall.id] }),
      wall,
    ].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
  return { nodes, rootNodeIds: ['building_a'] }
}

test('what saves or replaces the scene is off until its last part is here', async () => {
  const { nodes, rootNodeIds } = whole()
  await act(async () => root.render(<SettingsPanel />))
  let ends = (_landed: boolean) => {}
  await act(async () => {
    ends = startSceneLoad()
  })
  expect(off()).toEqual(all(true))

  const seen: unknown[] = []
  await loadSceneProgressively(
    useScene.document,
    { nodes, rootNodeIds },
    {
      activeLevel: 'level_0',
      createWorker: () => {
        throw new Error('No worker')
      },
      onStage: async (final) => {
        if (final) await act(async () => ends(true))
        seen.push([final, off()])
      },
    },
  )
  await act(async () => {})
  expect(seen[0]).toEqual([false, all(true)])
  expect(off()).toEqual(all(false))
})

const land = () =>
  act(async () => {
    const ends = startSceneLoad()
    useScene.getState().loadScene()
    ends(true)
  })
const afterFailure = { 'Save build': true, 'Load build': false, 'Clear and start new': false }

test('after a failed load the scene can be replaced, but not saved, until a load lands', async () => {
  await act(async () => root.render(<SettingsPanel />))
  await land()
  expect(off()).toEqual(all(false))
  // Whatever is still there is not the project that was asked for.
  await act(async () => startSceneLoad()(false))
  expect(off()).toEqual(afterFailure)
  await land()
  expect(isSceneIncomplete()).toBe(false)
  expect(off()).toEqual(all(false))
})

test('a project without a node is a whole project', async () => {
  await act(async () => root.render(<SettingsPanel />))
  await act(async () => startSceneLoad()(true))
  expect(useScene.document.nodeCount).toBe(0)
  expect(off()).toEqual(all(false))
  await land()
  await act(async () => useScene.getState().deleteNodes(useScene.getState().rootNodeIds))
  expect(useScene.document.nodeCount).toBe(0)
  expect(off()).toEqual(all(false))
})

test('of two loads the later one counts, and a project that lands makes good for one that failed', async () => {
  const first = startSceneLoad()
  const second = startSceneLoad()
  first(false)
  expect(isSceneArriving()).toBe(true)
  second(false)
  expect([isSceneArriving(), isSceneIncomplete()]).toEqual([false, true])
  useScene.getState().clearScene()
  first(true)
  expect(isSceneIncomplete()).toBe(false)
})

const press = (label: string) =>
  act(async () => {
    const button = [...document.querySelectorAll('button')].find((one) =>
      one.textContent!.includes(label),
    )
    button!.click()
  })

async function replaceBuild() {
  const { nodes, rootNodeIds } = whole()
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!
  const file = new File([JSON.stringify({ nodes, rootNodeIds })], 'build.json')
  Object.defineProperty(input, 'files', { value: [file] })
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await Bun.sleep(20)
  })
  await press('Replace current scene')
  await act(async () => Bun.sleep(20))
}

test('Load build submits the replacement before the first floor edit', async () => {
  await act(async () => root.render(<SettingsPanel />))
  await land()
  const original = useScene.getState().rootNodeIds
  const commits: SceneCommit[] = []
  const stop = subscribeSceneCommits((commit) => {
    if (commit.origin === 'local') commits.push(commit)
  })
  try {
    await press('Load build')
    await replaceBuild()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    await act(async () => {
      expect(addStoreyOnTop('building_a')).not.toBeNull()
    })
    expect(commits).toHaveLength(2)
    expect(commits[0]!.before.rootNodeIds).toEqual(original)
    expect(commits[0]!.current.rootNodeIds).toEqual(['building_a'])
    expect(commits[0]!.patch.nodeCreates.map(({ node }) => node.id)).toContain('wall_a')
    expect(commits[1]!.before.nodes).toEqual(commits[0]!.current.nodes)
    expect(commits[1]!.patch.nodeCreates[0]?.node.parentId).toBe('building_a')
  } finally {
    stop()
  }
})

test.each([
  ['Clear and start new', async () => {}],
  ['Load build', replaceBuild],
])('after a failed load, %s brings a scene that can be saved and exported', async (road, rest) => {
  await act(async () =>
    root.render(
      <>
        <SettingsPanel />
        <EditorCommands />
      </>,
    ),
  )
  await act(async () => {
    useScene.getState().unloadScene()
    startSceneLoad()(false)
  })
  const taken = () => [
    ...['Save build', 'Full floor plan', 'Structure only'].map(
      (label) =>
        [...container.querySelectorAll('button')].find((one) => one.textContent!.includes(label))!
          .disabled,
    ),
    !useCommandRegistry.getState().actions.find((one) => one.id === 'editor.export.json')!.when!(),
  ]
  expect(taken()).toEqual([true, true, true, true])
  await press(road)
  await rest()
  expect(useScene.document.nodeCount).toBeGreaterThan(2)
  expect(taken()).toEqual([false, false, false, false])
})
