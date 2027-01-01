import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  clearSceneHistory,
  createTerrainField,
  encodeTerrainField,
  SiteNode,
  SlabNode,
  BuildingNode,
  LevelNode,
  useScene,
} from '@pascal-app/core'
import { gradeAroundHouse } from '@pascal-app/core/agent-operations'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TerrainGradeSection } from './terrain-grade-section'

/** A 120 m lot falling 1 in 4, with a 10 × 6 m house in the middle. */
function slope(): Record<string, AnyNode> {
  const field = createTerrainField({ origin: [-60, -60], spacing: 1, cols: 121, rows: 121 })
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++)
      field.heights[row * field.cols + col] = Math.round((row - 60) / 4 / field.step)
  const nodes = [
    SiteNode.parse({
      id: 'site_g',
      terrainVersion: 2,
      terrain: encodeTerrainField(field),
      children: ['building_g'],
      polygon: {
        type: 'polygon',
        points: [
          [-60, -60],
          [60, -60],
          [60, 60],
          [-60, 60],
        ],
      },
    }),
    BuildingNode.parse({ id: 'building_g', parentId: 'site_g', children: ['level_g'] }),
    LevelNode.parse({ id: 'level_g', parentId: 'building_g', level: 0, children: ['slab_g'] }),
    SlabNode.parse({
      id: 'slab_g',
      parentId: 'level_g',
      polygon: [
        [-5, -3],
        [5, -3],
        [5, 3],
        [-5, 3],
      ],
      elevation: 0.15,
    }),
  ]
  return Object.fromEntries(nodes.map((node) => [node.id, node]))
}

const saved = useScene.getState()
let dom: Window
let root: Root
let container: HTMLElement
let restoreGlobals: () => void

beforeEach(async () => {
  dom = new Window({ url: 'http://localhost/' })
  const replaced = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    Event: dom.Event,
    FocusEvent: dom.FocusEvent,
    KeyboardEvent: dom.KeyboardEvent,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const before = Object.keys(replaced).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, replaced)
  restoreGlobals = () => {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  useScene.setState({ nodes: slope(), rootNodeIds: ['site_g'] } as never)
  clearSceneHistory()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<TerrainGradeSection disabled={false} />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  restoreGlobals()
  useScene.setState(saved)
  clearSceneHistory()
})

const press = (named: string) =>
  act(async () => {
    const button = [...container.querySelectorAll('button')].find(
      (entry) => entry.textContent?.trim() === named,
    )
    if (!button) throw new Error(`No button ${named}`)
    button.click()
  })

/** Type a value in the row with this label, the way a hand does. */
async function type(label: string, text: string) {
  const row = [...container.querySelectorAll('.group')].find((entry) =>
    entry.querySelector('.font-medium')?.textContent?.startsWith(label),
  )
  const value = row?.lastElementChild?.firstElementChild as HTMLElement | null
  if (!value) throw new Error(`No row ${label}`)
  await act(async () => value.click())
  const input = row?.querySelector('input') as HTMLInputElement
  const write = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    input.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    write.call(input, text)
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }) as never)
  })
  await act(async () => {
    input.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
  return row?.lastElementChild?.textContent
}

const ground = (nodes: Record<string, AnyNode>) =>
  Object.values(nodes).flatMap((node) =>
    node.type === 'terrain-tile' ? [[node.ix, node.iz, node.heights]] : [],
  )

for (const { name, typed, asked } of [
  {
    name: 'the gentlest limits',
    typed: { 'Batter 1': '20', 'Pad margin': '10', 'Retaining step': '6', 'Lawn height': '50' },
    asked: { run: 20, marginM: 10, wallM: 6, exactWall: false, upperLevelM: 50 },
  },
  {
    name: 'the steepest batter and a deep lawn',
    typed: { 'Batter 1': '0.25', 'Pad margin': '0.75', 'Lawn height': '-20' },
    asked: { run: 0.25, marginM: 0.75, upperLevelM: -20 },
  },
])
  test(`the panel grades with what was typed: ${name}`, async () => {
    const before = useScene.getState().nodes as Record<string, AnyNode>
    await press('Flat lawn')
    for (const [label, text] of Object.entries(typed))
      expect(Number.parseFloat((await type(label, text)) ?? '')).toBe(Number(text))

    const direct = gradeAroundHouse(before, asked, { activeLevelId: null })
    await press('Grade around house')
    const written = ground(useScene.getState().nodes as Record<string, AnyNode>)
    expect(written.length).toBeGreaterThan(0)
    const expected = (direct.changes?.create ?? []).map(({ node }) => [node.id, node])
    expect(written).toEqual(ground(Object.fromEntries(expected)))
  })
