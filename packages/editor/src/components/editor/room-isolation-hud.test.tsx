import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  nodeRegistry,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act, createElement, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RoomIsolationHud } from './room-isolation-hud'

const env = globalThis as unknown as {
  window?: unknown
  document?: unknown
  HTMLElement?: unknown
  IS_REACT_ACT_ENVIRONMENT?: boolean
}

describe('RoomIsolationHud', () => {
  const savedScene = useScene.getState()
  const savedViewer = useViewer.getState()
  let prevWindow: unknown
  let prevDocument: unknown
  let prevHTMLElement: unknown
  let domWindow: Window
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    prevWindow = env.window
    prevDocument = env.document
    prevHTMLElement = env.HTMLElement
    domWindow = new Window()
    env.window = domWindow
    env.document = domWindow.document
    env.HTMLElement = domWindow.HTMLElement
    env.IS_REACT_ACT_ENVIRONMENT = true
    const el = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(el)
    container = el as unknown as HTMLElement
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    await domWindow.close()
    env.window = prevWindow
    env.document = prevDocument
    env.HTMLElement = prevHTMLElement
    delete env.IS_REACT_ACT_ENVIRONMENT
    useScene.setState(savedScene, true)
    useViewer.setState(savedViewer, true)
  })

  test('renders stably with active zone isolation without triggering a Zustand render loop', async () => {
    const bldg = BuildingNode.parse({ id: 'building_hud', children: ['level_hud'] })
    const level = LevelNode.parse({
      id: 'level_hud',
      parentId: bldg.id,
      level: 0,
      children: ['zone_hud'],
    })
    const zone = ZoneNode.parse({
      id: 'zone_hud',
      parentId: level.id,
      name: 'Living Room',
      color: '#22c55e',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    useScene.setState({
      nodes: {
        [bldg.id]: bldg,
        [level.id]: level,
        [zone.id]: zone,
      } as Record<AnyNodeId, AnyNode>,
    })
    useViewer.setState({ isolatedZoneId: zone.id })

    let commits = 0
    await act(async () => {
      root.render(
        createElement(
          Profiler,
          {
            id: 'hud-zone',
            onRender: () => {
              commits += 1
            },
          },
          createElement(RoomIsolationHud),
        ),
      )
    })

    // Trigger an equivalent scene store update: shallow-stable selector must not rerender the HUD.
    await act(async () => {
      useScene.setState({ nodes: { ...useScene.getState().nodes } })
    })

    expect(commits).toBe(1)
    expect(container.querySelector('[data-testid="room-isolation-hud"]')).not.toBeNull()
    expect(container.textContent).toContain('Living Room')
  })

  test('renders stably for a custom-outline plugin room', async () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const bldg = BuildingNode.parse({ id: 'building_plug', children: ['level_plug'] })
    const level = LevelNode.parse({
      id: 'level_plug',
      parentId: bldg.id,
      level: 0,
      children: [],
    })
    const customRoom = {
      id: 'plugin_room_hud',
      object: 'node',
      type: 'custom:hud-room',
      name: 'Atelier',
      color: '#f59e0b',
      parentId: level.id,
      visible: true,
      outline: [
        [0, 0],
        [5, 0],
        [5, 5],
        [0, 5],
      ],
    } as unknown as AnyNode

    try {
      nodeRegistry._register({
        kind: 'custom:hud-room',
        schemaVersion: 1,
        capabilities: {
          encloses: (node: AnyNode) => ({
            part: 'room',
            polygon: (node as unknown as { outline: [number, number][] }).outline,
            holes: [],
            open: false,
            floored: true,
          }),
        },
      } as never)
      useScene.setState({
        nodes: {
          [bldg.id]: bldg,
          [level.id]: level,
          [customRoom.id]: customRoom,
        } as Record<AnyNodeId, AnyNode>,
      })
      useViewer.setState({ isolatedZoneId: customRoom.id as ZoneNode['id'] })

      let commits = 0
      await act(async () => {
        root.render(
          createElement(
            Profiler,
            {
              id: 'hud-plugin',
              onRender: () => {
                commits += 1
              },
            },
            createElement(RoomIsolationHud),
          ),
        )
      })

      await act(async () => {
        useScene.setState({ nodes: { ...useScene.getState().nodes } })
      })

      expect(commits).toBe(1)
      expect(container.querySelector('[data-testid="room-isolation-hud"]')).not.toBeNull()
      expect(container.textContent).toContain('Atelier')
    } finally {
      restoreRegistry()
    }
  })
})
