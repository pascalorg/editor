import { expect, spyOn, test } from 'bun:test'
import { BuildingNode, LevelNode, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { FloatingLevelSelector } from './floating-level-selector'

async function mountLevels(
  count: number,
  check: (container: HTMLElement) => Promise<void>,
  innerWidth = 1280,
) {
  const dom = new Window({ innerWidth })
  const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, globals)
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    const names: Record<number, string> = {
      0: '00 • Arrival',
      1: '01 • Lobby',
      23: '23 • Royal Lower',
      24: '24 • Royal Upper',
      26: 'Al Muntaha • 200m',
      28: 'Roof',
    }
    const levels = Array.from({ length: count }, (_, level) =>
      LevelNode.parse({
        id: `level_${level}`,
        parentId: 'building_tower',
        level,
        name: names[level],
        height: 6.5,
      }),
    )
    const building = BuildingNode.parse({
      id: 'building_tower',
      children: levels.map((level) => level.id),
    })
    useScene.setState({
      nodes: Object.fromEntries([building, ...levels].map((node) => [node.id, node])),
      rootNodeIds: [building.id],
    })
    useViewer.setState({
      unit: 'metric',
      metricNotation: 'meters',
      selection: { ...viewer.selection, buildingId: building.id, levelId: levels[0]!.id },
    })
    await act(async () => root.render(<FloatingLevelSelector />))
    await check(container)
  } finally {
    await act(async () => root.unmount())
    useScene.setState(scene)
    useViewer.setState(viewer)
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
}

test('nine floors retain the edge actions and onboarding targets without a header', () =>
  mountLevels(9, async (panel) => {
    expect(panel.querySelector('input[type="search"]')).toBeNull()
    expect(panel.querySelector('[title="Collapse levels"]')).toBeNull()
    expect(panel.querySelector<HTMLButtonElement>('[data-guide-target="level-add"]')?.title).toBe(
      'Add level above',
    )
    expect(panel.querySelector('[title="Add level below"]')).not.toBeNull()
    expect(panel.querySelector('[data-guide-target="level-ground"]')?.textContent).toContain(
      'Arrival',
    )
    expect(panel.querySelectorAll('[title="Insert level here"]')).toHaveLength(8)
    expect(panel.querySelectorAll('[title="Drag to reorder"]')).toHaveLength(9)
  }))

test('on a phone the stack is the current floor until a tap opens it, and a pick closes it', () =>
  mountLevels(
    3,
    async (panel) => {
      const row = (title: string) => panel.querySelector<HTMLButtonElement>(`[title="${title}"]`)
      expect(row('00 • Arrival')).not.toBeNull()
      expect(row('01 • Lobby')).toBeNull()
      expect(panel.querySelector('[data-guide-target="level-add"]')).toBeNull()
      await act(async () => row('00 • Arrival')!.click())
      expect(useViewer.getState().selection.levelId).toBe('level_0')
      await act(async () => row('01 • Lobby')!.click())
      expect(useViewer.getState().selection.levelId).toBe('level_1')
      expect(row('01 • Lobby')).not.toBeNull()
      expect(row('00 • Arrival')).toBeNull()
    },
    390,
  ))

test('the tenth floor moves edge actions into the searchable header', () =>
  mountLevels(10, async (panel) => {
    const list = panel.querySelector('.overflow-y-auto')!
    expect(panel.querySelector('input[type="search"]')).not.toBeNull()
    expect(panel.querySelector('[title="Collapse levels"]')).not.toBeNull()
    const add = panel.querySelector('[data-guide-target="level-add"]')
    expect(add).not.toBeNull()
    expect(list.contains(add)).toBe(false)
    expect(list.querySelector('[data-guide-target="level-ground"]')).not.toBeNull()
  }))

test('29 floors scroll to selection and a filtered list cannot insert or reorder', () =>
  mountLevels(29, async (panel) => {
    const action = (title: string) => panel.querySelector<HTMLButtonElement>(`[title="${title}"]`)!
    const filter = async (value: string) => {
      const input = panel.querySelector<HTMLInputElement>('input[type="search"]')!
      await act(async () => {
        input.value = value
        input.dispatchEvent(new window.Event('input', { bubbles: true }))
      })
    }
    const list = panel.querySelector('.overflow-y-auto')!
    expect(list.classList.contains('overscroll-contain')).toBe(true)
    expect(list.querySelectorAll('[title="Drag to reorder"]')).toHaveLength(29)
    expect(list.querySelectorAll('[title="Insert level here"]')).toHaveLength(28)
    expect(list.contains(panel.querySelector('[data-guide-target="level-add"]'))).toBe(false)
    expect(list.contains(action('Add level below'))).toBe(false)
    expect(action('Insert level here').classList.contains('opacity-0')).toBe(true)
    const roof = list.firstElementChild!
    expect(roof.textContent).toContain('Roof')
    const scroll = spyOn(roof, 'scrollIntoView')
    await act(async () => useViewer.getState().setSelection({ levelId: 'level_28' }))
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    scroll.mockRestore()
    await filter('nothing here')
    expect(list.textContent).toBe('No matching floors')
    await act(async () => useViewer.getState().setSelection({ levelId: 'level_0' }))
    expect(panel.querySelector('[aria-current]')?.textContent).toBe('00 • Arrival')
    await filter('royal')
    expect(list.textContent).toContain('Royal Upper')
    expect(list.textContent).toContain('Royal Lower')
    expect(list.textContent).not.toContain('Arrival')
    expect(list.querySelector('[title="Drag to reorder"]')).toBeNull()
    expect(list.querySelector('[title="Insert level here"]')).toBeNull()
    await act(async () => action('23 • Royal Lower').click())
    expect(useViewer.getState().selection.levelId).toBe('level_23')
    expect(list.querySelectorAll('[title="Drag to reorder"]')).toHaveLength(29)
    await filter('00')
    expect(list.textContent).toContain('Arrival')
    expect(list.textContent).not.toContain('200m')
    await act(async () => action('00 • Arrival').click())
    await act(async () => action('Collapse levels').click())
    expect(panel.querySelector('input')).toBeNull()
    expect(panel.querySelector('.overflow-y-auto')).toBeNull()
    expect(panel.textContent).toContain('Arrival')
    expect(panel.textContent).toContain('6.5')
    expect(action('Floor below').disabled).toBe(true)
    await act(async () => action('Floor above').click())
    expect(panel.textContent).toContain('01 • Lobby')
    await act(async () => action('Expand levels').click())
    expect(panel.querySelector('[aria-current]')?.textContent).toBe('01 • Lobby')
    expect(panel.querySelectorAll('[title="Insert level here"]')).toHaveLength(28)
  }))
