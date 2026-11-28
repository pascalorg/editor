import { expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, DoorNode, useScene } from '@pascal-app/core'
import { doorTypeFields, slidingStyleChange } from '@pascal-app/core/building'
import { useViewer } from '@pascal-app/viewer'
import {
  control,
  renderPanelControls,
  renderPanelMarkup,
  sections,
} from '../__tests__/panel-controls'
import DoorPanel from './panel'

function select(door: DoorNode) {
  useScene.setState({ nodes: { [door.id]: door } as Record<AnyNodeId, AnyNode>, materials: {} })
  useViewer.getState().setSelection({ selectedIds: [door.id] })
}
const live = (id: string) => useScene.getState().nodes[id as AnyNodeId] as DoorNode
const handleStyle = () =>
  renderPanelControls(<DoorPanel />).find(
    (c) =>
      c.kind === 'SegmentedControl' &&
      c.props.options.some((option: { value: string }) => option.value === 'knob'),
  )?.props

test('the handle style shows Lever on a saved door and stores each pick, Lever included', () => {
  select(DoorNode.parse({ id: 'door_style', doorType: 'hinged' }))
  const style = handleStyle()!
  expect(style.value).toBe('lever')
  expect(style.options.map((o: { value: string }) => o.value)).toEqual([
    'lever',
    'lever-curved',
    'knob',
    'bar',
    'plate',
  ])
  style.onChange('knob')
  expect(live('door_style').handleStyle).toBe('knob')
  expect(handleStyle()!.value).toBe('knob')
  handleStyle()!.onChange('lever')
  expect(live('door_style').handleStyle).toBe('lever')
})

test('the handle style goes with the handle', () => {
  select(DoorNode.parse({ id: 'door_nohandle', doorType: 'hinged', handle: false }))
  expect(handleStyle()).toBeUndefined()
})

// The row is the paint tool's picker and write for that role (slab finish-swatch parity test).
test('the hardware finish row shows and paints the hardware slot, with the handle off too', () => {
  select(
    DoorNode.parse({
      id: 'door_finish',
      doorType: 'hinged',
      handle: false,
      slots: { hardware: 'library:metal-black' },
    }),
  )
  const finish = control(renderPanelControls(<DoorPanel />), 'FinishSwatch', 'Hardware')
  expect(finish.paintRole).toBe('hardware')
  expect(finish.node.id).toBe('door_finish')
  expect(finish.value).toBe('library:metal-black')
})

const render = () => renderPanelControls(<DoorPanel />)
/** The segmented row in `section` that offers `value`. */
const segmented = (section: string, value: string) =>
  render().find(
    (c) =>
      c.kind === 'SegmentedControl' &&
      c.section === section &&
      c.props.options.some((option: { value: string }) => option.value === value),
  )?.props
const shown = (section: string, label: string) =>
  render().some((c) => c.section === section && c.props.label === label)

test('size comes right after the type and style, then position', () => {
  select(DoorNode.parse({ id: 'door_order', doorType: 'hinged' }))
  expect([...sections(render())]).toEqual([
    'Type',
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
    expect(control(render(), 'SliderControl', 'Swing', 'Open').unit).toBe('°')
  }
  control(render(), 'SliderControl', 'Swing', 'Open').onChange(45)
  expect(live('door_swing').swingAngle).toBeCloseTo(Math.PI / 4)
  expect(control(render(), 'SliderControl', 'Swing', 'Open').value).toBe(45)
})

test('the hinge side places the handle: no handle side row', () => {
  select(DoorNode.parse({ id: 'door_handle_side', doorType: 'hinged' }))
  expect(segmented('Hardware', 'left')).toBeUndefined()
  expect(segmented('Swing', 'left')).toBeDefined()
})

test('a segment panel can be recessed as well as raised, to the 12 mm the leaf carves', () => {
  const door = DoorNode.parse({ id: 'door_depth', doorType: 'hinged' })
  const segment = door.segments.findIndex((s) => s.type === 'panel')
  select(door)
  const depth = render().filter((c) => c.section === 'Segments' && c.props.label === 'Depth')[0]!
    .props
  expect([depth.min, depth.max, depth.step]).toEqual([-0.012, 0.012, 0.001])
  depth.onChange(-0.006)
  expect(live('door_depth').segments[segment]!.panelDepth).toBe(-0.006)
})

test('pocket, sliding, folding and barn doors show only the hardware finish', () => {
  for (const doorType of ['pocket', 'sliding', 'folding', 'barn'] as const) {
    select(DoorNode.parse({ id: 'door_slide_hw', doorType }))
    const hardware = render().filter((c) => c.section === 'Hardware')
    expect(hardware.map((c) => c.kind)).toEqual(['FinishSwatch'])
    expect(hardware[0]!.props.paintRole).toBe('hardware')
  }
  select(DoorNode.parse({ id: 'door_garage_hw', doorType: 'garage-sectional' }))
  expect(sections(render()).has('Hardware')).toBe(false)
})

test('a swing door takes sidelights and a transom; 0 is none', () => {
  select(DoorNode.parse({ id: 'door_lights', doorType: 'hinged' }))
  expect(control(render(), 'SliderControl', 'Dimensions', 'Left sidelight').max).toBe(0.6)
  control(render(), 'SliderControl', 'Dimensions', 'Left sidelight').onChange(0.35)
  expect(live('door_lights').sidelightLeft).toBe(0.35)
  control(render(), 'SliderControl', 'Dimensions', 'Right sidelight').onChange(0.3)
  expect(live('door_lights').sidelightRight).toBe(0.3)
  control(render(), 'SliderControl', 'Dimensions', 'Transom').onChange(0.4)
  expect(live('door_lights').transomHeight).toBe(0.4)
  control(render(), 'SliderControl', 'Dimensions', 'Left sidelight').onChange(0)
  expect(live('door_lights').sidelightLeft).toBeUndefined()

  for (const doorType of ['sliding', 'pocket', 'folding'] as const) {
    select(DoorNode.parse({ id: 'door_nolights', doorType }))
    expect(shown('Dimensions', 'Left sidelight')).toBe(false)
    expect(shown('Dimensions', 'Transom')).toBe(false)
  }
})

test('a sliding door picks a patio or bypass layout of two to four panels', () => {
  select(DoorNode.parse({ id: 'door_sliding', doorType: 'sliding', leafCount: 2 }))
  expect(segmented('Slide', 'bypass')!.value).toBe('patio')
  segmented('Slide', 'bypass')!.onChange('bypass')
  expect(live('door_sliding').slidingStyle).toBe('bypass')
  const panels = segmented('Slide', '3')!
  expect(panels.options.map((o: { value: string }) => o.value)).toEqual(['2', '3', '4'])
  panels.onChange('4')
  expect(live('door_sliding').leafCount).toBe(4)

  // Pocket and barn doors have one leaf: no layout, no panel count.
  for (const doorType of ['pocket', 'barn'] as const) {
    select(DoorNode.parse({ id: 'door_single_slide', doorType }))
    expect(segmented('Slide', 'bypass')).toBeUndefined()
    expect(segmented('Slide', '3')).toBeUndefined()
  }
})

test('an automatic sliding layout sizes the door, shows its side panels and hides the panel count', () => {
  select(DoorNode.parse({ id: 'door_auto', doorType: 'sliding', leafCount: 2 }))
  const layout = segmented('Slide', 'bypass')!
  expect(layout.options.map((o: { value: string }) => o.value)).toEqual([
    'patio',
    'bypass',
    'single',
    'bi-parting',
  ])
  layout.onChange('bi-parting')
  expect(live('door_auto')).toMatchObject({
    slidingStyle: 'bi-parting',
    leafCount: 2,
    width: 1.1,
    sidelightLeft: 0.6,
    sidelightRight: 0.6,
    handle: false,
  })
  expect(segmented('Slide', '3')).toBeUndefined()
  // Both sides move: no direction row.
  expect(segmented('Slide', 'left')).toBeUndefined()
  expect(shown('Dimensions', 'Left sidelight')).toBe(true)
  // A side panel may be as wide as the leaf parking behind it; the transom keeps its cap.
  expect(control(render(), 'SliderControl', 'Dimensions', 'Left sidelight').max).toBeCloseTo(1.13)
  expect(control(render(), 'SliderControl', 'Dimensions', 'Transom').max).toBe(0.6)
  control(render(), 'SliderControl', 'Dimensions', 'Transom').onChange(0.3)
  expect(live('door_auto').transomHeight).toBe(0.3)

  segmented('Slide', 'bypass')!.onChange('single')
  expect(live('door_auto')).toMatchObject({ slidingStyle: 'single', leafCount: 1 })
  const single = control(render(), 'SliderControl', 'Dimensions', 'Left sidelight')
  expect(single.value).toBeCloseTo(1.03)
  expect(single.max).toBeCloseTo(1.03)
  expect(segmented('Slide', 'left')!.value).toBe('left')

  segmented('Slide', 'bypass')!.onChange('patio')
  expect(live('door_auto')).toMatchObject({ slidingStyle: 'patio', leafCount: 2 })
  expect(live('door_auto').sidelightLeft).toBeUndefined()
  expect(segmented('Slide', '3')).toBeDefined()
  expect(shown('Dimensions', 'Left sidelight')).toBe(false)
})

test('a telescopic door is a single or bi-parting layout with more panels', () => {
  select(DoorNode.parse({ id: 'door_tele', doorType: 'sliding', leafCount: 2 }))
  segmented('Slide', 'bypass')!.onChange('single')
  const panels = () => segmented('Slide', '1')!
  expect(panels().options.map((o: { value: string }) => o.value)).toEqual(['1', '2', '3'])
  expect(panels().value).toBe('1')

  panels().onChange('3')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'telescopic', leafCount: 3, width: 1.5 })
  // Still the single layout, sliding one way.
  expect(segmented('Slide', 'bypass')!.value).toBe('single')
  expect(segmented('Slide', 'left')!.value).toBe('left')
  expect(panels().value).toBe('3')
  // Picking the layout it already has keeps its leaves.
  segmented('Slide', 'bypass')!.onChange('single')
  expect(live('door_tele').leafCount).toBe(3)
  panels().onChange('2')
  expect(live('door_tele')).toMatchObject({
    slidingStyle: 'telescopic',
    leafCount: 2,
    width: 1.2,
    sidelightLeft: 0.7,
  })
  panels().onChange('1')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'single', leafCount: 1 })

  segmented('Slide', 'bypass')!.onChange('bi-parting')
  const centre = () => segmented('Slide', '6')!
  expect(centre().options.map((o: { value: string }) => o.value)).toEqual(['2', '4', '6'])
  centre().onChange('6')
  expect(live('door_tele')).toMatchObject({
    slidingStyle: 'telescopic-bi-parting',
    leafCount: 6,
    width: 2.4,
    sidelightLeft: 0.5,
    sidelightRight: 0.5,
  })
  expect(segmented('Slide', 'bypass')!.value).toBe('bi-parting')
  expect(segmented('Slide', 'left')).toBeUndefined()
  expect(shown('Dimensions', 'Right sidelight')).toBe(true)
  centre().onChange('4')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'telescopic-bi-parting', leafCount: 4 })
  centre().onChange('2')
  expect(live('door_tele')).toMatchObject({ slidingStyle: 'bi-parting', leafCount: 2 })
})

test('an automatic door picks its operator, mounting and floor guide', () => {
  select(DoorNode.parse({ id: 'door_operator', doorType: 'sliding', leafCount: 2 }))
  // Patio and bypass doors have none of these rows.
  expect(segmented('Slide', 'flush')).toBeUndefined()
  expect(segmented('Slide', 'face')).toBeUndefined()
  expect(segmented('Slide', 'pins')).toBeUndefined()

  segmented('Slide', 'bypass')!.onChange('bi-parting')
  // The automatic layout comes with an exposed operator in the reveal, on guide pins.
  expect(live('door_operator').operator).toBe('exposed')
  expect(segmented('Slide', 'flush')!.value).toBe('exposed')
  expect(segmented('Slide', 'face')!.value).toBe('reveal')
  expect(segmented('Slide', 'pins')!.value).toBe('pins')
  const height = control(render(), 'SliderControl', 'Slide', 'Operator height')
  expect([height.min, height.max, height.value]).toEqual([0.05, 0.5, 0.15])
  height.onChange(0.2)
  expect(live('door_operator').operatorHeight).toBe(0.2)

  segmented('Slide', 'flush')!.onChange('flush')
  expect(live('door_operator').operator).toBe('flush')
  expect(shown('Slide', 'Operator height')).toBe(false)
  segmented('Slide', 'flush')!.onChange('none')
  expect(live('door_operator').operator).toBeUndefined()

  // Overlap and offset are the face mounting's.
  expect(shown('Slide', 'Overlap')).toBe(false)
  segmented('Slide', 'face')!.onChange('face')
  expect(live('door_operator').mounting).toBe('face')
  const overlap = control(render(), 'SliderControl', 'Slide', 'Overlap')
  expect([overlap.min, overlap.max, overlap.value]).toEqual([0, 0.3, 0.05])
  overlap.onChange(0.08)
  const offset = control(render(), 'SliderControl', 'Slide', 'Offset from wall')
  expect([offset.min, offset.max, offset.value]).toEqual([0, 0.2, 0.02])
  offset.onChange(0.04)
  expect(live('door_operator')).toMatchObject({ mountingOverlap: 0.08, mountingOffset: 0.04 })

  segmented('Slide', 'pins')!.onChange('track')
  expect(live('door_operator').floorGuide).toBe('track')

  // Back to patio: the automatic fields go with the layout.
  segmented('Slide', 'bypass')!.onChange('patio')
  for (const field of ['operator', 'mounting', 'floorGuide'] as const)
    expect(live('door_operator')[field]).toBeUndefined()
})

test('an automatic door shows its clear width fully open, read only', () => {
  const clearWidth = () =>
    renderPanelMarkup(<DoorPanel />).match(/Clear width<\/span><span[^>]*>([^<]*)</)?.[1]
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
  expect(clearWidth()).toBe('0.55m')
  expect(control(render(), 'SliderControl', 'Slide', 'Open').value).toBe(30)
  // No control writes it.
  expect(render().some((c) => c.props.label === 'Clear width')).toBe(false)
  useScene.getState().updateNode('door_clear' as AnyNodeId, { sidelightRight: 1.1 })
  expect(clearWidth()).toBe('0.96m')
  // Patio and swing doors show none.
  select(DoorNode.parse({ id: 'door_patio', doorType: 'sliding', leafCount: 2 }))
  expect(clearWidth()).toBeUndefined()
  select(DoorNode.parse({ id: 'door_swing', doorType: 'hinged' }))
  expect(clearWidth()).toBeUndefined()
})

test('a folding door folds 2, 4, 6 or 8 panels', () => {
  select(DoorNode.parse({ id: 'door_folding', doorType: 'folding', leafCount: 4 }))
  const panels = segmented('Fold', '6')!
  expect(panels.options.map((o: { value: string }) => o.value)).toEqual(['2', '4', '6', '8'])
  expect(panels.value).toBe('4')
  panels.onChange('8')
  expect(live('door_folding').leafCount).toBe(8)
})

test('every automatic layout edits its leaves in the Segments section, as a swing door does', () => {
  for (const [style, count] of [
    ['single', 1],
    ['bi-parting', 2],
    ['telescopic', 2],
    ['telescopic', 3],
    ['telescopic-bi-parting', 4],
    ['telescopic-bi-parting', 6],
  ] as const) {
    const sliding = DoorNode.parse({ id: 'door_auto_segments', ...doorTypeFields('sliding') })
    select(DoorNode.parse({ ...sliding, ...slidingStyleChange(sliding, style, count) }))
    // The layout's own look is all glass, its card pressed.
    expect(renderPanelMarkup(<DoorPanel />)).toMatch(
      /aria-pressed="true"[^>]*>[^<]*<span[^>]*>All glass</,
    )
    segmented('Segments', 'glass')!.onChange('panel')
    expect(live('door_auto_segments').segments[0]!.type).toBe('panel')
    control(render(), 'SliderControl', 'Segments', 'Columns').onChange(3)
    expect(live('door_auto_segments').segments[0]!.columnRatios).toHaveLength(3)
    expect(live('door_auto_segments').leafCount).toBe(count)
  }
})

test('every automatic layout toggles its pull in the hardware; patio and bypass do not', () => {
  for (const [style, count] of [
    ['single', 1],
    ['bi-parting', 2],
    ['telescopic', 3],
    ['telescopic-bi-parting', 4],
  ] as const) {
    const sliding = DoorNode.parse({ id: 'door_auto_pull', ...doorTypeFields('sliding') })
    select(DoorNode.parse({ ...sliding, ...slidingStyleChange(sliding, style, count) }))
    const toggle = () => control(render(), 'ToggleControl', 'Hardware', 'Enable handle')
    // An automatic layout comes without one; the toggle adds it.
    expect(toggle().checked).toBe(false)
    expect(shown('Hardware', 'Height')).toBe(false)
    toggle().onChange(true)
    expect(live('door_auto_pull').handle).toBe(true)
    control(render(), 'SliderControl', 'Hardware', 'Height').onChange(1.1)
    expect(live('door_auto_pull').handleHeight).toBe(1.1)
    toggle().onChange(false)
    expect(live('door_auto_pull').handle).toBe(false)
    expect(shown('Hardware', 'Height')).toBe(false)
    // A flush pull has no lever or knob to pick, and no closer or panic bar.
    expect(handleStyle()).toBeUndefined()
    expect(shown('Hardware', 'Door closer')).toBe(false)
    expect(shown('Hardware', 'Panic bar')).toBe(false)
  }
  for (const style of ['patio', 'bypass'] as const) {
    const sliding = DoorNode.parse({ id: 'door_inline_pull', ...doorTypeFields('sliding') })
    select(DoorNode.parse({ ...sliding, ...slidingStyleChange(sliding, style, 2) }))
    expect(shown('Hardware', 'Enable handle')).toBe(false)
  }
})
