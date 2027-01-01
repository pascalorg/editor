import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  initSpatialGridSync,
  LevelNode,
  nodeRegistry,
  registerBuiltinEditRules,
  SiteNode,
  SlabNode,
  useScene,
} from '@pascal-app/core'
import { DrawingFamilyTool, sceneLayout, useDrawingOutline, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { builtinPlugin } from '../index'
import { installMountedScene, mount, settle } from './harness'
import { pressDown } from './press-click'
import { siteFor } from './terrain-kinds'

installMountedScene()

type Point = [number, number, number]
type View = '2d' | '3d'
const GROUND = 'level_height_0'
const storeys = { ground: GROUND, upper: 'level_height_1', basement: 'level_height_-1' } as const
const floors = { ground: 0, upper: 2.5, basement: -2.5 } as const
type Storey = keyof typeof storeys
const drawnKinds = builtinPlugin.nodes!.flatMap(({ kind, placement }) =>
  placement?.family === 'draw-area' || placement?.family === 'draw-along-path'
    ? [{ kind, area: placement.family === 'draw-area' }]
    : [],
)

const open = (kind: string, extra: AnyNode[] = []) => {
  const site = SiteNode.parse({
    id: 'site_height',
    children: ['building_height'],
    ...siteFor(kind),
  })
  const building = BuildingNode.parse({
    id: 'building_height',
    parentId: site.id,
    children: Object.values(storeys),
  })
  const levels = Object.entries(storeys).map(([, id]) =>
    LevelNode.parse({
      id,
      parentId: building.id,
      level: Number(id.split('_').at(-1)),
      height: 2.5,
      baseElevation: id === storeys.basement ? floors.basement : 0,
      children: extra.filter((n) => n.parentId === id).map((n) => n.id),
    }),
  )
  const nodes = [site, building, ...levels, ...extra]
  useScene
    .getState()
    .setScene(Object.fromEntries(nodes.map((n) => [n.id, n])) as never, [site.id as AnyNodeId])
}

/** What a drawing adds, in the frame of its own parent, with nothing that names the storey. */
const draw = async (
  { kind, area }: (typeof drawnKinds)[number],
  storey: Storey,
  view: View,
  pointerY: number,
  extra: AnyNode[] = [],
  defaults: Record<string, unknown> = {},
  picked?: { defaults: Record<string, unknown>; after: number },
) => {
  open(kind, extra)
  registerBuiltinEditRules()
  useViewer.getState().setSelection({
    buildingId: 'building_height',
    levelId: storeys[storey],
    selectedIds: [],
  } as never)
  useEditor.setState({
    mode: 'build',
    tool: kind,
    phase: 'structure',
    workspaceMode: 'edit',
    viewLayouts: { edit: sceneLayout(view) },
    toolDefaults: { [kind]: defaults },
  } as never)
  for (const context of ['structural', 'polygon', 'item'] as const)
    useEditor.getState().setSnappingMode(context, 'off')
  useDrawingOutline.getState().choose(kind, area ? 'polygon' : 'line')
  const before = new Set(Object.keys(useScene.getState().nodes))
  const renderer = await mount(<DrawingFamilyTool headless={view === '2d'} />)
  await settle(renderer)
  const ring: Point[] = area
    ? [
        [1, pointerY, 1],
        [6, pointerY, 1],
        [6, pointerY, 5],
        [1, pointerY, 5],
        [1, pointerY, 1],
      ]
    : [
        [1, pointerY, 1],
        [6, pointerY, 1],
        [6, pointerY, 1],
      ]
  const pick = () =>
    act(async () => useEditor.getState().setToolDefaults(kind as never, picked!.defaults))
  if (picked?.after === 0) await pick()
  for (const [index, point] of ring.entries()) {
    if (index && picked?.after === index) await pick()
    for (const event of ['grid:move', 'grid:click'] as const)
      await act(async () => {
        if (event === 'grid:click') pressDown()
        emitter.emit(event, {
          position: point,
          localPosition: point,
          nativeEvent: { altKey: false },
        } as never)
      })
  }
  await settle(renderer)
  await renderer.unmount()
  const added = Object.values(useScene.getState().nodes).filter((n) => !before.has(n.id))
  const name = new Map<string, string>([
    ...added.map((n, i): [string, string] => [n.id, `added ${i}`]),
    [storeys[storey], 'storey'],
  ])
  return JSON.parse(
    JSON.stringify(added, (_key, value) =>
      typeof value === 'string' ? (name.get(value) ?? value) : value,
    ),
  ) as AnyNode[]
}

test('every kind that is drawn is checked', () => {
  expect(drawnKinds.length).toBeGreaterThan(8)
  expect(nodeRegistry.get(drawnKinds[0]!.kind)).toBeDefined()
})

/** The heights a drawn node stores in the frame of its storey. */
const heights = (drawn: AnyNode[]) =>
  drawn.map((node) => {
    const { elevation, path, position } = node as unknown as Record<string, unknown>
    return { elevation, path, position }
  })

for (const kind of drawnKinds)
  describe(`a ${kind.kind} drawn on an empty storey`, () => {
    for (const view of ['2d', '3d'] as const)
      for (const storey of ['upper', 'basement'] as const)
        test(`${view}, ${storey}: starts at its floor wherever the pointer's plane lies`, async () => {
          const expected = await draw(kind, storey, view, floors[storey])
          expect(expected.length).toBeGreaterThan(0)
          expect(heights(expected)).toEqual(heights(await draw(kind, 'ground', view, 0)))
          // The ground's plane, and the one a storey still on its way to its place gives.
          for (const pointerY of [0, floors[storey] / 2])
            expect(await draw(kind, storey, view, pointerY)).toEqual(expected)
        })
  })

const area = drawnKinds.find(({ kind }) => kind === 'slab')!
const path = drawnKinds.find(({ kind }) => kind === 'liquid-line')!
const floorOf = (parentId: string, elevation: number) =>
  SlabNode.parse({
    id: `slab_${parentId}`,
    parentId,
    polygon: [
      [0, 0],
      [8, 0],
      [8, 8],
      [0, 8],
    ],
    elevation,
  })

test('over a floor of the storey a shape starts on it, not on a floor of another storey', async () => {
  const stop = initSpatialGridSync()
  for (const view of ['2d', '3d'] as const) {
    const below = floorOf(GROUND, 0.4)
    const own = floorOf(storeys.upper, 0.3)
    expect(await draw(area, 'upper', view, 0, [below])).toMatchObject([{ elevation: 0.05 }])
    expect(await draw(area, 'upper', view, 0, [below, own])).toMatchObject([{ elevation: 0.35 }])
    const [run] = await draw(path, 'upper', view, 0, [below, own])
    expect((run as unknown as { path: Point[] }).path.map(([, y]) => y)).toEqual([0.3, 0.3])
  }
  stop()
})

/** What a saved one brings to the drawing: its thickness, and the height it has over what it is on. */
const saved: Record<string, Record<string, unknown>> = {
  'made thicker from its underside': { elevation: 0.15, thickness: 0.15 },
  'with its top on the storey’s base': { elevation: 0, thickness: 0.12 },
}
for (const [name, defaults] of Object.entries(saved))
  test(`a saved slab, ${name}, starts level with the storey’s floor, and stands on what it is drawn on`, async () => {
    const stop = initSpatialGridSync()
    for (const view of ['2d', '3d'] as const) {
      for (const storey of ['ground', 'upper', 'basement'] as const)
        expect(await draw(area, storey, view, 0, [], defaults)).toMatchObject([
          { elevation: 0.05, thickness: defaults.thickness },
        ])
      const [on] = await draw(area, 'upper', view, 0, [floorOf(storeys.upper, 0.3)], defaults)
      expect((on as SlabNode).elevation).toBeCloseTo(0.3 + (defaults.thickness as number))
    }
    stop()
  })

test('a saved slab with clear air under it stays that high over the floor or surface it is drawn on', async () => {
  const stop = initSpatialGridSync()
  const platform = { elevation: 0.3, thickness: 0.08 }
  for (const view of ['2d', '3d'] as const)
    for (const storey of ['ground', 'upper', 'basement'] as const)
      for (const [under, top] of [
        [[], 0.35],
        [[floorOf(storeys[storey], 0.05)], 0.35],
        [[floorOf(storeys[storey], 0.4)], 0.7],
      ] as const) {
        const [on] = await draw(area, storey, view, 0, [...under], platform)
        expect((on as SlabNode).elevation).toBeCloseTo(top)
        expect((on as SlabNode).thickness).toBe(0.08)
      }
  stop()
})

test('a slab saved under the storey keeps its depth, recessed or not', async () => {
  expect(
    await draw(area, 'upper', '3d', 0, [], { elevation: -0.15, thickness: 0.15 }),
  ).toMatchObject([{ elevation: -0.15 }])
})

test('a slab begun on the storey’s own floor is level with it; one begun in a sunk floor stands in it', async () => {
  const stop = initSpatialGridSync()
  for (const view of ['2d', '3d'] as const)
    for (const storey of ['ground', 'upper', 'basement'] as const) {
      const level = floorOf(storeys[storey], 0.05)
      for (const defaults of [{}, saved['made thicker from its underside']!])
        expect(await draw(area, storey, view, 0, [level], defaults)).toMatchObject([
          { elevation: 0.05 },
        ])
      const [sunk] = await draw(area, storey, view, 0, [floorOf(storeys[storey], -0.5)])
      expect((sunk as SlabNode).elevation).toBeCloseTo(-0.45)
    }
  stop()
})

test('a recessed slab keeps its depth under the storey', async () => {
  const recessed = { elevation: -0.15, thickness: 0.15, recessed: true }
  for (const storey of ['ground', 'upper', 'basement'] as const)
    expect(await draw(area, storey, '3d', 0, [], recessed)).toMatchObject([{ elevation: -0.15 }])
})

test('what is picked while its tool is in hand is drawn, also with corners already placed', async () => {
  const ceiling = drawnKinds.find(({ kind }) => kind === 'ceiling')!
  const pipe = drawnKinds.find(({ kind }) => kind === 'liquid-line')!
  const cases = [
    [area, { elevation: 0.15, thickness: 0.15 }, { elevation: 0.05, thickness: 0.15 }],
    [ceiling, { height: 2.4 }, { height: 2.4 }],
    [pipe, { diameter: 0.012 }, { diameter: 0.012 }],
  ] as const
  for (const [kind, defaults, result] of cases)
    for (const view of ['2d', '3d'] as const)
      for (const after of [0, 1])
        expect([
          kind.kind,
          view,
          after,
          await draw(kind, 'upper', view, 0, [], {}, { defaults, after }),
        ]).toMatchObject([kind.kind, view, after, [result]])
})
