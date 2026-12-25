import { expect, test } from 'bun:test'
import {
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
import {
  type EditorGridEvent,
  useEditor,
  useFloorplanDraftPreview,
  useInteractionScope,
} from '@pascal-app/editor'
import { useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { type RunConnection, type RunPoint, useDistributionRunTool } from './distribution-run-tool'
import { findNearestRunBody3D, type ScenePort } from './ports'

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s releases its wall plane after an outward commit and retains it along the wall',
  async (toolName) => {
    const previousScene = useScene.getState()
    const previousEditor = useEditor.getState()
    const previousScope = useInteractionScope.getState()
    const restoreRegistry = nodeRegistry._snapshot()
    registerNode({
      kind: 'test:run',
      schemaVersion: 1,
      category: 'structure',
      defaults: () => ({}),
      snapProfile: 'structural',
    } as never)
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const previousActEnvironment = Object.getOwnPropertyDescriptor(
      globalThis,
      'IS_REACT_ACT_ENVIRONMENT',
    )
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'window', {
      value: new EventTarget(),
      configurable: true,
      writable: true,
    })
    const wall = WallNode.parse({ parentId: 'level_test', start: [0, 0], end: [10, 0] })
    let tool: ReturnType<typeof useDistributionRunTool> | undefined
    const commits: Array<[number, number, number]> = []
    let acceptCommit = true
    let continues: ScenePort | null = null
    function Host() {
      const { gl } = useThree()
      gl.domElement.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect
      tool = useDistributionRunTool({
        active: true,
        levelId: 'level_test',
        toolName,
        getPorts: () => [],
        findBody: () => null,
        surfaceClearance: () => 0.1,
        commit: ({ end }) => {
          if (!acceptCommit) return null
          commits.push(end)
          return { nextStart: end, nextConnection: { port: continues, body: null } }
        },
      })
      return null
    }
    let renderer: Awaited<ReturnType<typeof create>> | undefined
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
    try {
      useScene.setState({
        nodes: {
          level_test: LevelNode.parse({ id: 'level_test', children: [wall.id] }),
          [wall.id]: wall,
        },
      })
      useEditor.setState({ snappingModeByContext: { wall: 'off', polygon: 'off', item: 'off' } })
      renderer = await create(<Host />)
      await act(async () => {
        emitter.emit('grid:click', wallEvent(1))
      })
      await act(async () => {
        emitter.emit('grid:click', wallEvent(2))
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
        emitter.emit('grid:click', outward)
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
        emitter.emit('grid:click', outward)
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
      useInteractionScope.setState({ scope: { kind: 'drafting', tool: 'test:run' } })
      useEditor.setState({ snappingModeByContext: { wall: 'angles', polygon: 'off', item: 'off' } })
      await act(async () => {
        emitter.emit('grid:move', {
          position: [0, 0, 1.1],
          localPosition: [0, 0, 1.1],
          localRay: { origin: [6, 6, 5.1], direction: [-1, -1, -0.5] },
        } as unknown as GridEvent)
      })
      expect(tool?.cursor?.[1]).toBeCloseTo(1)
    } finally {
      await renderer?.unmount()
      restoreRegistry()
      useScene.setState(previousScene, true)
      useEditor.setState(previousEditor, true)
      useInteractionScope.setState(previousScope, true)
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (previousActEnvironment)
        Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousActEnvironment)
      else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  },
)

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s routes at an exact elevation and updates a vertical target without pointer movement',
  async (toolName) => {
    const previousEditor = useEditor.getState()
    const previousScope = useInteractionScope.getState()
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const previousAct = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    Object.defineProperty(globalThis, 'window', {
      value: new EventTarget(),
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
      writable: true,
    })
    let tool: ReturnType<typeof useDistributionRunTool> | undefined
    const commits: Array<[number, number, number]> = []
    let routingMode: 'horizontal' | 'vertical' = 'horizontal'
    let targetElevation = 4
    function Host() {
      const { gl } = useThree()
      gl.domElement.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect
      tool = useDistributionRunTool({
        active: true,
        levelId: 'level_test',
        toolName,
        routingMode,
        elevation: 2,
        targetElevation,
        getPorts: () => [],
        findBody: () => null,
        commit: ({ end }) => {
          commits.push(end)
          return { nextStart: end, nextConnection: { port: null, body: null } }
        },
      })
      return null
    }
    let renderer: Awaited<ReturnType<typeof create>> | undefined
    const event = (x: number): GridEvent => ({
      position: [x, 0, 0],
      localPosition: [x, 0, 0],
      nativeEvent: {} as GridEvent['nativeEvent'],
    })
    try {
      useEditor.setState({ snappingModeByContext: { wall: 'off', polygon: 'off', item: 'off' } })
      useEditor.getState().showView('2d')
      renderer = await create(<Host />)
      await act(async () => {
        emitter.emit('grid:click', event(1))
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
        emitter.emit('grid:click', event(3))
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
      await renderer.update(<Host />)
      expect(tool?.cursor).toEqual([3, 4, 0])
      targetElevation = 5
      await renderer.update(<Host />)
      expect(tool?.cursor).toEqual([3, 5, 0])
      await act(async () => {
        emitter.emit('grid:click', event(7))
      })
      expect(commits.at(-1)).toEqual([3, 5, 0])
      routingMode = 'horizontal'
      targetElevation = 6
      await renderer.update(<Host />)
      const press = (key: string) =>
        window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }))
      await act(async () => {
        press('v')
      })
      expect(tool?.verticalActive).toBe(true)
      await act(async () => {
        emitter.emit('grid:click', event(8))
      })
      expect(commits.at(-1)).toEqual([3, 6, 0])
      expect(tool?.verticalActive).toBe(false)
      await act(async () => {
        emitter.emit('grid:click', event(9))
      })
      expect(commits.at(-1)).toEqual([9, 6, 0])
      await act(async () => {
        expect(press('Escape')).toBe(false)
      })
      expect(tool?.start).toBeNull()
      expect(useFloorplanDraftPreview.getState().runDraft).toBeNull()
      expect(press('Escape')).toBe(true) // unconsumed, so the global cancel leaves the tool
    } finally {
      await renderer?.unmount()
      useEditor.setState(previousEditor)
      useInteractionScope.setState(previousScope)
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (previousAct) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct)
      else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  },
)

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s previews the vertical riser as soon as its start is placed',
  async (toolName) => {
    const previousEditor = useEditor.getState()
    const previousScope = useInteractionScope.getState()
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const previousAct = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    const keyTarget = Object.assign(new EventTarget(), { closest: () => null })
    Object.defineProperty(globalThis, 'window', {
      value: keyTarget,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
      writable: true,
    })
    let tool: ReturnType<typeof useDistributionRunTool> | undefined
    const commits: Array<[number, number, number]> = []
    function Host() {
      const { gl } = useThree()
      gl.domElement.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect
      tool = useDistributionRunTool({
        active: true,
        levelId: 'level_test',
        toolName,
        routingMode: 'vertical',
        elevation: 2,
        targetElevation: 4,
        getPorts: () => [],
        findBody: () => null,
        commit: ({ end }) => {
          commits.push(end)
          return { nextStart: end, nextConnection: { port: null, body: null } }
        },
      })
      return null
    }
    let renderer: Awaited<ReturnType<typeof create>> | undefined
    const event = (x: number): GridEvent => ({
      position: [x, 0, 0],
      localPosition: [x, 0, 0],
      nativeEvent: {} as GridEvent['nativeEvent'],
    })
    try {
      useEditor.setState({ snappingModeByContext: { wall: 'off', polygon: 'off', item: 'off' } })
      renderer = await create(<Host />)
      await act(async () => {
        emitter.emit('grid:click', event(1))
      })
      expect(tool?.start).toEqual([1, 2, 0])
      expect(tool?.cursor).toEqual([1, 4, 0])

      await act(async () => {
        keyTarget.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
      })
      expect(commits).toEqual([[1, 4, 0]])
      expect(tool?.start).toEqual([1, 4, 0])
    } finally {
      await renderer?.unmount()
      useEditor.setState(previousEditor)
      useInteractionScope.setState(previousScope)
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (previousAct) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct)
      else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  },
)

test.each(['duct-segment', 'pipe-segment'] as const)(
  '%s drawn from a collar rises to each panel target without a pointer event',
  async (toolName) => {
    const previousEditor = useEditor.getState()
    const previousScope = useInteractionScope.getState()
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const previousAct = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    const keyTarget = Object.assign(new EventTarget(), { closest: () => null })
    Object.defineProperty(globalThis, 'window', {
      value: keyTarget,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
      writable: true,
    })
    let tool: ReturnType<typeof useDistributionRunTool> | undefined
    const commits: Array<[number, number, number]> = []
    let targetElevation = 4
    function Host() {
      const { gl } = useThree()
      gl.domElement.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect
      tool = useDistributionRunTool({
        active: true,
        levelId: 'level_test',
        toolName,
        routingMode: 'vertical',
        elevation: 2,
        targetElevation,
        initialStart: [1, 2, 0],
        getPorts: () => [],
        findBody: () => null,
        commit: ({ end }) => {
          commits.push(end)
          return { nextStart: end, nextConnection: { port: null, body: null } }
        },
      })
      return null
    }
    const pressEnter = () =>
      act(async () => {
        keyTarget.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
      })
    let renderer: Awaited<ReturnType<typeof create>> | undefined
    try {
      useEditor.setState({ snappingModeByContext: { wall: 'off', polygon: 'off', item: 'off' } })
      renderer = await create(<Host />)
      expect(tool?.cursor).toEqual([1, 4, 0])
      targetElevation = 5
      await renderer.update(<Host />)
      expect(tool?.cursor).toEqual([1, 5, 0])
      await pressEnter()
      expect(commits).toEqual([[1, 5, 0]])

      targetElevation = 3
      await renderer.update(<Host />)
      expect(tool?.cursor).toEqual([1, 3, 0])
      await pressEnter()
      expect(commits).toEqual([
        [1, 5, 0],
        [1, 3, 0],
      ])
    } finally {
      await renderer?.unmount()
      useEditor.setState(previousEditor)
      useInteractionScope.setState(previousScope)
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (previousAct) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct)
      else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  },
)

test('a sloped horizontal route connects at the height its fall reaches', async () => {
  const previousScene = useScene.getState()
  const previousEditor = useEditor.getState()
  const previousScope = useInteractionScope.getState()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousAct = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
  const restoreRegistry = nodeRegistry._snapshot()
  Object.defineProperty(globalThis, 'window', {
    value: new EventTarget(),
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
    writable: true,
  })
  const toolName = 'test:sloped-run'
  registerNode({
    kind: toolName,
    schemaVersion: 1,
    category: 'structure',
    defaults: () => ({}),
    snapProfile: 'structural',
  } as never)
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
  let tool: ReturnType<typeof useDistributionRunTool> | undefined
  const commits: Array<{ end: RunPoint; endConnection: RunConnection }> = []
  function Host() {
    const { gl } = useThree()
    gl.domElement.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect
    tool = useDistributionRunTool({
      active: true,
      levelId: 'level_test',
      toolName,
      routingMode: 'horizontal',
      elevation: 2,
      getPorts: () => ports,
      findBody: (point) => findNearestRunBody3D(point, 0.3, { kinds: ['pipe-segment'] }),
      resolveFreeEnd: (start, end) => [
        end[0],
        start[1] - Math.hypot(end[0] - start[0], end[2] - start[2]) * 0.02,
        end[2],
      ],
      commit: ({ end, endConnection }) => {
        commits.push({ end, endConnection })
        return { nextStart: end, nextConnection: endConnection }
      },
    })
    return null
  }
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  const planEvent = (x: number, z: number): EditorGridEvent => ({
    position: [x, 0, z],
    localPosition: [x, 0, z],
    screenProjection: { pointer: [x * 100, z * 100], localToScreen: [100, 0, 0, 100, 0, 0] },
    nativeEvent: {} as GridEvent['nativeEvent'],
  })
  try {
    const runs = [run('pipe-segment_start_height', 8.05, 1.9), run('pipe-segment_graded', 8, 1.84)]
    const level = LevelNode.parse({ id: 'level_test', children: runs.map((node) => node.id) })
    useScene.setState({
      rootNodeIds: [level.id],
      nodes: Object.fromEntries([level, ...runs].map((node) => [node.id, node])),
    })
    useEditor.setState({
      snappingModeByContext: { ...previousEditor.snappingModeByContext, wall: 'lines' },
    })
    renderer = await create(<Host />)
    await act(async () => {
      emitter.emit('grid:click', planEvent(0, 0))
    })
    expect(tool?.start).toEqual([0, 2, 0])
    await act(async () => {
      emitter.emit('grid:click', planEvent(5, 0))
    })
    expect(commits[0]?.end).toEqual([5, 1.9, 0])
    expect(commits[0]?.endConnection.port?.nodeId).toBe('item_graded' as AnyNodeId)
    await act(async () => {
      emitter.emit('grid:click', planEvent(8, 0.04))
    })
    expect(commits[1]?.endConnection.body?.nodeId).toBe('pipe-segment_graded' as AnyNodeId)
    expect(commits[1]?.end[1]).toBeCloseTo(1.84, 6)
  } finally {
    await renderer?.unmount()
    restoreRegistry()
    useScene.setState(previousScene, true)
    useEditor.setState(previousEditor, true)
    useInteractionScope.setState(previousScope, true)
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (previousAct) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct)
    else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
  }
})
