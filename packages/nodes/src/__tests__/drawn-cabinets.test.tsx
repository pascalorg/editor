import { describe, expect, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import {
  CabinetModuleNode,
  CabinetNode,
  emitter,
  type FloorplanGeometry,
  ItemNode,
  LevelNode,
  nodeRegistry,
  SceneMaterial,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  sceneLayout,
  sfxEmitter,
  useAlignmentGuides,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { FloorplanGeometryRenderer } from '@pascal-app/viewer/ui'
import { act } from '@react-three/test-renderer'
import { Group, type Mesh, type Object3D, Vector3 } from 'three'
import * as tops from '../cabinet/countertop-layout'
import { buildCabinetGeometry } from '../cabinet/geometry'
import { beginKitchenPlacement } from '../cabinet/kitchen-placement'
import { cabinetInHand } from '../cabinet/placement'
import status from '../cabinet/placement-status'
import * as stage from '../cabinet/stage-edit'
import {
  back,
  blur,
  captureFeedback,
  change,
  clean,
  colors,
  cornerReason,
  dims,
  door,
  end,
  expectSave,
  free,
  gap,
  ghost,
  installCabinetView,
  line,
  measureHover,
  neighbor,
  nodes,
  open,
  openingReason,
  pane,
  parts,
  preview,
  runs,
  saved,
  selected,
  selection,
  sizeFields,
  slab,
  start,
  steps,
  turn,
  typing,
  wall,
  windowAt,
} from './drawn-cabinet-view'
import { building, level } from './editor-scene'
import { boxAsset, paintFrame } from './harness'

installCabinetView()

// Preset, width, depth and carcass height in metres.
const presets = [
  ['base-door', 0.5, 0.6, 0.8],
  ['drawer-base', 0.5, 0.6, 0.8],
  ['dishwasher', 0.6, 0.6, 0.8],
  ['sink-base', 0.8, 0.6, 0.8],
  ['cooktop-gas', 0.75, 0.6, 0.8],
  ['cooktop-induction', 0.75, 0.6, 0.8],
  ['wall-cabinet', 0.6, 0.35, 0.762],
  ['tall-pantry', 0.5, 0.6, 2.07],
  ['oven-tower', 0.61, 0.6, 2.07],
  ['fridge-single', 0.76, 0.6, 1.78],
] as const
const layouts = ['3d', '2d', 'split'] as const
for (const layout of layouts)
  describe(layout, () => {
    for (const [id, width, depth, height] of presets)
      test(`choose ${id}`, async () => {
        const v = await open(layout, [], false, id)
        await v.click(free)
        expectSave(id)
        selected()
        const upper = id === 'wall-cabinet'
        expect(runs()[0]).toMatchObject({
          runTier: upper ? 'wall' : 'base',
          showPlinth: !upper,
          withCountertop: !upper,
        })
        expect(runs()[0]!.position[1]).toBe(upper ? 1.5 : 0)
        expect(parts()[0]).toMatchObject({
          width,
          depth,
          carcassHeight: height,
          withCountertop: false,
        })
      })
    test('a U, one history entry per leg, cancel before undo, then redo with the same ids', async () => {
      const v = await open(layout, [back])
      await line(v)
      expectSave('line')
      const straight = saved()
      expect(parts().map((m) => m.position[0])).toEqual([0, 0.5, 1, 1.5, 2])
      await v.click(turn)
      expectSave('L')
      const elbow = saved()
      const [root, leg, bridge, upper] = runs()
      expect(parts()[4]!.metadata.cabinetCornerSourceLink).toEqual({
        side: 'right',
        linkedRunIds: [leg!.id, bridge!.id, upper!.id],
      })
      expect(leg!.metadata.cabinetCornerDerivedRun).toMatchObject({
        sourceRunId: root!.id,
        sourceModuleId: parts()[4]!.id,
      })
      await v.click([1.3, 3.05])
      expectSave('U')
      const kitchen = saved()
      expect([runs().length, parts().length, steps()]).toEqual([7, 23, 3])
      expect(selection()).toEqual([])
      expect(saved()).toEqual(kitchen)
      await v.key('z', { ctrlKey: true })
      expect(ghost()).toBeNull()
      for (const [i, state] of [
        kitchen,
        elbow,
        straight,
        v.before,
        straight,
        elbow,
        kitchen,
      ].entries()) {
        if (i) await v.key('z', { metaKey: true, shiftKey: i > 3 })
        expect(saved()).toEqual(state)
      }
    })
    test('continuing straight extends the row', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.move([5, 0.4])
      expect(clean(ghost())).toMatchObject({ width: 2, rotation: 0 })
      await v.press([5, 0.4])
      expectSave('straight')
      expect(clean(runs().map((r) => r.rotation))).toEqual([0])
    })
    test('outside turns are refused and the next hinge uses the built edge', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.click([3.3, -2])
      expectSave('line')
      expect(preview().reason).toBe('Cabinets can only turn toward the room.')
      await v.click([3.3, 1.15])
      const leg = runs()[1]!
      const last = nodes()[leg.children[1]!] as CabinetModuleNode
      const builtEnd = 0.4 + last.position[0] + last.width / 2
      expect(builtEnd).toBeCloseTo(1.2)
      await v.move([3.3, 1.7])
      expect(ghost()!.position[2] - ghost()!.width / 2 - builtEnd).toBeCloseTo(0)
    })
    test('the cross wall cuts the shown return down to the built 1.1 m', async () => {
      const v = await open(layout, [back, wall([2, 1.4], [4, 1.4])])
      await line(v)
      await v.move(turn)
      expect(preview().valid).toBe(true)
      expect(ghost()!.width).toBeCloseTo(1.1)
      await v.press(turn)
      expectSave('shorter')
      expect(runs()[1]!.children.map((id) => (nodes()[id] as CabinetModuleNode).width)).toEqual([
        0.6, 0.5,
      ])
    })
    test('a short end module refuses a corner and Escape clears only the continuation', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.click([3.25, 0.4])
      expectSave('remainder')
      expect(parts().at(-1)!.width).toBeCloseTo(0.25)
      await v.click(turn)
      expect(preview().reason).toBe(cornerReason)
      expect(steps()).toBe(1)
      await v.key('Escape')
      expect(ghost()).toBeNull()
      expect(useEditor.getState().tool).toBe('cabinet')
      await v.keys('Escape', 'Escape')
      expect(useEditor.getState().tool).toBeNull()
      expectSave('remainder')
    })
    test('a high window clears the entire span', async () => {
      const v = await open(layout, [back, windowAt(1.1)])
      await line(v)
      expect(parts()).toHaveLength(5)
      expectSave('high')
    })
    for (const [name, opening] of [
      ['door', door],
      ['low', windowAt(0.8)],
    ] as const)
      test(`${name} blocks the span until Alt`, async () => {
        const v = await open(layout, [back, opening])
        await line(v)
        expect(preview()).toMatchObject({ valid: false, reason: openingReason })
        expect(status.getState()).toMatchObject({ blocked: true, target: openingReason })
        expect(saved()).toEqual(v.before)
        if (layout !== '3d') {
          const svg = v.plan!.root()
          expect(
            svg.querySelector('[data-floorplan-placement-preview]')?.getAttribute('data-invalid'),
          ).toBe('true')
          expect(svg.querySelector('[data-floorplan-placement-reason]')?.textContent).toContain(
            openingReason,
          )
        }
        await v.click(end, { altKey: true })
        expectSave(name)
        expect(parts()).toHaveLength(5)
      })
    for (const [name, host, at, yaw] of [
      ['wall', back, start, 0],
      ['angled', wall([0, 0], [5, 5]), [1.8, 2.2], -Math.PI / 4],
      ['curve', wall([0, 0], [6, 0], 1), [3, -0.6], -0.0064989],
    ] as const)
      test(`single on ${name}`, async () => {
        const v = await open(layout, [host], false)
        await v.click([...at])
        expectSave(name)
        selected()
        expect(runs()[0]!.rotation).toBeCloseTo(yaw, 6)
      })
    for (const [side, x] of [
      ['left', 1.55],
      ['right', 2.43],
    ] as const)
      test(`match ${side} depth`, async () => {
        const v = await open(layout, neighbor(false, 0.5), false)
        await v.move([x, 0.35])
        expect(status.getState().target).toBe(`Join Counter · ${side} side · Depth matched`)
        await v.press([x, 0.35])
        expectSave(side)
        selected()
        expect(parts().at(-1)).toMatchObject({ depth: 0.5, parentId: runs()[0]!.id })
      })
    test('make room in the middle, leave, return and insert', async () => {
      const v = await open(layout, neighbor(), false)
      const right = parts()[1]!
      const shifted = () => useLiveNodeOverrides.getState().get(right.id)
      await v.move(gap)
      expect(shifted()).toMatchObject({ position: [0.75, 0.1, 0], visible: false })
      const faded = new Set<string>()
      v.canvas!.scene().traverseVisible((mesh) => {
        const m = (mesh as Mesh).material
        if (!Array.isArray(m) && m?.opacity === 0.55) faded.add(mesh.userData.nodeId)
      })
      expect(faded.has(right.id)).toBe(true)
      expect(faded.has(parts()[0]!.id)).toBe(false)
      expect(saved()).toEqual(v.before)
      await v.event(layout === '2d' ? 'pointerout' : 'pointerleave', gap)
      expect(shifted()).toBeUndefined()
      await blur(v)
      expect(shifted()).toBeUndefined()
      await v.click(gap)
      expectSave('gap')
      selected()
      expect(shifted()).toBeUndefined()
      expect(nodes()[right.id]).toMatchObject({ position: [0.75, 0.1, 0] })
      await v.key('z', { ctrlKey: true })
      expect(saved()).toEqual(v.before)
    })
    test('no space between side walls', async () => {
      const v = await open(layout, neighbor(true), false)
      await v.click(gap)
      expect(preview().reason).toBe('No space in this run')
      expect(status.getState().target).toBe('No space in this run')
      expect(saved()).toEqual(v.before)
      expect(steps()).toBe(0)
    })
    test('continuous places a separate run beside the first', async () => {
      const v = await open(layout, neighbor())
      await v.click([2.75, 0.4])
      await v.click([4, 0.4])
      expectSave('beside')
      expect(runs().map((r) => r.children.length)).toEqual([2, 3])
    })
    test('a run along the back of another, facing away', async () => {
      const v = await open(layout, neighbor().slice(1))
      await v.keys('r', 'r', 'r', 'r')
      await v.click([1.75, -0.65])
      await v.click([3, -0.65])
      expectSave('behind')
      expect(runs()[1]!.rotation).toBeCloseTo(Math.PI)
    })

    test('distance and offset freeze the pointer, empty uses the default, Escape restores', async () => {
      const v = await open(layout, [back], false)
      await v.move(start)
      expect(dims()).toEqual(['wall-start', ...sizeFields])
      await v.keys('1', ',', '2')
      expect(typing()).toMatchObject({
        fields: ['1', '2'],
        activeField: 1,
        fieldDefaults: [0.5, 0],
      })
      await v.move(end)
      await blur(v)
      expect(clean(ghost()?.position)).toEqual([1.25, 0, 2.4])
      await v.key('Backspace')
      expect(typing().isActive).toBe(true)
      expect(clean(ghost()?.position)).toEqual([1.25, 0, 0.4])
      await v.key('Tab')
      expect(typing().activeField).toBe(0)
      await v.key('Escape')
      expect(ghost()?.position).toEqual([0.75, 0, 0.4])
      await v.keys(...'120cm', 'Tab', ...'.2', 'Enter')
      expectSave('offset')
      selected()
      expect(clean(runs()[0]?.position)).toEqual([1.45, 0, 0.6])
    })
    test('an invalid typed place survives Enter and a click, then a corrected click uses the text', async () => {
      const v = await open(layout, [back, door], false)
      await v.move(start)
      await v.keys(...'1.3', 'Enter')
      expect(preview().reason).toBe(openingReason)
      await v.click([5, 3])
      expect(typing().fields).toEqual(['1.3', ''])
      expect(saved()).toEqual(v.before)
      await v.keys('Delete', '3')
      await v.click([5, 3])
      expectSave('correct')
      selected()
    })
    test('typed anchor and Tab to translate the span', async () => {
      const v = await open(layout, [back])
      await v.move([4.75, 0.4])
      await v.keys('1', 'Enter')
      expect(ghost()).toMatchObject({ position: [1.25, 0, 0.4], width: 0.5 })
      await v.move(end)
      expect(dims()).toEqual(['wall-start'])
      expect(typing().isActive).toBe(false)
      expect(steps()).toBe(0)
      expect(ghost()!.width).toBeCloseTo(2)
      await v.keys('Tab', '2', 'Enter')
      expect(preview().activeDimensionId).toBeNull()
      expect(clean(ghost()?.position)).toEqual([3, 0, 0.4])
      await v.press(end)
      expectSave('translated')
      expect(runs()[0]?.position).toEqual([2.25, 0, 0.4])
    })
    test('size fields, Shift Tab, units, empty input and inheritance', async () => {
      const v = await open(layout)
      await v.move(free)
      expect(dims()).toEqual(sizeFields)
      await v.keys('Tab', '4', ',', '5')
      expect(preview()).toMatchObject({ activeDimensionId: 'cabinet-width', dimensionInput: '45' })
      await v.keys('Delete', 'Enter')
      expect(preview().activeDimensionId).toBe('cabinet-width')
      await v.keys(...'70cm', 'Enter')
      expect(ghost()!.width).toBeCloseTo(0.7)
      await v.key('Tab')
      await v.key('Tab', { shiftKey: true })
      expect(preview().activeDimensionId).toBe('cabinet-height')
      await v.keys('1', 'Enter')
      expect(ghost()!.carcassHeight).toBe(1)
      await v.keys('Tab', 'Tab', '2')
      await act(async () => useViewer.setState({ unit: 'imperial' }))
      expect(preview().activeDimensionId).toBeNull()
      await v.keys('Tab', 'Tab', '2', '4', 'Enter')
      expect(ghost()!.depth).toBeCloseTo(0.6096)
      await v.click(free)
      await v.click([4, 2])
      expectSave('sized')
      await v.key('Escape')
      await v.move([5, 5])
      expect(clean(ghost())).toMatchObject({ width: 0.7, carcassHeight: 1, depth: 0.6096 })
      await act(async () => beginKitchenPlacement('dishwasher'))
      await v.move([5, 5])
      expect(ghost()!.width).toBe(0.6)
      await v.click([5, 5])
      expectSave('nextPlaced')
    })
    test('R and T turn the free ghost, I cancels a run, the island keeps its overhang', async () => {
      const v = await open(layout)
      await v.move(free)
      await v.key('r')
      expect(ghost()!.rotation).toBeCloseTo(Math.PI / 4)
      await v.key('t')
      expect(ghost()!.rotation).toBeCloseTo(0)
      await v.click(free)
      await v.move([3, 2])
      await v.key('i')
      expect(ghost()).toBeNull()
      await v.move(free)
      expect(dims()).toEqual([])
      await v.click(free)
      await v.click([4, 2])
      expectSave('island')
      expect(runs()[0]).toMatchObject({
        name: 'Kitchen Island',
        withFinishedBack: true,
        countertopBackOverhang: 0.3,
      })
    })
    test('right press and context menu, double click and a fresh anchor', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      for (const type of ['pointerdown', 'pointerup', 'contextmenu'])
        await v.event(type, end, { button: 2, buttons: type === 'pointerdown' ? 2 : 0 })
      expect(steps()).toBe(0)
      expect(useEditor.getState().tool).toBeNull()
      await act(async () => {
        beginKitchenPlacement('base-door')
        useEditor.getState().setContinuation('cabinet', 'continuous')
      })
      await v.click(start)
      await v.click(end)
      await v.press(end, { detail: 2 })
      await v.event('dblclick', end, { detail: 2 })
      expect(ghost()).toBeNull()
      expectSave('line')
      await v.click(free)
      expect(steps()).toBe(1)
    })
    for (const loss of ['pointercancel', 'blur', 'second finger', 'lostpointercapture']) {
      test(`a click is ignored after ${loss}`, async () => {
        const v = await open(layout, [back])
        await v.click(start)
        await v.move(end)
        const touch = { pointerType: 'touch', isPrimary: true, pointerId: 1 }
        await v.event('pointerdown', end, touch)
        if (loss === 'second finger') {
          const second = { ...touch, isPrimary: false, pointerId: 2 }
          await v.event('pointerdown', free, second)
          await v.event('pointerup', free, second)
        } else if (loss === 'blur') await blur(v)
        else await v.event(loss, end, touch)
        if (loss !== 'pointercancel') await v.event('pointerup', end, touch)
        expect(saved()).toEqual(v.before)
        await v.event('click', end, touch)
        expect(steps()).toBe(0)
        await v.click(end)
        expectSave('line')
      })
    }
    test('the preset or a different tool clears a live draft', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await act(async () => beginKitchenPlacement('wall-cabinet'))
      expect(ghost()).toBeNull()
      await act(async () => useEditor.getState().setContinuation('cabinet', 'continuous'))
      await v.click(start)
      await v.move(end)
      expect(ghost()!.position[1]).toBe(1.5)
      await act(async () => useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' }))
      expect(ghost()).toBeNull()
      expect(saved()).toEqual(v.before)
    })
    test('a read-only click preserves the anchor and makes no sound', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await act(async () => useScene.setState({ readOnly: true }))
      const before = ghost()
      const heard: string[] = []
      const listen = (name: string) => {
        heard.push(name)
      }
      sfxEmitter.on('*', listen)
      try {
        await v.press(end)
      } finally {
        sfxEmitter.off('*', listen)
      }
      expect(heard).toEqual([])
      expect(saved()).toEqual(v.before)
      expect(steps()).toBe(0)
      expect(ghost()).toEqual(before)
      await act(async () => useScene.setState({ readOnly: false }))
      await v.press(end)
      expectSave('line')
    })
  })
const movedWall = { start: [0, 2], end: [6, 2] }
const peerChanges = {
  wall: { edit: { thickness: 0.4 }, move: movedWall, delete: null },
  cabinet: { edit: { name: 'Other' }, move: { position: [4, 0, 4] }, delete: null },
}
for (const layout of layouts)
  describe(layout, () => {
    for (const who of ['wall', 'neighbor', 'run'] as const)
      for (const how of ['edit', 'move', 'delete'] as const) {
        const single = who === 'neighbor'
        for (const still of [true, false]) {
          test(`peer ${how} of ${who} ${still ? 'under a still pointer' : 'before another move'}`, async () => {
            const v = await open(layout, single ? neighbor() : [back], !single)
            if (who === 'wall') await v.click(start)
            if (who === 'run') await line(v)
            const at = single ? gap : who === 'wall' ? end : turn
            await v.move(still ? at : single ? [2.05, 0.4] : who === 'wall' ? [2.5, 0.4] : [3.3, 2])
            const shown = ghost()
            const target = who === 'wall' ? back : runs()[0]!
            await change(target, peerChanges[who === 'wall' ? 'wall' : 'cabinet'][how])
            const lostSource = who === 'run' && how === 'delete'
            expect(ghost()).toEqual(single || lostSource ? null : shown)
            const before = saved()
            if (who === 'wall' && how === 'delete') expectSave('wall-delete')
            if (still) await v.press(at)
            else await v.click(at)
            if (lostSource) {
              expectSave('run-delete')
              expect(saved()).toEqual(before)
              expect(steps()).toBe(0)
              expect(preview()).toMatchObject({ valid: true, reason: null })
              expect(ghost()?.children).toHaveLength(1)
              await v.move([5, 2.7])
              expect(ghost()!.width).toBeGreaterThan(1)
              return
            }
            if (still && (who === 'wall' || how !== 'edit')) {
              expect(saved()).toEqual(before)
              expect(steps()).toBe(0)
              await v.press(at)
            }
            if (who === 'wall' && how === 'delete') {
              expectSave('wallGoneLeg')
              expect(steps()).toBe(1)
              expect(runs()[0]?.position).toEqual([0.75, 0, 0.4])
              expect(parts()).toHaveLength(5)
              return
            }
            expectSave(`${who}-${how}`)
            if (who === 'run' && how === 'move') {
              expect(saved()).toEqual(before)
              await v.move(at)
              expect(preview().valid).toBe(false)
              expect(preview().reason).toBe('Cabinets can only turn toward the room.')
            } else {
              expect(steps()).toBe(1)
              if (who === 'wall')
                expect(runs()[0]?.position).toEqual([0.75, 0, how === 'move' ? 2.4 : 0.5])
              if (single) expect(runs().at(-1)!.children.length).toBe(how === 'edit' ? 3 : 1)
              if (how === 'edit' && who !== 'wall') expect(nodes()[target.id]!.name).toBe('Other')
            }
          })
        }
      }
    test('direct undo withdraws the return immediately', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.move(turn)
      await act(async () => useScene.temporal.getState().undo())
      expect(ghost()).toBeNull()
      expect(steps()).toBe(0)
      await v.press(turn)
      expect(saved()).toEqual(v.before)
      await v.move(turn)
      expect(preview().reason).toBeNull()
      await v.key('Escape')
      await line(v)
      expectSave('line')
    })
    test('a wall snap stores no attachment, the corner survives a wall move in place', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.click(turn)
      await v.key('Escape')
      const before = saved()
      await change(back, movedWall)
      expectSave('moved')
      for (const n of [...runs(), ...parts()]) expect(clean(n)).toEqual(clean(before[n.id]))
    })
    test('rejected transaction leaves the draft for retry', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      const write = spyOn(useScene, 'transaction').mockImplementationOnce(() => {
        throw new Error('Rejected')
      })
      try {
        await v.press(end)
        expect(write).toHaveBeenCalledTimes(1)
        expect(saved()).toEqual(v.before)
        expect(steps()).toBe(0)
        await v.press(end)
        expect(steps()).toBe(1)
        expectSave('line')
      } finally {
        write.mockRestore()
      }
    })
    test('snapping shortcuts, raw Alt placement and C between clicks', async () => {
      const v = await open(layout, [back])
      const snap = () => useEditor.getState().snappingModeByContext.item
      await v.tap('Control')
      const first = useEditor.getState().gridSnapStep
      await v.tap('Meta')
      const second = useEditor.getState().gridSnapStep
      const at: [number, number] = [1.68, 0.31]
      for (const [mode, position] of [
        ['grid', [1.65, 0, 0.4]],
        ['off', [1.68, 0, 0.31]],
        ['lines', [1.68, 0, 0.4]],
      ] as const) {
        await v.move(at)
        expect(snap()).toBe(mode)
        expect(clean(ghost()?.position)).toEqual(position)
        await v.tap('Shift')
      }
      expect([first, second]).toEqual([0.25, 0.1])
      await v.click(start)
      await v.key('c')
      await v.click(at, { altKey: true })
      expectSave('alt')
      selected()
      expect(clean(runs()[0]?.position)).toEqual([1.68, 0, 0.31])
    })
    test('raised slab, footprint stays in storey coordinates', async () => {
      const v = await open(layout, [slab(0.4)])
      await v.click(free)
      await v.click([4, 2])
      expectSave(layout === '2d' ? 'slabPlan' : 'slabCanvas')
      expect(runs()[0]!.position[1]).toBe(0)
    })
    test('an enclosed room with no slab', async () => {
      const v = await open(layout, [
        back,
        wall([6, 0], [6, 5]),
        wall([6, 5], [0, 5]),
        wall([0, 5], [0, 0]),
      ])
      await line(v)
      expectSave('room')
      expect(parts()).toHaveLength(5)
    })
    test('change storey mid-leg in a rotated building', async () => {
      const upper = LevelNode.parse({ parentId: building.id, level: 1 })
      const v = await open(layout, [{ ...building, rotation: [0, Math.PI / 2, 0] }, upper])
      const parent = sceneRegistry.nodes.get(building.id)!
      parent.rotation.y = Math.PI / 2
      const high = new Group()
      high.position.y = 3
      parent.add(high)
      sceneRegistry.nodes.set(upper.id, high)
      parent.updateMatrixWorld(true)
      await v.click(free)
      await v.move([4, 2])
      await act(async () => useViewer.getState().setSelection({ levelId: upper.id }))
      expect(ghost()).toBeNull()
      await v.click([1, 2])
      expect(steps()).toBe(0)
      await v.click([3, 2])
      expectSave(layout === '2d' ? 'upperPlan' : 'upperCanvas')
      expect(runs()[0]!.parentId).toBe(upper.id)
    })
  })
for (const plan of [false, true])
  test(`split start in ${plan ? 'plan' : 'canvas'}, finish in the other pane`, async () => {
    const v = await open('split', [back])
    const switchTo = async (onPlan: boolean) => {
      await act(async () => useEditor.setState({ isFloorplanHovered: onPlan }))
      return pane(v, onPlan)
    }
    await (await switchTo(plan)).click(start)
    await (await switchTo(!plan)).click(end)
    expectSave('line')
    await act(async () => useEditor.getState().setViewLayout(sceneLayout(plan ? '2d' : '3d')))
    await (await switchTo(plan)).click(turn)
    expectSave('L')
  })
test('labels, guide colours and sounds', async () => {
  const v = await open('3d', [back, door])
  const { heard, labels } = await captureFeedback(async () => {
    await v.move(free)
    await v.key('r')
    await v.key('t')
    await v.move(start)
    expect(colors(v)).toEqual(expect.arrayContaining(['f59e0b', '22c55e']))
    await v.click(start)
    await v.move(end)
    expect(colors(v)).toContain('ef4444')
    await v.click(end, { altKey: true })
  })
  expect(labels).toEqual(
    expect.arrayContaining([
      'Place Base Cabinet',
      'Wall snap',
      '0.5m',
      '0.6m',
      '0.8m',
      openingReason,
      '1 leg · 1 module · Click to continue · Double-click/Esc to finish',
      '1 leg · 5 modules · Click to continue · Double-click/Esc to finish',
    ]),
  )
  expect(heard).toEqual([
    'sfx:grid-snap',
    'sfx:item-rotate',
    'sfx:item-rotate',
    'sfx:item-pick',
    'sfx:item-pick',
    'sfx:item-place',
  ])
  expectSave('door')
})
for (const layout of layouts)
  test(`2,000 nodes per move ${layout}`, async () => {
    await measureHover(layout, async (count, v, oscillate) => {
      // Ray-box picks, scene raycasts, staged plans, span plans, full Object.values scans, store writes.
      expect(await count(start)).toEqual([2, 0, 1, 0, 1, [0, 0, 0, 1, 0, 1, 1, 0]])
      expect(await count([0.85, 0.4])).toEqual([2, 0, 1, 0, 0, [0, 0, 0, 1, 0, 1, 1, 0]])
      expect(await count(gap)).toEqual([2, 0, 1, 0, 0, [0, 0, 0, 1, 0, 1, 1, 1]])
      await v.key('c')
      await v.click([3.25, 0.4])
      const leg = [0, 0, 1, 1, 0, [0, 0, 0, 1, 0, 0, 1, 0]]
      expect(await count([4.5, 0.4])).toEqual(leg)
      await oscillate([4.2, 0.4], [4.7, 0.4])
      await v.move([4.5, 0.4])
      await v.press([4.5, 0.4])
      // Moving between legs changes the stored parts hidden by the ghost once.
      await v.move([4.8, 2.1])
      leg[5] = [0, 0, 0, 1, 0, 0, 1, 1]
      expect(await count([5.5, 0.4])).toEqual(leg)
      await oscillate([5.5, 0.4], [5.7, 0.4])
      expect(await count([4.8, 2.7])).toEqual(leg)
      await oscillate([4.8, 2.1], [4.8, 2.6])
    })
  }, 20000)
for (const layout of layouts)
  test(`armed single waits while scene is read-only in ${layout}`, async () => {
    const v = await open(layout, [back], false)
    await act(async () => useScene.setState({ readOnly: true }))
    await v.click(start)
    expect(useScene.getState().readOnly).toBe(true)
    expect(saved()).toEqual(v.before)
    expect(steps()).toBe(0)
    await act(async () => useScene.setState({ readOnly: false }))
    await v.press(start)
    expectSave('wall')
    selected()
  })
test('a wall face places on pointer up', async () => {
  const v = await open('3d', [back], false)
  const point = v.canvas!.pointAt(back, new Vector3(1.75, 1, 0.1))
  await v.move(point)
  expect(ghost()?.position).toEqual([1.75, 0, 0.4])
  await v.event('pointerdown', point)
  await v.event('pointerup', point)
  expectSave('wallHit')
  selected()
})
for (const layout of layouts)
  test(`the left return previews and saves in front of the wall in ${layout}`, async () => {
    const v = await open(layout, [back, wall([0.1, 0], [0.1, 4])])
    await v.click([3.25, 0.4])
    await v.click([1, 0.4])
    await v.move([0.7, 2.7])
    expect(ghost()!.position[2]).toBeCloseTo(1.4)
    await v.press([0.7, 2.7])
    expectSave('insideLeft')
    expect(runs()[1]!.position[2]).toBeCloseTo(0.55)
  })
for (const layout of layouts)
  test(`overlapping slabs pin the higher support in ${layout}`, async () => {
    const slabs = [0.2, 0.6].map(slab)
    const v = await open(layout, slabs, false)
    await v.click(free)
    expectSave('two')
    expect(runs()[0]?.supportSlabId).toBe(slabs[1]!.id)
  })
for (const layout of layouts)
  describe(layout, () => {
    test('between clicks the sill drops across the run', async () => {
      const high = windowAt(1.1)
      const v = await open(layout, [back, high])
      await v.click(start)
      await change(high, { position: [1.65, 1.3, 0] })
      await v.click(end)
      expect(preview().reason).toBe(openingReason)
      expect(steps()).toBe(0)
      await v.click([1, 0.4])
      expectSave('byWindow')
    })
    test('a lowered sill blocks a motionless preview', async () => {
      const high = windowAt(1.1)
      const v = await open(layout, [back, high])
      await v.click(start)
      await v.move(end)
      await change(high, { position: [1.65, 1.3, 0] })
      await v.press(end)
      expect(preview().reason).toBe(openingReason)
      expect(parts()).toHaveLength(0)
      expect(steps()).toBe(0)
    })
    for (const continuous of [false, true])
      test(`a still click shows a change of validity before saving a ${continuous ? 'leg' : 'single'}`, async () => {
        const window = windowAt(1.1)
        const v = await open(layout, [back, window], continuous)
        const at: [number, number] = continuous ? end : [1.75, 0.4]
        if (continuous) await v.click(start)
        await v.move(at)
        expect(preview().valid).toBe(true)
        await change(window, { position: [1.65, 1.3, 0] })
        await v.press(at)
        expect(preview().valid).toBe(false)
        expect(steps()).toBe(0)
        await change(window, null)
        expect(preview().valid).toBe(false)
        await v.press(at)
        expect(steps()).toBe(0)
        expect(preview().valid).toBe(true)
        await v.press(at)
        expect(steps()).toBe(1)
        expect(parts()).toHaveLength(continuous ? 5 : 1)
      })
    test('typed neighbor gap', async () => {
      const v = await open(layout, neighbor(), false)
      await v.move([3.75, 0.4])
      expect(dims()).toEqual(['wall-start', 'neighbor-gap', ...sizeFields])
      await v.keys('Tab', 'Tab', ...'.25', 'Enter')
      expect(ghost()?.position).toEqual([3, 0, 0.4])
      await v.press([3.75, 0.4])
      expectSave('gapSaved')
    })
    test('insertion preserves a run without a countertop', async () => {
      const entries = neighbor()
      Object.assign(entries[1]!, { withCountertop: false })
      const v = await open(layout, entries, false)
      await v.click([2.43, 0.4])
      expectSave('counter')
      expect(runs()[0]?.withCountertop).toBe(false)
      selected()
    })
    for (const id of ['wall-cabinet', 'tall-pantry'] as const)
      test(`stretch ${id}`, async () => {
        const v = await open(layout, [back], true, id)
        await line(v)
        expectSave(id === 'wall-cabinet' ? 'upperRun' : 'pantryRun')
        expect(parts()).toHaveLength(5)
      })

    for (const fits of [true, false])
      test(`a return into a ${fits ? 'free' : 'blocked'} gap`, async () => {
        const z = fits ? 1.7 : 1.3
        const obstacle = CabinetNode.parse({
          parentId: level.id,
          position: [3.3, 0, z],
          rotation: -Math.PI / 2,
        })
        const module = CabinetModuleNode.parse({
          parentId: obstacle.id,
          position: [0, 0.1, 0],
          width: 0.5,
        })
        const v = await open(layout, [back, wall([3.7, 0], [3.7, 4]), obstacle, module])
        await line(v)
        await v.move([3.3, 1.2])
        expect(preview().reason).toBe(fits ? null : 'Placement blocked: overlaps an item')
        await v.press([3.3, 1.2])
        expectSave(fits ? 'fits' : 'blocked')
        expect(steps()).toBe(fits ? 2 : 1)
      })
    test('a run stops before a door and another starts after it', async () => {
      const v = await open(layout, [back, door])
      await v.click(start)
      await v.click([1, 0.4])
      await v.key('Escape')
      await v.click([2.75, 0.4])
      await v.click([4, 0.4])
      expectSave('around')
      expect(runs()).toHaveLength(2)
    })
    test('clearance at the start of the wall, millimetres and Escape from a selected field', async () => {
      const v = await open(layout, [back], false)
      await act(async () => useViewer.setState({ metricNotation: 'millimeters' }))
      await v.move([0.25, 0.32], { altKey: true })
      expect(dims()).toEqual(['wall-clearance', ...sizeFields])
      await v.keys('Tab', '2', 'Escape')
      expect(preview().activeDimensionId).toBeNull()
      await v.keys('Tab', ...'100', 'Enter')
      expect(clean(ghost()?.position)).toEqual([0.25, 0, 0.5])
      await v.press([0.25, 0.32])
      expectSave('clearSaved')
    })
    test('the wall moves independently of the inserted cabinet', async () => {
      const v = await open(layout, neighbor(), false)
      await v.click(gap)
      const before = saved()
      await change(back, movedWall)
      expectSave('movedInsert')
      for (const n of [...runs(), ...parts()]) expect(clean(n)).toEqual(clean(before[n.id]))
    })
    test('place again after leaving a stretch and returning', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await v.event(layout === '2d' ? 'pointerout' : 'pointerleave', end)
      expect(ghost()!.width).toBeCloseTo(2.5)
      await v.click(end)
      expectSave('line')
    })

    test('a failed second create rolls back the partially written leg', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      const transact = useScene.document.transact.bind(useScene.document)
      let writes = 0
      const write = spyOn(useScene.document, 'transact').mockImplementation((options, edit) =>
        transact(options, (tx) =>
          edit({
            ...tx,
            applyNodeChanges(changes) {
              for (const create of changes.create ?? []) {
                if (++writes === 2) throw new Error('Rejected module')
                tx.applyNodeChanges({ create: [create] })
              }
            },
          }),
        ),
      )
      try {
        await v.press(end)
        expect(writes).toBe(2)
        expect(saved()).toEqual(v.before)
        expect(steps()).toBe(0)
      } finally {
        write.mockRestore()
      }
      await v.press(end)
      expectSave('line')
      expect(steps()).toBe(1)
    })
  })
test('hover hints', async () => {
  const v = await open('3d', neighbor())
  const { labels } = await captureFeedback(async () => {
    await v.move([0.25, 0.4])
    await v.move([2.75, 0.4])
    await v.key('c')
    await v.move([2.45, 0.4])
  })
  expect(labels).toEqual(
    expect.arrayContaining([
      'Corner snap',
      'Edge snap',
      'Join Counter · right side · Depth matched',
    ]),
  )
})
for (const layout of layouts)
  for (const [side, x, obstacle] of [
    ['left', 1.55, 1.25],
    ['right', 2.45, 2.75],
  ] as const)
    test(`blocked on the ${side} in ${layout}`, async () => {
      const v = await open(
        layout,
        [
          ...neighbor(),
          ItemNode.parse({ parentId: level.id, position: [obstacle, 0, 0.4], asset: boxAsset }),
        ],
        false,
      )
      await v.click([x, 0.4])
      expect(preview().reason).toBe(`Blocked beside Counter · ${side} side`)
      expect(saved()).toEqual(v.before)
    })

test('plan labels select width or depth, Tab also reaches height', async () => {
  const v = await open('2d', [], false)
  await v.move(free)
  const plan = v.plan!
  const labels = plan
    .root()
    .querySelectorAll('[data-floorplan-placement-dimensions] [data-floorplan-dimension]')
  expect(labels).toHaveLength(2)
  await plan.event('click', free, {}, labels[1]!)
  expect(preview().activeDimensionId).toBe('cabinet-depth')
  await v.key('Tab')
  expect(preview().activeDimensionId).toBe('cabinet-height')
  await v.key('Escape')
  expect(saved()).toEqual(v.before)
})

const islandChip = () => nodeRegistry.get('cabinet')!.toolHints!.find((h) => h.key === 'I')!.chip!

for (const layout of layouts)
  describe(layout, () => {
    for (const via of ['key', 'chip'])
      for (const mode of ['free', 'snapped', 'typing'])
        test(`I via ${via} while ${mode}`, async () => {
          const v = await open(layout, mode === 'free' ? [] : [back], false)
          const at: [number, number] =
            mode === 'free'
              ? free
              : layout === '2d'
                ? [1.75, 0.4]
                : v.canvas!.pointAt(back, new Vector3(1.75, 1, 0.1))
          await v.move(at)
          if (mode !== 'free') expect(ghost()?.position).toEqual([1.75, 0, 0.4])
          if (mode === 'typing') {
            await v.keys('2', '4')
            expect(typing().isActive).toBe(true)
          }
          const chip = islandChip()
          if (via === 'key') await v.key('i')
          else await act(async () => chip.cycle())
          if (mode === 'typing' && via === 'key') {
            expect(chip.value()).toBe('cabinet')
            expect(typing().fields).toEqual(['24i', ''])
            await v.keys('n', 'Enter')
            expectSave('typedInches')
            expect(clean(runs()[0]?.position)).toEqual([0.8596, 0, 0.4])
          } else {
            expect(chip.value()).toBe('island')
            expect(typing().isActive).toBe(false)
            expect(dims()).toEqual([])
            // On a face the chip uses the live pose. Plan keeps the original pointer.
            const typedFace = mode === 'typing' && layout !== '2d'
            const position = mode === 'free' ? [1.77, 0, 2.1] : [typedFace ? 2.27 : 1.77, 0, 0.6]
            expect(clean(ghost()?.position)).toEqual(position)
            await v.press(at)
            expectSave(mode === 'free' ? 'freeIsland' : typedFace ? 'typedIsland' : 'wallIsland')
            expect(clean(runs()[0]?.position)).toEqual(position)
          }
          selected()
        })

    test('R and T accumulate against the wall and turn the next free cabinet', async () => {
      const v = await open(layout, [back], false)
      await v.move(start)
      for (const key of ['r', 'r', 'r', 't']) {
        await v.key(key)
        expect(ghost()!.rotation).toBeCloseTo(0)
      }
      await v.move(free)
      expect(ghost()!.rotation).toBeCloseTo(Math.PI / 2)
      await v.press(free)
      expectSave('turned')
    })

    for (const [input, width, recording] of [
      [`2' 6"`, 0.762, 'thirtyInches'],
      ['24in', 0.6096, 'twoFeet'],
      ['2ft', 0.6096, 'twoFeet'],
    ] as const)
      test(`width accepts ${input} as text including spaces and unit letters`, async () => {
        const v = await open(layout, [], false)
        await v.move(free)
        await v.keys('Tab', ...input)
        expect(preview()).toMatchObject({
          activeDimensionId: 'cabinet-width',
          dimensionInput: input,
        })
        expect(islandChip().value()).toBe('cabinet')
        await v.key('Enter')
        expect(ghost()!.width).toBeCloseTo(width)
        await v.press(free)
        expectSave(recording)
        expect(parts()[0]!.width).toBeCloseTo(width)
      })

    for (const loss of ['blur', 'leave'])
      test(`a partial dimension and a stretch survive ${loss}`, async () => {
        const v = await open(layout, [back])
        const lose = (at: [number, number]) =>
          loss === 'blur' ? blur(v) : v.event(layout === '2d' ? 'pointerout' : 'pointerleave', at)
        await v.move(start)
        await v.keys('Tab', 'Tab', '5')
        await lose(start)
        expect(preview()).toMatchObject({ activeDimensionId: 'cabinet-width', dimensionInput: '5' })
        await v.keys('0', 'c', 'm', 'Enter')
        expect(ghost()?.width).toBe(0.5)
        await v.press(start)
        await v.move(end)
        const shown = ghost()
        expect(shown!.width).toBeCloseTo(2.5)
        await lose(end)
        expect(ghost()).toEqual(shown)
        expect(saved()).toEqual(v.before)
        await v.press(end)
        expectSave('line')
      })

    test('the last modules reach a higher support than the first', async () => {
      const high = slab(0.6)
      high.polygon = [
        [3, 0],
        [6, 0],
        [6, 6],
        [3, 6],
      ]
      const v = await open(layout, [slab(0.2), high])
      await v.click(free)
      await v.click([4, 2])
      expect(runs()[0]?.supportSlabId).toBe(high.id)
      expectSave(layout === '2d' ? 'supportPlan' : 'supportCanvas')
    })

    for (const island of [true, false])
      test(`preview includes the exact upper parts of an ${island ? 'island' : 'along-wall'} corner`, async () => {
        const v = await open(layout, island ? [] : [back])
        if (island) await v.key('i')
        await line(v)
        expectSave(island ? 'islandLine' : 'line')
        await v.move(turn)
        expect(preview().valid).toBe(true)
        // The island starts 20 mm further along the grid and ends with a 480 mm module.
        // Check the pointer first, then point at the recorded span for the graph comparison.
        expect(ghost()!.width).toBeCloseTo(island ? 2.4 : 2.6, 6)
        const at: [number, number] = island ? [turn[0], 2.68] : turn
        if (island) await v.move(at)
        expect(ghost()!.width).toBeCloseTo(island ? 2.38 : 2.6)
        const children = preview().contextNodes.filter(
          (n) => n.parentId === ghost()!.id && 'moduleKind' in n,
        )
        expect(children.map((n) => n.id)).toEqual(ghost()!.children)
        expect(children.every((n) => 'depth' in n && n.depth === 0.6)).toBe(true)
        expect(preview().contextNodes.filter((n) => n.name === 'Wall Cabinet')).toHaveLength(
          island ? 0 : 2,
        )
        if (v.plan) {
          const outline = v.plan.root().querySelector('[data-floorplan-placement-preview]')!
          expect(outline.querySelectorAll('rect[stroke-dasharray]').length).toBe(island ? 0 : 6)
        }
        const meshes = new Set<string>()
        v.canvas!.scene().traverseVisible((object) => {
          const material = (object as Mesh).material
          if (object.userData.nodeId && !Array.isArray(material) && material?.opacity === 0.55)
            meshes.add(object.userData.nodeId)
        })
        for (const part of preview().contextNodes)
          if ('moduleKind' in part && !nodes()[part.id]) expect(meshes.has(part.id)).toBe(true)
        await v.press(at)
        expectSave(island ? 'islandCorner' : 'L')
        const uppers = runs().filter((r) => r.runTier === 'wall')
        expect(uppers.map((r) => r.name)).toEqual(
          island ? [] : ['Corner Wall Bridge', 'Corner Wall Run'],
        )
        expect(uppers.flatMap((r) => r.children)).toHaveLength(island ? 0 : 2)
        expect(parts().filter((m) => m.name === 'Wall Cabinet')).toHaveLength(island ? 0 : 2)
      })

    test('a corner shown 0.8 m deep saves a 0.8 m return', async () => {
      const v = await open(layout, [back])
      await v.move(start)
      await v.keys('Tab', 'Tab', 'Tab', ...'.8', 'Enter')
      await line(v)
      expectSave('deepLine')
      await v.move(turn)
      expect(preview().valid).toBe(true)
      expect(ghost()?.depth).toBe(0.8)
      await v.press(turn)
      expectSave('deepCorner')
      expect(
        runs()
          .slice(0, 2)
          .map((r) => r.depth),
      ).toEqual([0.8, 0.8])
    })
    for (const [preset, recording] of [
      ['wall-cabinet', 'upperRun'],
      ['tall-pantry', 'pantryRun'],
    ] as const)
      test(`a refused ${preset} corner saves nothing`, async () => {
        const v = await open(layout, [back], true, preset)
        await line(v)
        expectSave(recording)
        const before = saved()
        await v.move(turn)
        expect(preview()).toMatchObject({ valid: false, reason: cornerReason })
        expect(ghost()).toBeNull()
        await v.press(turn)
        expect(saved()).toEqual(before)
        expect(steps()).toBe(1)
      })
  })

for (const layout of ['3d', 'split'] as const)
  for (const hit of ['other storey', 'wall top', 'item with snap off', 'item with Alt'] as const)
    test(`${layout} hit on ${hit} places on the active floor`, async () => {
      const upper = LevelNode.parse({ parentId: building.id, level: 1 })
      const other = WallNode.parse({
        parentId: upper.id,
        start: back.start,
        end: back.end,
        thickness: 0.2,
        height: 3,
      })
      const item = ItemNode.parse({
        parentId: level.id,
        position: [1.75, 1.2, -5.05],
        asset: boxAsset,
      })
      const target = hit === 'other storey' ? other : hit === 'wall top' ? back : item
      const v = await open(layout, target === other ? [upper, other] : [target], false)
      const altKey = hit === 'item with Alt'
      if (!altKey) await v.tap('Shift')
      const point = new Vector3(
        1.75,
        target === other ? 4 : target === back ? 3 : 1.3,
        target === item ? -5 : 0.1,
      )
      const at = v.canvas!.pointAt(target, point, target === back)
      // The top keeps the wall hit's X/Z. Other hits follow the ray to the floor.
      const position = target === back ? [point.x, 0, point.z] : [at[0], 0, at[1]]
      await v.move(at, { altKey })
      expect(clean(ghost()?.position)).toEqual(clean(position))
      await v.press(at, { altKey })
      expectSave(target === other ? 'otherStorey' : target === back ? 'wallTop' : 'itemHit')
      expect(runs()[0]?.parentId).toBe(level.id)
      expect(clean(runs()[0]?.position)).toEqual(clean(position))
      selected()
    })

for (const layout of layouts)
  describe(layout, () => {
    test('straight on appends to the same row, from the built edge', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.click([5, 0.4])
      expect(runs()).toHaveLength(1)
      expect(parts().map((m) => m.position[0])).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4])
    })
    test('a turn away from the room is refused even with Alt', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.click([3.3, -2], { altKey: true })
      expect(preview().reason).toBe('Cabinets can only turn toward the room.')
      expectSave('line')
    })
    test('a wall across the return stops it even in the middle of a module', async () => {
      const v = await open(layout, [back, wall([2, 1.7], [4, 1.7])])
      await line(v)
      await v.move(turn)
      expect(ghost()!.width).toBeCloseTo(1.5)
      await v.press(turn)
      const leg = runs()[1]!
      expect(
        leg.children.reduce((length, id) => length + (nodes()[id] as CabinetModuleNode).width, 0),
      ).toBeCloseTo(1.5)
    })
    test('a wall clips the first leg and a straight extension', async () => {
      const v = await open(layout, [back, wall([3.3, 0], [3.3, 2])])
      await v.click(start)
      await v.click([5, 0.4])
      expect(parts().reduce((length, m) => length + m.width, 0)).toBeCloseTo(2.7)
      const before = saved()
      await v.click([5, 0.4])
      expect(preview().reason).toBe('No space in this run')
      expect(saved()).toEqual(before)
    })
    test('Escape from typed length restores the loose leg and bare Enter places it once', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await v.key('3')
      expect(ghost()!.width).toBeCloseTo(3)
      await v.key('Escape')
      expect(ghost()!.width).toBeCloseTo(2.5)
      await v.keys('Enter', 'Enter')
      expectSave('line')
      expect(steps()).toBe(1)
      expect(ghost()).toBeNull()
    })
    test('Enter places the shown length just once and ends the run', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await v.keys('3', 'Enter', 'Enter')
      expect(parts()).toHaveLength(6)
      expect(steps()).toBe(1)
      expect(ghost()).toBeNull()
    })
    test('Backspace drops the loose leg', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.move(turn)
      await v.keys('Backspace', 'Enter')
      expect(ghost()).toBeNull()
      expectSave('line')
    })
    test('a short right press puts the tool away', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.event('pointerdown', end, { button: 2, buttons: 2 })
      await v.event('pointerup', end, { button: 2, buttons: 0 })
      expect(useEditor.getState().tool).toBeNull()
      expect(saved()).toEqual(v.before)
    })
    test('a still click after a move of the wall only shows its new face', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await change(back, movedWall)
      await v.press(end)
      expect(steps()).toBe(0)
      await v.press(end)
      expect(runs()[0]!.position[2]).toBeCloseTo(2.4)
    })
    test('a still click after a neighbor moves waits for the new preview', async () => {
      const v = await open(layout, neighbor(), false)
      await v.move(gap)
      await change(runs()[0]!, { position: [4, 0, 4] })
      await v.press(gap)
      expect(steps()).toBe(0)
    })
    test('read-only stops a run before its anchor', async () => {
      const v = await open(layout, [back])
      await act(async () => useScene.setState({ readOnly: true }))
      await v.click(start)
      await act(async () => useScene.setState({ readOnly: false }))
      await v.click(end)
      expect(saved()).toEqual(v.before)
    })
    test('a rejected typed leg keeps its text and ids for a retry', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await v.key('3')
      const shown = [preview().node!, ...preview().contextNodes]
      const write = spyOn(useScene, 'transaction').mockImplementationOnce(() => {
        throw new Error('Rejected')
      })
      try {
        await v.key('Enter')
        expect(write).toHaveBeenCalledTimes(1)
        expect(typing().fields).toEqual(['3', ''])
        expect(saved()).toEqual(v.before)
      } finally {
        write.mockRestore()
      }
      await v.key('Enter')
      expect(steps()).toBe(1)
      for (const node of shown) expect(nodes()[node.id]).toEqual(node)
    })
    test('a return shows the actual upper cabinets and exact created ids', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.move(turn)
      const shown = [preview().node!, ...preview().contextNodes]
      expect(shown.filter((n) => n.name === 'Wall Cabinet')).toHaveLength(2)
      await v.press(turn)
      for (const n of shown) expect(nodes()[n.id]).toEqual(n)
    })
    test('an island corner has no wall cabinets', async () => {
      const v = await open(layout)
      await v.key('i')
      await line(v)
      await v.click(turn)
      expect(runs().map((r) => r.runTier)).toEqual(['base', 'base'])
      expect(parts().filter((n) => n.name === 'Wall Cabinet')).toHaveLength(0)
    })
    test('a typed depth holds for the return and the next leg', async () => {
      const v = await open(layout, [back])
      await v.move(start)
      await v.keys('Tab', 'Tab', 'Tab', ...'.8', 'Enter')
      await line(v)
      await v.click([3.4, 2.9])
      await v.click([1.3, 3.3])
      expect(
        runs()
          .filter((r) => r.runTier === 'base')
          .map((r) => r.depth),
      ).toEqual([0.8, 0.8, 0.8])
    })
    test('the left return fills the same length as a right return', async () => {
      const v = await open(layout, [back])
      await v.click([3.25, 0.4])
      await v.click([1, 0.4])
      await v.click([0.7, 2.7])
      expect(
        runs()[1]!.children.reduce((n, id) => n + (nodes()[id] as CabinetModuleNode).width, 0),
      ).toBeCloseTo(2.6)
    })
    test('a pantry corner is refused before the click', async () => {
      const v = await open(layout, [back], true, 'tall-pantry')
      await line(v)
      await v.move(turn)
      expect(preview().reason).toBe(cornerReason)
    })
  })

test('many moves in one frame stage and publish the last position once', async () => {
  const v = await open('3d', [back])
  await v.click(start)
  const plans = spyOn(stage, 'stageSceneEdit')
  const draws = spyOn(preview(), 'set')
  try {
    await act(async () => {
      for (const x of [1, 1.5, 2, 2.5, 3]) {
        emitter.emit('grid:move', {
          position: [x, 0, 0.4],
          localPosition: [x, 0, 0.4],
          nativeEvent: {},
        } as never)
      }
      expect(plans).not.toHaveBeenCalled()
      paintFrame()
    })
    expect(plans).toHaveBeenCalledTimes(1)
    expect(draws).toHaveBeenCalledTimes(1)
    expect(ghost()!.width).toBeCloseTo(2.5)
    await v.key('Enter')
    expect(plans).toHaveBeenCalledTimes(1)
    expectSave('line')
  } finally {
    plans.mockRestore()
    draws.mockRestore()
  }
})

for (const layout of layouts)
  describe(`continuous row in ${layout}`, () => {
    for (const patch of [movedWall, { name: 'Renamed' }])
      test(`queued move survives a wall ${'name' in patch ? 'rename' : 'move'}`, async () => {
        const v = await open(layout, [back])
        await v.click(start)
        await (layout === '2d' ? v.plan! : v.canvas!).event('pointermove', end)
        await change(back, patch)
        const z = 'name' in patch ? 0.4 : 2.4
        expect(clean(ghost())).toMatchObject({ width: 2.5, position: [1.75, 0, z] })
        await v.press(end)
        expect(steps()).toBe(1)
        expect(runs()[0]!.position[2]).toBeCloseTo(z)
      })

    test('a click before paint cannot save a changed wall placement', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await change(back, movedWall)
      const input = layout === '2d' ? v.plan! : v.canvas!
      await input.event('pointermove', end)
      for (const type of ['pointerdown', 'pointerup', 'click'])
        await input.event(type, end, { detail: 1, buttons: type === 'pointerdown' ? 1 : 0 })
      expect(steps()).toBe(0)
      expect(ghost()!.position[2]).toBeCloseTo(2.4)
      await v.press(end)
      expect(steps()).toBe(1)
    })

    for (const via of ['key', 'chip', 'setting'])
      test(`single via ${via} drops the loose leg before the next input`, async () => {
        const v = await open(layout, [back])
        await v.click(start)
        await v.move(end)
        if (via === 'key') await v.key('c')
        else {
          await v.key('2')
          await act(async () => {
            const editor = useEditor.getState()
            if (via === 'chip') editor.cycleContinuation('cabinet')
            else editor.setContinuation('cabinet', 'single')
          })
        }
        expect(typing().isActive).toBe(false)
        expect(ghost()?.children).toHaveLength(1)
        await v.key('Enter')
        expect(saved()).toEqual(v.before)
        await v.press(end)
        expect(parts()).toHaveLength(1)
        selected()
      })

    test('switching to single closes the open dimension of the loose leg', async () => {
      const v = await open(layout, [back])
      await v.click(start)
      await v.move(end)
      await v.keys('Tab', '2')
      expect(preview()).toMatchObject({ activeDimensionId: 'wall-start', dimensionInput: '2' })
      await act(async () => useEditor.getState().setContinuation('cabinet', 'single'))
      expect(preview()).toMatchObject({ activeDimensionId: null, dimensionInput: '' })
      const at = ghost()!.position
      await v.key('Enter')
      expect(ghost()!.position).toEqual(at)
      expect(steps()).toBe(0)
    })

    test('a continuation offers no field that moves the start of the leg', async () => {
      const v = await open(layout, [back])
      await line(v)
      await v.move([4.5, 0.4])
      expect(dims()).toEqual([])
      await v.key('Tab')
      expect(preview().activeDimensionId).toBeNull()
      await v.press([4.5, 0.4])
      expect(runs()).toHaveLength(1)
      expect(parts()).toHaveLength(8)
    })

    for (const [leg, input, length] of [
      ['first', '0.75', 0.75],
      ['first', '0.35', 0.35],
      ['straight', '2ft 6in', 0.762],
      ['straight', '1.05', 1.05],
      ['corner', '0.95', 0.95],
      ['corner', '1.35', 1.35],
      ['corner', '1.65', 1.65],
    ] as const)
      test(`builds ${input} exactly on the ${leg} leg`, async () => {
        const v = await open(layout, [back])
        if (leg === 'first') await v.click(start)
        else await line(v)
        const before = parts().length
        await v.move(leg === 'first' ? end : leg === 'corner' ? turn : [4.5, 0.4])
        await v.keys(...input)
        const shown = ghost()!
        expect(shown.width).toBeCloseTo(length, 6)
        if (leg !== 'corner')
          expect(shown.position[0] - shown.width / 2).toBeCloseTo(before ? 3 : 0.5)
        await v.key('Enter')
        expect(
          parts()
            .slice(before)
            .filter((m) => m.parentId === shown.id)
            .reduce((sum, m) => sum + m.width, 0),
        ).toBeCloseTo(length, 6)
      })

    for (const [preset, z, widths] of [
      ['base-door', 1.22, [0.6, 0.5]],
      ['base-door', 2.25, [0.6, 0.5, 0.5, 0.5]],
      ['sink-base', 1.52, [0.6, 0.8]],
    ] as const)
      test(`a pointed return drops the short tail at ${z} m`, async () => {
        const v = await open(layout, [back], true, preset)
        await v.click(start)
        await v.click([ghost()!.position[0] + 0.01, 0.4])
        const at: [number, number] = [1.5, z]
        await v.move(at)
        const leg = ghost()!
        expect(leg.width).toBeCloseTo(widths.reduce((sum, w) => sum + w, 0))
        await v.press(at)
        expect(
          parts()
            .filter((m) => m.parentId === leg.id)
            .map((m) => m.width),
        ).toEqual([...widths])
      })

    for (const width of [0.9, 0.8, 0.35])
      test(`pointed and typed return after a ${width} m cabinet`, async () => {
        const v = await open(layout, [back], true, width === 0.8 ? 'sink-base' : 'base-door')
        await v.move(start)
        if (width === 0.9) await v.keys('Tab', 'Tab', ...'0.9', 'Enter')
        await v.press(start)
        await v.click(width === 0.35 ? [3.35, 0.4] : start)
        const last = parts().at(-1)!
        expect(last.width).toBeCloseTo(width)
        await v.move([runs()[0]!.position[0] + last.position[0] + width / 2 + 0.3, 2.1])
        expect(ghost()!.width).toBeCloseTo(2)
        await v.keys('2')
        expect(ghost()!.width).toBeCloseTo(2)
        await v.key('Enter')
        expect(
          parts()
            .filter((m) => m.parentId === runs()[1]!.id)
            .reduce((sum, m) => sum + m.width, 0),
        ).toBeCloseTo(2)
      })
  })

for (const [id, width, depth, height] of presets)
  test(`first, return and straight with ${id}`, async () => {
    const v = await open('3d', [back], true, id)
    await v.click(start)
    await v.click([ghost()!.position[0] + 0.01, 0.4])
    const first = parts()[0]!
    expect(first).toMatchObject({ width, depth, carcassHeight: height })
    await v.move([1.5, 2.1])
    if (first.cabinetType === 'tall' || runs()[0]!.runTier === 'wall')
      expect(preview().reason).toBe(cornerReason)
    else {
      expect(preview().valid).toBe(true)
      await v.key('2')
      expect(ghost()!.width).toBeCloseTo(2)
      await v.key('Escape')
    }
    await v.click([3.8, 0.4])
    expect(runs()).toHaveLength(1)
    expect(parts().length).toBeGreaterThan(1)
    for (const part of parts()) {
      expect(part).toMatchObject({
        cabinetType: first.cabinetType,
        depth,
        carcassHeight: height,
      })
      expect(part.name?.replace(/ \d+$/, '')).toBe(first.name)
      expect(part.stack?.map((s) => s.type)).toEqual(first.stack?.map((s) => s.type))
    }
  })

for (const setting of ['size', 'preset', 'island', 'level', 'view'])
  test(`changing ${setting} during a typed return`, async () => {
    const upper = LevelNode.parse({ parentId: building.id, level: 1 })
    const v = await open('split', [back, upper])
    await line(v)
    await v.move(turn)
    await v.keys(...'1.25')
    const before = saved()
    await act(async () => {
      const editor = useEditor.getState()
      if (setting === 'size')
        editor.setToolDefaults('cabinet', { ...editor.toolDefaults.cabinet, width: 0.9 })
      if (setting === 'preset') beginKitchenPlacement('fridge-single')
      if (setting === 'island') islandChip().cycle()
      if (setting === 'level') useViewer.getState().setSelection({ levelId: upper.id })
      if (setting === 'view') editor.setViewLayout(sceneLayout('2d'))
    })
    expect(saved()).toEqual(before)
    if (setting === 'view') {
      expect(ghost()?.width).toBeCloseTo(1.25)
      await v.key('Enter')
      expect(steps()).toBe(2)
      expect(runs()[1]?.parentId).toBe(runs()[0]!.id)
    } else {
      expect(typing().isActive).toBe(false)
      expect(ghost()).toBeNull()
      await v.key('Enter')
      expect(saved()).toEqual(before)
      await v.move(free)
      if (setting === 'size') expect(ghost()?.width).toBeCloseTo(0.9)
      if (setting === 'preset') expect(ghost()?.width).toBeCloseTo(0.76)
      if (setting === 'island') expect(ghost()?.withFinishedBack).toBe(true)
      if (setting === 'level') expect(ghost()?.parentId).toBe(upper.id)
    }
  })

test('a typed tail fits between the last full cabinet and a wall', async () => {
  const v = await open('3d', [back, wall([3.85, 0], [3.85, 2])])
  await line(v)
  await v.move([4, 0.4])
  await v.keys(...'0.75')
  expect(ghost()!.width).toBeCloseTo(0.75)
  await v.key('Enter')
  expect(
    parts()
      .slice(5)
      .map((m) => m.width),
  ).toEqual([0.5, 0.25])
})

test('a short pointed turn is measured from the back of a wide end cabinet', async () => {
  const v = await open('3d', [back], true, 'sink-base')
  await v.click(start)
  await v.click([ghost()!.position[0] + 0.01, 0.4])
  await v.move([1.5, 1.3])
  expect(ghost()!.width).toBeCloseTo(1.2)
  await v.key('Enter')
  expect(steps()).toBe(2)
})

test('a wall trimming the source does not shorten the typed return', async () => {
  const v = await open('3d', [back, wall([3.55, 0], [3.55, 4])])
  await line(v)
  await v.move([3.15, 2.1])
  await v.key('2')
  expect(ghost()!.width).toBeCloseTo(2)
  await v.key('Enter')
  expect(steps()).toBe(2)
})

for (const layout of ['2d', '3d'] as const) {
  for (const direction of [-1, 1])
    for (const island of [false, true])
      test(`resting at the end continues straight in ${layout}, direction ${direction}, island ${island}`, async () => {
        const v = await open(layout, island ? [] : [back])
        if (island) await v.key('i')
        await v.click(direction === 1 ? start : [3.25, 0.4])
        await v.click(direction === 1 ? end : [1, 0.4])
        const run = runs()[0]!
        const last = parts().at(-1)!
        const x = run.position[0] + last.position[0] + (direction * last.width) / 2
        const z = run.position[2]
        const straight = () => {
          expect(preview().reason).toBeNull()
          expect(preview().valid).toBe(true)
          expect(ghost()?.rotation).toBeCloseTo(0)
          expect(ghost()!.position[0] - (direction * ghost()!.width) / 2).toBeCloseTo(x)
        }
        straight()
        for (const [along, across] of [
          [0, 0.05],
          [-1, -0.2],
          [0, -0.55],
          [0, 0.55],
          [1.3, -0.9],
        ] as const) {
          await v.move([x + direction * along, z + across])
          straight()
        }
        await v.move([x, z - 1])
        expect(preview().reason).toBe('Cabinets can only turn toward the room.')
        await v.click([x, z])
        expect(steps()).toBe(2)
        expect(parts().at(-1)!.parentId).toBe(run.id)
      })

  test(`resting against the side wall is quiet in ${layout}`, async () => {
    const v = await open(layout, [back, wall([3.1, 0], [3.1, 2])])
    await line(v)
    expect(steps()).toBe(1)
    expect(ghost()).toBeNull()
    expect(preview()).toMatchObject({ valid: true, reason: null })
    expect(colors(v)).not.toContain('ef4444')
    await v.press(end)
    expect(steps()).toBe(1)
    await v.move([4, 0.4])
    expect(preview().reason).toBe('No space in this run')
  })

  for (const input of ['click', 'Enter'])
    test(`${input} shows a newly unblocked blank end before saving in ${layout}`, async () => {
      const side = wall([3.1, 0], [3.1, 2])
      const v = await open(layout, [back, side])
      await line(v)
      expect(ghost()).toBeNull()
      await change(side, null)
      const accept = () => (input === 'click' ? v.press(end) : v.key('Enter'))
      expect(ghost()).toBeNull()
      await accept()
      expect(parts()).toHaveLength(5)
      expect(ghost()?.width).toBeCloseTo(0.5)
      await accept()
      expect(parts()).toHaveLength(6)
      if (input === 'Enter') expect(ghost()).toBeNull()
    })

  test(`Enter ends a run with no room at the blank end in ${layout}`, async () => {
    const v = await open(layout, [back, wall([3.1, 0], [3.1, 2])])
    await line(v)
    expect(ghost()).toBeNull()
    await v.key('Enter')
    await v.move(free)
    expect(ghost()?.children).toHaveLength(1)
    expect(parts()).toHaveLength(5)
    expect(steps()).toBe(1)
  })

  test(`plain finger taps propose and build each leg at its own point in ${layout}`, async () => {
    const v = await open(layout, [back])
    const input = layout === '2d' ? v.plan! : v.canvas!
    const tap = async (at: [number, number]) => {
      const original = useScene.getState().nodes
      const shown = new Map()
      const stop = usePlacementPreview.subscribe(({ node, contextNodes }) => {
        if (node && original === useScene.getState().nodes)
          for (const part of [node, ...contextNodes]) shown.set(part.id, part)
      })
      const before = saved()
      try {
        for (const type of ['pointerdown', 'pointerup', 'click']) {
          await input.event(type, at, {
            isPrimary: true,
            pointerType: 'touch',
            buttons: type === 'pointerdown' ? 1 : 0,
            detail: 1,
          })
          await act(async () => paintFrame())
        }
        for (const node of [...runs(), ...parts()])
          if (!before[node.id]) expect(shown.get(node.id)).toEqual(node)
      } finally {
        stop()
      }
    }
    await tap(start)
    expect(steps()).toBe(0)
    await tap(end)
    expectSave('line')
    await tap(turn)
    expectSave('L')
    await tap([1.3, 3.05])
    expectSave('U')
  })

  test(`a deleted end releases the cabinet in hand in ${layout}`, async () => {
    const v = await open(layout, [back])
    await line(v)
    await v.move(turn)
    await v.key('2')
    await change(parts().at(-1)!, null)
    expect(typing().isActive).toBe(false)
    expect(ghost()).toBeNull()
    await v.move(free)
    expect(preview().reason).toBeNull()
    expect(ghost()?.children).toHaveLength(1)
    await v.press(free)
    expect(steps()).toBe(0)
    await v.click([4, 2])
    expect(steps()).toBe(1)
  })

  test(`a deleted wall frees the started row in ${layout}`, async () => {
    const v = await open(layout, [back])
    await v.click(start)
    await change(back, null)
    await v.move(end)
    expect(preview().reason).toBeNull()
    expect(ghost()?.width).toBeCloseTo(2.5)
    await v.press(end)
    expect(parts()).toHaveLength(5)
    expect(runs()[0]?.position).toEqual([0.75, 0, 0.4])
  })
}

test('the ghost uses the in-hand materials, opacity and shadow', async () => {
  const v = await open('3d')
  await v.move(free)
  const appearance = (root: Object3D, draft: boolean) => {
    const slots = new Set<string>()
    root.traverseVisible((o) => {
      const m = (o as Mesh).material
      if (!m || Array.isArray(m) || !('color' in m) || (draft && !o.userData.nodeId)) return
      if (draft) expect([m.transparent, m.opacity]).toEqual([true, 0.55])
      slots.add(
        [
          o.userData.slotId,
          m.type,
          (m.color as import('three').Color).getHexString(),
          o.castShadow,
          o.layers.mask,
        ].join('/'),
      )
    })
    return [...slots].sort()
  }
  const original = buildCabinetGeometry(
    cabinetInHand({ island: false, defaults: useEditor.getState().toolDefaults.cabinet }),
  )
  const expected = appearance(original, false)
  expect(expected.length).toBeGreaterThan(1)
  expect(appearance(v.canvas!.scene(), true)).toEqual(expected)
})

test('only a visible change to a stored worktop ghosts it in both views', async () => {
  const v = await open('split', neighbor())
  const run = runs()[0]!
  const check = (changed: boolean) => {
    const ids = new Set()
    v.canvas!.scene().traverseVisible((o) => {
      if (!(o as Mesh).material) return
      ids.add(o.userData.nodeId)
      if (o.userData.nodeId === run.id) expect(o.userData.slotId).toBe('countertop')
    })
    expect(ids.has(run.id)).toBe(changed)
    const plan = v.plan!.root().querySelector('[data-floorplan-placement-preview]')!
    expect(plan.querySelectorAll('rect[stroke-width="0.022"]').length).toBe(changed ? 2 : 1)
    expect(useLiveNodeOverrides.getState().overrides.has(run.id)).toBe(changed)
  }
  await v.move([2, 1.45])
  check(false)
  await v.move([1.25, 0.4])
  check(true)
  await v.move([2, 1.45])
  check(false)
})

test('a snap from the floor to a run end plays pick once', async () => {
  const v = await open('3d', neighbor(), false)
  const { heard } = await captureFeedback(async () => {
    await v.move(free)
    await v.move([2.75, 0.4])
    await v.move([2.76, 0.4])
  })
  expect(heard).toEqual(['sfx:grid-snap', 'sfx:item-pick'])
})

for (const dimension of ['distance', 'gap', 'size'])
  test(`alignment guides during ${dimension} typing`, async () => {
    const v = await open('3d', neighbor(), false)
    await v.move(start)
    const guides = () => useAlignmentGuides.getState().guides
    const before = guides()
    expect(before.length).toBeGreaterThan(0)
    if (dimension === 'distance') await v.key('1')
    else {
      const id = dimension === 'size' ? 'cabinet-width' : 'neighbor-gap'
      for (const field of dims()) {
        await v.key('Tab')
        if (field === id) break
      }
      expect(preview().activeDimensionId).toBe(id)
      await v.key('7')
    }
    expect(guides()).toEqual(dimension === 'size' ? [] : before)
  })

test('lengthening a plan leg redraws only its changed outline and tail', async () => {
  const v = await open('2d', [back])
  const render = spyOn(
    FloorplanGeometryRenderer as unknown as {
      type(props: { geometry: FloorplanGeometry }): unknown
    },
    'type',
  )
  const draw = spyOn(nodeRegistry.get('cabinet')!, 'floorplan')
  try {
    await v.click(start)
    const picture = async (x: number) => {
      draw.mockClear()
      render.mockClear()
      await v.move([x, 0.4])
      expect(draw).toHaveBeenCalledTimes(1)
      return (draw.mock.results[0]!.value as Extract<FloorplanGeometry, { kind: 'group' }>).children
    }
    const before = await picture(3)
    const after = await picture(3.5)
    expect(before).toHaveLength(6)
    expect(after).toHaveLength(7)
    const changed = after.filter((part) => !before.includes(part))
    expect(changed).toHaveLength(2)
    expect(render.mock.calls.map(([props]) => props.geometry)).toEqual(changed)
  } finally {
    draw.mockRestore()
    render.mockRestore()
  }
})

for (const layout of layouts) {
  test(`a free start along a wall leaves room to grow in ${layout}`, async () => {
    const v = await open(layout, [back, wall([3.1, 0], [3.1, 2])])
    useEditor.getState().setSnappingMode('item', 'off')
    const at: [number, number] = [0.75, 0.31]
    await v.move(at, { ctrlKey: true })
    expect(preview().valid).toBe(true)
    expect(ghost()?.position[2]).toBeCloseTo(at[1])
    await v.press(at)
    await v.move([4, at[1]])
    expect(preview()).toMatchObject({ valid: true, reason: null })
    expect(ghost()?.width).toBeCloseTo(2.5)
    await v.press([4, at[1]])
    expect(parts()).toHaveLength(5)
    expect(runs()[0]?.position[2]).toBeCloseTo(at[1])
  })
}

test('a standing worktop stays solid when its outline changes in both panes', async () => {
  const v = await open('split', [back])
  await line(v)
  const run = runs()[0]!
  for (const at of [[5, 0.4], turn] as const) {
    await v.move([...at])
    const opacity = new Set<number>()
    v.canvas!.scene().traverseVisible((o) => {
      const m = (o as Mesh).material
      if (o.userData.nodeId === run.id && m && !Array.isArray(m)) opacity.add(m.opacity)
    })
    expect([...opacity]).toEqual([1])
    const plan = v.plan!.root().querySelector('[data-floorplan-placement-preview]')!
    const top = plan.querySelector('rect[stroke-width="0.022"]')!
    expect(top.getAttribute('fill')).toBe('none')
    expect(top.closest('g[opacity="0.5"]')).toBeNull()
    expect(plan.querySelector('g[opacity="0.5"]')).toBeTruthy()
  }
})

test('hovering over successive returns reuses the standing worktop layout', async () => {
  const v = await open('split', [back])
  await line(v)
  const run = runs()[0]!
  await v.move(turn)
  const layout = spyOn(tops, 'getCabinetCountertopLayout')
  try {
    await v.move([3.3, 3.2])
    expect(preview().valid).toBe(true)
    expect(layout.mock.calls.filter(([node]) => node === run)).toHaveLength(0)
  } finally {
    layout.mockRestore()
  }
})

for (const z of [0.293, 0.306, 0.398, 0.4, -0.293])
  test(`a free row grazing a wall at ${z} keeps its depth and saves five cabinets`, async () => {
    const v = await open('2d', [back])
    useEditor.getState().setSnappingMode('item', 'off')
    await v.click([0.75, z])
    await v.move([3, z])
    expect(ghost()?.width).toBeCloseTo(2.5)
    await v.press([3, z])
    expect(parts()).toHaveLength(5)
    expect(runs()[0]!.position[2]).toBeCloseTo(z)
  })

for (const [layout, x, endX, cornerX, z] of [
  ['2d', 0.75, 3, 3.3, 0.393],
  ['3d', 3.25, 1, 0.7, 0.3],
] as const)
  test(`a return leaves the back wall at ${z} and stops at the next wall in ${layout}`, async () => {
    const v = await open(layout, [back, wall([0, 1.7], [6, 1.7])])
    useEditor.getState().setSnappingMode('item', 'off')
    await v.click([x, z])
    await v.click([endX, z])
    expect(parts()).toHaveLength(5)
    const at: [number, number] = [cornerX, 2.7]
    await v.move(at)
    expect(preview().valid).toBe(true)
    expect(ghost()!.width).toBeCloseTo(1.6 - (z - 0.3))
    await v.press(at)
    expect(runs()[1]!.children).toHaveLength(3)
  })

for (const [layout, sign, gap] of [
  ['2d', 1, 0.05],
  ['3d', -1, 0],
] as const)
  test(`the clipped first centre must clear the starting wall in ${layout}`, async () => {
    const across = (x: number) => wall([x, -2], [x, 3])
    const obstacles = [across(0), across(sign * (0.2 + gap))]
    const v = await open(layout, sign > 0 ? obstacles : obstacles.reverse())
    useEditor.getState().setSnappingMode('item', 'off')
    await v.click([sign * 0.25, 1])
    await v.move([sign * 3, 1])
    expect(preview().valid).toBe(false)
    await v.press([sign * 3, 1])
    expect(parts()).toHaveLength(0)
  })

test('a leg reads the walls once, including its first return, until a peer changes them', async () => {
  const limit = wall([0, 4], [6, 4])
  const v = await open('split', [back, limit])
  await line(v)
  const reads = spyOn(core, 'queryWalls')
  try {
    await v.move(turn)
    await v.move([3.3, 3.5])
    await v.move([5, 0.4])
    expect(reads.mock.calls.length).toBeLessThanOrEqual(1)
    await change(limit, { start: [0, 1.7], end: [6, 1.7] })
    await v.move(turn)
    expect(ghost()?.width).toBeCloseTo(1.5)
    await v.press(turn)
    expect(runs()[1]?.children).toHaveLength(3)
  } finally {
    reads.mockRestore()
  }
})

test('a free row can leave a wall behind its starting edge', async () => {
  const v = await open('2d', [wall([0.5, 0], [0.5, 3])])
  useEditor.getState().setSnappingMode('item', 'off')
  await v.click([0.75, 1])
  await v.click([3, 1])
  expect(parts()).toHaveLength(5)
})

test('a grid-snapped row can turn out of its back wall', async () => {
  const v = await open('split', [back])
  await v.click([0.75, 0.5])
  await v.click([3, 0.5])
  expect(runs()[0]!.position[2]).toBeCloseTo(0.3)
  await v.click(turn)
  expect(steps()).toBe(2)
})

test('a diagonal wall across the first cabinet of a return blocks the corner', async () => {
  const v = await open('2d', [wall([3, 0.85], [5, 1.45])])
  useEditor.getState().setSnappingMode('item', 'off')
  await line(v)
  const row = saved()
  await v.click(turn)
  expect(preview().reason).toBe(cornerReason)
  expect(saved()).toEqual(row)
})

for (const [name, obstacles, x, z] of [
  ['inside a wall', [back], 1, 0],
  ['inside a thick wall', [{ ...back, thickness: 0.8 }], 1, 0],
  ['straddling a wall', [back], 1, 0.15],
  ['flush with an enclosed wall at the back', [back], 1, 0.2],
  ['flush with an enclosed thin wall at the front', [{ ...back, thickness: 0.1 }], 1, -0.25],
  ['on the stem of a T', [wall([0, -2], [0, 2]), wall([0, 0], [4, 0])], 0.35, 0],
  ['against the end of a parallel wall', [wall([0.75, 0], [6, 0])], 1, 0.31],
  ['across a five-degree wall', [wall([0, 0], [6, 6 * Math.tan(Math.PI / 36)])], 1, 0.31],
  ['across a curved wall', [wall([0, 0], [6, 0], -0.3)], 1, 0.31],
] as const)
  test(`a row starting ${name} cannot grow through it`, async () => {
    const v = await open('2d', [...obstacles])
    useEditor.getState().setSnappingMode('item', 'off')
    await v.click([x, z])
    await v.move([4, z])
    expect(preview().valid).toBe(false)
    await v.press([4, z])
    expect(parts()).toHaveLength(0)
  })

test('a second leg cannot continue into the wall that stopped the first', async () => {
  const v = await open('2d', [wall([2, 0], [5, 0])])
  useEditor.getState().setSnappingMode('item', 'off')
  await v.click([0.75, 0])
  await v.move([5.5, 0])
  expect(ghost()?.width).toBeCloseTo(1.5)
  await v.press([5.5, 0])
  expect(parts()).toHaveLength(3)
  await v.move([5.4, 0])
  expect(preview().valid).toBe(false)
  await v.press([5.4, 0])
  expect(parts()).toHaveLength(3)
})

test('a standing worktop follows finish and display changes at rest and on returning', async () => {
  const v = await open('3d', [back])
  await line(v)
  const run = runs()[0]!
  const finishFor = (color: string) =>
    SceneMaterial.parse({
      id: 'mat_top',
      name: 'Top',
      material: { preset: 'custom', properties: { color } },
    })
  await change(run, { slots: { countertop: 'scene:mat_top' } })
  await act(async () => {
    useViewer.setState({
      textures: true,
      shading: 'rendered',
      colorPreset: 'clay',
      sceneTheme: 'studio',
    })
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.addSceneMaterial(finishFor('#ff0000')),
    )
  })
  const top = () => {
    const finishes: import('three').MeshStandardMaterial[] = []
    v.canvas!.scene().traverseVisible((o) => {
      if (o.userData.nodeId === run.id && o.userData.slotId === 'countertop')
        finishes.push((o as Mesh).material as import('three').MeshStandardMaterial)
    })
    return finishes[0]!
  }
  await v.move([5, 0.4])
  await v.move([4.5, 0.4])
  expect(top().color.getHexString()).toBe('ff0000')
  await act(async () => {
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateSceneMaterial('mat_top', { material: finishFor('#00ff00').material }),
    )
  })
  expect(top().color.getHexString()).toBe('00ff00')
  await act(async () => useViewer.setState({ shading: 'solid' }))
  expect(top().type).toContain('Lambert')
  await act(async () => useViewer.getState().setTextures(false))
  const plain = top()
  expect(plain.color.getHexString()).not.toBe('00ff00')
  await act(async () => useViewer.getState().setColorPreset('blueprint'))
  expect(top().color.equals(plain.color)).toBe(false)
  const blueprint = top()
  await act(async () => useViewer.setState({ sceneTheme: 'paper' }))
  expect(top()).not.toBe(blueprint)
  const finish = top()
  await v.move([5, 0.4])
  expect(top()).toBe(finish)
  await v.move([4.5, 0.4])
  expect(top()).toBe(finish)
})

test('hovering another node leaves a stationary worktop preview alone', async () => {
  const v = await open('split', [back])
  await line(v)
  await v.move([5, 0.4])
  const draw = spyOn(nodeRegistry.get('cabinet')!, 'floorplan')
  try {
    await act(async () => useViewer.getState().setHoveredId(back.id))
    expect(draw).not.toHaveBeenCalled()
  } finally {
    draw.mockRestore()
  }
})

test('the plan keeps the extension separate from the standing row on selection and hover', async () => {
  const v = await open('split', [back])
  await line(v)
  const id = runs()[0]!.id
  const root = v.plan!.root()
  await v.move([5, 0.4])
  const extension = '[data-floorplan-placement-preview] rect[fill="none"][stroke]'
  const top = root.querySelector(extension)!
  for (const selected of [true, false]) {
    await act(async () => {
      useViewer.getState().setSelection({ selectedIds: selected ? [id] : [] })
      useViewer.getState().setHoveredId(selected ? null : id)
    })
    const outlines = root.querySelectorAll(`[data-node-id="${id}"] rect[stroke]`)
    expect(outlines).toHaveLength(1)
    expect(outlines[0]!.getAttribute('stroke')).toBe(selected ? '#3b82f6' : '#7c7468')
    expect(outlines[0]!.getAttribute('stroke-width')).toBe(selected ? '0.03' : '0.022')
    expect(root.querySelectorAll(extension)).toHaveLength(1)
    expect(root.querySelector(extension)).toBe(top)
    expect(top.getAttribute('stroke')).toBe('#7c7468')
    expect(top.getAttribute('stroke-width')).toBe('0.022')
  }
})
