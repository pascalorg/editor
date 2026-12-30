import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  CeilingNode,
  type ConstructionDimensionNode,
  DoorNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import {
  getSavedSceneDocument,
  type SnappingMode,
  useAlignmentGuides,
  useDrawingView,
  useEditor,
  useFloorplanMode,
  useWallSnapIndicator,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { type DrawnView, openView, peerEdit, storey } from './drawn-views'
import { building, installEditorScene, level, site } from './editor-scene'
import { boxAsset, paintFrame } from './harness'

type At = [number, number]
const tool = 'construction-dimension'
const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0], thickness: 0.2 })
const arc = WallNode.parse({ ...wall, curveOffset: 1 })
const slab = SlabNode.parse({
  parentId: level.id,
  elevation: 0,
  polygon: [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ],
})
const door = DoorNode.parse({ parentId: wall.id, wallId: wall.id, position: [2, 1, 0] })
const item = ItemNode.parse({ parentId: level.id, asset: boxAsset, position: [3, 0, 3] })
const roof = RoofNode.parse({ parentId: level.id })
const segment = RoofSegmentNode.parse({
  parentId: roof.id,
  roofType: 'gable',
  width: 6,
  depth: 6,
  wallHeight: 3,
  pitch: 30,
})
let view: DrawnView
const errors: unknown[] = []
const originalSelect = Object.getOwnPropertyDescriptor(globalThis, 'HTMLSelectElement')
const initialDrawing = useDrawingView.getState().drawingType
const originalMode = useFloorplanMode.getState()
afterEach(async () => {
  await view?.close()
  useDrawingView.setState({ drawingType: initialDrawing })
  useFloorplanMode.setState(originalMode, true)
  if (originalSelect) Object.defineProperty(globalThis, 'HTMLSelectElement', originalSelect)
  else Reflect.deleteProperty(globalThis, 'HTMLSelectElement')
  expect(errors.splice(0)).toEqual([])
})
installEditorScene()

async function open({
  entries = [],
  mode = 'linear',
  chain = 'point-to-point',
  layout = '2d',
  snap = 'lines',
  storeyId = level.id,
}: {
  entries?: AnyNode[]
  mode?: string
  chain?: string
  layout?: '2d' | 'split'
  snap?: SnappingMode
  storeyId?: typeof level.id
} = {}) {
  storey(entries, layout)
  useViewer.getState().setSelection({ levelId: storeyId })
  useFloorplanMode.setState({ mode: 'expert' })
  useEditor.setState({
    toolDefaults: { [tool]: { mode, chainMode: chain } },
    isFloorplanHovered: true,
    gridSnapStep: 0.5,
    magneticSnap: true,
  })
  useEditor.getState().setSnappingMode('item', snap)
  useEditor.getState().armToolMode({ mode: 'build', tool })
  view = await openView(layout)
  Object.assign(globalThis, { HTMLSelectElement: view.plan!.dom.HTMLSelectElement })
  view.plan!.dom.addEventListener('error', (e) => errors.push('error' in e ? e.error : e))
}
const svg = () => view.plan!.root()
const entry = (node: AnyNode) =>
  svg().querySelector(`.floorplan-registry-entry[data-node-id="${node.id}"]`)!
async function click(at: At, target?: AnyNode, altKey = false) {
  const element = target ? entry(target) : svg()
  expect(element).toBeTruthy()
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await view.plan!.event(
      type,
      at,
      { detail: 1, altKey, buttons: type === 'pointerdown' ? 1 : 0 },
      element,
    )
  await act(async () => paintFrame())
}
const saved = () =>
  Object.values(getSavedSceneDocument().nodes).filter(
    (n): n is ConstructionDimensionNode => n.type === tool,
  )
const feature = (
  node: AnyNode,
  featureId: string,
  fallback: number[],
  parameters?: Record<string, number>,
) => ({
  kind: 'feature',
  reference: { nodeId: node.id, featureId, ...(parameters ? { parameters } : {}) },
  fallback,
})
const start = feature(wall, 'wall:start', [0, 0, 0], { t: 0 })
const end = feature(wall, 'wall:end', [4, 0, 0], { t: 0 })
const face = (x: number, side = 'left') =>
  feature(wall, `wall:face:${side}`, [x, 0, side === 'left' ? 0.1 : -0.1], { t: x / 4, height: 0 })
const clean = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'number' ? +v.toFixed(6) : v)))
function placed(
  anchors: unknown[],
  origin: At,
  {
    mode = 'linear',
    chainMode = 'point-to-point',
    direction = [1, 0],
    drawingType = 'floor-plan',
    parentId = level.id,
  }: {
    mode?: string
    chainMode?: string
    direction?: At
    drawingType?: string
    parentId?: typeof level.id
  } = {},
) {
  expect(saved()).toHaveLength(1)
  const node = saved()[0]!
  expect(clean(node)).toEqual({
    object: 'node',
    id: node.id,
    type: tool,
    name:
      mode === 'linear' && chainMode === 'continuous'
        ? 'Continuous Dimension'
        : `${mode.replaceAll('-', ' ')} Dimension`,
    parentId,
    visible: true,
    metadata: {},
    anchors,
    baseline: { origin, direction },
    mode,
    chainMode,
    featureCount: 1,
    showCenterMark: true,
    prefix: '',
    suffix: '',
    textOverride: null,
    datumPolicy: 'centerline',
    terminator: 'architectural-tick',
    textPosition: 'above',
    imperialPrecision: '1/16',
    metricNotation: 'meters',
    extensionStartGap: 0.075,
    extensionOvershoot: 0.12,
    drawingType,
    drawingOverrides: [],
    controllingDimensionId: null,
  })
  expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
  expect(useEditor.getState().mode).toBe('select')
  expect(useEditor.getState().tool).toBeNull()
  return node
}
const pair = [
  [0, 0, 0],
  [4, 0, 0],
]
for (const layout of ['2d', 'split'] as const) {
  test(`${layout}: pick two free points and the offset, select the result and replay one step`, async () => {
    await open({ layout })
    await click([0, 0])
    if (layout === 'split') await view.click([2, 3])
    await click([4, 0])
    expect(saved()).toEqual([])
    const offset: At = [1, layout === '2d' ? -1.25 : 2.5]
    await click(offset)
    const node = placed(pair, offset)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await act(async () => useScene.temporal.getState().undo())
    expect(saved()).toEqual([])
    await act(async () => useScene.temporal.getState().redo())
    expect(saved()).toEqual([node])
  })
  for (const mode of [
    'diameter',
    'radius',
    'center-mark',
    'chord',
    'arc-length',
    'angular',
    'coordinate',
  ]) {
    test(`${layout}: ${mode} from free witnesses`, async () => {
      const chainMode = mode === 'coordinate' ? 'continuous' : 'point-to-point'
      await open({ layout, mode, chain: chainMode })
      await click([0, 0])
      await click([4, 0])
      const three = ['arc-length', 'angular', 'coordinate'].includes(mode)
      if (three) await click([0, 4])
      if (mode === 'coordinate') await view.key('Enter')
      const baseline = ['chord', 'arc-length', 'angular'].includes(mode)
      if (baseline) {
        expect(saved()).toEqual([])
        await click([2, 3])
      }
      placed(three ? [...pair, [0, 0, 4]] : pair, baseline ? [2, 3] : three ? [0, 4] : [4, 0], {
        mode,
        chainMode,
      })
    })
  }
}
for (const mode of ['center-mark', 'chord'])
  test(`one pick on an arc supplies the ${mode} witnesses`, async () => {
    await open({ mode, entries: [arc] })
    await click([2, -1], arc)
    if (mode === 'chord') {
      await click([2, 3])
      placed([feature(arc, 'wall:start', pair[0]!), feature(arc, 'wall:end', pair[1]!)], [2, 3], {
        mode,
      })
    } else
      placed(
        [feature(arc, 'wall:curve:center', [2, 0, 1.5]), feature(arc, 'wall:midpoint', [2, 0, -1])],
        [2, -1],
        { mode, direction: [0, -1] },
      )
  })
test('continuous witnesses prefer the wall over its opening and bind the centerline to a face', async () => {
  await open({ entries: [wall, door], chain: 'continuous' })
  await click([0.04, 0.02])
  await click([0, 0])
  await click([1, 0.1], wall)
  await click([2, 0], door)
  await click([3, -0.1], wall, true)
  await view.doubleClick([4, 0])
  expect(saved()).toEqual([])
  await click([1, -2])
  placed([start, face(1), face(2), face(3, 'right'), end], [1, -2], { chainMode: 'continuous' })
})
test('slab corner, boundary, center and free interior survive as distinct witnesses', async () => {
  await open({ entries: [slab], chain: 'continuous' })
  for (const p of [
    [0, 0],
    [1, 0],
    [2, 2],
    [3, 1],
  ] as At[])
    await click(p, slab)
  await view.key('Enter')
  await click([2, 5])
  placed(
    [
      feature(slab, 'slab:vertex:0', [0, 0, 0], { t: 0 }),
      feature(slab, 'slab:boundary', [1, 0, 0], { t: 0.0625 }),
      feature(slab, 'slab:center', [2, 0, 2], { t: 0 }),
      [3, 0, 1],
    ],
    [2, 5],
    { chainMode: 'continuous' },
  )
})
test('roof above the plan and item without a measurement feature give free points', async () => {
  await open({ entries: [roof, segment, item] })
  await click([0, 3], segment)
  await click([3, 3], item)
  await click([2, 5])
  placed(
    [
      [0, 0, 3],
      [3, 0, 3],
    ],
    [2, 5],
  )
})
for (const snap of ['grid', 'off', 'lines'] as const)
  test(`${snap}: empty space, wall reach and Alt`, async () => {
    await open({ entries: [wall], snap, chain: 'continuous' })
    await click([0.04, 0.02])
    await click([4.04, 0.02])
    await click([3.19, 2.14])
    await click([1.19, 2.14], undefined, true)
    await view.key('Enter')
    await click([1, 3])
    placed(
      [
        ...(snap === 'off'
          ? [
              [0.04, 0, 0.02],
              [4.04, 0, 0.02],
            ]
          : [start, end]),
        snap === 'grid' ? [3, 0, 2] : [3.19, 0, 2.14],
        [1.19, 0, 2.14],
      ],
      [1, 3],
      { chainMode: 'continuous' },
    )
  })
test('Escape backs out of the offset then pops a witness, Backspace removes the last, empty Escape leaves', async () => {
  await open()
  await click([0, 0])
  await click([4, 0])
  await view.key('Escape')
  await view.key('Escape')
  expect(useEditor.getState().tool).toBe(tool)
  await click([3, 0])
  await view.key('Backspace')
  await view.key('Backspace')
  expect(useEditor.getState().tool).toBe(tool)
  await view.key('Escape')
  expect(useEditor.getState().tool).toBeNull()
  expect(saved()).toEqual([])
})
test('a right press, second touch, pointer leave and blur keep the first witness', async () => {
  await open({ entries: [wall] })
  await click([0, 0])
  await view.event('pointerdown', [3, 2], { button: 2, buttons: 2 })
  await view.event('pointerup', [3, 2], { button: 2 })
  await view.event('contextmenu', [3, 2], { button: 2 })
  for (const pointerId of [1, 2])
    await view.event('pointerdown', [1, 1], { pointerId, pointerType: 'touch', buttons: 1 })
  for (const pointerId of [2, 1])
    await view.event('pointercancel', [1, 1], { pointerId, pointerType: 'touch' })
  await view.move([2, 0])
  expect(useWallSnapIndicator.getState().point?.kind).toBe('midpoint')
  await act(async () => {
    view.plan!.dom.dispatchEvent(new view.plan!.dom.Event('blur'))
  })
  expect(useWallSnapIndicator.getState().point).toBeNull()
  await view.event('pointerleave', [1, 3])
  await click([4, 0])
  await click([1, 2])
  placed([start, end], [1, 2])
})
test('the label follows a moved and stretched wall and falls back when unlinked', async () => {
  await open({ entries: [wall] })
  await click([0, 0])
  await click([4, 0])
  await click([2, 2])
  const n = placed([start, end], [2, 2])
  const label = () => svg().querySelector(`[data-node-id="${n.id}"] text`)?.textContent
  expect(label()).toBe('4m')
  await peerEdit((s) => {
    Object.assign(s.nodes[wall.id]!, { start: [1, 1], end: [7, 1] })
  })
  expect(label()).toBe('6m')
  await peerEdit((s) => {
    delete s.nodes[wall.id]
    Object.assign(s.nodes[level.id]!, { children: [n.id] })
  })
  expect(label()).toBe('UNLINKED · 4m')
})
test('an upper storey under a rotated building takes the dimension in its own coordinates', async () => {
  const upper = LevelNode.parse({ parentId: building.id, level: 1 })
  const high = WallNode.parse({ start: [0, 0], end: [4, 0], parentId: upper.id })
  await open({
    entries: [{ ...building, rotation: [0, Math.PI / 2, 0] }, upper, wall, high],
    storeyId: upper.id,
  })
  await click([0, 0])
  await click([4, 0])
  await click([2, 2])
  placed(
    [
      feature(high, 'wall:start', [0, 0, 0], { t: 0 }),
      feature(high, 'wall:end', [4, 0, 0], { t: 0 }),
    ],
    [2, 2],
    { parentId: upper.id },
  )
})
for (const change of ['delete', 'resize', 'undo'])
  test(
    change === 'undo'
      ? 'undo between picks keeps the first witness'
      : `peer ${change} refreshes the reticle before the next click`,
    async () => {
      await open({ entries: [wall] })
      if (change === 'undo')
        await act(async () => useScene.getState().updateNode(wall.id, { end: [6, 0] }))
      await click([0, 0])
      await view.move([4, 0])
      const cursor = () => svg().querySelector('circle[stroke="#22c55e"]')?.getAttribute('cx')
      expect(cursor()).toBe('4')
      if (change === 'undo') await act(async () => useScene.temporal.getState().undo())
      else
        await peerEdit((s) => {
          if (change === 'resize') Object.assign(s.nodes[wall.id]!, { end: [8, 0] })
          else {
            delete s.nodes[wall.id]
            Object.assign(s.nodes[level.id]!, { children: [] })
          }
        })
      if (change === 'delete') {
        expect(cursor()).toBeUndefined()
        expect(svg().querySelector('circle[stroke="#06b6d4"]')?.getAttribute('cx')).toBe('4')
      } else {
        expect(cursor()).toBe('4')
        if (change === 'resize')
          expect(svg().querySelector('circle[stroke="#22c55e"]')?.getAttribute('cy')).toBe('0.1')
      }
      await view.pressHere([4, 0])
      await click([1, 2])
      placed(
        [
          change === 'delete' ? [0, 0, 0] : start,
          change === 'delete'
            ? [4, 0, 0]
            : change === 'resize'
              ? feature(wall, 'wall:face:left', [4, 0, 0.1], { t: 0.5, height: 0 })
              : end,
        ],
        [1, 2],
      )
    },
  )
test('2,000 nodes: one dimension hover', async () => {
  const items = Array.from({ length: 1996 }, (_, i) =>
    ItemNode.parse({
      parentId: level.id,
      asset: boxAsset,
      position: [10 + (i % 50), 0, 10 + Math.floor(i / 50)],
    }),
  )
  await open({ entries: [wall, ...items] })
  const nodes = useScene.getState().nodes
  expect(Object.keys(nodes)).toHaveLength(2000)
  const scans = spyOn(Object, 'values')
  const picks = spyOn(nodeRegistry.forNode(wall)!.measurement!, 'features')
  const writes = [0, 0, 0, 0, 0]
  const stop = [useScene, useViewer, useEditor, useWallSnapIndicator, useAlignmentGuides].map(
    (s, i) =>
      s.subscribe(() => {
        writes[i]!++
      }),
  )
  try {
    for (const x of [1, 1.1]) {
      await view.move([x, 0])
      expect(scans.mock.calls.filter(([n]) => n === nodes)).toHaveLength(1)
      expect(picks).toHaveBeenCalledTimes(1)
      expect(writes).toEqual([0, 0, 0, 1, 0])
      scans.mockClear()
      picks.mockClear()
      writes.fill(0)
    }
  } finally {
    scans.mockRestore()
    picks.mockRestore()
    for (const off of stop) off()
  }
}, 20000)
test('drag saved baseline and witness', async () => {
  await open()
  await click([0, 0])
  await click([4, 0])
  await click([2, 2])
  const n = placed(pair, [2, 2])
  const handles = () => [
    ...svg().querySelectorAll(`[data-node-id="${n.id}"] circle[pointer-events="all"]`),
  ]
  const drag = async (at: At, to: At) => {
    const handle = handles().find(
      (e) => Number(e.getAttribute('cx')) === at[0] && Number(e.getAttribute('cy')) === at[1],
    )
    expect(handle).toBeTruthy()
    await view.plan!.event('pointerdown', at, { buttons: 1 }, handle!)
    await view.move(to, { buttons: 1, altKey: true })
    await view.event('pointerup', to, { altKey: true })
  }
  await drag([2, 2], [2, -1])
  expect(placed(pair, [2, -1]).id).toBe(n.id)
  await drag([4, 0], [5, 0])
  expect(placed([pair[0], [5, 0, 0]], [2, -1]).id).toBe(n.id)
})
test('keyboard undo between witnesses', async () => {
  await open({ entries: [wall] })
  await act(async () => useScene.getState().updateNode(wall.id, { end: [6, 0] }))
  await click([0, 0])
  await view.key('z', { metaKey: true, code: 'KeyZ' })
  expect(useEditor.getState().tool).toBeNull()
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  expect(saved()).toEqual([])
})
for (const scale of [50, 100, 200])
  test(`dimension endpoint reach at ${scale} px/m`, async () => {
    await open({ entries: [wall] })
    Object.assign(view.plan!.dom.SVGGraphicsElement.prototype, {
      getScreenCTM: () => ({
        a: scale,
        b: 0,
        c: 0,
        d: scale,
        e: 0,
        f: 0,
        inverse: () => ({ scale: 1 / scale }),
      }),
    })
    await view.move([0, 0], { clientX: -0.39 * scale })
    expect(useWallSnapIndicator.getState().point).toBeNull()
    await view.click([0, 0], { clientX: -0.37 * scale })
    await view.click([0, 0], { clientX: 4 * scale })
    await view.click([0, 0], { clientX: scale, clientY: 2 * scale })
    placed([start, end], [1, 2])
  })
test('after Escape at the baseline, the next click replaces the last witness', async () => {
  await open()
  await click([0, 0])
  await click([4, 0])
  await view.key('Escape')
  await click([3, 0])
  await view.key('Enter')
  await click([1, 2])
  placed([pair[0], [3, 0, 0]], [1, 2])
})
test('a diagonal and a free baseline retain their direction and signed displacement', async () => {
  await open()
  await click([1, 1])
  await click([4, 5])
  await click([5, 3])
  placed(
    [
      [1, 0, 1],
      [4, 0, 5],
    ],
    [5, 3],
    { direction: [0.6, 0.8] },
  )
})
test('a centerline crossing wins over a nearby face', async () => {
  const cross = WallNode.parse({ parentId: level.id, start: [1, -2], end: [1, 3], thickness: 0.2 })
  await open({ entries: [wall, cross] })
  await view.move([1.06, 0.06])
  expect(useWallSnapIndicator.getState().point).toMatchObject({ kind: 'intersection', x: 1, z: 0 })
  await click([1.06, 0.06])
  await click([4, 0])
  await click([2, 2])
  placed([face(1), end], [2, 2])
})
for (const snap of ['lines', 'off'] as const)
  test(`${snap} with Alt: directly hitting a wall still associates its face`, async () => {
    await open({ entries: [wall], snap })
    await click([1.13, 0.07], wall, true)
    await click([3.13, 0.07], wall, true)
    await click([0, 1.23], undefined, true)
    placed([face(1.13), face(3.13)], [0, 1.23])
  })
test('a zone supplies named corners in the plan', async () => {
  const zone = ZoneNode.parse({ parentId: level.id, polygon: slab.polygon, name: 'Room' })
  await open({ entries: [zone] })
  await act(async () => useViewer.setState({ showZones: true }))
  await click([0, 0], zone)
  await click([4, 0], zone)
  await click([1, 2])
  placed(
    [
      feature(zone, 'zone:vertex:0', pair[0]!, { t: 0 }),
      feature(zone, 'zone:vertex:1', pair[1]!, { t: 0 }),
    ],
    [1, 2],
  )
})
test('a ceiling above the plan is out of reach for a witness', async () => {
  const ceiling = CeilingNode.parse({ parentId: level.id, polygon: slab.polygon, height: 3 })
  await open({ entries: [ceiling] })
  await click([0, 0], ceiling)
  await click([4, 0], ceiling)
  await click([1, 2])
  placed(pair, [1, 2])
})
test('the site plan owns its dimension on a lot with setbacks', async () => {
  await open({ entries: [{ ...site, setbacks: { front: 1, side: 1, rear: 1 } }] })
  await act(async () => useDrawingView.getState().setDrawingType('site-plan'))
  await click([0, 0])
  await click([4, 0])
  await click([1, 2])
  placed(pair, [1, 2], { drawingType: 'site-plan' })
})

for (const key of ['Alt', 'Shift', 'Control', 'Meta'])
  test(`a still click takes the point after ${key} changes snapping`, async () => {
    await open({ mode: 'diameter', snap: key === 'Shift' ? 'lines' : 'grid' })
    await view.click([1, 2])
    await view.move([3.19, 2])
    await view.key(key)
    if (key !== 'Alt')
      await act(async () => view.plan!.press(view.plan!.keyEvent('keyup', key, {})))
    await view.pressHere([3.19, 2], { altKey: key === 'Alt' })
    expect(saved()[0]?.anchors[1]).toEqual([
      key === 'Alt' ? 3.19 : key === 'Shift' ? 3 : 3.25,
      0,
      2,
    ])
  })

test('Alt on the last double click adds the free point and finishes the chain', async () => {
  await open({ mode: 'coordinate', chain: 'continuous', snap: 'grid' })
  await view.click([1, 2])
  await view.move([3.19, 2])
  await view.doubleClick([3.19, 2], { altKey: true })
  expect(saved()[0]?.anchors).toEqual([
    [1, 0, 2],
    [3.19, 0, 2],
  ])
})
