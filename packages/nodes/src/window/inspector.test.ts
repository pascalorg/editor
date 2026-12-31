import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeId, useScene, WallNode, WindowNode } from '@pascal-app/core'
import { useFloorplanMode } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { inspectorRows, row, sectionsOf } from '../__tests__/inspector-rows'
import { windowParametrics } from './parametrics'

let restoreViewer: ReturnType<typeof useViewer.getState>
let restoreScene: ReturnType<typeof useScene.getState>
beforeEach(() => {
  restoreViewer = useViewer.getState()
  restoreScene = useScene.getState()
  useViewer.setState({ unit: 'metric' })
})
afterEach(() => {
  useViewer.setState(restoreViewer)
  useScene.setState(restoreScene)
})

const INCH = 0.0254

function select(window: Partial<WindowNode>, wall: Partial<WallNode> = {}) {
  const host = WallNode.parse({ id: 'wall_host', start: [0, 0], end: [6, 0], ...wall })
  const node = WindowNode.parse({
    id: 'window_panel',
    parentId: host.id,
    wallId: host.id,
    position: [3, 1.2, 0],
    ...window,
  })
  host.children = [node.id]
  useScene.getState().setScene({ [host.id]: host, [node.id]: node }, [host.id])
  useViewer.getState().setSelection({ selectedIds: [node.id] })
}
const live = () => useScene.getState().nodes['window_panel' as AnyNodeId] as WindowNode
const rows = () => inspectorRows(windowParametrics)
const at = (key: string) => row(rows(), key)
const shown = (key: string) => rows().some((entry) => entry.key === key)
const has = (section: string) => sectionsOf(rows()).includes(section)

test('casement, awning and hopper sashes take a handle, on until turned off', () => {
  select({ windowType: 'casement' })
  expect(at('windowHandle').value ?? at('windowHandle').field.default).toBe(true)
  at('windowHandle').set(false)
  expect(live().windowHandle).toBe(false)
  expect(at('windowHandle').value).toBe(false)

  for (const windowType of ['awning', 'hopper'] as const) {
    select({ windowType })
    expect(has('Hardware')).toBe(true)
  }
  for (const windowType of ['fixed', 'double-hung', 'sliding'] as const) {
    select({ windowType })
    expect(has('Hardware')).toBe(false)
  }
})

test('an operable window divides each sash only once asked; a fixed window keeps its grid', () => {
  select({ windowType: 'double-hung' })
  expect(at('sashGrid').value).not.toBe(true)
  expect(shown('columns')).toBe(false)
  at('sashGrid').set(true)
  expect(live().sashGrid).toBe(true)
  expect(at('columns').value).toBe(1)

  select({ windowType: 'fixed' })
  expect(shown('sashGrid')).toBe(false)
  expect(at('columns').value).toBe(1)

  // A curved casement draws no sash grid, so it offers none.
  select({ windowType: 'casement', openingShape: 'arch' })
  expect(has('Grid')).toBe(false)
})

test('a size its wall has no room for is refused, and says so', () => {
  select({ width: 1 })
  useFloorplanMode.getState().dismissNotice()
  const before = live()
  at('width').set(9)
  expect(live()).toBe(before)
  expect(useFloorplanMode.getState().notice?.message).toContain('has no room for this window')
  useFloorplanMode.getState().dismissNotice()
  at('width').set(1.5)
  expect(live().width).toBe(1.5)
  expect(useFloorplanMode.getState().notice).toBeNull()
})

test('columns and rows keep their sum: one trades with its neighbour', () => {
  select({ windowType: 'fixed' })
  at('columns').set(3)
  at('columnRatios/0').set(50)
  expect(live().columnRatios).toEqual([0.5, expect.closeTo(1 / 6), expect.closeTo(1 / 3)])
  at('rows').set(2)
  // The last one trades with the one before it.
  at('rowRatios/1').set(70)
  expect(live().rowRatios).toEqual([expect.closeTo(0.3), 0.7])
  expect(at('rowRatios/1').value).toBe(70)
})

test('the sill section turns the inside sill on', () => {
  select({ windowType: 'fixed' })
  expect(at('sillInterior').value).not.toBe(true)
  at('sillInterior').set(true)
  expect(live().sillInterior).toBe(true)
})

test('shutters: a style, then a width that defaults to half the window and stays in range', () => {
  select({ windowType: 'fixed', width: 1.6 })
  expect(at('shutters').value).toBe('none')
  expect(shown('shutterWidth')).toBe(false)
  at('shutters').set('louvered')
  expect(live().shutters).toBe('louvered')

  expect(at('shutterWidth').value).toBe(0.8)
  expect(at('shutterWidth').field).toMatchObject({ unit: 'm', min: 0.15, max: 1.6 })
  at('shutterWidth').set(0.4)
  expect(live().shutterWidth).toBe(0.4)
  expect(at('shuttersFinish').field.paintRole).toBe('shutters')

  // In inches on an imperial plan; the row still writes metres.
  useViewer.setState({ unit: 'imperial' })
  expect(at('shutterWidth').field.unit).toBe('in')
  expect(at('shutterWidth').field.step).toBeCloseTo(0.5 * INCH)
})

test('a single shutter defaults to the full window width', () => {
  select({ windowType: 'fixed', width: 1.6, shutters: 'panel', shutterSides: 'left' })
  expect(at('shutterWidth').value).toBe(1.6)
  select({ windowType: 'fixed', width: 1.6, shutters: 'panel', shutterSides: 'both' })
  expect(at('shutterWidth').value).toBe(0.8)
})

test('no shutters where casing has nowhere to go', () => {
  select({ windowType: 'fixed' }, { wallType: 'curtain' })
  expect(has('Shutters')).toBe(false)
  select({
    windowType: 'fixed',
    corner: { end: 'end', partnerId: 'window_other', post: 'none' },
  })
  expect(has('Shutters')).toBe(false)
})

test('size comes right after the type, then position; hardware after the trim', () => {
  select({ windowType: 'casement' })
  expect(sectionsOf(rows())).toEqual([
    'Type',
    'Window type',
    'Dimensions',
    'Position',
    'Grid',
    'Top shape',
    'Swing',
    'Frame',
    'Sill',
    'Casing',
    'Shutters',
    'Hardware',
  ])
})

test('tilt-and-turn: tilt or turn, the hinges side when it turns, and how far it opens', () => {
  select({ windowType: 'tilt-turn' })
  expect(at('tiltTurnMode')).toMatchObject({ section: 'Tilt and turn', value: 'tilt' })
  expect(shown('hingesSide')).toBe(false)
  at('tiltTurnMode').set('turn')
  expect(live().tiltTurnMode).toBe('turn')
  at('hingesSide').set('right')
  expect(live().hingesSide).toBe('right')
  at('operationState').set(50)
  expect(live().operationState).toBe(0.5)
  expect(has('Hardware')).toBe(true)
})

test('casement and awning sashes open outward or inward; a saved one shows how it opens today', () => {
  select({ windowType: 'casement', side: 'front' })
  expect(at('openingDirection')).toMatchObject({ section: 'Swing', value: 'outward' })
  select({ windowType: 'casement', side: 'back' })
  expect(at('openingDirection').value).toBe('inward')
  at('openingDirection').set('outward')
  expect(live().openingDirection).toBe('outward')

  select({ windowType: 'awning', openingDirection: 'inward' })
  expect(at('openingDirection')).toMatchObject({ section: 'Tilt', value: 'inward' })
  for (const windowType of ['hopper', 'double-hung', 'tilt-turn'] as const) {
    select({ windowType })
    expect(shown('openingDirection')).toBe(false)
  }
})

test('the outside sill overhangs the opening and the sills take their own finish', () => {
  select({ windowType: 'fixed', sill: true, sillDepth: 0.1 })
  expect(at('sillOverhang').value).toBeCloseTo(0.04)
  at('sillOverhang').set(0.05)
  expect(live().sillOverhang).toBe(0.05)
  expect(at('sillFinish').field.paintRole).toBe('sill')

  select({ windowType: 'fixed', sill: false })
  expect(shown('sillFinish')).toBe(false)
})

test('the inside sill sizes show once it is on and write its own fields', () => {
  select({ windowType: 'fixed', sill: false })
  expect(shown('sillInteriorDepth')).toBe(false)
  select({ windowType: 'fixed', sill: false, sillInterior: true })
  at('sillInteriorDepth').set(0.25)
  expect(live().sillInteriorDepth).toBe(0.25)
  at('sillInteriorThickness').set(0.04)
  expect(live().sillInteriorThickness).toBe(0.04)
  at('sillInteriorOverhang').set(0.1)
  expect(live().sillInteriorOverhang).toBe(0.1)
  expect(at('sillFinish').field.paintRole).toBe('sill')
})

test('shutters: board and batten, which sides, and how far they stand open', () => {
  select({ windowType: 'fixed', shutters: 'louvered' })
  expect(at('shutters').field.options).toEqual(['none', 'louvered', 'panel', 'board-batten'])
  at('shutters').set('board-batten')
  expect(live().shutters).toBe('board-batten')
  expect(at('shutterSides').value).toBe('both')
  at('shutterSides').set('left')
  expect(live().shutterSides).toBe('left')
  expect(at('shutterOpen').value).toBe(100)
  at('shutterOpen').set(25)
  expect(live().shutterOpen).toBe(0.25)

  select({ windowType: 'fixed' })
  expect(shown('shutterSides')).toBe(false)
})

test('a roller shutter mounts in a box or concealed, with its own opening and the shutter finish', () => {
  select({ windowType: 'fixed' })
  expect(at('rollerShutter').field.options).toEqual(['none', 'box', 'concealed'])
  expect(at('rollerShutter').value).toBe('none')
  expect(shown('rollerShutterOpen')).toBe(false)
  expect(shown('shuttersFinish')).toBe(false)

  at('rollerShutter').set('box')
  expect(live().rollerShutter).toBe('box')
  expect(at('rollerShutterOpen').value).toBe(100)
  at('rollerShutterOpen').set(40)
  expect(live().rollerShutterOpen).toBe(0.4)
  expect(at('shuttersFinish').field.paintRole).toBe('shutters')

  at('rollerShutter').set('concealed')
  expect(live().rollerShutter).toBe('concealed')
  expect(shown('rollerShutterOpen')).toBe(true)

  // None is written, not cleared: an absent field is only what a saved window meant before.
  at('rollerShutter').set('none')
  expect(live().rollerShutter).toBe('none')
  expect(shown('rollerShutterOpen')).toBe(false)
})

test('only a boxed roller shutter takes a box height', () => {
  select({ windowType: 'fixed', rollerShutter: 'box' })
  expect(at('rollerShutterBoxHeight').field).toMatchObject({ default: 0.18, min: 0.12, max: 0.35 })
  at('rollerShutterBoxHeight').set(0.25)
  expect(live().rollerShutterBoxHeight).toBe(0.25)

  for (const rollerShutter of ['none', 'concealed'] as const) {
    select({ windowType: 'fixed', rollerShutter })
    expect(shown('rollerShutterBoxHeight')).toBe(false)
  }
})

test('position runs along the wall: a window keeps to it, and one past an end keeps its place', () => {
  select({ width: 1.2, height: 1 })
  expect(at('position/0').field).toMatchObject({ min: 0.6, max: 5.4 })
  expect(at('position/1').field.min).toBeCloseTo(0.5)
  expect(at('position/1').field.max).toBeLessThan(3)
  select({ position: [-1, 1.2, 0], width: 1.2 })
  expect(at('position/0').field).toMatchObject({ min: -1, max: 5.4 })
})

test('resetting a high window to its default height keeps the cut below the wall top', () => {
  select({ position: [3, 2.25, 0], height: 0.4 }, { height: 2.5 })
  const height = WindowNode.parse({}).height
  at('height').set(height)
  expect(live().height).toBe(height)
  expect(live().position[1] + height / 2).toBeLessThanOrEqual(2.5)
  expect(live().position[0]).toBe(3)
})

test('a window goes round, fixed or with a sash, without sill or shutters', () => {
  for (const windowType of ['fixed', 'casement', 'awning', 'tilt-turn'] as const) {
    select({ windowType, casementStyle: 'french' })
    at('openingShape').set('circle')
    expect(live()).toMatchObject({ openingShape: 'circle', sill: false, casementStyle: 'single' })
    expect(at('openingShape').value).toBe('circle')
    for (const hidden of ['Sill', 'Shutters']) expect(has(hidden)).toBe(false)
    for (const kept of ['Dimensions', 'Frame', 'Grid', 'Casing']) expect(has(kept)).toBe(true)
    // Tilt-turn sashes are rectangular or round only.
    expect(at('openingShape').field.options.includes('arch')).toBe(windowType !== 'tilt-turn')
  }
  for (const windowType of ['sliding', 'louvered', 'hopper'] as const) {
    select({ windowType })
    const shape = rows().find((entry) => entry.key === 'openingShape')
    expect(shape?.field.options ?? []).not.toContain('circle')
  }
  select({ windowType: 'sliding', openingKind: 'opening' })
  at('openingShape').set('circle')
  expect(live().openingShape).toBe('circle')
})

test('a round casement keeps its hinge side, and offers no French pair', () => {
  select({ windowType: 'casement', openingShape: 'circle' })
  expect(shown('casementStyle')).toBe(false)
  at('hingesSide').set('right')
  expect(live().hingesSide).toBe('right')
})

test('a round window stays round on a type with a round form, and turns rectangular on the others', () => {
  for (const [windowType, openingShape] of [
    ['tilt-turn', 'circle'],
    ['louver', 'circle'],
    ['sliding', 'rectangle'],
    ['louvered', 'rectangle'],
  ] as const) {
    select({ windowType: 'fixed', openingShape: 'circle' })
    at('windowType').set(windowType)
    expect(live()).toMatchObject({ windowType, openingShape })
  }
  // One saved as a circle its type cannot take shows the rectangle that is drawn.
  select({ windowType: 'louvered', openingShape: 'circle' })
  expect(at('openingShape').value).toBe('rectangle')
})

test('a slatted louver shows the slats it draws until its own are set', () => {
  select({ windowType: 'fixed', height: 1.6, width: 1 })
  expect(shown('louverAngleDeg')).toBe(false)
  at('windowType').set('louver')
  expect(live().windowType).toBe('louver')
  const angle = at('louverAngleDeg')
  expect(angle.section).toBe('Slats')
  expect(angle.value ?? angle.field.default).toBe(42)
  expect(angle.field).toMatchObject({ min: 0, max: 80 })
  const pitch = at('louverPitch')
  expect(pitch.value).toBeGreaterThanOrEqual(pitch.field.min)
  expect(pitch.value).toBeLessThanOrEqual(pitch.field.max)
  // Shown, not stored.
  expect(live().louverAngleDeg).toBeUndefined()
  expect(live().louverPitch).toBeUndefined()

  angle.set(30)
  at('louverPitch').set(0.2)
  expect(live()).toMatchObject({ louverAngleDeg: 30, louverPitch: 0.2 })
  expect(at('louverPitch').value).toBe(0.2)
  for (const absent of ['operationState', 'openingDirection', 'sashGrid', 'windowHandle'])
    expect(shown(absent)).toBe(false)
})
