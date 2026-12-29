import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  createI18n,
  createTerrainField,
  encodeTerrainField,
  FenceNode,
  LAWN_LIMITS,
  LawnNode,
  type LawnStroke,
  levelFrame,
  nodeRegistry,
  type PascalI18n,
  registerNode,
  SiteNode,
  SlabNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  getPlacementSurface,
  getSavedSceneDocument,
  sceneLayout,
  useDrawingView,
  useEditor,
  useFenceCurveDraft,
  useFloorplanDraftPreview,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import type { CircleGeometry, Mesh } from 'three'
import { Vector3 } from 'three'
import { z } from 'zod'
import { registerPseudoLocale } from '../../../editor/src/i18n/pseudo-locale'
import { lawnRefusalMessage } from '../lawn/refusal'
import { type DrawnView, openView, storey } from './drawn-views'
import { building, installEditorScene, level, site } from './editor-scene'

type Point = [number, number]
const views = [
  ['3d', 'canvas'],
  ['2d', 'plan'],
  ['split', 'canvas'],
  ['split', 'plan'],
] as const
type View = (typeof views)[number]
const nodes = () => getSavedSceneDocument().nodes
const steps = () => useScene.temporal.getState().pastStates.length
// Compare the entire saved graph, allowing for a ray's floating-point round trip.
const saved = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'number' ? +v.toFixed(9) : v)))

let view: DrawnView | null = null
let restoreOptions: (() => void) | undefined
afterEach(async () => {
  await view?.close()
  view = null
  restoreOptions?.()
  restoreOptions = undefined
})
installEditorScene()

async function open(
  [layout, pane]: View,
  tool: 'fence' | 'lawn',
  entries: AnyNode[],
  i18n?: PascalI18n,
) {
  storey(entries, layout)
  if (tool === 'fence') useEditor.getState().setContinuation('fence', 'freehand')
  useEditor.getState().armToolMode({ mode: 'build', tool })
  // In plan-only mode the editor keeps a hidden canvas mounted for grid subscribers.
  view = await openView(layout === '2d' && tool === 'fence' ? 'split' : layout, { i18n })
  const send = view[pane]!.event
  // The harness aims through y=0 from (2,20,2). Flat Site ground is 5 cm lower.
  const aim = (x: number) => 2 + ((x - 2) * 20) / 20.05
  const event = (type: string, [x, z]: Point, extra = {}) =>
    send(type, pane === 'canvas' && tool === 'lawn' ? [aim(x), aim(z)] : [x, z], extra)
  const before = structuredClone(nodes())
  const pointer = (pointerType: 'mouse' | 'touch', extra = {}) => {
    const press = { pointerType, isPrimary: true, buttons: 1, ...extra }
    return {
      down: (at: Point, more = {}) => event('pointerdown', at, { ...press, ...more }),
      move: (at: Point, more = {}) => event('pointermove', at, { ...press, ...more }),
      up: (at: Point, more = {}) => event('pointerup', at, { ...press, buttons: 0, ...more }),
    }
  }
  const unchanged = () => {
    expect(nodes()).toEqual(before)
    expect(steps()).toBe(0)
  }
  const committed = async (expected: typeof before) => {
    expect(steps()).toBe(1)
    expect(saved(nodes())).toEqual(saved(expected))
    const after = structuredClone(nodes())
    await act(async () => useScene.temporal.getState().undo())
    unchanged()
    await act(async () => useScene.temporal.getState().redo())
    expect(nodes()).toEqual(after)
  }
  return { ...view, event, pointer, before, unchanged, committed }
}

const draft = useFenceCurveDraft.getState
const ghost = () => usePlacementPreview.getState().node as FenceNode | null
function cleared() {
  expect(draft()).toMatchObject({ points: [], cursor: null })
  expect(ghost()).toBeNull()
}

async function fence(which: View, entries: AnyNode[] = []) {
  const input = await open(which, 'fence', entries)
  const { before } = input
  const count = useScene.document.byKind('fence').length
  async function placed(path: Point[], defaults: Partial<FenceNode> = {}) {
    cleared()
    expect(useEditor.getState()).toMatchObject({ mode: 'select', tool: null })
    const ids = useViewer.getState().selection.selectedIds
    expect(ids).toHaveLength(1)
    const [id] = ids
    const expected = FenceNode.parse({
      ...defaults,
      id,
      parentId: level.id,
      name: `Fence ${count + 1}`,
      start: path[0],
      end: path.at(-1),
      path,
    })
    const parent = before[level.id] as typeof level
    await input.committed({
      ...before,
      [level.id]: { ...parent, children: [...parent.children, expected.id] },
      [expected.id]: expected,
    })
  }
  return { ...input, placed }
}

for (const which of views) {
  const [layout, pane] = which
  describe(`${layout} ${pane} freehand fence`, () => {
    for (const kind of ['mouse', 'touch'] as const)
      for (const gap of [0.029, 0.03])
        test(`${kind} samples at 20 cm and releases ${gap} m beyond the last sample`, async () => {
          const v = await fence(which)
          const p = v.pointer(kind)
          const start: Point = pane === 'plan' ? [0, 2] : [1.8, 2]
          const edge: Point = [start[0] + 0.2, 2]
          const cursor: Point = [start[0] + 0.199, 2]
          await p.down(start)
          await p.move(cursor)
          expect(saved(draft().points)).toEqual([start])
          expect(saved(ghost()?.path)).toEqual(saved([start, cursor]))
          await p.move(edge)
          expect(saved(draft().points)).toEqual([start, edge])
          await p.move([0, 0])
          v.unchanged()
          await p.up([gap, 0])
          await v.placed([start, edge, gap === 0.029 ? [0, 0] : [gap, 0]])
        })

    for (const finish of ['Enter', 'release'])
      test(`${finish} after a reversal with an unsampled cursor`, async () => {
        const v = await fence(which)
        const p = v.pointer('mouse')
        await p.down([1, 1])
        await p.move([4, 1])
        await p.move([2, 1])
        await p.move([2, 1.15])
        const samples: Point[] = [
          [1, 1],
          [4, 1],
          [2, 1],
        ]
        const cursor: Point = [2, 1.15]
        expect(saved(ghost()?.path)).toEqual([...samples, cursor])
        if (finish === 'release') {
          await p.up(cursor)
          return v.placed([...samples, cursor])
        }
        if (v.plan) {
          const { dom } = v.plan
          const field = dom.document.body.appendChild(dom.document.createElement('input'))
          await act(async () => {
            field.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
          })
          v.unchanged()
        }
        await v.key('Enter')
        expect(steps()).toBe(1)
        await p.up([5, 5])
        await v.placed(samples)
      })

    test('a short drag resets, Escape cancels the retry, then exits', async () => {
      const v = await fence(which)
      const p = v.pointer('touch')
      await p.down([1, 1])
      await p.up([1.009, 1])
      cleared()
      expect(useEditor.getState().tool).toBe('fence')
      await p.down([2, 2])
      await p.move([3, 3])
      expect(ghost()).not.toBeNull()
      await v.key('Escape')
      cleared()
      expect(useEditor.getState().tool).toBe('fence')
      await p.up([4, 4])
      await v.key('Escape')
      expect(useEditor.getState().tool).toBeNull()
      v.unchanged()
    })
  })
}

for (const which of [
  ['split', 'canvas'],
  ['split', 'plan'],
] as const)
  for (const loss of ['pointercancel', 'lostpointercapture', 'blur', 'a second finger', 'unmount'])
    test(`${which[1]} fence stroke abandoned by ${loss} writes nothing, and the next one does`, async () => {
      const v = await fence(which)
      const p = v.pointer('touch')
      await p.down([1, 1])
      await p.move([3, 3])
      expect(ghost()).not.toBeNull()
      const second = { pointerId: 2, isPrimary: false }
      if (loss === 'unmount') {
        await v.close()
        view = null
        cleared()
        return v.unchanged()
      }
      if (loss === 'blur')
        await act(async () => {
          v.plan!.dom.dispatchEvent(new v.plan!.dom.Event('blur'))
        })
      else if (loss === 'a second finger') await p.down([4, 4], second)
      else await v.event(loss, [3, 3], { pointerId: 1 })
      cleared()
      if (loss === 'a second finger') await p.up([4, 4], second)
      // Whatever the first finger still does belongs to no stroke.
      await p.move([4, 3])
      await p.up([4, 3])
      expect(draft().points).toEqual([])
      expect(ghost()).toBeNull()
      expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'fence' })
      v.unchanged()
      await p.down([1, 1])
      await p.move([3, 1])
      await p.up([3, 1])
      await v.placed([
        [1, 1],
        [3, 1],
      ])
    })

test('a peer edit under a held fence stroke stays, and the fence is written over it', async () => {
  const v = await fence(['split', 'canvas'])
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([3, 1])
  const theirs = FenceNode.parse({ name: 'Theirs', start: [0, 5], end: [2, 5] })
  await act(async () => useScene.getState().createNode(theirs, level.id))
  expect(ghost()).not.toBeNull()
  await p.up([3, 1])
  expect(nodes()[theirs.id]).toMatchObject({ name: 'Theirs' })
  const [id] = useViewer.getState().selection.selectedIds
  const mine = saved(nodes()[id as FenceNode['id']])
  expect(mine).toMatchObject({
    name: 'Fence 2',
    path: [
      [1, 1],
      [3, 1],
    ],
  })
  cleared()
})

test('T cycles fence shapes and C only changes straight continuation', async () => {
  const v = await fence(['split', 'plan'])
  for (const [key, mode] of [
    ['c', 'freehand'],
    ['t', 'continuous'],
    ['c', 'single'],
    ['t', 'curved'],
    ['c', 'curved'],
    ['t', 'freehand'],
  ] as const) {
    await v.key(key)
    expect(useEditor.getState().getContinuation('fence')).toBe(mode)
  }
  const p = v.pointer('mouse')
  const start: Point = [1, 1]
  const end: Point = [3, 1]
  await p.down(start)
  await p.up(end)
  await v.placed([start, end])
})

test('a long zigzag keeps its ends and at most 64 controls', async () => {
  const v = await fence(['2d', 'plan'])
  const p = v.pointer('mouse')
  await p.down([0, 0])
  const { dom, root } = v.plan!
  // A burst of moves within one frame avoids rebuilding the entire fence 80 times.
  await act(async () => {
    for (let i = 1; i <= 80; i++)
      root().dispatchEvent(
        new dom.PointerEvent('pointermove', {
          pointerId: 1,
          buttons: 1,
          pointerType: 'mouse',
          bubbles: true,
          clientX: i * 25,
          clientY: i === 40 ? 100 : (i % 2) * 15,
        }),
      )
  })
  const path = draft().points
  expect(path.length).toBeGreaterThan(2)
  expect(path.length).toBeLessThanOrEqual(64)
  expect(path[0]).toEqual([0, 0])
  expect(path.at(-1)).toEqual([20, 0])
  await p.up([20, 0])
  await v.placed(path)
})

test('the touching fence overrides the preset, and a missing support is dropped', async () => {
  const style = { height: 1.25, postSpacing: 1.3, color: '#557799', thickness: 0.1 }
  const source = FenceNode.parse({ parentId: level.id, start: [0, 1], end: [1, 1], ...style })
  const v = await fence(['split', 'plan'], [source])
  await act(async () =>
    useEditor.getState().setToolDefaults('fence', {
      height: 2.1,
      color: '#112233',
      supportSurfaceNodeId: 'missing',
    }),
  )
  const p = v.pointer('mouse')
  const end: Point = [2, 2]
  await p.down(source.end)
  await p.move(end)
  expect(ghost()).toMatchObject(style)
  await p.up(end)
  await v.placed([source.end, end], style)
})

test('the canvas projects a freehand fence onto a raised slab', async () => {
  const slab = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [4, 0],
      [8, 0],
      [8, 4],
      [4, 4],
    ],
    elevation: 1,
  })
  const v = await fence(['3d', 'canvas'], [slab])
  const p = v.pointer('mouse')
  await p.down([5, 1])
  await p.move([6, 1])
  expect(getPlacementSurface()?.point.y).toBeCloseTo(1)
  expect(saved(ghost()?.path)).toEqual([
    [4.85, 1.05],
    [5.8, 1.05],
  ])
  await p.up([7, 1])
  await v.placed([
    [4.85, 1.05],
    [6.75, 1.05],
  ])
})

const square = (size: number) => [
  [0, 0],
  [size, 0],
  [size, size],
  [0, size],
]
const patch = LawnNode.parse({
  parentId: site.id,
  outline: square(4),
  flowers: [{ species: 'daisy', share: 1 }],
  flowerDensity: 0.4,
})
const live = () => useLiveNodeOverrides.getState().overrides.get(patch.id)
const stroke = (points: Point[], effect: LawnStroke['effect'] = 'bare'): LawnStroke => ({
  points,
  effect,
  radiusM: 0.75,
  strength: 0.6,
})
const option = (id: string) => nodeRegistry.get('lawn')!.toolOptions!.find((o) => o.id === id)!

async function lawn(
  which: View,
  effect: LawnStroke['effect'] = 'bare',
  entries: AnyNode[] = [patch],
  i18n?: PascalI18n,
) {
  const previous = nodeRegistry.get('lawn')!.toolOptions!.map((o) => [o, o.value()] as const)
  const drawing = useDrawingView.getState().drawingType
  restoreOptions = () => {
    for (const [o, value] of previous) o.set(value)
    useDrawingView.getState().setDrawingType(drawing)
  }
  option('mode').set('brush')
  option('effect').set(effect)
  option('radiusM').set('0.75')
  option('strength').set('0.6')
  option('flowerSpecies').set('clover')
  option('flowerDensity').set('1.2')
  const v = await open(which, 'lawn', entries, i18n)
  const original = v.before[patch.id] as LawnNode
  const selected = useViewer.getState().selection.selectedIds
  const painted = async (...segments: Point[][]) => {
    expect(live()).toBeUndefined()
    expect(useEditor.getState()).toMatchObject({ mode: 'build', tool: 'lawn' })
    expect(option('mode').value()).toBe('brush')
    expect(useViewer.getState().selection.selectedIds).toEqual(selected)
    await v.committed({
      ...v.before,
      [patch.id]: {
        ...original,
        ...(effect === 'more-flowers' && {
          flowers: [{ species: 'clover', share: 1 }],
          flowerDensity: 1.2,
        }),
        strokes: [...original.strokes, ...segments.map((points) => stroke(points, effect))],
      },
    })
  }
  return { ...v, painted }
}

for (const which of views) {
  describe(`${which.join(' ')} lawn`, () => {
    for (const effect of [
      'bare',
      'grass',
      'taller',
      'shorter',
      'more-flowers',
      'fewer-flowers',
    ] as const)
      test(`${effect} paints the same Site stroke and ignores Enter and the release position`, async () => {
        const v = await lawn(which, effect)
        const p = v.pointer('mouse')
        await p.down([1, 1])
        await p.move([2, 1])
        await p.move([3, 1])
        await v.key('Enter')
        v.unchanged()
        const straight: Point[] = [
          [1, 1],
          [3, 1],
        ]
        expect(saved(live()?.strokes)).toEqual([stroke(straight, effect)])
        await p.move([3, 2])
        await p.up([4, 3])
        await v.painted([...straight, [3, 2]])
      })

    test('Shift refuses the press, Alt allows a dab', async () => {
      const v = await lawn(which)
      const keys = (v.plan ?? v.canvas)!
      const release = (key: string) => act(async () => keys.press(keys.keyEvent('keyup', key, {})))
      await v.key('Shift', { shiftKey: true })
      const shifted = v.pointer('mouse', { shiftKey: true })
      await shifted.down([1, 1])
      expect(live()).toBeUndefined()
      await shifted.up([1, 1])
      await release('Shift')
      v.unchanged()
      await v.key('Alt', { altKey: true })
      const alt = v.pointer('mouse', { altKey: true })
      await alt.down([2, 2])
      await alt.up([2, 2])
      await release('Alt')
      await v.painted([[2, 2]])
    })

    test('a second finger abandons, then Escape cancels the next drag and exits on repeat', async () => {
      const v = await lawn(which)
      const p = v.pointer('touch')
      const other = { pointerId: 2, isPrimary: false }
      await p.down([1, 1])
      await p.move([2, 2])
      expect(live()).toBeDefined()
      await p.down([3, 3], other)
      expect(live()).toBeUndefined()
      await p.up([3, 3], other)
      await p.up([2, 2])
      v.unchanged()
      await p.down([2, 2])
      expect(live()).toBeDefined()
      await v.key('Escape')
      expect(live()).toBeUndefined()
      expect(useEditor.getState().tool).toBe('lawn')
      await p.up([3, 3])
      await v.key('Escape')
      expect(useEditor.getState().tool).toBeNull()
      v.unchanged()
    })

    test('a touch stroke can leave the lawn, and camera travel opens a gap', async () => {
      const v = await lawn(which)
      const p = v.pointer('touch')
      await p.down([1, 1])
      await p.move([5, 1])
      await v.event('pointerleave', [5, 1])
      await act(async () => useViewer.getState().setCameraDragging(true))
      if (which[1] === 'canvas') await p.move([3, 3])
      await act(async () => useViewer.getState().setCameraDragging(false))
      await p.move([1, 3])
      await p.move([2, 3])
      await p.up([3, 3])
      await v.painted(
        [
          [1, 1],
          [5, 1],
        ],
        [
          [1, 3],
          [2, 3],
        ],
      )
    })
  })
}

for (const limit of [18000, 20000])
  test(`plan feedback at ${limit} points across old and new strokes`, async () => {
    const old = stroke(Array.from({ length: limit - 2 }, () => [100, 100]))
    const small = LawnNode.parse({ ...patch, outline: square(1), strokes: [old] })
    const v = await lawn(['split', 'plan'], 'bare', [small])
    const p = v.pointer('mouse')
    const notice = () =>
      Array.from(v.plan!.root().querySelectorAll('text'))
        .map((t) => t.textContent)
        .find((s) => s?.replace(/\D/g, '').includes('20000'))
    await v.event('pointermove', [0.2, 0.2])
    await p.down([0.2, 0.2])
    if (limit === 18000) expect(notice()).toBeUndefined()
    await p.move([0.4, 0.5])
    const warning = notice()
    expect(warning).toBeTruthy()
    if (limit === LAWN_LIMITS.maxStrokePoints) {
      await p.move([0.8, 0.2])
      expect(notice()).toBeTruthy()
      expect(notice()).not.toEqual(warning)
      await p.move([0.6, 0.8])
    }
    await p.up([0.6, 0.8])
    if (limit === LAWN_LIMITS.maxStrokePoints) {
      await p.down([0.5, 0.5])
      expect(live()).toBeUndefined()
      await p.up([0.5, 0.5])
    }
    await v.painted([
      [0.2, 0.2],
      [0.4, 0.5],
    ])
  })

test('plan rings follow brush settings while the stroke keeps the settings at press', async () => {
  const v = await lawn(['split', 'plan'])
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([2, 2])
  const radii = (color: string) =>
    Array.from(v.plan!.root().querySelectorAll(`circle[stroke="${color}"]`), (ring) =>
      Number(ring.getAttribute('r')),
    )
  expect(radii('#a07650')).toEqual([0.1875, 0.375, 0.5625, 0.75])
  await act(async () => {
    option('effect').set('grass')
    option('radiusM').set('1')
  })
  expect(radii('#617c36')).toEqual([0.25, 0.5, 0.75, 1])
  await p.move([2, 3])
  await p.up([2, 3])
  await v.painted([
    [1, 1],
    [2, 2],
    [2, 3],
  ])
})

for (const drawing of ['floor-plan', 'site-plan'] as const)
  test(`${drawing}: the same dab on a rotated and translated building's Site`, async () => {
    const v = await lawn(['2d', 'plan'], 'bare', [
      { ...site, setbacks: { front: 1, side: 1, rear: 1 } },
      { ...building, position: [1, 0, 4], rotation: [0, Math.PI / 2, 0] },
      patch,
    ])
    await act(async () => useDrawingView.getState().setDrawingType(drawing))
    const p = v.pointer('touch')
    const at: Point = drawing === 'site-plan' ? [2, 2] : [2, 1]
    await p.down(at)
    await p.up(at)
    await v.painted([[2, 2]])
  })

for (const loss of ['pointercancel', 'lostpointercapture', 'blur', 'unmount'])
  test(`a lawn stroke abandoned by ${loss} leaves no edit or preview`, async () => {
    const v = await lawn(['split', 'canvas'])
    const p = v.pointer('touch')
    await p.down([1, 1])
    await p.move([3, 3])
    expect(live()).toBeDefined()
    if (loss === 'unmount') {
      await v.close()
      view = null
    } else {
      if (loss === 'blur')
        await act(async () => {
          v.plan!.dom.dispatchEvent(new v.plan!.dom.Event('blur'))
        })
      else await v.event(loss, [3, 3], { pointerId: 1 })
      await p.up([3, 3])
    }
    expect(live()).toBeUndefined()
    v.unchanged()
  })

test('a refused plan press leaves the canvas ready for a stroke released outside both panes', async () => {
  const v = await lawn(['split', 'canvas'])
  const plan = v.plan!
  await plan.event('pointerdown', [5, 5], { buttons: 1 })
  await plan.event('pointermove', [1, 1], { buttons: 1 })
  await plan.event('pointerup', [1, 1])
  v.unchanged()
  const p = v.pointer('mouse')
  await p.down([2, 2])
  await p.move([3, 2])
  await plan.event('pointerup', [5, 5], { pointerId: 2 }, plan.dom)
  expect(live()).toBeDefined()
  await plan.event('pointerup', [5, 5], { pointerId: 1 }, plan.dom)
  expect(steps()).toBe(1)
  await p.up([3, 2])
  await v.painted([
    [2, 2],
    [3, 2],
  ])
})

for (const change of ['delete', 'repaint', 'rename'])
  test(`a peer can ${change} the lawn under a held brush`, async () => {
    const v = await lawn(['split', 'plan'])
    const p = v.pointer('mouse')
    await p.down([1, 1])
    expect(live()).toBeDefined()
    await act(async () => {
      const scene = useScene.getState()
      if (change === 'delete') scene.deleteNode(patch.id)
      else
        scene.updateNode(
          patch.id,
          change === 'rename' ? { name: 'Garden' } : { strokes: [stroke([[3, 3]])] },
        )
    })
    const theirs = structuredClone(nodes())
    const count = steps()
    await p.up([2, 2])
    expect(live()).toBeUndefined()
    if (change === 'rename') {
      expect(nodes()).toEqual({
        ...theirs,
        [patch.id]: { ...(theirs[patch.id] as LawnNode), strokes: [stroke([[1, 1]])] },
      })
      expect(steps()).toBe(count + 1)
    } else {
      expect(nodes()).toEqual(theirs)
      expect(steps()).toBe(count)
    }
  })

const split = [
  ['split', 'canvas'],
  ['split', 'plan'],
] as const
const camera = (moving: boolean) => act(async () => useViewer.getState().setCameraDragging(moving))

for (const which of split) {
  for (const change of ['a touching fence', 'the armed preset'])
    test(`${which[1]}: ${change} changed under a held fence stroke is shown at once and written`, async () => {
      const source = FenceNode.parse({
        ...{ parentId: level.id, start: [0, 1], end: [1, 1], height: 1.25 },
      })
      const touching = change === 'a touching fence'
      const v = await fence(which, touching ? [source] : [])
      if (!touching)
        await act(async () => useEditor.getState().setToolDefaults('fence', { height: 1.25 }))
      const p = v.pointer('mouse')
      await p.down([1, 1])
      await p.move([3, 1])
      expect(ghost()?.height).toBe(1.25)
      await act(async () => {
        if (touching) useScene.getState().updateNode(source.id, { height: 3.3 })
        else useEditor.getState().setToolDefaults('fence', { height: 3.3 })
        // Not a frame later: a release could come before it.
        expect(ghost()?.height).toBe(3.3)
      })
      await p.up([3, 1])
      const [id] = useViewer.getState().selection.selectedIds
      expect(saved(nodes()[id as FenceNode['id']])).toMatchObject({ height: 3.3, end: [3, 1] })
    })

  test(`${which[1]}: a platform deleted under a held fence stroke leaves the preview and the fence`, async () => {
    const kind = 'test:platform'
    const restore = nodeRegistry._snapshot()
    try {
      registerNode({
        ...{ kind, schemaVersion: 1, category: 'site', defaults: () => ({}) },
        schema: z.object({ type: z.literal(kind) }),
        capabilities: {
          surfaces: { top: { height: 0, boundary: () => square(9) } },
        },
      } as never)
      const v = await fence(which)
      const deck = { id: 'platform_a', type: kind, parentId: level.id, position: [0, 0, 0] }
      await act(async () => {
        useScene.getState().createNode(deck as never, level.id)
        useEditor
          .getState()
          .setToolDefaults('fence', { height: 1.1, supportSurfaceNodeId: deck.id })
      })
      const p = v.pointer('mouse')
      await p.down([1, 1])
      await p.move([3, 1])
      expect(ghost()?.supportSurfaceNodeId).toBe(deck.id)
      await act(async () => {
        useScene.getState().deleteNode(deck.id as never)
        expect(ghost()).not.toBeNull()
        expect(ghost()?.supportSurfaceNodeId).toBeUndefined()
      })
      await p.up([3, 1])
      const [id] = useViewer.getState().selection.selectedIds
      const written = saved(nodes()[id as FenceNode['id']]) as FenceNode
      expect(written).toMatchObject({ height: 1.1, start: [1, 1], end: [3, 1] })
      expect(written.supportSurfaceNodeId).toBeUndefined()
    } finally {
      restore()
    }
  })

  for (const tool of ['fence', 'lawn'] as const)
    test(`${which[1]} ${tool}: a second finger in the other view abandons the stroke in both`, async () => {
      const v = await (tool === 'fence' ? fence(which) : lawn(which))
      const other = v[which[1] === 'plan' ? 'canvas' : 'plan']!
      const second = { pointerId: 2, pointerType: 'touch', isPrimary: false }
      const shown = () => (tool === 'fence' ? draft().points.length > 0 || !!ghost() : !!live())
      const p = v.pointer('touch')
      await p.down([1, 1])
      await p.move([2, 1])
      expect(shown()).toBe(true)
      await other.event('pointerdown', [3, 3], { ...second, buttons: 1 })
      expect(shown()).toBe(false)
      await other.event('pointermove', [3, 2], { ...second, buttons: 1 })
      await p.move([1, 2])
      expect(shown()).toBe(false)
      await p.up([1, 2])
      await other.event('pointermove', [2, 2], { ...second, buttons: 1 })
      await other.event('pointerup', [2, 2], second)
      expect(shown()).toBe(false)
      v.unchanged()
    })

  test(`${which[1]}: a fence let go outside the view ends where it was last drawn in it`, async () => {
    const v = await fence(which)
    const p = v.pointer('mouse')
    await p.down([1, 1])
    await p.move([3, 1])
    // The canvas shows some 13 m, the plan 50 m.
    await p.move([60, 1])
    await p.up([60, 1])
    await v.placed([
      [1, 1],
      [3, 1],
    ])
  })
}

for (const which of split)
  test(`${which[1]}: a fence held over a panel is drawn no further than the view shows`, async () => {
    const v = await fence(which)
    const p = v.pointer('mouse')
    await p.down([1, 1])
    await p.move([3, 1])
    const over = document.elementFromPoint
    document.elementFromPoint = () => document.createElement('aside')
    try {
      await p.move([4, 3])
      await p.up([4, 3])
    } finally {
      document.elementFromPoint = over
    }
    await v.placed([
      [1, 1],
      [3, 1],
    ])
  })

test('canvas: under a zoom a fence takes neither a point beside the view nor another pointer’s', async () => {
  const v = await fence(['3d', 'canvas'])
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([3, 1])
  await camera(true)
  await v.event('pointermove', [4, 4], { pointerId: 2, pointerType: 'mouse', buttons: 0 })
  await p.move([3, 1.5])
  await p.move([60, 1])
  await p.up([60, 1])
  await camera(false)
  await v.placed([
    [1, 1],
    [3, 1],
  ])
})

test('another pointer leaving the plan does not take the brush of the one that paints', async () => {
  const v = await lawn(['2d', 'plan'])
  const p = v.pointer('touch')
  await p.down([1, 1])
  await p.move([2, 1])
  const rings = () =>
    v.plan!.root().querySelectorAll('circle[vector-effect="non-scaling-stroke"]').length
  const shown = rings()
  expect(shown).toBeGreaterThan(0)
  await v.event('pointerleave', [2, 2], { pointerId: 2, pointerType: 'mouse' })
  expect(rings()).toBe(shown)
  await p.up([1, 1])
})

for (const [what, start, stop] of [
  ['Space', 'keydown', 'keyup'],
  ['the middle button', null, null],
] as const)
  test(`canvas: a fence keeps nothing of a detour with ${what}`, async () => {
    const v = await fence(['3d', 'canvas'])
    const turn = async (type: typeof start | typeof stop) => {
      if (type) await act(async () => v.canvas!.press(v.canvas!.keyEvent(type, ' ', {})))
    }
    const p = v.pointer('mouse')
    await p.down([1, 1])
    await p.move([3, 1])
    const shown = ghost()
    await turn(start)
    for (let i = 0; i < 6; i++) await p.move([3, 4], start ? {} : { buttons: 5 })
    expect(ghost()).toBe(shown)
    await turn(stop)
    await p.move([5, 1])
    await p.up([5, 1])
    await v.placed([
      [1, 1],
      [5, 1],
    ])
  })

for (const which of split)
  for (const held of ['Space', 'the middle button'])
    test(`${which[1]}: a fence goes on after the camera was turned with ${held}`, async () => {
      const v = await fence(which)
      const side = v[which[1] === 'plan' ? 'plan' : 'canvas']!
      const turn = async (on: boolean) => {
        if (held === 'Space')
          await act(async () => v.plan!.press(v.plan!.keyEvent(on ? 'keydown' : 'keyup', ' ', {})))
        await camera(on)
      }
      const p = v.pointer('mouse')
      await p.down([1, 1])
      await p.move([3, 1])
      const shown = ghost()
      await turn(true)
      await p.move([3, 4], held === 'Space' ? {} : { buttons: 5 })
      expect(ghost()).toBe(shown)
      // The camera's controls take the pointer and let go of it with their own button.
      await side.event('lostpointercapture', [3, 4], { buttons: 1 })
      await turn(false)
      expect(ghost()).toBe(shown)
      await p.move([5, 1])
      await p.up([5, 1])
      await v.placed([
        [1, 1],
        [5, 1],
      ])
    })

test('the Enter that ends a fence does not press the button that has the focus', async () => {
  const v = await fence(['split', 'plan'])
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([3, 1])
  const enter = v.plan!.keyEvent('keydown', 'Enter', {})
  await act(async () => v.plan!.press(enter))
  expect(enter.defaultPrevented).toBe(true)
  expect(steps()).toBe(1)
})

for (const letGo of ['after', 'during'])
  test(`canvas: a fence goes on through a camera move at the grid's own pace, let go ${letGo} it`, async () => {
    const v = await fence(['3d', 'canvas'])
    const p = v.pointer('mouse')
    await p.down([1, 1])
    await p.move([3, 1])
    await camera(true)
    await p.move([3, 4])
    const shown = ghost()
    let previews = 0
    const stop = usePlacementPreview.subscribe(() => previews++)
    for (let i = 0; i < 6; i++) await p.move([4, 4])
    stop()
    expect(ghost()).toBe(shown)
    expect(previews).toBe(0)
    if (letGo === 'after') {
      await camera(false)
      await p.move([5, 1])
      await p.up([5, 1])
    } else {
      await p.up([4, 4])
      await camera(false)
    }
    await v.placed([[1, 1], [3, 1], [3, 4], ...(letGo === 'after' ? [[5, 1] as Point] : [])])
  })

test('no fence is begun on the canvas while the camera moves', async () => {
  const v = await fence(['3d', 'canvas'])
  await camera(true)
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([3, 1])
  expect(ghost()).toBeNull()
  await p.up([3, 1])
  await camera(false)
  v.unchanged()
})

test('the same place twice plans no fence twice', async () => {
  const v = await fence(['split', 'canvas'])
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([3, 1])
  let previews = 0
  const stop = usePlacementPreview.subscribe(() => previews++)
  for (let i = 0; i < 6; i++) await p.move([3, 1])
  stop()
  expect(previews).toBe(0)
})

test('a fence is drawn on the plan while the 3D camera is still coming to rest', async () => {
  const v = await fence(['split', 'plan'])
  await camera(true)
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([3, 1])
  await camera(false)
  await p.up([3, 1])
  await v.placed([
    [1, 1],
    [3, 1],
  ])
})

for (const pose of [
  { position: [1, 0, 4], rotation: [0, Math.PI / 2, 0] },
  { position: [1, 0.5, 4], rotation: [0.2, Math.PI / 2, 0.1] },
] as const)
  for (const which of split)
    test(`${which[1]}: the same dab with only the storey of a building at ${pose.rotation} selected`, async () => {
      const posed = { ...building, ...pose } as unknown as typeof building
      const v = await lawn(which, 'bare', [posed, patch])
      const { selection } = useViewer.getState()
      await act(async () => useViewer.setState({ selection: { ...selection, buildingId: null } }))
      const p = v.pointer('touch')
      const at: Point = which[1] === 'plan' ? [...levelFrame(posed)(2, 2)] : [2, 2]
      await p.down(at)
      await p.up(at)
      await v.painted([[2, 2]])
    })

test('the brush speaks the language of the view it is in', async () => {
  registerPseudoLocale()
  const i18n = createI18n({ locale: 'en-XA' })
  try {
    const v = await lawn(['split', 'plan'], 'bare', [patch], i18n)
    const said = () =>
      Array.from(v.plan!.root().querySelectorAll('text'), (t) => t.textContent).join()
    const p = v.pointer('mouse')
    await p.move([5, 5], { buttons: 0 })
    await p.down([5, 5])
    expect(said()).toContain(lawnRefusalMessage('target', i18n))
    expect(said()).not.toContain('Start inside one lawn area')
  } finally {
    i18n.destroy()
  }
})

test('the 3D cursor of a fence stays on the hillside the plan pointed at', async () => {
  const field = createTerrainField({ origin: [-10, -10], spacing: 1, cols: 31, rows: 31 })
  field.heights.fill(Math.round(2 / field.step))
  const hill = { ...site, terrain: encodeTerrainField(field) } as AnyNode
  const v = await fence(['split', 'plan'], [hill])
  await v.event('pointermove', [3, 1], { pointerType: 'mouse', buttons: 0 })
  await v.event('pointerleave', [3, 1])
  const at: number[][] = []
  v.canvas!.scene().traverse((object) => {
    const { geometry } = object as Mesh
    // The ring that marks the ground under a tool's cursor.
    if ((geometry as CircleGeometry | undefined)?.parameters?.radius !== 0.2) return
    at.push(object.getWorldPosition(new Vector3()).toArray())
  })
  expect(at).toHaveLength(1)
  expect(at[0]![0]).toBeCloseTo(3)
  expect(at[0]![1]).toBeCloseTo(2, 1)
})

test('the plan cursor goes with the brush', async () => {
  const v = await lawn(['2d', 'plan'])
  await v.event('pointermove', [2, 2], { pointerType: 'mouse', buttons: 0 })
  const cursor = useFloorplanDraftPreview.getState
  expect(cursor().cursorPosition).not.toBeNull()
  expect(cursor().cursorPoint).not.toBeNull()
  await act(async () => option('mode').set('area'))
  expect(cursor()).toMatchObject({ cursorPosition: null, cursorPoint: null })
})

test('with several Sites and nothing selected, the lawn pressed on is painted', async () => {
  const other = SiteNode.parse({ id: 'site_other' })
  const theirs = LawnNode.parse({
    ...{ id: 'lawn_other', parentId: other.id, outline: square(4).map(([x, z]) => [x! + 5, z!]) },
  })
  const v = await lawn(['3d', 'canvas'], 'bare', [other, theirs, patch])
  await act(async () =>
    useViewer.setState({
      selection: { ...useViewer.getState().selection, buildingId: null, levelId: null },
    }),
  )
  const p = v.pointer('mouse')
  for (const x of [6, 1]) {
    await p.down([x, 1])
    await p.up([x, 1])
  }
  expect(saved((nodes()[theirs.id] as LawnNode).strokes)).toEqual([stroke([[6, 1]])])
  expect(saved((nodes()[patch.id] as LawnNode).strokes)).toEqual([stroke([[1, 1]])])
})

for (const which of split) {
  test(`${which[1]}: a pointer beside the one that draws moves neither its cursor nor its curve`, async () => {
    const v = await fence(which)
    const p = v.pointer('touch')
    await p.down([1, 1])
    await p.move([3, 1])
    const shown = { ...draft() }
    const beside = { pointerId: 2, pointerType: 'mouse', buttons: 0 }
    await v.canvas!.event('pointermove', [4, 4], beside)
    await v.plan!.event('pointermove', [4, 3], beside)
    expect(draft()).toMatchObject({ points: shown.points, cursor: shown.cursor })
    await p.up([3, 1])
    await v.placed([
      [1, 1],
      [3, 1],
    ])
  })

  test(`${which[1]}: hiding the view a fence stroke is held in ends it`, async () => {
    const v = await fence(which)
    const p = v.pointer('mouse')
    await p.down([1, 1])
    await p.move([3, 1])
    await act(async () =>
      useEditor.getState().setViewLayout(sceneLayout(which[1] === 'plan' ? '3d' : '2d')),
    )
    expect(draft().points).toEqual([])
    expect(ghost()).toBeNull()
    v.unchanged()
  })
}

test('after Enter, letting go of the button clicks nothing', async () => {
  const v = await fence(['split', 'plan'])
  const p = v.pointer('mouse')
  await p.down([1, 1])
  await p.move([3, 1])
  await v.key('Enter')
  let clicks = 0
  const { body } = v.plan!.dom.document
  body.addEventListener('click', () => clicks++)
  await p.up([3, 1])
  await v.event('click', [3, 1])
  expect(clicks).toBe(0)
  for (const type of ['pointerdown', 'click']) await v.plan!.event(type, [5, 5], {}, body)
  expect(clicks).toBe(1)
})
