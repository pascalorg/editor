import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  detectSpacesForLevel,
  emitter,
  findOpenWallEnds,
  getWallBaseElevationForNodes,
  LevelNode,
  SlabNode,
  subscribeSceneCommits,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  PlacementCoordinateInput,
  placementTypingReading,
  sceneLayout,
  selectWallDrawVariant,
  selectWallKind,
  sfxEmitter,
  useDrawingFamilyPreview,
  useEditor,
  usePlacementTyping,
  type WallDrawVariant,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { useDrawingPull } from '../../../editor/src/lib/drawing-pull'
import { startWallPull } from '../../../editor/src/lib/wall-pull'
import useAlignmentGuides from '../../../editor/src/store/use-alignment-guides'
import usePlacementPreview from '../../../editor/src/store/use-placement-preview'
import useWallSnapIndicator from '../../../editor/src/store/use-wall-snap-indicator'
import { wallHandles } from '../wall/handles'
import { type DrawnView, openView, storey } from './drawn-views'
import { building, installEditorScene, level, showsHtml } from './editor-scene'

const wall = (id: string, start: [number, number], end: [number, number]) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end })
const walls = () => useScene.document.byKind('wall') as WallNode[]
const drawn = () => walls().filter((w) => !w.id.startsWith('wall_old'))
const ends = () =>
  drawn()
    .map((w) => [...w.start, ...w.end].map((v) => Math.round(v * 1000) / 1000 + 0))
    .sort((a, b) => a[0]! + a[1]! - b[0]! - b[1]!)
const measured = () => usePlacementPreview.getState().dimensions?.map(({ value }) => value) ?? []
const steps = () => useScene.temporal.getState().pastStates.length
/** What the entry says, in the units on show. */
const says = (field: 0 | 1) => {
  const { typed, suffix, shown } = placementTypingReading(
    usePlacementTyping.getState(),
    field,
    useViewer.getState(),
  )
  return typed ? typed + suffix : shown
}
const draft = () => useDrawingFamilyPreview.getState().preview

let view: DrawnView | null = null
let commits = 0
let stop = () => {}
beforeEach(() => {
  commits = 0
  stop = subscribeSceneCommits(() => {
    commits += 1
  })
})
afterEach(async () => {
  stop()
  await view?.close()
  view = null
})
// After the close above: the views need the scene's globals until they are gone.
installEditorScene()

for (const mode of ['2d', '3d'] as const) {
  const arm = async (variant: WallDrawVariant, old: WallNode[] = []) => {
    storey(old, mode)
    useEditor.getState().setSnappingMode('wall', 'grid')
    selectWallDrawVariant(variant)
    useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
    view = await openView(mode)
    commits = 0
    return view
  }

  for (const variant of ['walls', 'polygon'] as const)
    test(`${mode} ${variant} accepts an emptied length only once`, async () => {
      const v = await arm(variant)
      await v.click([0, 2])
      await v.move([2, 2])
      for (const key of ['3', 'Backspace', 'Enter', 'Enter']) await v.key(key)
      expect(ends()).toEqual([[0, 2, 2, 2]])
      expect(draft()?.points ?? []).toEqual([])
      expect(steps()).toBe(1)
    })

  test(`${mode} Escape discards an emptied length before Enter`, async () => {
    const v = await arm('polygon')
    await v.click([0, 2])
    await v.move([2, 2])
    for (const key of ['3', 'Backspace', 'Escape', 'Enter']) await v.key(key)
    expect(draft()?.points ?? []).toEqual([])
    expect(walls()).toEqual([])
  })

  describe(`${mode} walls`, () => {
    test('one wall per two clicks, one undo step each, and the tool stays armed', async () => {
      const v = await arm('walls')
      await v.click([0, 0])
      expect(walls()).toHaveLength(0)
      await v.click([4, 0])
      expect(ends()).toEqual([[0, 0, 4, 0]])
      expect([steps(), commits]).toEqual([1, 1])
      expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'wall' })
      expect(draft()?.points ?? []).toHaveLength(0)
      await v.click([4, 2])
      await v.click([1, 2])
      expect(drawn()).toHaveLength(2)
      expect(steps()).toBe(2)
    })

    test('the draft writes nothing and shows its length', async () => {
      const v = await arm('walls')
      const before = useScene.getState().nodes
      await v.click([0, 0])
      await v.move([3, 0])
      expect(draft()?.nodes).toHaveLength(1)
      expect(useScene.getState().nodes).toBe(before)
      expect(measured()).toEqual([expect.closeTo(3)])
      expect(commits).toBe(0)
    })

    test('a typed length and angle place the wall in three gestures', async () => {
      const v = await arm('walls')
      await v.click([0, 0])
      await v.move([2, 0])
      for (const key of ['3', '.', '5']) await v.key(key)
      // What is typed stands beside the draft in either view.
      expect(
        v.plan
          ? !!v.plan.root().querySelector('[data-placement-coordinate-entry]')
          : showsHtml(PlacementCoordinateInput),
      ).toBe(true)
      await v.key('Tab')
      await v.key('9')
      await v.key('0')
      await v.key('Enter')
      expect(ends()).toEqual([[0, 0, 0, 3.5]])
      expect(usePlacementTyping.getState().isActive).toBe(false)
    })

    test('what is typed stands while the pointer leaves the view, and the angle follows it back', async () => {
      const v = await arm('walls')
      const entry = () =>
        v.plan
          ? v.plan.root().querySelector('[data-placement-coordinate-entry]')
          : showsHtml(PlacementCoordinateInput)
      await v.click([0, 0])
      await v.move([2, 0])
      await v.key('4')
      const first = entry()
      expect(first).toBeTruthy()
      // Nothing else reads the length meanwhile: a second readout would stand over the draft.
      expect(measured()).toEqual([])
      for (let i = 0; i < 20; i++) {
        await act(async () => emitter.emit('grid:leave', {} as never))
        expect(entry()).toBe(first)
        expect(draft()?.cursor).not.toBeNull()
        const at = (i / 20) * Math.PI
        await v.move([3 * Math.cos(at), 3 * Math.sin(at)], { altKey: true })
        expect(entry()).toBe(first)
        const [x, , z] = draft()!.cursor!
        expect(Math.hypot(x, z)).toBeCloseTo(4)
        expect(says(1)).toBe(`${Math.round((Math.atan2(z, x) * 180) / Math.PI)}°`)
      }
      await act(async () => emitter.emit('grid:leave', {} as never))
      await v.key('Enter')
      expect(drawn()).toHaveLength(1)
    })

    test('a typed length keeps the unit it was typed in when the units change', async () => {
      const v = await arm('walls')
      await v.click([0, 0])
      await v.move([2, 0])
      await v.key('4')
      await act(async () => useViewer.setState({ unit: 'imperial' }))
      expect(says(0)).toBe('4m')
      // What the pointer gives reads in the units on show, moved or not.
      await v.key('Tab')
      await v.key('Delete')
      expect(says(1)).toBe('0°')
      await v.key('Enter')
      expect(ends()).toEqual([[0, 0, 4, 0]])
    })

    test('an open entry has every key: feet, inches and fractions reach it, and no shortcut does', async () => {
      const v = await arm('walls')
      useViewer.setState({ unit: 'imperial' })
      await v.click([0, 0])
      await v.move([2, 0])
      const heard: string[] = []
      const shortcut = (event: Event) => heard.push((event as KeyboardEvent).key)
      window.addEventListener('keydown', shortcut)
      try {
        for (const key of ['Shift', 'ArrowLeft', ...`6' 3 1/2"`]) await v.key(key)
        expect(heard).toEqual(['Shift', 'ArrowLeft'])
        for (const key of ['Shift', 'ArrowLeft', 'F2']) await v.key(key)
        expect(heard).toHaveLength(2)
        expect(usePlacementTyping.getState().fields[0]).toBe(`6' 3 1/2"`)
        // The pointer still draws: no key of the entry moves the view.
        await v.move([3, 0])
        await v.key('Enter')
      } finally {
        window.removeEventListener('keydown', shortcut)
      }
      expect(ends()).toEqual([[0, 0, 1.918, 0]])
    })

    test('a typed angle keeps the length shown, and Enter places what the entry says', async () => {
      const v = await arm('polygon')
      await v.click([0, 0])
      await v.click([0, 4])
      // The pointer has not left the corner: the last length stands.
      for (const key of ['Tab', '3', '0']) await v.key(key)
      expect(says(0)).toBe('4m')
      await v.key('Enter')
      expect(draft()!.points).toHaveLength(3)
      const [x, , z] = draft()!.points.at(-1)!
      expect([x, z]).toEqual([expect.closeTo(4 * Math.cos(Math.PI / 6)), expect.closeTo(6)])
      // Pointing away from the typed direction, the leg is as long as it reads.
      await v.move([x, 3])
      for (const key of ['Tab', '9', '0']) await v.key(key)
      expect(says(0)).toBe('3m')
      await v.key('Enter')
      expect(draft()!.points.at(-1)![2]).toBeCloseTo(9)
    })

    test('text that is no length is not placed', async () => {
      const v = await arm('walls')
      await v.click([0, 0])
      await v.move([2, 0])
      for (const key of ['4', 'x', 'Tab', '9', '0', 'Enter']) await v.key(key)
      expect(walls()).toHaveLength(0)
      expect(usePlacementTyping.getState().fields).toEqual(['4x', '90'])
    })

    for (const text of ['-4', '0', '4x'])
      test(`a length of ${text} is placed neither by Enter nor by a click, and stays to be put right`, async () => {
        const v = await arm('walls')
        await v.click([0, 0])
        await v.move([2, 0])
        for (const key of ['Tab', 'Tab', ...text, 'Enter']) await v.key(key)
        await v.click([2, 0])
        expect(walls()).toHaveLength(0)
        // Nothing is drawn that a click would not place.
        expect(draft()?.nodes).toEqual([])
        expect(draft()?.points).toHaveLength(1)
        expect(usePlacementTyping.getState().fields[0]).toBe(text)
        expect(says(0)).toStartWith(text)
        for (const key of ['Delete', '4', 'Enter']) await v.key(key)
        expect(walls()).toHaveLength(1)
      })

    test('Alt takes no key from an open entry', async () => {
      const v = await arm('walls')
      await v.click([0, 0])
      await v.move([2, 0])
      for (const key of ['4', '5']) await v.key(key)
      await v.key('Backspace', { altKey: true })
      expect(usePlacementTyping.getState().fields[0]).toBe('4')
      expect(draft()?.points).toHaveLength(1)
      await v.key('Enter', { altKey: true })
      expect(walls()).toHaveLength(1)
      expect(usePlacementTyping.getState().isActive).toBe(false)
    })

    test('Delete clears the typed field; the first Esc ends typing, the next drops the draft, the last leaves', async () => {
      const v = await arm('walls')
      await v.click([0, 0])
      await v.move([2, 0])
      await v.key('7')
      expect(draft()?.cursor?.[0]).toBeCloseTo(7)
      await v.key('Delete')
      expect(usePlacementTyping.getState().fields[0]).toBe('')
      await v.key('7')
      await v.key('Escape')
      expect(usePlacementTyping.getState().isActive).toBe(false)
      expect(draft()?.points).toHaveLength(1)
      expect(draft()?.cursor?.[0]).toBeCloseTo(2)
      await v.key('Escape')
      expect(draft()?.points ?? []).toHaveLength(0)
      expect(useEditor.getState().tool).toBe('wall')
      await v.key('Escape')
      expect(useEditor.getState().mode).toBe('select')
      expect(walls()).toHaveLength(0)
    })

    test('a wall drawn into another splits it and joins', async () => {
      const v = await arm('walls', [wall('old', [0, 0], [4, 0])])
      await v.click([2, 3])
      await v.click([2, 0.04])
      expect(walls()).toHaveLength(3)
      expect(walls().some((w) => w.end[0] === 2 && w.end[1] === 0)).toBe(true)
      expect(steps()).toBe(1)
    })

    test('over a wall already there it says so and writes nothing', async () => {
      const v = await arm('walls', [wall('old', [0, 0], [4, 0])])
      await v.click([0, 0])
      await v.move([4, 0])
      expect(draft()?.reason).toContain('already a wall')
      await v.click([4, 0])
      expect(walls()).toHaveLength(1)
      expect(steps()).toBe(0)
    })

    test('a wall branches off another at a point measured along it', async () => {
      const v = await arm('walls', [wall('old', [0, 0], [6, 0])])
      await v.click([0, 0])
      await v.move([4, 0])
      for (const key of ['2', '.', '3']) await v.key(key)
      await v.click([4, 0])
      // Nothing is built along the wall: the draft goes on from the measured point.
      expect([walls().length, steps()]).toEqual([1, 0])
      expect(draft()?.points).toEqual([[expect.closeTo(2.3), 0, expect.closeTo(0)]])
      expect(usePlacementTyping.getState().isActive).toBe(false)
      await v.move([2.3, 4])
      await v.key('3')
      await v.click([2.3, 4])
      // The next real wall ends the single-wall gesture, and tees into the wall it left.
      expect(draft()?.points ?? []).toHaveLength(0)
      expect(walls()).toHaveLength(3)
      expect(steps()).toBe(1)
      expect(
        findOpenWallEnds(useScene.getState().nodes, level.id).filter((end) => end.candidate),
      ).toEqual([])
    })

    test('going on along a wall takes the snap marks away with it', async () => {
      const v = await arm('walls', [wall('old', [0, 0], [6, 0]), wall('old_b', [3, 2], [3, 5])])
      await v.click([0, 0])
      await v.move([3.02, 0.02])
      expect(
        !!useWallSnapIndicator.getState().point || useAlignmentGuides.getState().guides.length > 0,
      ).toBe(true)
      await v.event('pointerdown', [3.02, 0.02])
      await v.event('pointerup', [3.02, 0.02])
      await v.event('click', [3.02, 0.02], { detail: 1 })
      expect(draft()?.points).toEqual([[expect.closeTo(3), 0, expect.closeTo(0)]])
      expect(useWallSnapIndicator.getState().point).toBeNull()
      expect(useAlignmentGuides.getState().guides).toEqual([])
    })

    test('a run pulled out of a wall goes on along another, then branches square to it', async () => {
      storey(
        // The second wall runs on from the first at 45 degrees.
        [wall('old', [-3, 0], [0, 0]), wall('old_b', [0, 0], [4, 4])],
        mode,
      )
      useEditor.getState().setSnappingMode('wall', 'grid')
      view = await openView(mode)
      const v = view
      await act(async () => expect(startWallPull('wall_old', 'end', { pointerId: 1 })).toBe(true))
      const before = walls().length
      await v.move([2, 2], { buttons: 1 })
      await v.event('pointerup', [2, 2])
      expect([walls().length, steps()]).toEqual([before, 0])
      expect(draft()?.points).toEqual([[expect.closeTo(2), 0, expect.closeTo(2)]])
      // Square to the wall it went along, not to the one it was pulled from.
      await v.move([3.05, 0.9])
      const [x, , z] = draft()!.cursor!
      expect(x - 2).toBeCloseTo(-(z - 2), 5)
      await v.click([3.05, 0.9])
      expect(steps()).toBe(1)
      expect(walls().some((w) => w.start[0] === 2 && w.start[1] === 2)).toBe(true)
      await v.key('Escape')
      expect(useDrawingPull.getState().pull).toBeNull()
    })

    test('an invisible line does not go on along a wall', async () => {
      const v = await arm('walls', [wall('old', [0, 0], [6, 0])])
      await act(async () => selectWallKind('invisible'))
      try {
        await v.click([0, 0])
        await v.click([3, 0])
        expect(draft()?.points).toEqual([[0, 0, 0]])
        expect(useScene.document.byKind('separator')).toHaveLength(0)
      } finally {
        await act(async () => selectWallKind('standard'))
      }
    })

    test('a double-click along a wall that stands ends the draft and builds nothing', async () => {
      const v = await arm('walls', [wall('old', [0, 0], [6, 0])])
      await v.click([0, 0])
      await v.click([3, 0])
      expect(draft()?.points).toHaveLength(1)
      await v.click([3, 0], { detail: 2 })
      expect(draft()?.points ?? []).toHaveLength(0)
      expect([walls().length, steps()]).toEqual([1, 0])
    })

    test('a refused wall keeps its first point and what was typed', async () => {
      // Two walls 5 mm apart: a crossing one would leave a sliver between them.
      const v = await arm('walls', [
        wall('old_a', [1, -2], [1, 2]),
        wall('old_b', [1.005, -2], [1.005, 2]),
      ])
      await v.click([0, 0])
      await v.move([2, 0])
      await v.key('3')
      await v.click([2, 0])
      expect([walls().length, steps()]).toEqual([2, 0])
      expect(draft()?.points[0]?.map((v) => v + 0)).toEqual([0, 0, 0])
      expect(usePlacementTyping.getState().fields[0]).toBe('3')
    })

    test('Alt places the end where the pointer is', async () => {
      const v = await arm('walls')
      await v.click([0, 0])
      await v.click([3.17, 0.23], { altKey: true })
      const [end] = ends()
      expect(end![2]).toBeCloseTo(3.17, 2)
      expect(end![3]).toBeCloseTo(0.23, 2)
    })

    test('Invisible draws a room separator', async () => {
      const v = await arm('walls')
      await act(async () => selectWallKind('invisible'))
      try {
        await v.click([0, 0])
        await v.click([4, 0])
        expect(walls()).toHaveLength(0)
        expect(useScene.document.byKind('separator')).toHaveLength(1)
      } finally {
        await act(async () => selectWallKind('standard'))
      }
    })
  })

  describe(`${mode} polygon room`, () => {
    test('writes nothing until its first corner is clicked again, then every wall at once', async () => {
      const v = await arm('polygon')
      const before = useScene.getState().nodes
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ] as [number, number][])
        await v.click(at)
      expect(useScene.getState().nodes).toBe(before)
      expect(draft()?.points).toHaveLength(4)
      await v.click([0.05, 0.05])
      expect(drawn()).toHaveLength(4)
      expect([steps(), commits]).toEqual([1, 1])
      const rooms = detectSpacesForLevel(level.id, walls()).spaces.filter((s) => !s.isExterior)
      expect(rooms).toHaveLength(1)
      expect(useEditor.getState().tool).toBe('wall')
      await act(async () => useScene.temporal.getState().undo())
      expect(walls()).toHaveLength(0)
    })

    test('Backspace takes the last corner back, Enter keeps the open run', async () => {
      const v = await arm('polygon')
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 3],
      ] as [number, number][])
        await v.click(at)
      await v.key('Backspace')
      expect(draft()?.points).toHaveLength(2)
      await v.click([4, 2])
      await v.key('Enter')
      expect(ends()).toEqual([
        [0, 0, 4, 0],
        [4, 0, 4, 2],
      ])
      expect(steps()).toBe(1)
    })

    test('a double-click keeps the sides drawn', async () => {
      const v = await arm('polygon')
      for (const at of [
        [0, 0],
        [4, 0],
      ] as [number, number][])
        await v.click(at)
      await v.move([4, 3])
      await v.doubleClick([4, 3])
      expect(drawn()).toHaveLength(2)
      expect(steps()).toBe(1)
    })

    test('a corner on a wall already there ends the run and splits it', async () => {
      const v = await arm('polygon', [wall('old', [0, 0], [6, 0])])
      await v.click([2, 0])
      await v.click([2, 3])
      expect(walls()).toHaveLength(1)
      await v.click([5, 3])
      await v.click([5, 0.05])
      expect(steps()).toBe(1)
      expect(walls()).toHaveLength(6)
      expect(draft()?.points ?? []).toHaveLength(0)
    })

    test('sides hold square to the one before, line up with the start and close on it', async () => {
      const v = await arm('polygon')
      const corner = async (at: [number, number], to: [number, number]) => {
        await v.click(at)
        const [x, , z] = draft()!.points.at(-1)!
        expect([x, z]).toEqual([expect.closeTo(to[0]), expect.closeTo(to[1])])
      }
      await corner([0, 0], [0, 0])
      await corner([3.9, -0.3], [4, 0])
      await corner([4.2, 2.95], [4, 3])
      await v.move([-0.08, 3.1])
      expect(useWallSnapIndicator.getState().point?.label).toBe('In line with start')
      await corner([-0.08, 3.1], [0, 3])
      await v.click([0.1, 0.2])
      expect(drawn()).toHaveLength(4)
      expect(walls().some((w) => w.end[0] === 0 && w.end[1] === 0)).toBe(true)
    })

    test('Esc drops it, and so does another level', async () => {
      const v = await arm('polygon')
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 3],
      ] as [number, number][])
        await v.click(at)
      await v.key('Escape')
      expect(draft()?.points ?? []).toHaveLength(0)
      expect(useEditor.getState().tool).toBe('wall')
      expect([walls().length, steps(), commits]).toEqual([0, 0, 0])
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 3],
      ] as [number, number][])
        await v.click(at)
      const upper = LevelNode.parse({ id: 'level_upper', parentId: level.parentId, level: 1 })
      await act(async () => {
        useScene.getState().createNode(upper, level.parentId as AnyNodeId)
        useViewer.getState().setSelection({ levelId: upper.id })
      })
      expect(draft()?.points ?? []).toHaveLength(0)
      expect(useEditor.getState().tool).toBe('wall')
      expect(walls()).toHaveLength(0)
    })

    test("someone else's edit during the draft survives the commit", async () => {
      const v = await arm('polygon', [wall('old', [10, 0], [14, 0])])
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 3],
      ] as [number, number][])
        await v.click(at)
      await act(async () =>
        useScene.getState().updateNode('wall_old' as AnyNodeId, { name: 'Renamed' }),
      )
      await v.click([0, 0])
      expect(useScene.document.get('wall_old')?.name).toBe('Renamed')
      expect(drawn()).toHaveLength(3)
    })
  })

  describe(`${mode} rectangle room`, () => {
    test('two corners make four walls in one undo step, sides measured', async () => {
      const v = await arm('rectangle')
      await v.click([0, 0])
      await v.move([4, 3])
      expect(measured()).toEqual([expect.closeTo(3), expect.closeTo(4)])
      // Both outside the room.
      for (const { start, offsetNormal } of usePlacementPreview.getState().dimensions!)
        expect(
          (start[0] - 2) * offsetNormal![0] + (start[2] - 1.5) * offsetNormal![1],
        ).toBeGreaterThan(0)
      await v.click([4, 3])
      expect(drawn()).toHaveLength(4)
      expect([steps(), commits]).toEqual([1, 1])
      expect(useEditor.getState().tool).toBe('wall')
    })

    test('one too thin says why and keeps its first corner', async () => {
      const v = await arm('rectangle')
      useEditor.getState().setSnappingMode('wall', 'off')
      await v.click([0, 0])
      await v.click([4, 0.02], { altKey: true })
      expect(walls()).toHaveLength(0)
      expect(draft()?.reason).toContain('at least 5 cm')
      expect(draft()?.points).toHaveLength(1)
    })
  })
}

describe('walls drawn in 3D beside the plan', () => {
  const arm = async (old: WallNode[]) => {
    storey(old, 'split')
    useEditor.getState().setSnappingMode('wall', 'grid')
    selectWallDrawVariant('walls')
    useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
    view = await openView('split')
    return view
  }
  /** The draft as the plan draws it: its line's first and last points. */
  const inPlan = () =>
    view!.plan!.root().querySelector('[data-drawing-plan-preview] > polyline:last-child')
  const planEnds = () =>
    inPlan()
      ?.getAttribute('points')
      ?.split(' ')
      .map((point) => point.split(',').map((v) => Math.round(Number(v) * 1000) / 1000 + 0))

  test('a refused first click keeps the draft in both views until it is cancelled', async () => {
    // Two walls 5 mm apart: a crossing one would leave a sliver between them.
    const v = await arm([wall('old_a', [1, -2], [1, 2]), wall('old_b', [1.005, -2], [1.005, 2])])
    await v.click([0, 0])
    expect(planEnds()?.[0]).toEqual([0, 0])
    await v.move([3, 0])
    await v.key('3')
    await v.click([3, 0])
    expect([walls().length, steps()]).toEqual([2, 0])
    expect(draft()).toMatchObject({ valid: false })
    expect(draft()?.points).toHaveLength(1)
    expect(planEnds()).toEqual([
      [0, 0],
      [3, 0],
    ])
    expect(usePlacementTyping.getState().fields[0]).toBe('3')
    // One Esc for what was typed, one for the draft.
    await v.key('Escape')
    await v.key('Escape')
    expect(draft()?.points ?? []).toHaveLength(0)
    expect(inPlan()).toBeNull()
    expect(useEditor.getState().tool).toBe('wall')
  })

  test('a double-click along a wall that stands ends the draft in both, and builds nothing', async () => {
    const v = await arm([wall('old', [0, 0], [6, 0])])
    await v.click([0, 0])
    await v.click([3, 0])
    expect(draft()?.points).toEqual([[expect.closeTo(3), 0, expect.closeTo(0)]])
    expect(planEnds()?.[0]).toEqual([3, 0])
    await v.click([3, 0], { detail: 2 })
    expect(draft()?.points ?? []).toHaveLength(0)
    expect(inPlan()).toBeNull()
    expect([walls().length, steps()]).toEqual([1, 0])
  })
})

describe('what every wall drawing keeps', () => {
  for (const mode of ['2d', '3d'] as const) {
    const arm = async (variant: WallDrawVariant, old: AnyNode[] = []) => {
      storey(old, mode)
      useEditor.getState().setSnappingMode('wall', 'off')
      selectWallDrawVariant(variant)
      useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
      view = await openView(mode)
      return view
    }

    test(`${mode}: switching view drops an open polygon and keeps the tool`, async () => {
      const v = await arm('polygon')
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 3],
      ] as [number, number][])
        await v.click(at)
      expect(draft()!.points).toHaveLength(3)
      await act(async () =>
        useEditor.getState().setViewLayout(sceneLayout(mode === '2d' ? '3d' : '2d')),
      )
      expect(draft()?.points ?? []).toHaveLength(0)
      expect(walls()).toHaveLength(0)
      expect(useEditor.getState().tool).toBe('wall')
    })

    test(`${mode}: starting, stepping and building each sound once`, async () => {
      const heard: string[] = []
      const hear = (type: string) => heard.push(type)
      sfxEmitter.on('*', hear as never)
      try {
        const v = await arm('rectangle')
        await v.click([0, 0])
        expect(heard.filter((s) => s === 'sfx:structure-build-start')).toHaveLength(1)
        expect(heard).not.toContain('sfx:structure-build')
        await v.click([3, 2])
        expect(heard.filter((s) => s === 'sfx:structure-build')).toHaveLength(1)
      } finally {
        sfxEmitter.off('*', hear as never)
      }
    })

    test(`${mode}: walls of the floor below line an end up but never capture it`, async () => {
      const lower = LevelNode.parse({ id: 'level_lower', parentId: building.id, level: -1 })
      const under = WallNode.parse({
        id: 'wall_old_under',
        parentId: lower.id,
        start: [0, 0.4],
        end: [4, 0.4],
        thickness: 0.2,
      })
      const v = await arm('walls')
      await act(async () =>
        useScene.getState().createNodes([
          { node: lower, parentId: building.id },
          { node: under, parentId: lower.id },
        ]),
      )
      await v.click([1, 2])
      await v.click([1, 0.5])
      const [side] = drawn()
      expect(side!.end).toEqual([expect.closeTo(1), expect.closeTo(0.5)])
      expect(drawn()).toHaveLength(1)
      expect(walls()).toHaveLength(2)
    })

    test(`${mode}: sides split by a later one keep how they were built`, async () => {
      const v = await arm('polygon')
      useEditor.setState({ toolDefaults: { wall: { height: 2, thickness: 0.3 } } } as never)
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 3],
      ] as [number, number][])
        await v.click(at, { altKey: true })
      await v.click([2, -1], { altKey: true })
      await v.key('Enter')
      expect(drawn().length).toBeGreaterThan(3)
      for (const side of drawn()) expect(side).toMatchObject({ height: 2, thickness: 0.3 })
      expect(steps()).toBe(1)
    })
  }

  test('a right click leaves the canvas tool', async () => {
    storey([], '3d')
    selectWallDrawVariant('walls')
    useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
    view = await openView('3d')
    await view.event('pointerdown', [1, 1], { button: 2 })
    await view.event('pointerup', [1, 1], { button: 2 })
    expect(useEditor.getState().mode).toBe('select')
  })

  test('walls started on a raised floor stand on it', async () => {
    const floor = SlabNode.parse({
      id: 'slab_raised',
      parentId: level.id,
      elevation: 1,
      polygon: [
        [-2, -2],
        [6, -2],
        [6, 6],
        [-2, 6],
      ],
    })
    storey([floor], '3d')
    useEditor.getState().setSnappingMode('wall', 'off')
    selectWallDrawVariant('rectangle')
    useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
    view = await openView('3d')
    await view.click([0, 0])
    await view.click([3, 3])
    expect(drawn()).toHaveLength(4)
    for (const side of drawn())
      expect(getWallBaseElevationForNodes(side, useScene.getState().nodes)).toBeCloseTo(1)
  })

  test('a wall aimed at a floor under a higher deck stands on that floor', async () => {
    const floor = (id: string, elevation: number, from: number) =>
      SlabNode.parse({
        id,
        parentId: level.id,
        elevation,
        polygon: [
          [from, -2],
          [8, -2],
          [8, 6],
          [from, 6],
        ],
      })
    storey([floor('slab_low', 1, 4), floor('slab_deck', 2.5, 4.8)], '3d')
    useEditor.getState().setSnappingMode('wall', 'off')
    selectWallDrawVariant('walls')
    useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
    view = await openView('3d')
    // From the camera at (2, 20, 2) the ray to (5, 1) on the low floor passes beside the deck.
    const through = (x: number, z: number): [number, number] => [
      2 + ((x - 2) * 20) / 19,
      2 + ((z - 2) * 20) / 19,
    ]
    await view.click(through(5, 1))
    await view.click(through(5, 3))
    expect(drawn()).toHaveLength(1)
    expect(drawn()[0]!.start[0]).toBeCloseTo(5)
    expect(getWallBaseElevationForNodes(drawn()[0]!, useScene.getState().nodes)).toBeCloseTo(1)
  })
})

for (const mode of ['2d', '3d'] as const)
  describe(`${mode} pulling the next wall out of an end`, () => {
    const pulled = async (end: 'start' | 'end' = 'end', strict = false) => {
      const source = WallNode.parse({
        ...wall('old', [0, 0], [4, 0]),
        thickness: 0.2,
        height: 3.1,
      })
      storey([source], mode)
      useEditor.getState().setSnappingMode('wall', 'grid')
      useEditor.getState().setContinuation('wall', 'room')
      view = await openView(mode, { strict })
      const handle = wallHandles(source, createSceneApi(useScene)).filter(
        (h) => h.kind === 'action',
      )[end === 'start' ? 0 : 1]!
      await act(async () => handle.onActivate(source, createSceneApi(useScene), {} as never))
      return view
    }

    test('the drag places the first wall on release, clicks carry on, Esc goes back to Select', async () => {
      const v = await pulled()
      expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'wall' })
      await v.move([6, 0.1], { buttons: 1 })
      expect(draft()?.cursor?.[2]).toBeCloseTo(0)
      await v.event('pointerup', [6, 0.1])
      expect(ends()).toEqual([[4, 0, 6, 0]])
      expect(drawn()[0]).toMatchObject({ thickness: 0.2, height: 3.1 })
      expect(steps()).toBe(1)
      await v.event('click', [6, 0.1])
      expect(drawn()).toHaveLength(1)
      await v.click([6.1, 3])
      expect(ends()[1]).toEqual([6, 0, 6, 3])
      expect(steps()).toBe(2)
      await v.key('Escape')
      expect(useEditor.getState().mode).toBe('select')
      expect(useEditor.getState().getContinuation('wall')).toBe('room')
      expect(useEditor.getState().toolDefaults.wall ?? null).toBeNull()
      expect(drawn()).toHaveLength(2)
    })

    test('the run survives its tool being mounted twice', async () => {
      const v = await pulled('end', true)
      expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'wall' })
      await v.move([6, 0], { buttons: 1 })
      await v.event('pointerup', [6, 0])
      expect(ends()).toEqual([[4, 0, 6, 0]])
      await v.key('Escape')
      expect(useEditor.getState().mode).toBe('select')
    })

    test('a press let go where it was starts a run by clicks', async () => {
      const v = await pulled('start')
      await v.event('pointerup', [0, 0])
      await v.event('click', [0, 0])
      expect(drawn()).toHaveLength(0)
      expect(useEditor.getState().tool).toBe('wall')
      await v.click([-3, 0])
      expect(ends()).toEqual([[0, 0, -3, 0]])
    })

    test('the run ends when it closes on a wall already there', async () => {
      const v = await pulled()
      await v.move([4, 3], { buttons: 1 })
      await v.event('pointerup', [4, 3])
      await v.event('click', [4, 3])
      await v.click([1, 3])
      await v.click([1, 0.05])
      expect(useEditor.getState().mode).toBe('select')
      expect(steps()).toBe(3)
    })
  })
