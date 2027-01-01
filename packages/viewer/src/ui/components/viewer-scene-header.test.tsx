import { expect, spyOn, test } from 'bun:test'
import { BuildingNode, LevelNode, ZoneNode } from '@pascal-app/core/schema'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import useViewer from '../../store/use-viewer'
import { listenAsViewer } from '../__tests__/viewer-page.fixture'
import { ViewerSceneHeader } from './viewer-scene-header'

async function mountHeader(count: number, check: (container: HTMLElement) => Promise<void>) {
  const dom = new Window()
  const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, globals)
  const viewer = useViewer.getState()
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    const room = ZoneNode.parse({
      id: 'zone_suite',
      name: 'Royal lounge',
      spaceRole: 'room',
      parentId: 'level_1',
      polygon: [
        [0, 0],
        [3, 0],
        [3, 4],
        [0, 4],
      ],
    })
    const names: Record<number, string> = {
      0: '00 • Arrival',
      1: '01 • Lobby',
      24: '24 • Royal Duplex',
      26: 'Al Muntaha • 200m',
      28: 'Roof',
    }
    const levels = Array.from({ length: count }, (_, level) =>
      LevelNode.parse({
        id: `level_${level}`,
        parentId: 'building_tower',
        level,
        name: names[level],
        height: 7,
        children: level === 1 ? [room.id] : [],
      }),
    )
    const building = BuildingNode.parse({
      id: 'building_tower',
      children: levels.map((level) => level.id),
    })
    const nodes = Object.fromEntries([building, ...levels, room].map((node) => [node.id, node]))
    useViewer.setState({
      unit: 'metric',
      metricNotation: 'meters',
      selection: { ...viewer.selection, buildingId: building.id, levelId: 'level_1' },
    })
    await act(async () =>
      root.render(
        <ViewerSceneHeader
          owner={{ username: 'test' }}
          projectName="Burj"
          source={{ nodes, objectFor: () => undefined }}
          stats={<span>Stats</span>}
        />,
      ),
    )
    await check(container)
  } finally {
    await act(async () => root.unmount())
    useViewer.setState(viewer)
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
}

test('small buildings keep the basic level list and room navigation', () =>
  mountHeader(9, async (header) => {
    expect(header.querySelector('input[type="search"]')).toBeNull()
    expect(header.querySelector('[title="Collapse levels"]')).toBeNull()
    expect(header.querySelector('[data-viewer-section="rooms"]')?.textContent).toContain(
      'Royal lounge',
    )
    expect(header.querySelector('[data-crumb="level"]')?.textContent).toBe('01 • Lobby')
  }))

test('ten levels is the threshold for compact navigation', () =>
  mountHeader(10, async (header) => {
    expect(header.querySelector('input[type="search"]')).not.toBeNull()
    expect(header.querySelector('[title="Collapse levels"]')).not.toBeNull()
  }))

test('29 levels share a bounded list with rooms and scroll back to the active floor', () =>
  mountHeader(29, async (header) => {
    const button = (title: string) => header.querySelector<HTMLButtonElement>(`[title="${title}"]`)!
    const filter = async (value: string) => {
      const input = header.querySelector<HTMLInputElement>('input[type="search"]')!
      await act(async () => {
        input.value = value
        input.dispatchEvent(new window.Event('input', { bubbles: true }))
      })
    }
    const list = button('Roof').closest('.overflow-y-auto')!
    expect(list.classList.contains('overscroll-contain')).toBe(true)
    expect(list.children).toHaveLength(29)
    expect(list.firstElementChild?.textContent).toBe('Roof')
    expect(list.lastElementChild?.textContent).toBe('00 • Arrival')
    expect(list.querySelector('[data-viewer-section="rooms"]')).not.toBeNull()
    const scroll = spyOn(button('Roof'), 'scrollIntoView')
    await act(async () => useViewer.getState().setSelection({ levelId: 'level_28' }))
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    scroll.mockRestore()
    await filter('nonexistent')
    expect(list.textContent).toBe('No matching floors')
    await act(async () => useViewer.getState().setSelection({ levelId: 'level_0' }))
    expect(header.querySelector('[aria-current]')?.textContent).toBe('00 • Arrival')
    await filter('al muntaha')
    expect(list.children).toHaveLength(1)
    await act(async () => button('Al Muntaha • 200m').click())
    expect(useViewer.getState().selection.levelId).toBe('level_26')
    expect(list.children).toHaveLength(29)
    await filter('00')
    expect(list.textContent).toBe('00 • Arrival')
    await filter('01')
    expect(list.textContent).toBe('01 • Lobby')
    await act(async () => button('01 • Lobby').click())
    await act(async () => button('Collapse levels').click())
    expect(header.contains(list)).toBe(false)
    expect(header.querySelector('input')).toBeNull()
    expect(header.textContent).toContain('7.0')
    expect(header.textContent).toContain('Stats')
    await act(async () => button('Floor below').click())
    expect(button('Floor below').disabled).toBe(true)
    expect(header.querySelector('[data-crumb="level"]')?.textContent).toBe('00 • Arrival')
    await act(async () => button('Floor above').click())
    await act(async () => button('Expand levels').click())
    expect(header.querySelector('[aria-current]')?.textContent).toBe('01 • Lobby')
    expect(header.querySelector('[data-viewer-section="rooms"]')).not.toBeNull()
  }))

test('in the filter Enter goes to the first floor found, Escape clears it, and no shortcut hears them', () =>
  mountHeader(29, async (header) => {
    document.body.append(header)
    const stopListening = listenAsViewer()
    const heard: string[] = []
    window.addEventListener('keydown', (event) => heard.push(event.key))
    const input = () => header.querySelector<HTMLInputElement>('input[type="search"]')!
    const type = (value: string) =>
      act(async () => {
        input().value = value
        input().dispatchEvent(new window.Event('input', { bubbles: true }))
      })
    const press = (key: string, target: HTMLElement = input(), init = {}) =>
      act(
        async () =>
          void target.dispatchEvent(
            new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
          ),
      )
    try {
      await type('al muntaha')
      await press('Enter', input(), { isComposing: true })
      await press('Enter', document.body)
      expect(useViewer.getState().selection.levelId).toBe('level_1')
      expect(heard).toEqual(['Enter', 'Enter'])
      await press('Enter')
      expect(useViewer.getState().selection.levelId).toBe('level_26')
      expect(input().value).toBe('')
      await type('roof')
      await press('Escape')
      expect(input().value).toBe('')
      expect(heard).toHaveLength(2)
    } finally {
      stopListening()
    }
  }))
