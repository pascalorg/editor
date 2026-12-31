import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  ColumnNode,
  elementBaseKind,
  type FloorplanGeometry,
  gridAxesOnLevel,
  LevelNode,
  nodeRegistry,
  registerNode,
  StructuralGridNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import useEditor from '../../../store/use-editor'
import { sceneLayout } from '../../../store/view-layout'
import { buildFloorplanEntryGeometry, FloorplanRegistryLayer } from './floorplan-registry-layer'
import * as entryReads from './floorplan-scene'
import { useFloorplanEntryNodes } from './floorplan-scene'

test('a committed wall move rebuilds only its old and new junction neighbours in the mounted plan', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const editor = useEditor.getState()
  const dom = new Window()
  const replaced = {
    window: dom,
    document: dom.document,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const built = new Set<string>()
  const rendered = new Set<string>()
  const readEntry = entryReads.useFloorplanEntryNodes
  // Observe real entry renders without replacing their data or subscriptions.
  const renderProbe = spyOn(entryReads, 'useFloorplanEntryNodes').mockImplementation((...args) => {
    rendered.add(args[0])
    return readEntry(...args)
  })
  try {
    nodeRegistry._reset()
    const base = {
      kind: 'wall',
      elementBase: true,
      schemaVersion: 13,
      schema: WallNode,
      category: 'structure',
    }
    registerNode({
      ...base,
      capabilities: {},
      defaults: () => ({}),
      floorplanDependsOnSiblings: true,
      floorplan: ({ id, start, end }: WallNode) => {
        built.add(id)
        return { kind: 'line', x1: start[0], y1: start[1], x2: end[0], y2: end[1], stroke: '#000' }
      },
    } as unknown as AnyNodeDefinition)
    const parentId = 'level_plan_scoped'
    const walls = Array.from({ length: 200 }, (_, i) =>
      WallNode.parse({ id: `wall_plan_${i}`, parentId, start: [i * 5, 0], end: [i * 5 + 5, 0] }),
    )
    const level = LevelNode.parse({ id: parentId, children: walls.map((wall) => wall.id) })
    const nodes = Object.fromEntries([level, ...walls].map((node) => [node.id, node]))
    useScene.setState({ nodes, rootNodeIds: [level.id], installedPlugins: [] })
    useScene.temporal.getState().clear()
    useViewer.setState({ selection: { ...viewer.selection, levelId: level.id, selectedIds: [] } })
    useEditor.setState({ mode: 'select', room: null })
    useEditor.getState().setViewLayout(sceneLayout('2d'))
    await act(async () => {
      root.render(
        <svg>
          <FloorplanRegistryLayer />
        </svg>,
      )
    })
    expect(built.size).toBe(walls.length)
    expect(rendered.size).toBe(walls.length)
    // A live change and its withdrawal both repaint the junction, without walking the level.
    const topology = spyOn(entryReads, 'useFloorplanTopology')
    const live = useLiveNodeOverrides.getState()
    try {
      for (const end of [7, 10]) {
        built.clear()
        rendered.clear()
        await act(async () => {
          if (end === 7) live.set(walls[1]!.id, { end: [end, 0] })
          else live.clear(walls[1]!.id)
        })
        const junction = walls
          .slice(0, 3)
          .map((wall) => wall.id)
          .sort()
        expect([...built].sort()).toEqual(junction)
        expect([...rendered].sort()).toEqual(junction)
        const line = container.querySelector(`[data-node-id="${walls[1]!.id}"] line`)
        expect(line?.getAttribute('x2')).toBe(String(end))
        expect(topology).not.toHaveBeenCalled()
      }
    } finally {
      topology.mockRestore()
      await act(async () => live.clear(walls[1]!.id))
    }
    // The moved wall's old junction (walls 0 and 2) and new one (walls 9 and 10) rebuild, then undo.
    const neighbours = [0, 1, 2, 9, 10].map((i) => walls[i]!.id).sort()
    for (const [edit, x2] of [
      [() => useScene.getState().updateNode(walls[1]!.id, { end: [50, 0] }), '50'],
      [() => useScene.temporal.getState().undo(), '10'],
    ] as const) {
      rendered.clear()
      built.clear()
      await act(async () => edit())
      expect([...built].sort()).toEqual(neighbours)
      expect([...rendered].sort()).toEqual(neighbours)
      const line = container.querySelector(`[data-node-id="${walls[1]!.id}"] line`)
      expect(line?.getAttribute('x2')).toBe(x2)
    }
  } finally {
    await act(async () => root.unmount())
    renderProbe.mockRestore()
    restoreRegistry()
    useScene.setState(scene)
    useViewer.setState(viewer)
    useEditor.setState(editor)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})

function labels(geometry: FloorplanGeometry | null): string[] {
  if (!geometry) return []
  if (geometry.kind === 'text') return [`${geometry.text}@${geometry.y}`]
  if (geometry.kind === 'group') return geometry.children.flatMap(labels)
  return []
}

test.each([
  ['all', true],
  ['selected', true],
  ['all', false],
  ['selected', false],
] as const)(
  'building grid edits refresh column labels and geometry on %s display levels (dimensions: %s)',
  async (scope, automaticDimensions) => {
    const restoreRegistry = nodeRegistry._snapshot()
    const scene = useScene.getState()
    const dom = new Window()
    const replaced = {
      window: dom,
      document: dom.document,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      IS_REACT_ACT_ENVIRONMENT: true,
    }
    const globals = Object.fromEntries(
      Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
    )
    Object.assign(globalThis, replaced)
    const root = createRoot(document.createElement('div'))
    const built = new Set<string>()
    const displayed = new Map<string, string[]>()
    function ColumnPlan({ id }: { id: AnyNodeId }) {
      const nodes = useFloorplanEntryNodes(id, undefined, undefined, true)
      const caches = useRef({
        geometryCache: new Map(),
        levelDataCache: new Map(),
        liveOverrides: new Map(),
        levelNodeIdsByType: new Map([['column', [id]]]),
      }).current
      const entry = buildFloorplanEntryGeometry({
        ...caches,
        automaticDimensions,
        ctxOverrides: undefined,
        highlighted: false,
        hovered: false,
        interactiveElevators: undefined,
        live: undefined,
        liveOverride: undefined,
        moving: false,
        node: nodes[id]!,
        nodeId: id,
        nodes,
        palette: undefined,
        selected: false,
        siblingEpoch: 0,
        unit: 'metric',
        metricNotation: 'meters',
        visibilityRootId: undefined,
      })
      displayed.set(id, [...labels(entry?.base ?? null), ...labels(entry?.overlay ?? null)])
      return null
    }
    try {
      registerNode({
        kind: 'column',
        elementBase: true,
        schemaVersion: 4,
        schema: ColumnNode,
        category: 'structure',
        defaults: () => ({}),
        capabilities: {},
        computeFloorplanLevelData: ({ siblings, nodes }) =>
          gridAxesOnLevel(nodes, (siblings[0] as ColumnNode | undefined)?.parentId),
        floorplan: (node, ctx) => {
          built.add((node as ColumnNode).id)
          return {
            kind: 'group',
            children: (ctx.levelData as StructuralGridNode[]).map((axis) => ({
              kind: 'text',
              x: axis.start[0],
              y: axis.start[1],
              text: axis.label,
            })),
          }
        },
      } as AnyNodeDefinition)
      registerNode({
        kind: 'structural-grid',
        schemaVersion: 2,
        schema: StructuralGridNode,
        category: 'structure',
        defaults: () => ({}),
        capabilities: {},
        floorplanScope: 'building',
      } as AnyNodeDefinition)
      const building = BuildingNode.parse({ id: 'building_plan' })
      const other = BuildingNode.parse({ id: 'building_other' })
      const levels = [0, 1, 2, 3].map((level) =>
        LevelNode.parse({
          id: `level_plan${level}`,
          parentId: level === 3 ? other.id : building.id,
          level,
        }),
      )
      const columns = levels.map((level, i) =>
        ColumnNode.parse({ id: `column_plan${i}`, parentId: level.id, position: [2, 0, 3] }),
      )
      const axis = StructuralGridNode.parse({
        id: 'structural-grid_plan',
        parentId: building.id,
        start: [0, 3],
        end: [10, 3],
        label: 'B',
        ...(scope === 'selected' ? { showOnLevels: [levels[0]!.id, levels[2]!.id] } : {}),
      })
      useScene.setState({
        nodes: Object.fromEntries(
          [building, other, ...levels, ...columns, axis].map((node) => [node.id, node]),
        ),
        rootNodeIds: [building.id, other.id],
      })
      await act(async () =>
        root.render(
          <>
            {columns.map((col) => (
              <ColumnPlan key={col.id} id={col.id} />
            ))}
          </>,
        ),
      )
      const shown = scope === 'all' ? [0, 1, 2] : [0, 2]
      const expectLabels = (text: string | undefined) => {
        for (const [i, col] of columns.entries())
          expect(displayed.get(col.id)).toEqual(text && shown.includes(i) ? [text] : [])
      }
      expectLabels('B@3')
      for (const [data, expected] of [
        [{ label: 'C' }, 'C@3'],
        [{ start: [0, 5], end: [10, 5] }, 'C@5'],
        [{ start: [0, 3], end: [10, 3] }, 'C@3'],
        [{ visible: false }, undefined],
        [{ visible: true }, 'C@3'],
      ] as const) {
        built.clear()
        await act(async () =>
          useScene.getState().updateNode(axis.id, data as Partial<StructuralGridNode>),
        )
        expect([...built].sort()).toEqual(shown.map((i) => columns[i]!.id).sort())
        expectLabels(expected)
      }
      built.clear()
      await act(async () =>
        useScene.getState().updateNode(axis.id, { showOnLevels: [levels[1]!.id] }),
      )
      expect([...built].sort()).toEqual(
        columns
          .slice(0, 3)
          .map((col) => col.id)
          .sort(),
      )
      for (const [i, col] of columns.entries())
        expect(displayed.get(col.id)).toEqual(i === 1 ? ['C@3'] : [])
    } finally {
      await act(async () => root.unmount())
      restoreRegistry()
      useScene.setState(scene)
      Object.assign(globalThis, globals)
      await dom.happyDOM.close()
    }
  },
)

test('grid-only annotations retain column level data but no wall or opening entries through FloorplanRegistryLayer', async () => {
  const { DoorNode, WindowNode } = await import('@pascal-app/core')
  const { default: annotationStore } = await import(
    '../../../store/use-floorplan-annotation-visibility'
  )
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState(),
    viewer = useViewer.getState(),
    editor = useEditor.getState(),
    annotations = annotationStore.getState()
  const dom = new Window()
  const replaced = {
    window: dom,
    document: dom.document,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  const root = createRoot(document.createElement('div'))
  const reads = new Map<string, boolean>(),
    rendered = new Set<string>()
  const read = entryReads.useFloorplanEntryNodes
  const probe = spyOn(entryReads, 'useFloorplanEntryNodes').mockImplementation((...args) => {
    reads.set(args[0], args[3])
    rendered.add(args[0])
    return read(...args)
  })
  try {
    nodeRegistry._reset()
    for (const [kind, schema] of [
      ['wall', WallNode],
      ['door', DoorNode],
      ['window', WindowNode],
      ['column', ColumnNode],
    ] as const) {
      registerNode({
        kind,
        schema,
        schemaVersion: elementBaseKind(kind)?.version ?? 1,
        elementBase: !!elementBaseKind(kind),
        category: 'structure',
        defaults: () => ({}),
        capabilities: {},
        computeFloorplanLevelData: () => ({}),
        floorplanLevelDataAnnotations: kind === 'column' ? ['structural-grid'] : undefined,
        floorplan: () => ({ kind: 'rect', x: 0, y: 0, width: 1, height: 1, fill: '#000' }),
      } as unknown as AnyNodeDefinition)
    }
    registerNode({
      kind: 'structural-grid',
      schema: StructuralGridNode,
      schemaVersion: 2,
      category: 'structure',
      defaults: () => ({}),
      capabilities: {},
      floorplanScope: 'building',
      floorplan: () => ({ kind: 'line', x1: 0, y1: 0, x2: 10, y2: 0, stroke: '#000' }),
    } as unknown as AnyNodeDefinition)
    const building = BuildingNode.parse({
      id: 'building_gridonly',
      children: ['level_gridonly', 'structural-grid_gridonly'],
    })
    const level = LevelNode.parse({
      id: 'level_gridonly',
      parentId: building.id,
      children: ['wall_gridonly', 'wall_changed', 'column_gridonly'],
    })
    const wall = WallNode.parse({
      id: 'wall_gridonly',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      children: ['door_gridonly', 'window_gridonly'],
    })
    const nodes = [
      building,
      level,
      wall,
      WallNode.parse({ id: 'wall_changed', parentId: level.id, start: [100, 0], end: [104, 0] }),
      DoorNode.parse({ id: 'door_gridonly', parentId: wall.id, position: [1, 1.2, 0] }),
      WindowNode.parse({ id: 'window_gridonly', parentId: wall.id, position: [3, 1.2, 0] }),
      ColumnNode.parse({ id: 'column_gridonly', parentId: level.id }),
      StructuralGridNode.parse({
        id: 'structural-grid_gridonly',
        parentId: building.id,
        label: 'A',
        start: [0, 0],
        end: [10, 0],
      }),
    ]
    useScene.setState({
      nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
      rootNodeIds: [building.id],
      installedPlugins: [],
    })
    useViewer.setState({
      selection: { buildingId: building.id, levelId: level.id, zoneId: null, selectedIds: [] },
    })
    useEditor.setState({ viewMode: '2d', mode: 'select', room: null })
    annotationStore.setState({
      showDimensions: false,
      visibility: { ...annotations.visibility, structuralGrids: true },
    })
    await act(async () =>
      root.render(
        <svg>
          <FloorplanRegistryLayer />
        </svg>,
      ),
    )
    for (const id of ['wall_gridonly', 'door_gridonly', 'window_gridonly'])
      expect(reads.get(id)).toBe(false)
    expect(reads.get('column_gridonly')).toBe(true)
    rendered.clear()
    await act(async () => useScene.getState().updateNode('wall_changed', { end: [105, 0] }))
    expect(rendered.has('column_gridonly')).toBe(true)
    for (const id of ['wall_gridonly', 'door_gridonly', 'window_gridonly'])
      expect(rendered.has(id)).toBe(false)
  } finally {
    await act(async () => root.unmount())
    probe.mockRestore()
    restoreRegistry()
    useScene.setState(scene)
    useViewer.setState(viewer)
    useEditor.setState(editor)
    annotationStore.setState(annotations)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})

test('plan entry commits retain indexed scene reads without full-scene hydration', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const dom = new Window()
  const replaced = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true }
  const globals = Object.fromEntries(
    Object.keys(replaced).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, replaced)
  const root = createRoot(document.createElement('div'))
  const wall = WallNode.parse({
    id: 'wall_indexed_entry',
    parentId: 'level_indexed_entry',
    start: [0, 0],
    end: [5, 0],
  })
  const level = LevelNode.parse({ id: 'level_indexed_entry', children: [wall.id] })
  const built: number[] = []
  registerNode({
    kind: 'wall',
    elementBase: true,
    schemaVersion: 13,
    schema: WallNode,
    category: 'structure',
    defaults: () => ({}),
    capabilities: {},
    floorplanDependsOnSiblings: true,
    floorplan: (node: WallNode) => {
      built.push(node.end[0])
      return { kind: 'line', x1: 0, y1: 0, x2: node.end[0], y2: 0 }
    },
  } as unknown as AnyNodeDefinition)
  useScene.setState({ nodes: { [level.id]: level, [wall.id]: wall }, rootNodeIds: [level.id] })
  function Entry() {
    const nodes = useFloorplanEntryNodes(wall.id, undefined, undefined, false, level.id)
    const caches = useRef({
      geometryCache: new Map(),
      levelDataCache: new Map(),
      liveOverrides: new Map(),
      levelNodeIdsByType: new Map(),
    }).current
    buildFloorplanEntryGeometry({
      ...caches,
      automaticDimensions: false,
      ctxOverrides: undefined,
      planLevelId: level.id,
      highlighted: false,
      hovered: false,
      interactiveElevators: undefined,
      live: undefined,
      liveOverride: undefined,
      moving: false,
      node: nodes[wall.id]!,
      nodeId: wall.id,
      nodes,
      palette: undefined,
      selected: false,
      siblingEpoch: 0,
      unit: 'metric',
      metricNotation: 'meters',
      visibilityRootId: undefined,
    })
    return null
  }
  try {
    await act(async () => root.render(<Entry />))
    const enumerations = useScene.document.diagnostics.nodeEnumerations
    for (const x of [6, 7]) {
      await act(async () =>
        useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
          tx.updateNode(wall.id, { end: [x, 0] }),
        ),
      )
      expect(built.at(-1)).toBe(x)
      expect(useScene.document.diagnostics.nodeEnumerations).toBe(enumerations)
    }
  } finally {
    await act(async () => root.unmount())
    restoreRegistry()
    useScene.setState(scene)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})
