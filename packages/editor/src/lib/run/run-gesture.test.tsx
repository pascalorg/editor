import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  type GridEvent,
  LevelNode,
  nodeRegistry,
  PipeSegmentNode,
  registerNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import {
  DRAWING_LEG_EXTENSION_KEY,
  DrawingFamilyTool,
  type EditorGridEvent,
  type LegRecipe,
  useDrawingFamilyPreview,
  useEditor,
  useFloorplanDraftPreview,
  useInteractionScope,
  usePlacementTyping,
} from '@pascal-app/editor'

import { useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import type { ScenePort } from './ports'
import type { RunConnection, RunPoint } from './run-geometry'

const level = LevelNode.parse({ id: 'level_test' })
let renderer: Awaited<ReturnType<typeof create>> | undefined
let restore: () => void
beforeEach(() => {
  const saved = [
    useScene.getState(),
    useEditor.getState(),
    useViewer.getState(),
    useInteractionScope.getState(),
    usePlacementTyping.getState(),
  ] as const
  usePlacementTyping.getState().clear()
  const registry = nodeRegistry._snapshot()
  const globals = {
    window: Object.assign(new EventTarget(), { closest: () => null }),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const descriptors = Object.keys(globals).map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name),
  )
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  const html = spyOn(Html as unknown as { render: () => null }, 'render').mockReturnValue(null)
  useViewer.getState().setSelection({ levelId: level.id })
  useScene.setState({ nodes: { [level.id]: level }, rootNodeIds: [level.id] })
  useEditor.setState({
    mode: 'build',
    toolDefaults: {},
    snappingModeByContext: {
      ...saved[1].snappingModeByContext,
      wall: 'off',
      polygon: 'off',
      item: 'off',
    },
  })
  restore = () => {
    html.mockRestore()
    registry()
    useScene.setState(saved[0], true)
    useEditor.setState(saved[1], true)
    useViewer.setState(saved[2], true)
    useInteractionScope.setState(saved[3], true)
    usePlacementTyping.setState(saved[4], true)
    Object.keys(globals).forEach((name, i) => {
      if (descriptors[i]) Object.defineProperty(globalThis, name, descriptors[i]!)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
})
afterEach(async () => {
  await renderer?.unmount()
  renderer = undefined
  restore()
})

const preview = () => useDrawingFamilyPreview.getState().preview
const tool = {
  get start() {
    return preview()?.points[0] ?? null
  },
  get cursor() {
    return preview()?.cursor
  },
  get surfaceTarget() {
    return preview()?.sample?.surface ?? null
  },
  get cursorScreen() {
    return preview()?.guide?.screen ?? null
  },
  get verticalActive() {
    return preview()?.guide?.mode === 'vertical'
  },
  onDirectionSelect(direction: RunPoint) {
    preview()?.guide?.select?.(direction)
  },
}
function click(event: GridEvent) {
  window.dispatchEvent(new Event('pointerdown'))
  emitter.emit('grid:click', event)
}
type End = { end: RunPoint; endConnection: RunConnection }
const none = { port: null, body: null }
async function mount(
  kind: 'pipe-segment' | 'duct-segment',
  settings: Record<string, unknown>,
  commit: (end: End) => RunConnection | null,
  freeEnd: (start: RunPoint, end: RunPoint) => RunPoint = (_, end) => end,
) {
  const recipe: LegRecipe<null> = {
    takesLength: true,
    section: {
      systems: [],
      sizes: [],
      minimum: 0.05,
      radius: 0.3,
      clearance: () => 0.1,
      accepts: () => true,
      freeEnd,
    },
    plan({ sample, action, start, options }) {
      const point = sample?.point ?? (options.continuation as RunPoint)
      const taking = action === 'click' || action === 'finish'
      const connection =
        start && taking
          ? commit({ end: point, endConnection: sample?.connection ?? none })
          : (sample?.connection ?? none)
      if (!connection) return { accepted: false }
      const surface = sample?.surface
      return {
        accepted: true,
        next: { state: null, start: { point, connection, surface }, points: [point] },
      }
    },
  }
  registerNode({
    kind,
    elementBase: true,
    schemaVersion: FAMILY_VERSIONS[kind],
    category: 'structure',
    defaults: () => ({ diameter: 0.1 }),
    snapProfile: 'structural',
    drafting: { surfaceQuery: true },
    extensions: { [DRAWING_LEG_EXTENSION_KEY]: { recipe } },
  } as never)
  useEditor.setState({ tool: kind, toolDefaults: { [kind]: settings } })
  renderer = await create(<DrawingFamilyTool />)
}
const panel = (patch: Record<string, unknown>) =>
  act(async () => {
    const editor = useEditor.getState(),
      kind = editor.tool!
    editor.setToolDefaults(kind, { ...editor.toolDefaults[kind], ...patch })
  })

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s releases its wall plane after an outward commit and retains it along the wall',
  async (toolName) => {
    const wall = WallNode.parse({ parentId: 'level_test', start: [0, 0], end: [10, 0] })
    const commits: Array<[number, number, number]> = []
    let acceptCommit = true
    let continues: ScenePort | null = null
    const wallEvent = (x: number): GridEvent => ({
      position: [x, 1, 0],
      localPosition: [x, 1, 0],
      surfaceNormal: [0, 0, 1],
      surfaceHit: {
        kind: 'wall',
        hostId: wall.id,
        levelId: 'level_test',
        face: 'side',
        side: 'front',
      },
      nativeEvent: {} as GridEvent['nativeEvent'],
    })
    useScene.setState({
      nodes: {
        level_test: LevelNode.parse({ id: 'level_test', children: [wall.id] }),
        [wall.id]: wall,
      },
    })
    await mount(toolName, {}, ({ end }) => {
      if (!acceptCommit) return null
      commits.push(end)
      return { port: continues, body: null }
    })
    await act(async () => {
      // The mesh reports pointer-up in mesh coordinates before the canvas
      // reports this same press on the classified wall face.
      window.dispatchEvent(new Event('pointerdown'))
      emitter.emit('node:click', {
        node: wall,
        position: [1, 1, 0],
        localPosition: [-4, 1, 0],
        nativeEvent: {},
        stopPropagation() {},
      } as never)
      emitter.emit('grid:click', wallEvent(1))
    })
    expect(tool.start).toEqual([1, 1, 0.1])
    await act(async () => {
      click(wallEvent(2))
    })
    expect(commits).toEqual([[2, 1, 0.1]])
    await act(async () => {
      emitter.emit('grid:move', {
        position: [3, 0, 4],
        localPosition: [3, 0, 4],
        localRay: { origin: [3, 2, 2.1], direction: [0, -0.5, -1] },
        nativeEvent: {} as GridEvent['nativeEvent'],
      })
    })
    expect(tool?.cursor?.[2]).toBeCloseTo(0.1)
    // Past the wall's foot the pointer is on the floor, and above its top it is on nothing: the
    // run leaves the wall level, and never follows the wall's plane out of the wall.
    for (const direction of [
      [0, -1, -0.9],
      [0, 0.6, -1],
    ] as [number, number, number][]) {
      await act(async () => {
        emitter.emit('grid:move', {
          position: [3, 0, 1],
          localPosition: [3, 0, 1],
          localRay: { origin: [3, direction[1] < 0 ? 3 : 0.5, 4], direction },
          surfaceNormal: [0, 1, 0],
          ...(direction[1] < 0 && {
            surfaceHit: { kind: 'floor', hostId: 'slab_test', levelId: 'level_test' },
          }),
          nativeEvent: {} as GridEvent['nativeEvent'],
        } as unknown as GridEvent)
      })
      expect(tool?.cursor?.[1]).toBeCloseTo(1)
      expect(tool?.cursor?.[2]).toBeGreaterThan(0.5)
    }
    await act(async () => {
      tool?.onDirectionSelect([0, 0, 1])
    })
    const outward: GridEvent = {
      position: [2, 0, 2.1],
      localPosition: [2, 0, 2.1],
      localRay: { origin: [2, 3, 2.1], direction: [0, -1, 0] },
      nativeEvent: {} as GridEvent['nativeEvent'],
    }
    acceptCommit = false
    await act(async () => {
      click(outward)
    })
    expect(commits).toHaveLength(1)
    acceptCommit = true
    continues = {
      id: 'end',
      nodeId: 'run_test' as AnyNodeId,
      position: [2, 1, 2.1],
      direction: [0, 0, 1],
    } as unknown as ScenePort
    await act(async () => {
      click(outward)
    })
    expect(commits[1]?.[2]).toBeCloseTo(2.1)
    await act(async () => {
      emitter.emit('grid:move', {
        ...outward,
        localRay: { origin: [4, 3, 2.1], direction: [0, -1, 0] },
      })
    })
    expect(tool?.cursor).toEqual([4, 1, 2.1])
    expect(tool?.surfaceTarget).toBeNull()
    // This ray passes through the direction that climbs from the last leg, on its way to the
    // floor behind it. The floor is what is pointed at, so the next leg stays level.
    useInteractionScope.setState({ scope: { kind: 'drafting', tool: toolName } })
    useEditor.setState({
      snappingModeByContext: { ...useEditor.getState().snappingModeByContext, wall: 'angles' },
    })
    await act(async () => {
      emitter.emit('grid:move', {
        position: [0, 0, 1.1],
        localPosition: [0, 0, 1.1],
        localRay: { origin: [6, 6, 5.1], direction: [-1, -1, -0.5] },
      } as unknown as GridEvent)
    })
    expect(tool?.cursor?.[1]).toBeCloseTo(1)
  },
)

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s routes at an exact elevation and updates a vertical target without pointer movement',
  async (toolName) => {
    const commits: Array<[number, number, number]> = []
    let routingMode: 'horizontal' | 'vertical' = 'horizontal'
    let targetElevation = 4
    const event = (x: number): GridEvent => ({
      position: [x, 0, 0],
      localPosition: [x, 0, 0],
      nativeEvent: {} as GridEvent['nativeEvent'],
    })
    useEditor.getState().showView('2d')
    await mount(toolName, { routingMode, targetElevation, elevation: 2 }, ({ end }) => {
      commits.push(end)
      return none
    })
    await act(async () => {
      click(event(1))
    })
    expect(tool?.start).toEqual([1, 2, 0])
    await act(async () => {
      emitter.emit('grid:move', event(2))
    })
    // The plan draws the open leg from this.
    expect(useFloorplanDraftPreview.getState().runDraft).toEqual([
      [1, 0],
      [2, 0],
    ])
    await act(async () => {
      click(event(3))
    })
    expect(commits).toEqual([[3, 2, 0]])
    await act(async () => {
      const planEvent: EditorGridEvent = {
        ...event(7),
        screenProjection: { pointer: [120, 180], localToScreen: [1, 0, 0, 1, 0, 0] },
      }
      emitter.emit('grid:move', planEvent)
    })
    expect(tool?.cursorScreen).toEqual({ x: 120, y: 180, depth: 0 })
    await act(async () => useEditor.getState().showView('3d'))
    expect(tool?.cursorScreen).toBeNull()
    routingMode = 'vertical'
    await panel({ routingMode, targetElevation })
    expect(tool?.cursor).toEqual([3, 4, 0])
    targetElevation = 5
    await panel({ routingMode, targetElevation })
    expect(tool?.cursor).toEqual([3, 5, 0])
    await act(async () => {
      click(event(7))
    })
    expect(commits.at(-1)).toEqual([3, 5, 0])
    routingMode = 'horizontal'
    targetElevation = 6
    await panel({ routingMode, targetElevation })
    const press = (key: string) =>
      window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }))
    await act(async () => {
      press('v')
    })
    expect(tool?.verticalActive).toBe(true)
    await act(async () => {
      click(event(8))
    })
    expect(commits.at(-1)).toEqual([3, 6, 0])
    expect(tool?.verticalActive).toBe(false)
    await act(async () => {
      click(event(9))
    })
    expect(commits.at(-1)).toEqual([9, 6, 0])
    await act(async () => {
      expect(press('Escape')).toBe(false)
    })
    expect(tool?.start).toBeNull()
    expect(useFloorplanDraftPreview.getState().runDraft).toBeNull()
    expect(press('Escape')).toBe(true) // unconsumed, so the global cancel leaves the tool
  },
)

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s previews the vertical riser as soon as its start is placed',
  async (toolName) => {
    const commits: Array<[number, number, number]> = []
    const event = (x: number): GridEvent => ({
      position: [x, 0, 0],
      localPosition: [x, 0, 0],
      nativeEvent: {} as GridEvent['nativeEvent'],
    })
    await mount(
      toolName,
      { routingMode: 'vertical', elevation: 2, targetElevation: 4 },
      ({ end }) => {
        commits.push(end)
        return none
      },
    )
    await act(async () => {
      click(event(1))
    })
    expect(tool?.start).toEqual([1, 2, 0])
    expect(tool?.cursor).toEqual([1, 4, 0])

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
    })
    expect(commits).toEqual([[1, 4, 0]])
    expect(tool?.start).toEqual([1, 4, 0])
  },
)

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s drawn from a collar rises to each panel target without a pointer event',
  async (toolName) => {
    const commits: Array<[number, number, number]> = []
    let targetElevation = 4
    const pressEnter = () =>
      act(async () => {
        window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
      })
    await mount(
      toolName,
      { routingMode: 'vertical', elevation: 2, targetElevation, continuation: [1, 2, 0] },
      ({ end }) => {
        commits.push(end)
        return none
      },
    )
    expect(tool?.cursor).toEqual([1, 4, 0])
    targetElevation = 5
    await panel({ targetElevation })
    expect(tool?.cursor).toEqual([1, 5, 0])
    await pressEnter()
    expect(commits).toEqual([[1, 5, 0]])

    targetElevation = 3
    await panel({ targetElevation })
    expect(tool?.cursor).toEqual([1, 3, 0])
    await pressEnter()
    expect(commits).toEqual([
      [1, 5, 0],
      [1, 3, 0],
    ])
  },
)

test('a sloped horizontal route connects at the height its fall reaches', async () => {
  const toolName = 'pipe-segment'
  const collar = (nodeId: string, position: [number, number, number]): ScenePort => ({
    nodeId: nodeId as AnyNodeId,
    id: 'outlet',
    position,
    direction: [-1, 0, 0],
    diameter: 2 * 0.0254,
  })
  const run = (id: string, x: number, y: number) =>
    PipeSegmentNode.parse({
      object: 'node',
      id,
      type: 'pipe-segment',
      containedIn: 'level_test',
      parentId: 'level_test',
      path: [
        [x, y, -2],
        [x, y, 2],
      ],
    })
  // A 2% fall from [0, 2, 0] reaches 1.9 m at x = 5 and 1.84 m at x = 8.
  const ports = [collar('item_start_height', [5, 2, 0.05]), collar('item_graded', [5, 1.9, 0])]
  const commits: Array<{ end: RunPoint; endConnection: RunConnection }> = []
  const planEvent = (x: number, z: number): EditorGridEvent => ({
    position: [x, 0, z],
    localPosition: [x, 0, z],
    screenProjection: { pointer: [x * 100, z * 100], localToScreen: [100, 0, 0, 100, 0, 0] },
    nativeEvent: {} as GridEvent['nativeEvent'],
  })
  const runs = [run('pipe-segment_start_height', 8.05, 1.9), run('pipe-segment_graded', 8, 1.84)]
  const collars = ports.map(
    (port) =>
      ({
        id: port.nodeId,
        type: 'test:outlet',
        parentId: 'level_test',
      }) as unknown as AnyNode,
  )
  registerNode({
    kind: 'test:outlet',
    schemaVersion: 1,
    category: 'structure',
    defaults: () => ({}),
    ports: (n: { id: string }) => ports.filter((port) => port.nodeId === n.id),
  } as never)
  const level = LevelNode.parse({
    id: 'level_test',
    children: [...runs, ...collars].map((node) => node.id),
  })
  useScene.setState({
    rootNodeIds: [level.id],
    nodes: Object.fromEntries([level, ...runs, ...collars].map((node) => [node.id, node])),
  })
  useEditor.setState({
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, wall: 'lines' },
  })
  await mount(
    toolName,
    { routingMode: 'horizontal', elevation: 2 },
    (entry) => {
      commits.push(entry)
      return entry.endConnection
    },
    (start, end) => [
      end[0],
      start[1] - Math.hypot(end[0] - start[0], end[2] - start[2]) * 0.02,
      end[2],
    ],
  )
  await act(async () => {
    click(planEvent(0, 0))
  })
  expect(tool?.start).toEqual([0, 2, 0])
  await act(async () => {
    click(planEvent(5, 0))
  })
  expect(commits[0]?.end).toEqual([5, 1.9, 0])
  expect(commits[0]?.endConnection.port?.nodeId).toBe('item_graded' as AnyNodeId)
  await act(async () => {
    click(planEvent(8, 0.04))
  })
  expect(commits[1]?.endConnection.body?.nodeId).toBe('pipe-segment_graded' as AnyNodeId)
  expect(commits[1]?.end[1]).toBeCloseTo(1.84, 6)
})
