import { expect, test } from 'bun:test'
import {
  type AnyNode,
  buildFloorplanContext,
  FloorOpeningNode,
  floorplanLevelContext,
  floorplanLevelNodes,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  collectFloorplanSchedules,
  FloorplanRegistryLayer,
  useEditor,
  useFloorplanAnnotationVisibility,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { multiLevelWallFixture } from '../../../../fixtures/multi-level-wall'
import { doorDefinition } from '../door/definition'
import { floorOpeningDefinition } from '../floor-opening/definition'
import { buildFloorOpeningFloorplan } from '../floor-opening/floorplan'
import { windowDefinition } from '../window/definition'
import { wallDefinition } from './definition'
import { buildWallFloorplan, computeWallFloorplanLevelData } from './floorplan'

test('mounted plans include crossing walls and only the hosted openings in their cut band; display replacement and undo refresh membership', async () => {
  const dom = new Window()
  const globals = {
    window: globalThis.window,
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    act: Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  }
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const editor = useEditor.getState(),
    annotations = useFloorplanAnnotationVisibility.getState()
  const container = document.createElement('div'),
    root = createRoot(container)
  const cuts = new Map<string, string[]>()
  const builds = new Map<string, number>()
  registerNode({
    ...wallDefinition,
    floorplan: (node, ctx) => {
      builds.set(node.id, (builds.get(node.id) ?? 0) + 1)
      cuts.set(
        node.id,
        ctx.children.map((n) => n.id),
      )
      return buildWallFloorplan(node, ctx)
    },
  })
  registerNode(doorDefinition)
  registerNode(windowDefinition)
  // Drawn on the ceiling of the first storey, it is on the plan of the second and cut to its floor.
  const floors: unknown[] = []
  registerNode({
    ...floorOpeningDefinition,
    floorplan: (node, ctx) => {
      floors.push(ctx.levelData)
      return buildFloorOpeningFloorplan(node, ctx)
    },
  })
  const { doc, levels, walls, openings, building } = multiLevelWallFixture()
  const linked = FloorOpeningNode.parse({
    id: 'floor-opening_linked',
    parentId: levels[0]!.id,
    drawnOn: 'ceiling',
    cutsAdjacent: true,
    polygon: [
      [1, 1],
      [2, 1],
      [2, 2],
    ],
  })
  const upperJunction = WallNode.parse({
    id: 'wall_upper_junction',
    parentId: levels[2]!.id,
    start: [6, 0],
    end: [10, 0],
  })
  const upperDistant = WallNode.parse({
    id: 'wall_upper_distant',
    parentId: levels[2]!.id,
    start: [20, 0],
    end: [25, 0],
  })
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) =>
    tx.createNodes([{ node: upperJunction }, { node: upperDistant }, { node: linked }]),
  )
  const scene = doc.snapshot()
  useScene.setState({ nodes: scene.nodes, rootNodeIds: scene.rootNodeIds, installedPlugins: [] })
  useScene.temporal.getState().clear()
  useEditor.setState({ mode: 'select', room: null })
  useEditor.getState().setViewMode('2d')
  useFloorplanAnnotationVisibility.setState({ showDimensions: false })
  const displayed = () =>
    [...container.querySelectorAll('[data-node-id]')].map((n) => n.getAttribute('data-node-id'))
  try {
    for (const [i, level] of levels.entries()) {
      await act(async () => {
        useViewer.setState({
          selection: { buildingId: building.id, levelId: level.id, zoneId: null, selectedIds: [] },
        })
        root.render(
          <svg>
            <FloorplanRegistryLayer />
          </svg>,
        )
      })
      for (const wall of walls) expect(displayed()).toContain(wall.id)
      expect(displayed().includes(linked.id)).toBe(i < 2)
      if (i === 1) expect(floors.at(-1)).toBeDefined()
      for (const opening of openings)
        expect(displayed().includes(opening.id)).toBe(opening.id.endsWith(String(i)))
      expect(cuts.get(walls[0]!.id)).toEqual(i ? [`door_multi${i}`] : [])
      expect(cuts.get(walls[2]!.id)).toEqual(i ? [`window_multi${i}`] : [])
    }
    for (const end of [
      [6.1, 0],
      [6, 0],
    ] as [number, number][]) {
      const enumerations = useScene.document.diagnostics.nodeEnumerations
      const junctionBuilds = builds.get(upperJunction.id)!
      await act(async () => useLiveNodeOverrides.getState().set(walls[0]!.id, { end }))
      expect(useScene.document.diagnostics.nodeEnumerations).toBe(enumerations)
      expect(builds.get(upperJunction.id)!).toBeGreaterThan(junctionBuilds)
      await act(async () => {
        useLiveNodeOverrides.getState().clearAll()
        useScene.getState().updateNode(walls[0]!.id, { end })
      })
    }
    await act(async () => useFloorplanAnnotationVisibility.setState({ showDimensions: true }))
    const distantBuilds = builds.get(upperDistant.id)!
    await act(async () => useScene.getState().updateNode(walls[0]!.id, { thickness: 0.25 }))
    expect(builds.get(upperDistant.id)!).toBeGreaterThan(distantBuilds)
    await act(async () => useFloorplanAnnotationVisibility.setState({ showDimensions: false }))
    await act(async () =>
      useScene.getState().updateNode(walls[0]!.id, { showOnLevels: [levels[0]!.id] }),
    )
    expect(displayed()).not.toContain(walls[0]!.id)
    expect(displayed()).not.toContain('door_multi2')
    await act(async () => useScene.temporal.getState().undo())
    expect(displayed()).toContain(walls[0]!.id)
    expect(displayed()).toContain('door_multi2')
    await act(async () => useScene.getState().updateNode(walls[0]!.id, { showOnLevels: [] }))
    expect(displayed()).not.toContain(walls[0]!.id)
    await act(async () => useScene.temporal.getState().undo())
    expect(displayed()).toContain(walls[0]!.id)
    await act(async () => useScene.getState().updateNode(walls[0]!.id, { top: undefined }))
    expect(displayed()).not.toContain(walls[0]!.id)
    await act(async () => useScene.temporal.getState().undo())
    expect(displayed()).toContain(walls[0]!.id)
    await act(async () =>
      useScene.getState().updateNode('window_multi1', { position: [2, 7.6, 0] }),
    )
    expect(displayed()).toContain('window_multi1')
    expect(cuts.get(walls[2]!.id)).toEqual(['window_multi1', 'window_multi2'])
    await act(async () => useScene.temporal.getState().undo())
    expect(displayed()).not.toContain('window_multi1')
    expect(cuts.get(walls[2]!.id)).toEqual(['window_multi2'])
    await act(async () =>
      useScene
        .getState()
        .updateNode(walls[2]!.id, { top: undefined, showOnLevels: [levels[2]!.id] }),
    )
    await act(async () =>
      useScene.getState().updateNode('window_multi1', { position: [2, 7.6, 0] }),
    )
    expect(displayed()).toContain('window_multi1')
    expect(cuts.get(walls[2]!.id)).toEqual(['window_multi1', 'window_multi2'])
  } finally {
    await act(async () => root.unmount())
    useEditor.setState(editor)
    useFloorplanAnnotationVisibility.setState(annotations)
    Object.assign(globalThis, { ...globals, IS_REACT_ACT_ENVIRONMENT: globals.act })
    await dom.happyDOM.close()
  }
})

test('crossed wall is normal through the cut, lighter wholly below it, and display lists change only plan membership', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  registerNode(wallDefinition)
  const wall = walls[0]!
  const geometry = (nodes: Record<string, AnyNode>) => {
    const current = nodes[wall.id] as typeof wall
    const ctx = buildFloorplanContext(current, nodes, {
      selected: false,
      highlighted: false,
      hovered: false,
      moving: false,
      unit: 'metric',
      palette: undefined,
    })
    return buildWallFloorplan(current, floorplanLevelContext(ctx, current, nodes, levels[1]!.id))!
  }
  const full = geometry(doc.snapshot().nodes)
  expect(full.kind).toBe('group')
  if (full.kind !== 'group') throw new Error('Expected wall group')
  expect(full.children[0]).toMatchObject({ kind: 'polygon', opacity: 0.92 })
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(wall.id, { top: { target: levels[1]!.id, feature: 'elevation', offset: 1.1 } }),
  )
  const short = geometry(doc.snapshot().nodes)
  if (short.kind !== 'group') throw new Error('Expected wall group')
  expect(short.children[0]).toMatchObject({ kind: 'polygon', opacity: 0.92 * 0.35 })
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(wall.id, { showOnLevels: [levels[2]!.id] }),
  )
  const nodes = doc.snapshot().nodes
  expect(floorplanLevelNodes(nodes, levels[0]!.id).map((n) => n.id)).not.toContain(wall.id)
  expect(floorplanLevelNodes(nodes, levels[1]!.id).map((n) => n.id)).not.toContain(wall.id)
  expect(floorplanLevelNodes(nodes, levels[2]!.id).map((n) => n.id)).toContain(wall.id)
  expect(nodes[wall.id]!.parentId).toBe(levels[0]!.id)
  expect((nodes[wall.id] as typeof wall).height).toBeCloseTo(4.1)
})

test('dimensions and schedules share each plan’s wall membership and opening cut band', () => {
  registerNode(wallDefinition)
  registerNode(doorDefinition)
  registerNode(windowDefinition)
  const { doc, levels, walls } = multiLevelWallFixture()
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) => {
    for (const wall of walls)
      tx.updateNode(wall.id, { frontSide: 'interior', backSide: 'exterior' })
    tx.updateNode('door_multi2', { width: 1.4 })
    tx.updateNode('window_multi2', { width: 1.5 })
  })
  const nodes = doc.retainedView().nodes
  for (const [i, level] of levels.entries()) {
    const siblings = floorplanLevelNodes(nodes, level.id).filter(
      (n): n is WallNode => n.type === 'wall',
    )
    const plan = computeWallFloorplanLevelData({
      siblings,
      nodes,
      levelId: level.id,
    }).constructionDimensions
    const widths = [...plan.values()]
      .flat()
      .filter((d) => d.tier === 'opening-widths')
      .map((d) => Math.hypot(d.end[0] - d.start[0], d.end[1] - d.start[1]))
      .sort()
    expect(widths.length).toBe(i ? 2 : 0)
    if (i) {
      expect(widths[0]).toBeCloseTo(i === 1 ? 0.9 : 1.4)
      expect(widths[1]).toBeCloseTo(i === 1 ? 1 : 1.5)
    }
    const rows = collectFloorplanSchedules(nodes, level.id, 'metric')
      .flatMap((schedule) => schedule.rows)
      .map((row) => row.id)
    expect(rows.sort()).toEqual(i ? [`door_multi${i}`, `window_multi${i}`] : [])
  }
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) =>
    tx.updateNode(walls[0]!.id, { showOnLevels: [] }),
  )
  const next = doc.retainedView().nodes
  expect(
    collectFloorplanSchedules(next, levels[1]!.id, 'metric').flatMap((s) =>
      s.rows.map((r) => r.id),
    ),
  ).toEqual(['window_multi1'])
  // Interior jamb chains obey the same filtering as exterior opening strings.
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) =>
    tx.updateNode(walls[0]!.id, {
      showOnLevels: undefined,
      frontSide: 'interior',
      backSide: 'interior',
    }),
  )
  const interiorNodes = doc.retainedView().nodes
  const interior = interiorNodes[walls[0]!.id] as WallNode
  const spans = (levelId: string) =>
    computeWallFloorplanLevelData({ siblings: [interior], nodes: interiorNodes, levelId })
      .constructionDimensions.get(interior.id)!
      .filter((d) => d.tier === 'interior')
  expect(spans(levels[0]!.id)).toHaveLength(0)
  expect(spans(levels[1]!.id)).toHaveLength(3)
})

test('mutable plan records refresh membership and unbound display walls use their physical top for cut styling', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const nodes = { ...doc.retainedView().nodes }
  const id = walls[0]!.id
  expect(floorplanLevelNodes(nodes, levels[1]!.id).some((n) => n.id === id)).toBe(true)
  nodes[id] = { ...nodes[id], showOnLevels: [] } as WallNode
  expect(floorplanLevelNodes(nodes, levels[1]!.id).some((n) => n.id === id)).toBe(false)
  const wall = WallNode.parse({
    ...nodes[id],
    top: undefined,
    height: 4,
    showOnLevels: [levels[1]!.id],
  })
  nodes[id] = wall
  const ctx = floorplanLevelContext(
    buildFloorplanContext(wall, nodes, { unit: 'metric', selected: false }),
    wall,
    nodes,
    levels[1]!.id,
  )
  const geometry = buildWallFloorplan(wall, ctx)!
  if (geometry.kind !== 'group') throw new Error('Expected wall group')
  expect(geometry.children[0]).toMatchObject({ kind: 'polygon', opacity: 0.92 * 0.35 })
  expect(floorplanLevelNodes(nodes, levels[1]!.id).some((n) => n.id === id)).toBe(true)
})
