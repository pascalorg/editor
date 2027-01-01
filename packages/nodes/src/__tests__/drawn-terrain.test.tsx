import { afterEach, describe, expect, test } from 'bun:test'
import {
  createSceneApi,
  createTerrainField,
  encodeTerrainField,
  heightAt,
  type ParametricTargetContext,
  type ParamValues,
  persistedTerrainFieldOf,
  type RampNode,
  type SiteNode,
  TerrainBreakNode,
  useScene,
} from '@pascal-app/core'
import {
  getSavedSceneDocument,
  useDrawingFamilyPreview,
  useDrawingView,
  useEditor,
  useFloorplanMode,
} from '@pascal-app/editor'
import { act } from 'react'
import { useRampDraft } from '../ramp/drawing'
import { commitRampEdit } from '../ramp/edit'
import { rampHandles } from '../ramp/handles'
import { rampParametrics } from '../ramp/parametrics'
import { useTerrainBreakDraft } from '../terrain-break/options'
import { terrainBreakParametrics } from '../terrain-break/parametrics'
import { type DrawnView, openView, storey } from './drawn-views'
import { forgetEdits } from './edit-checker'
import { building, installEditorScene, site } from './editor-scene'

const views = ['2d', '3d'] as const
/** What was set up before is not the edit under test. */
const startHistory = () => {
  useScene.temporal.getState().clear()
  forgetEdits()
}
const steps = () => useScene.temporal.getState().pastStates.length
const groundAt = (x: number, z: number) => {
  const { nodes } = getSavedSceneDocument()
  return heightAt(persistedTerrainFieldOf(nodes[site.id] as SiteNode, nodes)!, x, z)
}
const only = <N,>(kind: string) => {
  const found = useScene.document.byKind(kind)
  expect(found).toHaveLength(1)
  return found[0] as N
}

let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
  useDrawingView.getState().setDrawingType('floor-plan')
  useRampDraft.setState(useRampDraft.getInitialState())
  useTerrainBreakDraft.setState(useTerrainBreakDraft.getInitialState())
})
installEditorScene()

/** A storey on flat Terrain v2 ground, with `tool` in hand and nothing snapping. */
async function armed(tool: string, mode: (typeof views)[number], version: 1 | 2 = 2) {
  storey([], mode)
  const field = createTerrainField({ origin: [-10, -10], cols: 41, rows: 41, spacing: 0.5 })
  useScene.getState().updateNode(site.id, {
    terrainVersion: version === 2 ? 2 : undefined,
    terrain: encodeTerrainField(field),
    polygon: {
      type: 'polygon',
      points: [
        [-9, -9],
        [9, -9],
        [9, 9],
        [-9, 9],
      ],
    },
  })
  startHistory()
  for (const context of ['item', 'structural', 'polygon'] as const)
    useEditor.getState().setSnappingMode(context, 'off')
  useEditor.getState().armToolMode({ mode: 'build', tool } as never)
  view = await openView(mode)
  return view
}
const near = (actual: readonly number[], expected: readonly number[]) =>
  actual.forEach((value, i) => void expect(value).toBeCloseTo(expected[i]!, 3))

describe.each(views)('drawn in %s', (mode) => {
  test('a ramp goes through the clicked points and cuts its ground in one undo step', async () => {
    const c = await armed('ramp', mode)
    useRampDraft.setState({ width: 2, endHeight: -1 })
    await c.click([0, 2])
    await c.move([6, 2])
    expect(useDrawingFamilyPreview.getState().preview).toMatchObject({ valid: true })
    expect(useScene.document.byKind('ramp')).toHaveLength(0)
    await c.click([6, 2])
    await c.key('Enter')
    const ramp = only<RampNode>('ramp')
    expect(ramp).toMatchObject({ parentId: site.id, width: 2, endHeight: -1 })
    near(ramp.start, [0, 2])
    expect(ramp.segments.map(({ type }) => type)).toEqual(['line'])
    near((ramp.segments[0] as { end: number[] }).end, [6, 2])
    expect(ramp.startTransition).toBeGreaterThan(0)
    expect(groundAt(5, 2)).toBeLessThan(-0.5)
    expect(groundAt(5, 7)).toBeCloseTo(0, 6)
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect(useScene.document.byKind('ramp')).toHaveLength(0)
    expect(groundAt(5, 2)).toBeCloseTo(0, 6)
  })

  test('an arc takes its end, then its bend', async () => {
    const c = await armed('ramp', mode)
    useRampDraft.setState({ shape: 'arc', width: 1, endHeight: -0.5 })
    for (const at of [
      [-4, 2],
      [4, 2],
      [0, 5],
    ] as [number, number][])
      await c.click(at)
    await c.key('Enter')
    const [arc] = only<RampNode>('ramp').segments
    if (arc?.type !== 'arc') throw new Error('Expected an arc')
    // The circle through both ends and the bend.
    near(arc.center, [0, 5 - 25 / 6])
  })

  test('a terrain break is placed by its second click, across the whole lot', async () => {
    const c = await armed('terrain-break', mode)
    useTerrainBreakDraft.setState({ left: 2, right: 'ground' })
    await c.click([1, 1])
    await c.click([1, 3])
    const edge = only<TerrainBreakNode>('terrain-break')
    expect(edge).toMatchObject({ parentId: site.id, kind: 'cliff', left: 2, right: 'ground' })
    near(edge.line.flat(), [1, -9, 1, 9])
    expect([groundAt(0, 0), groundAt(3, 0)].sort()).toEqual([0, 2])
    expect(steps()).toBe(1)
  })

  test.each(['ramp', 'terrain-break'])('a Terrain v1 site takes no %s', async (tool) => {
    const c = await armed(tool, mode, 1)
    const before = JSON.stringify(getSavedSceneDocument().nodes)
    await c.click([0, 2])
    await c.move([6, 2])
    const { preview } = useDrawingFamilyPreview.getState()
    expect(preview?.valid).toBe(false)
    expect(preview?.reason).toContain('Requires Terrain v2')
    await c.click([6, 2])
    await c.key('Enter')
    expect(JSON.stringify(getSavedSceneDocument().nodes)).toBe(before)
  })
})

test.each([
  ['floor-plan', [1, 2], [5, 2]],
  ['site-plan', [0, 0], [0, 4]],
] as const)(
  'drawn on the %s beside a turned house, a ramp stands in Site metres',
  async (plan, start, end) => {
    const c = await armed('ramp', '2d')
    await act(async () => {
      useScene
        .getState()
        .updateNode(building.id, { position: [1, 0, 2], rotation: [0, Math.PI / 2, 0] })
      // A lot with setbacks has a Site drawing.
      useScene.getState().updateNode(site.id, { setbacks: { front: 1, side: 1, rear: 1 } })
      useDrawingView.getState().setDrawingType(plan)
    })
    startHistory()
    await c.click([0, 0])
    await c.click([0, 4])
    // What is shown lies under the pointer on either drawing.
    const line = document.querySelector('[data-drawing-plan-preview] polyline:last-of-type')
    const shown = line?.getAttribute('points')?.split(/[ ,]/).map(Number) ?? []
    near(shown.slice(0, 4), [0, 0, 0, 4])
    await c.key('Enter')
    const ramp = only<RampNode>('ramp')
    near(ramp.start, start)
    near((ramp.segments[0] as { end: number[] }).end, end)
  },
)

describe('a ramp in the scene', () => {
  const context = () =>
    ({ sceneApi: createSceneApi(useScene), subId: null, select() {} }) as ParametricTargetContext
  const live = () => only<RampNode>('ramp')
  async function placed() {
    const c = await armed('ramp', '2d')
    useRampDraft.setState({ width: 2, endHeight: -1 })
    await c.click([0, 2])
    await c.click([6, 2])
    await c.key('Enter')
    startHistory()
  }
  const target = rampParametrics.target as Extract<
    typeof rampParametrics.target,
    { groups: (...args: never[]) => unknown }
  >
  const set = (patch: ParamValues) => target.commit(live(), patch, context())

  test('the rows say and set every number, each in one step', async () => {
    await placed()
    const keys = target.groups(live(), context()).flatMap(({ fields }) => fields.map((f) => f.key))
    expect(keys).toEqual(
      expect.arrayContaining(['width', 'startHeight', 'endHeight', 'use', 'terrainMode', 'startX']),
    )
    expect(target.value(live(), 'segments.0.endX', context())).toBeCloseTo(6, 3)
    set({ 'segments.0.endX': 8 })
    expect((live().segments[0] as { end: number[] }).end[0]).toBe(8)
    expect(groundAt(7, 2)).toBeLessThan(-0.5)
    set({ endHeight: 1 })
    expect(groundAt(7, 2)).toBeGreaterThan(0.3)
    expect(steps()).toBe(2)
  })

  test('split and straightened by its actions', async () => {
    await placed()
    const act = (message: string) =>
      target.actions!(live(), context())
        .find(({ label }) => (label as { message: string }).message.startsWith(message))!
        .onClick(live())
    act('Split')
    expect(live().segments.map(({ type }) => type)).toEqual(['line', 'line'])
    act('Split')
    expect(live().segments).toHaveLength(3)
  })

  test('a refused edit changes nothing and says why', async () => {
    await placed()
    const before = JSON.stringify(getSavedSceneDocument().nodes)
    useFloorplanMode.setState({ notice: null } as never)
    set({ startTransition: 50 })
    expect(JSON.stringify(getSavedSceneDocument().nodes)).toBe(before)
    expect(JSON.stringify(useFloorplanMode.getState())).toContain('transitions cannot overlap')
  })

  test('its end and its bend are handles: shown on the way, the ground follows on release', async () => {
    await placed()
    const scene = createSceneApi(useScene)
    const before = live()
    const grips = rampHandles(before)
    const grip = (field: string) => {
      const found = grips.find((handle) => 'field' in handle && handle.field === field)
      if (found?.kind !== 'point') throw new Error(`No ${field}`)
      return found
    }
    const end = grip('segments.0.end')
    const moved = end.apply(before, [6, 0, 5], scene, { altKey: true } as never)
    expect(live()).toBe(before)
    end.commit!(before, moved, scene)
    near((live().segments[0] as { end: number[] }).end, [6, 5])
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    const bend = grip('segments.0.bend')
    bend.commit!(live(), bend.apply(live(), [3, 0, 4], scene, { altKey: true } as never), scene)
    expect(live().segments.map(({ type }) => type)).toEqual(['arc'])
    near((live().segments[0] as { center: number[] }).center, [3, 4 - 13 / 4])
    // Turned back on itself no ramp can be there: it stays, and says why.
    expect(grip('start').apply(before, [6, 0, 2], scene, { altKey: true } as never)).toEqual({})
    const [said] = grip('start').readout!(before, {}, scene)
    expect(said?.text).toContain('distinct endpoints')
  })

  test('commits only what the scene still holds', async () => {
    await placed()
    expect(() => commitRampEdit(createSceneApi(useScene), 'ramp_gone', {})).toThrow('no longer')
  })
})

test('the rows of a break set its sides, its kind and its line, and refuse a crooked one', async () => {
  const c = await armed('terrain-break', '2d')
  await c.click([1, 1])
  await c.click([1, 3])
  startHistory()
  const context = {
    sceneApi: createSceneApi(useScene),
    subId: null,
    select() {},
  } as ParametricTargetContext
  const target = terrainBreakParametrics.target as Extract<
    typeof terrainBreakParametrics.target,
    { groups: (...args: never[]) => unknown }
  >
  const live = () => only<TerrainBreakNode>('terrain-break')
  const rows = () =>
    target.groups(live(), context).flatMap(({ fields }) => fields.map(({ key }) => key))
  expect(rows()).not.toContain('right')
  target.commit(live(), { rightMode: 'height' }, context)
  expect(live().right).toBe(0)
  expect(rows()).toContain('right')
  target.commit(live(), { right: -1 }, context)
  target.commit(live(), { kind: 'retaining' }, context)
  expect(live()).toMatchObject({ kind: 'retaining', left: 1, right: -1 })
  expect(steps()).toBe(3)
  const before = live()
  target.commit(before, { line: '[[0,0],[1,1],[5,0]]' }, context)
  target.commit(before, { line: 'not points' }, context)
  expect(live()).toEqual(before)
  expect(steps()).toBe(3)
  target.commit(before, { line: '[[2,-9],[2,9]]' }, context)
  expect(live().line).toEqual([
    [2, -9],
    [2, 9],
  ])
  expect(TerrainBreakNode.safeParse(live()).success).toBe(true)
})
