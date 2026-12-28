import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  emitter,
  type GridEvent,
  getLevelElevations,
  getWallCurveFrameAt,
  LevelNode,
  nodeRegistry,
  type RoofNode,
  type RoofSegmentNode,
  registerNode,
  SeparatorNode,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import {
  DrawingFamilyTool,
  sceneLayout,
  sfxEmitter,
  useDrawingFamilyPreview,
  useDrawingOutline,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { createElement, Fragment } from 'react'
import { type Mesh, Vector3 } from 'three'
import { stubHtml } from '../__tests__/harness'
import { click as clickOn } from '../__tests__/press-click'
import { builtinPlugin } from '../index'
import { segmentWallLine } from './wall-catch'

type RafFn = (cb: (time: number) => void) => number
;(globalThis as unknown as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= (cb) => {
  cb(0)
  return 0
}
;(globalThis as unknown as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame ??=
  () => {}
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const previous = { editor: useEditor.getState(), viewer: useViewer.getState() }
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
let restoreRegistry: () => void
let html: ReturnType<typeof stubHtml>

beforeEach(() => {
  globalThis.window = new EventTarget() as Window & typeof globalThis
  html = stubHtml()
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes) registerNode(definition as never)
})

afterEach(() => {
  useEditor.setState(previous.editor, true)
  useViewer.setState(previous.viewer, true)
  useDrawingOutline.setState({ choice: {}, turned: false })
  html.mockRestore()
  restoreRegistry()
  if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor)
  else Reflect.deleteProperty(globalThis, 'window')
})

const RECTANGLE: Array<[number, number]> = [
  [0, 0],
  [4, 0],
  [4, 3],
  [0, 3],
]

function setScene(
  polygon: Array<[number, number]>,
  { upperLevel = true, rotation = 0 }: { upperLevel?: boolean; rotation?: number } = {},
) {
  turn = rotation
  const building = BuildingNode.parse({ rotation: [0, rotation, 0] })
  const level = LevelNode.parse({ parentId: building.id, level: 0, height: 3 })
  const upper = LevelNode.parse({ parentId: building.id, level: 1, height: 3 })
  building.children = upperLevel ? [level.id, upper.id] : [level.id]
  const walls = polygon.map((start, index) =>
    WallNode.parse({
      parentId: level.id,
      start,
      end: polygon[(index + 1) % polygon.length],
      height: 2.5,
    }),
  )
  level.children = walls.map((wall) => wall.id)
  const nodes = Object.fromEntries(
    [building, level, ...(upperLevel ? [upper] : []), ...walls].map((n) => [n.id, n]),
  )
  useScene.getState().setScene(nodes as Record<AnyNodeId, AnyNode>, [building.id as AnyNodeId], {
    installedPlugins: [],
    hasExplicitPluginInstallState: false,
  })
  clearSceneHistory()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id })
  useEditor.setState({ phase: 'structure', mode: 'build', tool: 'roof', workspaceMode: 'edit' })
  return { level, upper }
}

const roofs = () => Object.values(useScene.getState().nodes).filter((n) => n.type === 'roof')

const showViews = (scene: View) =>
  act(async () => useEditor.setState({ viewLayouts: { edit: sceneLayout(scene) } }))

type View = '2d' | '3d'
async function mountTool(view: View, levelId: LevelNode['id']) {
  await showViews(view)
  useViewer.getState().setSelection({ levelId, selectedIds: [] })
  return create(createElement(DrawingFamilyTool, { headless: view === '2d' }))
}

const preview = () => useDrawingFamilyPreview.getState().preview
const chooseRoom = () => useDrawingOutline.getState().choose('roof', 'room')
const ring = () => preview()?.outline?.map(([x, , z]) => [x, z])
const key = (value: string) =>
  act(async () => {
    window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: value }))
  })

/** The building's turn about its origin: events carry world points, a roof is drawn in its plan. */
let turn = 0
const gridEvent = (x: number, z: number) =>
  ({
    position: [x * Math.cos(turn) + z * Math.sin(turn), 0, z * Math.cos(turn) - x * Math.sin(turn)],
    localPosition: [x, 0, z],
    nativeEvent: {} as GridEvent['nativeEvent'],
  }) satisfies GridEvent

const move = (x: number, z: number) => act(async () => emitter.emit('grid:move', gridEvent(x, z)))

const click = (x: number, z: number) =>
  act(async () => {
    emitter.emit('grid:move', gridEvent(x, z))
    clickOn('grid:click', gridEvent(x, z))
  })

const RAIL = 3.5 * 0.0254
const H = RAIL / 2

// A porch: a 10 x 8 m house of 0.2 m walls, a porch off its south wall (z 0)
// closed by invisible walls at x 2.2 and 7.8 and z -2.4, or a deck fenced there by railings.
function setPorchScene(open: 'separators' | 'railings') {
  turn = 0
  const building = BuildingNode.parse({})
  const level = LevelNode.parse({ parentId: building.id, level: 0, height: 3 })
  const upper = LevelNode.parse({ parentId: building.id, level: 1, height: 3 })
  building.children = [level.id, upper.id]
  const corners: Array<[number, number]> = [
    [0, 0],
    [10, 0],
    [10, 8],
    [0, 8],
  ]
  const house = corners.map((start, index) =>
    WallNode.parse({
      parentId: level.id,
      start,
      end: corners[(index + 1) % 4],
      height: 2.5,
      thickness: 0.2,
    }),
  )
  const sides: Array<[[number, number], [number, number]]> = [
    [
      [2.2, 0],
      [2.2, -2.4],
    ],
    [
      [2.2, -2.4],
      [7.8, -2.4],
    ],
    [
      [7.8, -2.4],
      [7.8, 0],
    ],
  ]
  const edges = sides.map(([start, end]) =>
    open === 'separators'
      ? SeparatorNode.parse({ parentId: level.id, start, end })
      : WallNode.parse({
          parentId: level.id,
          start,
          end,
          wallType: 'railing',
          thickness: RAIL,
          height: 36 * 0.0254,
        }),
  )
  const rooms = [
    ZoneNode.parse({ parentId: level.id, name: 'Living', polygon: corners }),
    ZoneNode.parse({
      parentId: level.id,
      name: open === 'separators' ? 'Porch' : 'Deck',
      roomType: open === 'separators' ? 'porch' : 'deck',
      polygon: [
        [2.2, 0],
        [2.2, -2.4],
        [7.8, -2.4],
        [7.8, 0],
      ],
    }),
  ]
  level.children = [...house, ...edges, ...rooms].map((node) => node.id) as LevelNode['children']
  const nodes = Object.fromEntries(
    [building, level, upper, ...house, ...edges, ...rooms].map((node) => [node.id, node]),
  )
  useScene.getState().setScene(nodes as Record<AnyNodeId, AnyNode>, [building.id as AnyNodeId], {
    installedPlugins: [],
    hasExplicitPluginInstallState: false,
  })
  clearSceneHistory()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: upper.id })
  useEditor.setState({
    phase: 'structure',
    mode: 'build',
    tool: 'roof',
    workspaceMode: 'edit',
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, polygon: 'lines' },
  })
  return { level, upper, edges }
}

/** A roof's one segment's wall line in the plan: its x and z extents. */
function wallLineExtents(roof: RoofNode) {
  const segment = useScene.getState().nodes[roof.children[0]!] as RoofSegmentNode
  const line = segmentWallLine(roof, segment)
  const along = Math.abs(Math.cos(line.angle)) > 0.5
  const [hx, hz] = along ? [line.hw, line.hd] : [line.hd, line.hw]
  return {
    x: [line.center[0] - hx, line.center[0] + hx],
    z: [line.center[1] - hz, line.center[1] + hz],
    wallThickness: segment.wallThickness,
  }
}

const expectExtents = (
  actual: ReturnType<typeof wallLineExtents>,
  x: [number, number],
  z: [number, number],
) => {
  for (const [i, value] of [...actual.x, ...actual.z].entries())
    expect(value).toBeCloseTo([...x, ...z][i]!, 6)
}

for (const view of ['2d', '3d'] as const)
  describe(view, () => {
    test('two corners make a roof, selected on the level it lands on', async () => {
      const { level, upper } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      try {
        await click(0, 0)
        expect(roofs()).toHaveLength(0)
        await click(4, 3)
        expect(roofs()).toHaveLength(1)
        expect(roofs()[0]!.parentId).toBe(upper.id)
        expect(useViewer.getState().selection).toMatchObject({
          selectedIds: [roofs()[0]!.id],
          levelId: upper.id,
        })
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        useScene.temporal.getState().undo()
        expect(roofs()).toHaveLength(0)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    for (const tool of ['roof', 'slab'] as const)
      test(`${tool} plays one start, a tick per grid change and one build for a rectangle`, async () => {
        const { level } = setScene(RECTANGLE)
        useEditor.setState({
          tool,
          snappingModeByContext: { ...useEditor.getState().snappingModeByContext, polygon: 'grid' },
          gridSnapStep: 0.5,
        })
        useDrawingOutline.getState().choose(tool, 'rectangle')
        const renderer = await mountTool(view, level.id)
        const sounds: string[] = []
        const record = (name: string) => {
          sounds.push(name)
        }
        sfxEmitter.on('*', record)
        try {
          await click(0, 0)
          expect(sounds).toEqual(['sfx:structure-build-start'])
          await move(2, 2)
          await move(2.01, 2.01)
          await move(4, 3)
          expect(sounds).toEqual(['sfx:structure-build-start', 'sfx:grid-snap', 'sfx:grid-snap'])
          await click(4, 3)
          expect(sounds).toEqual([
            'sfx:structure-build-start',
            'sfx:grid-snap',
            'sfx:grid-snap',
            'sfx:structure-build',
          ])
          expect(useScene.document.byKind(tool)).toHaveLength(1)
        } finally {
          sfxEmitter.off('*', record)
          await act(async () => renderer.unmount())
        }
      })

    test('Room roofs the room clicked, and says why an L-shaped one makes nothing', async () => {
      chooseRoom()
      const rectangle = await mountTool(view, setScene(RECTANGLE).level.id)
      try {
        await move(9, 9)
        expect(preview()).toMatchObject({
          valid: false,
          reason: 'Point inside a room, porch or deck',
        })
        await click(9, 9)
        expect(roofs()).toHaveLength(0)
        await move(2, 1)
        expect(preview()?.valid).toBe(true)
        expect(useViewer.getState().previewSelectedIds).toHaveLength(4)
        await click(2, 1)
        expect(roofs()).toHaveLength(1)
        expect(useViewer.getState().previewSelectedIds).toEqual([])
      } finally {
        await act(async () => rectangle.unmount())
      }

      const ell = await mountTool(
        view,
        setScene([
          [0, 0],
          [6, 0],
          [6, 2],
          [2, 2],
          [2, 6],
          [0, 6],
        ]).level.id,
      )
      try {
        await click(1, 1)
        expect(roofs()).toHaveLength(0)
        expect(preview()).toMatchObject({
          valid: false,
          reason: 'Not a rectangle: draw this roof instead',
        })
      } finally {
        await act(async () => ell.unmount())
      }
      expect(preview()).toBeNull()
    })

    test('R runs the ridge across, for the rectangle being drawn and the roof it makes', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      const drafted = () => preview()?.drafts.find((node) => node.type === 'roof-segment')
      try {
        await click(0, 0)
        await move(4, 3)
        expect(drafted()).toMatchObject({ width: 4, depth: 3 })
        await key('r')
        expect(drafted()).toMatchObject({ width: 3, depth: 4 })
        await click(4, 3)
        const segment = useScene.getState().nodes[(roofs()[0] as RoofNode).children[0]!]
        expect(segment).toMatchObject({ width: 3, depth: 4 })
        // The next arming starts along the long side again.
        await act(async () => useEditor.getState().setTool(null))
        expect(useDrawingOutline.getState().turned).toBe(false)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('a rectangle under 1 m a side is refused with the reason', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      try {
        await click(6, 6)
        await click(9, 6.5)
        expect(roofs()).toHaveLength(0)
        expect(preview()).toMatchObject({ valid: false, reason: 'At least 1 m' })
        await click(9, 8)
        expect(roofs()).toHaveLength(1)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('two adjoining rectangles are one roof in four clicks', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      try {
        for (const [x, z] of [
          [0, 0],
          [4, 3],
          [4, 0],
          [7, 3],
        ] as const)
          await click(x, z)
        expect(roofs()).toHaveLength(1)
        expect((roofs()[0] as RoofNode).children).toHaveLength(2)
        expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'roof' })
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('Place multiple makes a roof each time, and a pointer that leaves takes the ghost with it', async () => {
      const { level } = setScene(RECTANGLE)
      const { continuationByContext } = useEditor.getState()
      useEditor.setState({
        continuationByContext: { ...continuationByContext, point: 'repeat' },
      })
      const renderer = await mountTool(view, level.id)
      try {
        for (const [x, z] of [
          [0, 0],
          [4, 3],
          [10, 0],
          [14, 3],
        ] as const)
          await click(x, z)
        expect(roofs()).toHaveLength(2)
        await click(20, 0)
        await move(24, 3)
        expect(preview()?.nodes).toHaveLength(1)
        // The third drawing is another draft than the tool was mounted with.
        await act(async () => emitter.emit('grid:leave', gridEvent(24, 3)))
        expect(preview()).toMatchObject({ cursor: null, nodes: [], drafts: [] })
        expect(preview()?.points).toHaveLength(1)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('losing the window drops what a joining plane was showing on its roof', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      const published = () =>
        [...useScene.document.transient.entries()].flatMap(([, shown]) => [
          ...(shown.draftNodes ?? []),
          ...Object.keys(shown.overrides ?? {}),
        ])
      try {
        await click(0, 0)
        await click(4, 3)
        await click(4, 0)
        await move(7, 3)
        expect(published().length).toBeGreaterThan(0)
        await act(async () => void window.dispatchEvent(new Event('blur')))
        expect(published()).toEqual([])
        expect(preview()?.overrides).toEqual({})
        // The first corner is kept: back in the window, the plane is finished from it.
        await click(7, 3)
        expect((roofs()[0] as RoofNode).children).toHaveLength(2)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('a first corner goes with the view it was clicked in', async () => {
      const { level } = setScene(RECTANGLE)
      const other = view === '2d' ? '3d' : '2d'
      await showViews(view)
      useViewer.getState().setSelection({ levelId: level.id, selectedIds: [] })
      // Both views hold the tool, as the editor mounts it; the one on screen takes the input.
      const renderer = await create(
        createElement(
          Fragment,
          null,
          createElement(DrawingFamilyTool, { headless: true }),
          createElement(DrawingFamilyTool),
        ),
      )
      try {
        await click(0, 0)
        await move(4, 3)
        expect(preview()?.points).toHaveLength(1)
        await showViews(other)
        expect(preview()).toBeNull()
        expect([...useScene.document.transient.entries()]).toEqual([])
        // A click in the other view is a first corner, not the second.
        await click(4, 3)
        expect(roofs()).toHaveLength(0)
        await click(8, 6)
        expect(roofs()).toHaveLength(1)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('a rectangle over a curved wall says which roof covers it, and can still be drawn', async () => {
      const { level } = setScene(RECTANGLE)
      const curved = WallNode.parse({
        parentId: level.id,
        start: [8, 0],
        end: [12, 0],
        curveOffset: 1,
        height: 2.5,
      })
      useScene.getState().createNode(curved, level.id)
      const onArc = getWallCurveFrameAt(curved, 0.5).point
      const renderer = await mountTool(view, level.id)
      try {
        await move(onArc.x, onArc.y)
        expect(usePlacementPreview.getState().reason).toBe(
          'Pick a conical roof to cover a curved wall',
        )
        await move(2, 1)
        expect(usePlacementPreview.getState().reason).toBeFalsy()
        await click(onArc.x, onArc.y)
        await click(onArc.x + 4, onArc.y + 4)
        expect(roofs()).toHaveLength(1)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('a plane drawn with a roof selected joins it', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      try {
        await click(0, 0)
        await click(4, 3)
        const roof = roofs()[0] as RoofNode
        await act(async () => {
          useEditor.setState({ mode: 'build', tool: 'roof' })
          useViewer.getState().setSelection({ selectedIds: [roof.id] })
        })
        await click(6, 0)
        await click(9, 3)
        expect(roofs()).toHaveLength(1)
        const { children } = useScene.getState().nodes[roof.id] as RoofNode
        expect(children).toHaveLength(2)
        expect(useViewer.getState().selection.selectedIds).toEqual([children[1]!])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('the plan ghost shows the ridge, of a new roof and of a plane joining one', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      // What the plan draws for the ghost, as its preview layer asks for it.
      const lines = () => {
        const { node, contextNodes } = usePlacementPreview.getState()
        const all = { ...useScene.getState().nodes } as Record<string, AnyNode>
        for (const entry of [...contextNodes, node!]) all[entry.id] = entry
        const children = (node as { children?: string[] }).children ?? []
        const plan = nodeRegistry.get(node!.type)!.floorplan!(
          node as never,
          {
            resolve: (id: string) => all[id],
            children: children.map((id) => all[id]!),
            siblings: [],
            parent: all[node!.parentId!] ?? null,
            sceneNodes: all,
          } as never,
        ) as { children: { kind: string; x1: number; y1: number; x2: number; y2: number }[] }
        return plan.children.filter(({ kind }) => kind === 'line')
      }
      try {
        await click(0, 0)
        await move(4, 3)
        expect(lines().some(({ y1, y2 }) => Math.abs(y1 - 1.5) + Math.abs(y2 - 1.5) < 1e-6)).toBe(
          true,
        )
        await click(4, 3)
        const roof = roofs()[0] as RoofNode
        await act(async () => {
          useEditor.setState({ mode: 'build', tool: 'roof' })
          useViewer.getState().setSelection({ selectedIds: [roof.id] })
        })
        await click(6, 0)
        await move(9, 6)
        const [ridge] = lines()
        expect([ridge!.x1, ridge!.x2]).toEqual([7.5, 7.5])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('drawing a roof writes nothing before its second corner', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      useScene.getState().invalidateHydration()
      let writes = 0
      const stop = useScene.subscribe(() => writes++)
      try {
        await click(0, 0)
        for (let i = 1; i < 8; i++) await move(i / 2 + 1, i / 3 + 1)
        expect(preview()?.valid).toBe(true)
        expect(writes).toBe(0)
      } finally {
        stop()
        await act(async () => renderer.unmount())
      }
    })

    test('a roof drawn on the level over the walls snaps to their corners', async () => {
      const { upper } = setScene(RECTANGLE)
      const renderer = await mountTool(view, upper.id)
      try {
        await click(0.03, 0.02)
        await click(3.97, 2.98)
        const roof = roofs()[0] as RoofNode
        expect(roof.position[0]).toBeCloseTo(2)
        expect(roof.position[2]).toBeCloseTo(1.5)
        const segment = useScene.getState().nodes[roof.children[0]!] as RoofSegmentNode
        expect([segment.width, segment.depth].sort()).toEqual([3, 4])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('the drawn rectangle runs between the corners the roof commits at', async () => {
      const { upper } = setScene(RECTANGLE)
      const renderer = await mountTool(view, upper.id)
      try {
        await click(0.03, 0.02)
        expect(preview()?.points).toEqual([[0, 0, 0]])
        await move(3.97, 2.98)
        expect(ring()).toEqual(RECTANGLE)
        await click(3.97, 2.98)
        expect(roofs()[0]!.position[0]).toBeCloseTo(2)
        expect(preview()).toBeNull()
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    // Kept across the change, a first corner would make a roof from a corner nothing shows.
    test('a first corner is dropped when the outline changes, the chosen form kept', async () => {
      const { level } = setScene(RECTANGLE)
      const renderer = await mountTool(view, level.id)
      try {
        useEditor.getState().setToolDefaults('roof', { roofType: 'hip' })
        await click(0, 0)
        await act(async () => chooseRoom())
        await act(async () => useDrawingOutline.getState().choose('roof', 'rectangle'))
        await click(6, 5)
        expect(roofs()).toHaveLength(0)
        expect(preview()?.points).toEqual([[6, 0, 5]])
        expect(useEditor.getState().toolDefaults.roof?.roofType).toBe('hip')
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    // Reported on a turned building: the roof came out thin and the Roof level at grade. Drawn on the
    // plan over the top storey's walls, it is the rectangle drawn, on a Roof level made at the
    // storey's top, its eave on the wall tops.
    test('on a turned building, a roof drawn over the top storey lands on a new Roof level', async () => {
      const { level } = setScene(RECTANGLE, { upperLevel: false, rotation: Math.PI / 5 })
      const renderer = await mountTool(view, level.id)
      try {
        await click(0, 0)
        await click(4, 3)
        const nodes = useScene.getState().nodes
        const roof = roofs()[0] as RoofNode
        const roofLevel = nodes[roof.parentId as AnyNodeId] as LevelNode
        expect(roofLevel).toMatchObject({ name: 'Roof', level: 1, metadata: { role: 'roof' } })
        expect(getLevelElevations(nodes).get(roofLevel.id)?.baseY).toBeCloseTo(3)
        // 2.5 m walls under a 3 m storey: the eave 0.5 m below the roof level's floor.
        expect(roof).toMatchObject({ support: { kind: 'walls' }, rotation: 0 })
        expect(roof.position[1]).toBeCloseTo(-0.5)
        const segment = nodes[roof.children[0]!] as RoofSegmentNode
        expect([segment.width, segment.depth].sort()).toEqual([3, 4])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('a cone is built over a wall curved tighter than a drawn corner can be', async () => {
      const { level } = setScene(RECTANGLE)
      const curved = WallNode.parse({
        parentId: level.id,
        start: [8, 0],
        end: [8.8, 0],
        curveOffset: 0.3,
        height: 2.5,
      })
      useScene.getState().createNode(curved, level.id)
      useEditor.getState().setToolDefaults('roof', { roofType: 'conical' })
      const renderer = await mountTool(view, level.id)
      try {
        const onArc = getWallCurveFrameAt(curved, 0.5).point
        await click(onArc.x, onArc.y)
        expect(roofs()).toHaveLength(1)
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('the chosen form outlives a change of view, and goes with the tool', async () => {
      const { level } = setScene(RECTANGLE)
      const roofType = () => useEditor.getState().toolDefaults.roof?.roofType
      useEditor.getState().setToolDefaults('roof', { roofType: 'hip' })
      const before = await mountTool(view === '2d' ? '3d' : '2d', level.id)
      await act(async () => before.unmount())
      const renderer = await mountTool(view, level.id)
      try {
        expect(roofType()).toBe('hip')
        await click(0, 0)
        await click(4, 3)
        const segment = useScene.getState().nodes[(roofs()[0] as RoofNode).children[0]!]
        expect(segment).toMatchObject({ roofType: 'hip' })
        // The tool stays for the next plane, in the same form.
        expect(roofType()).toBe('hip')
        await act(async () => useEditor.getState().setTool(null))
        expect(roofType()).toBeUndefined()
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('a cone is built over the curved wall clicked, and P is left alone', async () => {
      const { level } = setScene(RECTANGLE)
      const curved = WallNode.parse({
        parentId: level.id,
        start: [8, 0],
        end: [12, 0],
        curveOffset: 1,
        height: 2.5,
      })
      useScene.getState().createNode(curved, level.id)
      clearSceneHistory()
      useEditor.getState().setToolDefaults('roof', { roofType: 'conical' })
      const renderer = await mountTool(view, level.id)
      try {
        await click(2, 1)
        expect(roofs()).toHaveLength(0)
        expect(preview()?.reason).toBe('Point at a curved wall')
        const pressed = Object.assign(new Event('keydown', { cancelable: true }), { key: 'p' })
        window.dispatchEvent(pressed)
        expect(pressed.defaultPrevented).toBe(false)

        const onArc = getWallCurveFrameAt(curved, 0.5).point
        await move(onArc.x, onArc.y + 0.1)
        expect(useViewer.getState().previewSelectedIds).toEqual([curved.id])
        await click(onArc.x, onArc.y + 0.1)
        expect(roofs().map((roof) => roof.metadata)).toEqual([
          expect.objectContaining({ conicalSourceWallId: curved.id }),
        ])
        expect(useViewer.getState().previewSelectedIds).toEqual([])
        // The cone's own plane is selected, ready to shape.
        const segmentId = (roofs()[0] as RoofNode).children[0]!
        expect(useViewer.getState().selection.selectedIds).toEqual([segmentId])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test('picking an existing cone selects its plane without drawing or saving a duplicate', async () => {
      const { level, upper } = setScene(RECTANGLE)
      const curved = WallNode.parse({
        parentId: level.id,
        start: [8, 0],
        end: [12, 0],
        curveOffset: 1,
        height: 2.5,
      })
      useScene.getState().createNode(curved, level.id)
      const point = getWallCurveFrameAt(curved, 0.5).point
      useEditor.getState().setToolDefaults('roof', { roofType: 'conical' })
      const first = await mountTool(view, level.id)
      try {
        await click(point.x, point.y)
      } finally {
        await act(async () => first.unmount())
      }
      const segmentId = (roofs()[0] as RoofNode).children[0]!
      const revision = useScene.document.revision()
      const steps = useScene.temporal.getState().pastStates.length
      useEditor.setState({ mode: 'build', tool: 'roof' })
      useEditor.getState().setToolDefaults('roof', { roofType: 'conical' })
      const again = await mountTool(view, level.id)
      const built: string[] = []
      const record = () => {
        built.push('build')
      }
      sfxEmitter.on('sfx:structure-build', record)
      try {
        await move(point.x, point.y)
        expect(preview()).toMatchObject({ valid: true, nodes: [], drafts: [] })
        expect(useViewer.getState().previewSelectedIds).toEqual([segmentId])
        await click(point.x, point.y)
        expect(useViewer.getState().selection).toMatchObject({
          levelId: upper.id,
          selectedIds: [segmentId],
        })
        expect(preview()).toBeNull()
        expect(useViewer.getState().previewSelectedIds).toEqual([])
        expect(roofs()).toHaveLength(1)
        expect(useScene.document.revision()).toBe(revision)
        expect(useScene.temporal.getState().pastStates).toHaveLength(steps)
        expect(built).toEqual([])
      } finally {
        sfxEmitter.off('sfx:structure-build', record)
        await act(async () => again.unmount())
      }
    })

    // A roof drawn over a porch from the Roof level: before, its corners caught the house's
    // walls below but not the porch's invisible walls, and the roof's walls stood out past them.
    test("a roof drawn over a porch snaps to its invisible walls, its outer faces on the porch's edge", async () => {
      const { upper } = setPorchScene('separators')
      const renderer = await mountTool(view, upper.id)
      try {
        await click(2.23, -2.37)
        await click(7.77, 0.03)
        const roof = roofs()[0] as RoofNode
        expect(roof.parentId).toBe(upper.id)
        // The house wall's centre line at z 0; 0.2 m walls, their outer faces on x 2.2, 7.8, z -2.4.
        const extents = wallLineExtents(roof)
        expect(extents.wallThickness).toBeCloseTo(0.2, 6)
        expectExtents(extents, [2.3, 7.7], [-2.3, 0])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    // The owner's porch clause still holds: drawn on the porch's own storey, the roof stays there on
    // its posts rather than going up to the Roof level, its outer faces on the porch's edge.
    test("drawn on the porch's own storey, the roof stays on it, flush with the porch", async () => {
      const { level } = setPorchScene('separators')
      const renderer = await mountTool(view, level.id)
      try {
        await click(2.23, -2.37)
        await click(7.77, 0.03)
        const roof = roofs()[0] as RoofNode
        expect(roof.parentId).toBe(level.id)
        expect(roof.support).toEqual({ kind: 'level' })
        expectExtents(wallLineExtents(roof), [2.3, 7.7], [-2.3, 0])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test("a roof drawn over a deck snaps to its railings' outside faces and corners", async () => {
      const { upper } = setPorchScene('railings')
      const renderer = await mountTool(view, upper.id)
      try {
        await click(2.2 - H + 0.03, -2.4 - H + 0.03)
        await click(7.8 + H - 0.03, 0.03)
        const extents = wallLineExtents(roofs()[0] as RoofNode)
        expect(extents.wallThickness).toBeCloseTo(0.2, 6)
        expectExtents(extents, [2.3 - H, 7.7 + H], [-2.3 - H, 0])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test("Room over a porch roofs it to its outside edge, on the house wall's top", async () => {
      const { upper, edges } = setPorchScene('separators')
      chooseRoom()
      const renderer = await mountTool(view, upper.id)
      try {
        await move(5, -1)
        expect(preview()?.valid).toBe(true)
        expect(useViewer.getState().previewSelectedIds).toEqual(
          expect.arrayContaining(edges.map((edge) => edge.id)),
        )
        await click(5, -1)
        const roof = roofs()[0] as RoofNode
        expect(roof.parentId).toBe(upper.id)
        // 2.5 m walls under a 3 m storey: the eave on the house wall's top, 0.5 m below the level.
        expect(roof.position[1]).toBeCloseTo(-0.5, 6)
        expectExtents(wallLineExtents(roof), [2.3, 7.7], [-2.3, 0])
      } finally {
        await act(async () => renderer.unmount())
      }
    })

    test("Room over a deck roofs it to its railings' outside faces, never on their tops", async () => {
      const { upper } = setPorchScene('railings')
      chooseRoom()
      const renderer = await mountTool(view, upper.id)
      try {
        await click(5, -1)
        const roof = roofs()[0] as RoofNode
        expect(roof.position[1]).toBeCloseTo(-0.5, 6)
        const extents = wallLineExtents(roof)
        expect(extents.wallThickness).toBeCloseTo(0.2, 6)
        expectExtents(extents, [2.3 - H, 7.7 + H], [-2.3 - H, 0])
      } finally {
        await act(async () => renderer.unmount())
      }
    })
  })

// The roof goes on a level its own plan makes: the ghost stands there before that level exists.
test('the 3D ghost stands on the wall tops it will be built on', async () => {
  const { level } = setScene(RECTANGLE, { upperLevel: false })
  const renderer = await mountTool('3d', level.id)
  try {
    await click(0, 0)
    await move(4, 3)
    await act(async () => {
      await import('../roof-segment/placement-preview')
    })
    const ghosts: Vector3[] = []
    renderer.scene.instance.updateMatrixWorld(true)
    renderer.scene.instance.traverse((object) => {
      if ((object as Mesh).isMesh && (object as Mesh).geometry.type === 'BufferGeometry')
        ghosts.push(object.getWorldPosition(new Vector3()))
    })
    expect(ghosts).toHaveLength(1)
    // 2.5 m walls under a 3 m storey.
    expect(ghosts[0]!.toArray()).toEqual([2, 2.5, 1.5])
    expect(useScene.document.byKind('level')).toHaveLength(1)
  } finally {
    await act(async () => renderer.unmount())
  }
})
