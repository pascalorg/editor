import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  DoorNode,
  getDoorOpeningSize,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { doorTypeFields, slidingStyleChange } from '@pascal-app/core/building'
import { useFloorplanMode } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { inspectorRows, row, sectionsOf } from '../__tests__/inspector-rows'
import { doorInspector } from './inspector'
import { doorParametrics } from './parametrics'

function select(door: DoorNode) {
  useScene.setState({ nodes: { [door.id]: door } as Record<AnyNodeId, AnyNode>, materials: {} })
  useViewer.getState().setSelection({ selectedIds: [door.id] })
}
const live = (id: string) => useScene.getState().nodes[id as AnyNodeId] as DoorNode
const rows = () => inspectorRows(doorParametrics)
const at = (key: string) => row(rows(), key)
const shown = (key: string) => rows().some((entry) => entry.key === key)

test('the handle style shows Lever on a saved door and stores each pick, Lever included', () => {
  select(DoorNode.parse({ id: 'door_style', doorType: 'hinged' }))
  expect(at('handleStyle').value).toBe('lever')
  expect(at('handleStyle').field.options).toEqual(['lever', 'lever-curved', 'knob', 'bar', 'plate'])
  at('handleStyle').set('knob')
  expect(live('door_style').handleStyle).toBe('knob')
  expect(at('handleStyle').value).toBe('knob')
  at('handleStyle').set('lever')
  expect(live('door_style').handleStyle).toBe('lever')
})

test('the handle style goes with the handle', () => {
  select(DoorNode.parse({ id: 'door_nohandle', doorType: 'hinged', handle: false }))
  expect(shown('handleStyle')).toBe(false)
})

test('the hardware finish row shows and paints the hardware slot, with the handle off too', () => {
  select(
    DoorNode.parse({
      id: 'door_finish',
      doorType: 'hinged',
      handle: false,
      slots: { hardware: 'library:metal-black' },
    }),
  )
  expect(at('hardwareFinish')).toMatchObject({ kind: 'material', value: 'library:metal-black' })
  expect(at('hardwareFinish').field.paintRole).toBe('hardware')
})

test('size comes right after the type and style, then position', () => {
  select(DoorNode.parse({ id: 'door_order', doorType: 'hinged' }))
  expect(sectionsOf(rows())).toEqual([
    'Type',
    'Style',
    'Dimensions',
    'Position',
    'Segments',
    'Top shape',
    'Swing',
    'Frame',
    'Threshold',
    'Hardware',
  ])
})

test('a swing door opens to an angle shown in degrees and stored in radians', () => {
  for (const doorType of ['hinged', 'double', 'french'] as const) {
    select(DoorNode.parse({ id: 'door_swing', doorType }))
    expect(at('swingAngle').field).toMatchObject({ unit: 'rad', max: Math.PI / 2 })
  }
  at('swingAngle').set(Math.PI / 4)
  expect(live('door_swing').swingAngle).toBeCloseTo(Math.PI / 4)
})

test('the hinge side places the handle: no handle side row', () => {
  select(DoorNode.parse({ id: 'door_handle_side', doorType: 'hinged' }))
  expect(shown('handleSide')).toBe(false)
  at('hingesSide').set('right')
  expect(live('door_handle_side')).toMatchObject({ hingesSide: 'right', handleSide: 'left' })
})

test('a centered handle stays centered when the hinges change side, and goes back to the free edge', () => {
  select(DoorNode.parse({ id: 'door_center', doorType: 'hinged' }))
  expect(at('handlePlace').value).toBe('edge')
  at('handlePlace').set('center')
  expect(live('door_center').handleSide).toBe('center')
  at('hingesSide').set('right')
  expect(live('door_center')).toMatchObject({ hingesSide: 'right', handleSide: 'center' })
  at('handlePlace').set('edge')
  expect(live('door_center')).toMatchObject({ hingesSide: 'right', handleSide: 'left' })
  // Two leaves carry their handles at the meeting stiles.
  select(DoorNode.parse({ id: 'door_center', doorType: 'double' }))
  expect(shown('handlePlace')).toBe(false)
})

test('a round door shows no style, segments or threshold', () => {
  select(DoorNode.parse({ id: 'door_round', doorType: 'hinged' }))
  at('openingShape').set('circle')
  expect(live('door_round').openingShape).toBe('circle')
  expect(at('openingShape').value).toBe('circle')
  const titles = sectionsOf(rows())
  for (const hidden of ['Style', 'Segments', 'Threshold']) expect(titles).not.toContain(hidden)
  for (const kept of ['Dimensions', 'Top shape', 'Swing', 'Frame', 'Hardware'])
    expect(titles).toContain(kept)
  const door = live('door_round')
  const context = { sceneApi: createSceneApi(useScene), subId: null, select: () => {} }
  expect(doorInspector.actions?.(door, context)).toEqual([])
  expect(doorInspector.actions?.({ ...door, openingShape: 'arch' }, context)).toHaveLength(1)
})

test('a segment panel can be recessed as well as raised, to the 12 mm the leaf carves', () => {
  const door = DoorNode.parse({ id: 'door_depth', doorType: 'hinged' })
  const segment = door.segments.findIndex((s) => s.type === 'panel')
  select(door)
  const key = `segments/${segment}/panelDepth`
  expect(at(key).field).toMatchObject({ min: -0.012, max: 0.012, step: 0.001 })
  at(key).set(-0.006)
  expect(live('door_depth').segments[segment]!.panelDepth).toBe(-0.006)
})

test('pocket, sliding, folding and barn doors show only the hardware finish', () => {
  for (const doorType of ['pocket', 'sliding', 'folding', 'barn'] as const) {
    select(DoorNode.parse({ id: 'door_slide_hw', doorType }))
    expect(
      rows()
        .filter((r) => r.section === 'Hardware')
        .map((r) => r.kind),
    ).toEqual(['material'])
  }
  select(DoorNode.parse({ id: 'door_garage_hw', doorType: 'garage-sectional' }))
  expect(sectionsOf(rows())).not.toContain('Hardware')
})

test('a swing door takes sidelights and a transom; 0 is none', () => {
  select(DoorNode.parse({ id: 'door_lights', doorType: 'hinged' }))
  expect(at('sidelightLeft').field.max).toBe(0.6)
  at('sidelightLeft').set(0.35)
  expect(live('door_lights').sidelightLeft).toBe(0.35)
  at('sidelightRight').set(0.3)
  expect(live('door_lights').sidelightRight).toBe(0.3)
  at('transomHeight').set(0.4)
  expect(live('door_lights').transomHeight).toBe(0.4)
  at('sidelightLeft').set(0)
  expect(live('door_lights').sidelightLeft).toBeUndefined()

  for (const doorType of ['sliding', 'pocket', 'folding'] as const) {
    select(DoorNode.parse({ id: 'door_nolights', doorType }))
    expect(shown('sidelightLeft')).toBe(false)
    expect(shown('transomHeight')).toBe(false)
  }
})

test('a sliding door picks a patio or bypass layout of two to four panels', () => {
  select(DoorNode.parse({ id: 'door_sliding', doorType: 'sliding', leafCount: 2 }))
  expect(at('slidingStyle').value).toBe('patio')
  at('slidingStyle').set('bypass')
  expect(live('door_sliding').slidingStyle).toBe('bypass')
  expect(at('panels').field.options).toEqual(['2', '3', '4'])
  at('panels').set('4')
  expect(live('door_sliding').leafCount).toBe(4)

  // Pocket and barn doors have one leaf: no layout, no panel count.
  for (const doorType of ['pocket', 'barn'] as const) {
    select(DoorNode.parse({ id: 'door_single_slide', doorType }))
    expect(shown('slidingStyle')).toBe(false)
    expect(shown('panels')).toBe(false)
  }
})

test('a folding door folds 2, 4, 6 or 8 panels', () => {
  select(DoorNode.parse({ id: 'door_folding', doorType: 'folding', leafCount: 4 }))
  expect(at('panels').field.options).toEqual(['2', '4', '6', '8'])
  expect(at('panels').value).toBe('4')
  at('panels').set('8')
  expect(live('door_folding').leafCount).toBe(8)
})

test('segments keep their sum: height and columns trade with a neighbour, each segment its own', () => {
  const door = DoorNode.parse({ id: 'door_segments', doorType: 'hinged' })
  const segment = { ...door.segments[0]!, columnRatios: [1] }
  select({
    ...door,
    segments: [
      { ...segment, heightRatio: 1 },
      { ...segment, heightRatio: 1 },
      { ...segment, heightRatio: 2 },
    ],
  })
  expect(at('segments/2/height').value).toBe(50)
  at('segments/0/height').set(40)
  expect(live(door.id).segments.map((s) => s.heightRatio)).toEqual([0.4, expect.closeTo(0.1), 0.5])

  at('segments/1/columns').set(2)
  at('segments/1/column/0').set(30)
  expect(live(door.id).segments.map((s) => s.columnRatios)).toEqual([
    [1],
    [0.3, expect.closeTo(0.7)],
    [1],
  ])
  expect(shown('segments/0/column/0')).toBe(false)
})

test('a garage door keeps to garage types, and going back to a door hangs a leaf', () => {
  select(DoorNode.parse({ id: 'door_modes', doorType: 'hinged' }))
  expect(at('doorType').field.presets.map((p: { id: string }) => p.id)).not.toContain(
    'garage-rollup',
  )
  at('mode').set('garage')
  expect(live('door_modes')).toMatchObject({ doorType: 'garage-sectional', openingKind: 'door' })
  at('doorType').set('garage-rollup')
  expect(live('door_modes').doorType).toBe('garage-rollup')
  at('mode').set('door')
  expect(live('door_modes').doorType).toBe('hinged')
  at('mode').set('opening')
  expect(live('door_modes').openingKind).toBe('opening')
  expect(sectionsOf(rows())).toEqual(['Type', 'Dimensions', 'Position', 'Opening shape'])
})

test('a wider preset explains why it cannot fit at the current station', () => {
  const wall = WallNode.parse({
    id: 'wall_short',
    start: [0, 0],
    end: [4, 0],
    children: ['door_edge'],
  })
  const door = DoorNode.parse({
    id: 'door_edge',
    parentId: wall.id,
    wallId: wall.id,
    position: [0.55, 1, 0],
  })
  useScene.setState({ nodes: { [door.id]: door, [wall.id]: wall } })
  useViewer.getState().setSelection({ selectedIds: [door.id] })
  const presets = at('doorType').field.presets
  expect(presets.find((p: { id: string }) => p.id === 'double').unavailable.message).toContain(
    'wall',
  )
  expect(presets.find((p: { id: string }) => p.id === 'hinged').unavailable).toBeUndefined()
})

test('an automatic sliding layout sizes the door, shows its side panels and its own panel counts', () => {
  select(DoorNode.parse({ id: 'door_auto', doorType: 'sliding', leafCount: 2 }))
  expect(at('slidingStyle').field.options).toEqual(['patio', 'bypass', 'single', 'bi-parting'])
  at('slidingStyle').set('bi-parting')
  expect(live('door_auto')).toMatchObject({
    slidingStyle: 'bi-parting',
    leafCount: 2,
    width: 1.1,
    sidelightLeft: 0.6,
    sidelightRight: 0.6,
    handle: false,
  })
  expect(at('panels').field.options).toEqual(['2', '4', '6'])
  // Both sides move: no direction row.
  expect(shown('slideDirection')).toBe(false)
  // A side panel may be as wide as the leaf parking behind it; the transom keeps its cap.
  expect(at('sidelightLeft').field.max).toBeCloseTo(1.13)
  expect(at('transomHeight').field.max).toBe(0.6)
  at('transomHeight').set(0.3)
  expect(live('door_auto').transomHeight).toBe(0.3)

  at('slidingStyle').set('single')
  expect(live('door_auto')).toMatchObject({ slidingStyle: 'single', leafCount: 1 })
  expect(at('sidelightLeft').value).toBeCloseTo(1.03)
  expect(at('sidelightLeft').field.max).toBeCloseTo(1.03)
  // The side panel goes with the leaf that parks behind it.
  expect(at('slideDirection').value).toBe('left')
  at('slideDirection').set('right')
  expect(live('door_auto').sidelightLeft).toBeUndefined()
  expect(live('door_auto').sidelightRight).toBeCloseTo(1.03)

  at('slidingStyle').set('patio')
  expect(live('door_auto')).toMatchObject({ slidingStyle: 'patio', leafCount: 2 })
  expect(live('door_auto').sidelightRight).toBeUndefined()
  expect(at('panels').field.options).toEqual(['2', '3', '4'])
  expect(shown('sidelightLeft')).toBe(false)
})

/** A 2 m patio door centred at `x` on a wall `end` long, with these windows (centre, width) beside it. */
function onWall(x: number, end: number, windows: [number, number][] = [], fields = {}) {
  const wall = WallNode.parse({
    id: 'wall_layout',
    start: [0, 0],
    end: [end, 0],
    children: ['door_layout', ...windows.map((_, i) => `window_${i}`)],
  })
  const on = { parentId: wall.id, wallId: wall.id }
  const door = DoorNode.parse({
    id: 'door_layout',
    ...on,
    position: [x, 1.05, 0],
    doorType: 'sliding',
    width: 1.8,
    height: 2.1,
    leafCount: 2,
    ...fields,
  })
  const beside = windows.map(([at, width], i) =>
    WindowNode.parse({ id: `window_${i}`, ...on, position: [at, 1.5, 0], width, height: 1 }),
  )
  useScene.setState({
    nodes: Object.fromEntries([wall, door, ...beside].map((node) => [node.id, node])),
    materials: {},
  } as never)
  useViewer.getState().setSelection({ selectedIds: [door.id] })
  useFloorplanMode.getState().dismissNotice()
}
const notice = () => useFloorplanMode.getState().notice?.message
/** Where the cutout runs along the wall, side panels included. */
const cutout = () => {
  const door = live('door_layout')
  const { width, leafOffsetX } = getDoorOpeningSize(door)
  const centre = door.position[0] - leafOffsetX
  return [centre - width / 2, centre + width / 2] as const
}

test('a layout wider than the door has room for where it stands slides it along its wall', () => {
  for (const [x, layout] of [
    [1, 'bi-parting'],
    [3, 'bi-parting'],
    [1, 'single'],
  ] as const) {
    onWall(x, 4)
    at('slidingStyle').set(layout)
    expect(live('door_layout').slidingStyle).toBe(layout)
    const [left, right] = cutout()
    expect(left).toBeGreaterThanOrEqual(-1e-6)
    expect(right).toBeLessThanOrEqual(4 + 1e-6)
    expect(notice()).toBeUndefined()
  }
  // One that fits where it stands stays there.
  onWall(2, 4)
  at('slidingStyle').set('bi-parting')
  expect(live('door_layout').position[0]).toBe(2)
})

test('a wider layout slides clear of what stands beside it, the shortest way', () => {
  onWall(2, 8, [[3.4, 0.8]])
  at('slidingStyle').set('bi-parting')
  expect(live('door_layout').slidingStyle).toBe('bi-parting')
  expect(cutout()[1]).toBeLessThanOrEqual(3 + 1e-6)
  expect(live('door_layout').position[0]).toBeCloseTo(3 - 2.3 / 2)

  // A panel count writes a new size just as a layout does.
  onWall(1.2, 8, [], {
    slidingStyle: 'bi-parting',
    width: 1.1,
    sidelightLeft: 0.6,
    sidelightRight: 0.6,
  })
  at('panels').set('6')
  expect(live('door_layout')).toMatchObject({ slidingStyle: 'telescopic-bi-parting', leafCount: 6 })
  expect(cutout()[0]).toBeGreaterThanOrEqual(-1e-6)
})

test('a layout its wall has no room for is refused, and says so', () => {
  for (const [end, windows] of [
    // Too short for 2.3 m, and long enough but taken by a window.
    [2, []],
    [
      4,
      [
        [3.2, 0.8],
        [0.5, 0.4],
      ],
    ],
  ] as [number, [number, number][]][]) {
    onWall(end === 2 ? 1 : 1.6, end, windows)
    const before = live('door_layout')
    at('slidingStyle').set('bi-parting')
    expect(live('door_layout')).toBe(before)
    expect(notice()).toContain('has no room')
  }
})

test('a telescopic door is a single or bi-parting layout with more panels', () => {
  select(DoorNode.parse({ id: 'door_tele', doorType: 'sliding', leafCount: 2 }))
  at('slidingStyle').set('single')
  expect(at('panels').field.options).toEqual(['1', '2', '3'])
  expect(at('panels').value).toBe('1')

  at('panels').set('3')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'telescopic', leafCount: 3, width: 1.5 })
  // Still the single layout, sliding one way.
  expect(at('slidingStyle').value).toBe('single')
  expect(at('slideDirection').value).toBe('left')
  expect(at('panels').value).toBe('3')
  // Picking the layout it already has keeps its leaves.
  at('slidingStyle').set('single')
  expect(live('door_tele').leafCount).toBe(3)
  at('panels').set('2')
  expect(live('door_tele')).toMatchObject({
    slidingStyle: 'telescopic',
    leafCount: 2,
    width: 1.2,
    sidelightLeft: 0.7,
  })
  at('panels').set('1')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'single', leafCount: 1 })

  at('slidingStyle').set('bi-parting')
  at('panels').set('6')
  expect(live('door_tele')).toMatchObject({
    slidingStyle: 'telescopic-bi-parting',
    leafCount: 6,
    width: 2.4,
    sidelightLeft: 0.5,
    sidelightRight: 0.5,
  })
  expect(at('slidingStyle').value).toBe('bi-parting')
  expect(shown('slideDirection')).toBe(false)
  at('panels').set('4')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'telescopic-bi-parting', leafCount: 4 })
  at('panels').set('2')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'bi-parting', leafCount: 2 })
})

test('an automatic door picks its operator, mounting and floor guide', () => {
  select(DoorNode.parse({ id: 'door_operator', doorType: 'sliding', leafCount: 2 }))
  // Patio and bypass doors have none of these rows.
  for (const key of ['operator', 'mounting', 'floorGuide']) expect(shown(key)).toBe(false)

  at('slidingStyle').set('bi-parting')
  // The automatic layout comes with an exposed operator in the reveal, on guide pins.
  expect(live('door_operator').operator).toBe('exposed')
  expect(at('operator').value).toBe('exposed')
  expect(at('mounting').value).toBe('reveal')
  expect(at('floorGuide').value).toBe('pins')
  expect(at('operatorHeight')).toMatchObject({ value: 0.15, field: { min: 0.05, max: 0.5 } })
  at('operatorHeight').set(0.2)
  expect(live('door_operator').operatorHeight).toBe(0.2)

  at('operator').set('flush')
  expect(live('door_operator').operator).toBe('flush')
  expect(shown('operatorHeight')).toBe(false)
  at('operator').set('none')
  expect(live('door_operator').operator).toBeUndefined()
  expect(at('operator').value).toBe('none')

  // Overlap and offset are the face mounting's.
  expect(shown('mountingOverlap')).toBe(false)
  at('mounting').set('face')
  expect(live('door_operator').mounting).toBe('face')
  expect(at('mountingOverlap')).toMatchObject({ value: 0.05, field: { min: 0, max: 0.3 } })
  at('mountingOverlap').set(0.08)
  expect(at('mountingOffset')).toMatchObject({ value: 0.02, field: { min: 0, max: 0.2 } })
  at('mountingOffset').set(0.04)
  expect(live('door_operator')).toMatchObject({ mountingOverlap: 0.08, mountingOffset: 0.04 })

  at('floorGuide').set('track')
  expect(live('door_operator').floorGuide).toBe('track')

  // Back to patio: the automatic fields go with the layout.
  at('slidingStyle').set('patio')
  for (const field of ['operator', 'mounting', 'floorGuide'] as const)
    expect(live('door_operator')[field]).toBeUndefined()
})

test('an automatic door shows its clear width fully open, read only', () => {
  select(
    DoorNode.parse({
      id: 'door_clear',
      doorType: 'sliding',
      slidingStyle: 'single',
      leafCount: 1,
      slideDirection: 'right',
      frameThickness: 0.02,
      width: 1,
      sidelightRight: 0.6,
      operationState: 0.3,
    }),
  )
  // getDoorClearSpan at t = 1, whatever the slider shows: 0.96 m less the 0.41 m left in it.
  expect(at('clearWidth')).toMatchObject({ value: '0.55m', field: { readOnly: true } })
  expect(at('operationState').value).toBe(30)
  useScene.getState().updateNode('door_clear' as AnyNodeId, { sidelightRight: 1.1 })
  expect(at('clearWidth').value).toBe('0.96m')
  // Patio and swing doors show none.
  for (const doorType of ['sliding', 'hinged'] as const) {
    select(DoorNode.parse({ id: 'door_no_clear', doorType, leafCount: 2 }))
    expect(shown('clearWidth')).toBe(false)
  }
})

const AUTOMATIC = [
  ['single', 1],
  ['bi-parting', 2],
  ['telescopic', 2],
  ['telescopic', 3],
  ['telescopic-bi-parting', 4],
  ['telescopic-bi-parting', 6],
] as const

test('every automatic layout edits its leaves in the Segments section, as a swing door does', () => {
  for (const [style, count] of AUTOMATIC) {
    const sliding = DoorNode.parse({ id: 'door_auto_segments', ...doorTypeFields('sliding') })
    select(DoorNode.parse({ ...sliding, ...slidingStyleChange(sliding, style, count) }))
    // The layout's own look is all glass, its card pressed.
    expect(at('style').value).toBe('all-glass')
    at('segments/0/type').set('panel')
    expect(live('door_auto_segments').segments[0]!.type).toBe('panel')
    at('segments/0/columns').set(3)
    expect(live('door_auto_segments').segments[0]!.columnRatios).toHaveLength(3)
    expect(live('door_auto_segments').leafCount).toBe(count)
  }
})

test('every automatic layout toggles its pull in the hardware; patio and bypass do not', () => {
  for (const [style, count] of AUTOMATIC) {
    const sliding = DoorNode.parse({ id: 'door_auto_pull', ...doorTypeFields('sliding') })
    select(DoorNode.parse({ ...sliding, ...slidingStyleChange(sliding, style, count) }))
    // An automatic layout comes without one; the toggle adds it.
    expect(at('handle').value).toBe(false)
    expect(shown('handleHeight')).toBe(false)
    at('handle').set(true)
    at('handleHeight').set(1.1)
    expect(live('door_auto_pull')).toMatchObject({ handle: true, handleHeight: 1.1 })
    // A flush pull has no lever or knob to pick, and no closer or panic bar.
    for (const key of ['handleStyle', 'doorCloser', 'panicBar']) expect(shown(key)).toBe(false)
    at('handle').set(false)
    expect(shown('handleHeight')).toBe(false)
  }
  for (const style of ['patio', 'bypass'] as const) {
    const sliding = DoorNode.parse({ id: 'door_inline_pull', ...doorTypeFields('sliding') })
    select(DoorNode.parse({ ...sliding, ...slidingStyleChange(sliding, style, 2) }))
    expect(shown('handle')).toBe(false)
  }
})

test('an operator its wall has no room for over the door is refused', () => {
  const wall = WallNode.parse({
    id: 'wall_low',
    start: [0, 0],
    end: [6, 0],
    height: 2.2,
    children: ['door_boxed'],
  })
  const sliding = DoorNode.parse({
    ...doorTypeFields('sliding'),
    id: 'door_boxed',
    parentId: wall.id,
    wallId: wall.id,
    position: [3, 1.05, 0],
    height: 2.1,
  })
  const door = DoorNode.parse({
    ...sliding,
    ...slidingStyleChange(sliding, 'bi-parting', 2),
    operator: 'flush',
  })
  useScene.setState({ nodes: { [door.id]: door, [wall.id]: wall } })
  useViewer.getState().setSelection({ selectedIds: [door.id] })
  at('operator').set('exposed')
  expect(live('door_boxed').operator).toBe('flush')
  at('operator').set('hidden')
  expect(live('door_boxed').operator).toBe('hidden')
})

test('a new height grows a door from the floor it stands on', () => {
  select(DoorNode.parse({ id: 'door_upper', position: [2, 3.5, 0], height: 2 }))
  at('height').set(2.2)
  expect(live('door_upper')).toMatchObject({ height: 2.2, position: [2, 3.6, 0] })
})
