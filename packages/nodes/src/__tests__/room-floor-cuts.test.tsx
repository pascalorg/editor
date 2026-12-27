import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createMezzanine,
  createZone,
  generateId,
  initSpaceDetectionSync,
  LevelNode,
  nodeRegistry,
  registerNode,
  structureChangeBatch,
  useScene,
} from '@pascal-app/core'
import { useEditor, useInteractionScope } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { RoomActionMenu } from '../../../editor/src/components/editor/room-controls'
import { getRoomSelectionIndex } from '../../../editor/src/hooks/use-selected-room'
import { cancelOpeningDraft, useOpeningDraft } from '../../../editor/src/lib/floor-opening-draft'
import { ceilingDefinition } from '../ceiling/definition'
import { slabDefinition } from '../slab/definition'

const LEVEL = 'level_room_cuts'
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const dom = new Window({ url: 'http://localhost:3002' })
let restore: () => Promise<void>
let stop: () => void

beforeEach(() => {
  const replaced: Record<string, unknown> = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    Node: dom.Node,
    HTMLElement: dom.HTMLElement,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    },
    cancelAnimationFrame() {},
  }
  const g = globalThis as Record<string, unknown>
  const globals = Object.fromEntries(Object.keys(replaced).map((key) => [key, g[key]]))
  const scene = useScene.getState()
  const editor = useEditor.getState()
  const viewer = useViewer.getState()
  const registry = nodeRegistry._snapshot()
  Object.assign(globalThis, replaced)
  registerNode(slabDefinition)
  registerNode(ceilingDefinition)
  const building = BuildingNode.parse({ id: 'building_room_cuts', children: [LEVEL] })
  const level = LevelNode.parse({ id: LEVEL, parentId: building.id, height: 5 })
  useScene.setState({
    nodes: { [building.id]: building, [level.id]: level } as never,
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  stop = initSpaceDetectionSync(useScene, { getState: () => ({ spaces: {}, setSpaces: () => {} }) })
  useInteractionScope.getState().end()
  useEditor.setState({ phase: 'building', mode: 'select', room: null })
  restore = async () => {
    cancelOpeningDraft()
    stop()
    registry()
    useScene.setState(scene)
    useEditor.setState(editor)
    useViewer.setState(viewer)
    Object.assign(globalThis, globals)
  }
})
afterEach(async () => restore())

test('the pill of a mezzanine cuts a hatch in one click, that of a sunken room an opening', async () => {
  const host = createZone(nodes(), {
    levelId: LEVEL,
    polygon: rect(0, 0, 8, 6),
    enclose: true,
    mintId: generateId,
  })
  useScene.getState().applyNodeChanges(structureChangeBatch(host.changes))
  const loft = createMezzanine(nodes(), {
    hostZoneId: host.zoneId,
    polygon: rect(1, 1, 5, 4),
    mintId: generateId,
  })
  useScene.getState().applyNodeChanges(structureChangeBatch(loft.changes))
  const container = dom.document.createElement('div')
  dom.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  try {
    const pillOf = (zoneId: string) =>
      getRoomSelectionIndex(LEVEL)
        .update(useScene.getState().nodes)
        .find((room) => room.zoneId === zoneId)!
    const buttons = () =>
      [...container.querySelectorAll('button')].map((entry) => entry.getAttribute('aria-label'))
    await act(async () => root.render(<RoomActionMenu room={pillOf(loft.zoneId)} />))
    const hatch = container.querySelector('[aria-label="Cut hatch: rectangle"]')
    await act(async () => (hatch as unknown as HTMLElement).click())
    expect(useOpeningDraft.getState()).toMatchObject({
      shape: 'rectangle',
      host: { zoneId: loft.zoneId, drawnOn: 'floor' },
    })
    cancelOpeningDraft()

    // A room on the house's own floor has no plate of its own to cut from here.
    useEditor.setState({ room: null })
    await act(async () => root.render(<RoomActionMenu room={pillOf(host.zoneId)} />))
    expect(buttons().filter((label) => label?.startsWith('Cut'))).toEqual([])
    // A sunken one has: it takes an opening.
    await act(async () =>
      useScene.getState().updateNode(
        host.zoneId as AnyNodeId,
        {
          floor: { ...(nodes()[host.zoneId] as { floor?: object }).floor, elevation: -0.4 },
        } as never,
      ),
    )
    await act(async () => root.render(<RoomActionMenu room={pillOf(host.zoneId)} />))
    expect(buttons().filter((label) => label?.startsWith('Cut'))).toEqual([
      'Cut opening: rectangle',
      'Cut opening: polygon',
    ])
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
