import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createMezzanine,
  createZone,
  FloorOpeningNode,
  type GridEvent,
  generateId,
  initSpaceDetectionSync,
  isNativeSlab,
  LevelNode,
  StairNode,
  structureChangeBatch,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { openingUnderClick } from '../components/editor/floor-openings-overlay'
import { runHistoryShortcut } from '../hooks/use-keyboard'
import useEditor from '../store/use-editor'
import { installImmediateAnimationFrames } from '../test-utils/immediate-animation-frames'
import {
  deleteFloorOpening,
  finishFloorEdit,
  finishFloorOpening,
  roomSurfaceOpenings,
  startFloorEdit,
  useFloorEditSession,
} from './floor-edit-session'
import {
  cancelOpeningDraft,
  describeOpeningHost,
  OPENING_OUTSIDE_MESSAGE,
  openingDraftActive,
  openingRefusal,
  planFloorOpening,
  startOpeningDraft,
  useOpeningDraft,
} from './floor-opening-draft'
import { applyRoomPlan } from './room-structure-commands'

const GROUND = 'level_openings_ground'
const UPPER = 'level_openings_upper'
let stop = () => {}
let restoreFrames = () => {}
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const history = () => useScene.temporal.getState().pastStates.length
const groundCeilingHoles = () =>
  Object.values(nodes()).flatMap((n) =>
    n.type === 'ceiling' && n.parentId === GROUND ? (n.holes ?? []) : [],
  )
const upperPlateHoles = () =>
  Object.values(nodes()).flatMap((n) =>
    isNativeSlab(n) && n.parentId === UPPER ? (n.holes ?? []) : [],
  )
const openings = () =>
  Object.values(nodes()).filter((n): n is FloorOpeningNode => n.type === 'floor-opening')

const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const room = (levelId: string, name: string) => {
  const plan = createZone(nodes(), {
    levelId,
    polygon: rect(0, 0, 8, 5),
    enclose: true,
    mintId: generateId,
    name,
  })
  applyRoomPlan(plan)
  return plan.zoneId
}

let groundRoom: string
let upperRoom: string

beforeEach(() => {
  restoreFrames = installImmediateAnimationFrames()
  const building = BuildingNode.parse({ id: 'building_openings', children: [GROUND, UPPER] })
  const ground = LevelNode.parse({ id: GROUND, parentId: building.id, level: 0 })
  const upper = LevelNode.parse({ id: UPPER, parentId: building.id, level: 1 })
  useScene.setState({
    nodes: { [building.id]: building, [ground.id]: ground, [upper.id]: upper },
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  useScene.temporal.getState().resume()
  stop = initSpaceDetectionSync(useScene, { getState: () => ({ spaces: {}, setSpaces: () => {} }) })
  groundRoom = room(GROUND, 'Hall')
  upperRoom = room(UPPER, 'Landing')
  useScene.temporal.getState().clear()
  useEditor.setState({ phase: 'building', mode: 'select', room: null })
  useViewer.getState().setSelection({ buildingId: building.id, levelId: UPPER, selectedIds: [] })
})
afterEach(() => {
  cancelOpeningDraft()
  finishFloorEdit()
  stop()
  restoreFrames()
})

const cutVoid = () => {
  const host = describeOpeningHost(nodes(), upperRoom, 'floor')!
  const result = planFloorOpening(nodes(), host, 'floor', rect(2, 1, 4, 2))
  if ('message' in result) throw Error(result.message)
  useScene.getState().applyNodeChanges(structureChangeBatch(result.plan.changes))
  return result.plan.openingIds[0]!
}

describe('Cut opening (point 8)', () => {
  test('an outline outside the room or too small is refused, in words', () => {
    const host = describeOpeningHost(nodes(), upperRoom, 'floor')!
    expect(planFloorOpening(nodes(), host, 'floor', rect(20, 20, 22, 22))).toEqual({
      message: OPENING_OUTSIDE_MESSAGE,
    })
    expect(planFloorOpening(nodes(), host, 'floor', rect(1, 1, 1.1, 1.1))).toEqual({
      message: openingRefusal('small'),
    })
  })

  test('a floor opening over a room below also cuts its ceiling, in one undo step', () => {
    const id = cutVoid()
    expect(history()).toBe(1)
    const opening = nodes()[id] as FloorOpeningNode
    expect(opening).toMatchObject({ parentId: UPPER, drawnOn: 'floor', cutsAdjacent: true })
    expect(roomSurfaceOpenings(nodes(), upperRoom, 'floor').map((o) => o.id as string)).toEqual([
      id,
    ])
    expect(roomSurfaceOpenings(nodes(), groundRoom, 'ceiling').map((o) => o.id as string)).toEqual([
      id,
    ])
    expect(groundCeilingHoles()).toHaveLength(1)
    expect(upperPlateHoles()).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(openings()).toEqual([])
    expect(groundCeilingHoles()).toEqual([])
  })

  test('with its switch off, only the floor is cut', () => {
    const id = cutVoid()
    useScene.getState().updateNode(id as FloorOpeningNode['id'], { cutsAdjacent: false })
    expect(roomSurfaceOpenings(nodes(), upperRoom, 'floor')).toHaveLength(1)
    expect(roomSurfaceOpenings(nodes(), groundRoom, 'ceiling')).toEqual([])
    expect(groundCeilingHoles()).toEqual([])
  })

  test('a ceiling opening on the top storey cuts only the ceiling', () => {
    const host = describeOpeningHost(nodes(), upperRoom, 'ceiling')!
    const result = planFloorOpening(nodes(), host, 'ceiling', rect(2, 1, 4, 2))
    if ('message' in result) throw Error(result.message)
    useScene.getState().applyNodeChanges(structureChangeBatch(result.plan.changes))
    const [opening] = openings()
    expect(opening).toMatchObject({ drawnOn: 'ceiling', cutsAdjacent: false })
    expect(roomSurfaceOpenings(nodes(), upperRoom, 'ceiling')).toHaveLength(1)
  })

  test('a hatch in a mezzanine cuts only the mezzanine', () => {
    const plan = createMezzanine(nodes(), {
      hostZoneId: groundRoom,
      polygon: rect(1, 1, 5, 4),
      mintId: generateId,
    })
    applyRoomPlan(plan)
    const host = describeOpeningHost(nodes(), plan.zoneId, 'floor')!
    const result = planFloorOpening(nodes(), host, 'floor', rect(2, 2, 3, 3))
    if ('message' in result) throw Error(result.message)
    useScene.getState().applyNodeChanges(structureChangeBatch(result.plan.changes))
    const [hatch] = openings()
    expect(hatch).toMatchObject({ hostZoneId: plan.zoneId, cutsAdjacent: false })
    expect(roomSurfaceOpenings(nodes(), plan.zoneId, 'floor').map((o) => o.id)).toEqual([hatch!.id])
    expect(roomSurfaceOpenings(nodes(), groundRoom, 'floor')).toEqual([])
  })

  test('the shape is picked before drawing, not toggled during it', () => {
    expect(startOpeningDraft(upperRoom, 'floor', 'polygon')).toBe(true)
    expect(useOpeningDraft.getState().shape).toBe('polygon')
    cancelOpeningDraft()
    expect(startOpeningDraft(upperRoom, 'floor')).toBe(true)
    expect(useOpeningDraft.getState().shape).toBe('rectangle')
  })

  test('the tool arms on the room and drops cleanly on cancel, writing nothing', () => {
    expect(startOpeningDraft(upperRoom, 'floor')).toBe(true)
    expect(openingDraftActive()).toBe(true)
    cancelOpeningDraft()
    expect(openingDraftActive()).toBe(false)
    expect(history()).toBe(0)
  })
})

describe('Edit floor, Done and Delete return to the room', () => {
  test('Edit floor is a session on the room; Done ends it on the room', () => {
    useEditor.getState().selectRoom({ levelId: UPPER, zoneId: upperRoom })
    expect(startFloorEdit(upperRoom)).toBe(true)
    expect(useFloorEditSession.getState().session?.zoneId).toBe(upperRoom)
    expect(finishFloorEdit()).toBe(true)
    expect(useFloorEditSession.getState().session).toBeNull()
    expect(useEditor.getState().room).toEqual({ levelId: UPPER, zoneId: upperRoom })
  })

  test('Edit floor ends with the tool that is picked, on an opening of it as well', () => {
    const id = cutVoid()
    for (const mode of ['build', 'material-paint', 'delete'] as const) {
      useEditor.getState().setMode('select')
      useEditor.getState().selectRoom({ levelId: UPPER, zoneId: upperRoom })
      startFloorEdit(upperRoom)
      useViewer.getState().setSelection({ selectedIds: [id as never] })
      expect(useFloorEditSession.getState().session).not.toBeNull()
      useEditor.getState().setMode(mode)
      expect([mode, useFloorEditSession.getState().session]).toEqual([mode, null])
    }
    useEditor.getState().setMode('select')
  })

  test('Edit floor ends with the last selection in it, an opening', () => {
    const id = cutVoid()
    useEditor.getState().selectRoom({ levelId: UPPER, zoneId: upperRoom })
    startFloorEdit(upperRoom)
    useViewer.getState().setSelection({ selectedIds: [id as never] })
    useEditor.getState().clearRoom()
    useViewer.getState().setSelection({ selectedIds: [] })
    expect(useFloorEditSession.getState().session).toBeNull()
  })

  test('undo then redo of a new opening while editing the floor: the shortcuts reach the scene', () => {
    useEditor.getState().selectRoom({ levelId: UPPER, zoneId: upperRoom })
    expect(startFloorEdit(upperRoom)).toBe(true)
    useViewer.getState().setSelection({ selectedIds: [cutVoid() as never] })
    expect(runHistoryShortcut('undo')).toBe(true)
    // The opening went, and the selection with it.
    useViewer.getState().setSelection({ selectedIds: [] })
    expect(openings()).toHaveLength(0)
    expect(runHistoryShortcut('redo')).toBe(true)
    expect(openings()).toHaveLength(1)
    expect(useFloorEditSession.getState().session).not.toBeNull()
  })

  test('Done in the opening panel and Delete both land on the room', () => {
    const id = cutVoid()
    useViewer.getState().setSelection({ selectedIds: [id as FloorOpeningNode['id']] })
    expect(finishFloorOpening(id)).toBe(true)
    expect(useViewer.getState().selection.selectedIds).toEqual([])
    expect(useEditor.getState().room).toEqual({ levelId: UPPER, zoneId: upperRoom })

    useViewer.getState().setSelection({ selectedIds: [id as FloorOpeningNode['id']] })
    const before = history()
    expect(deleteFloorOpening(id)).toBe(true)
    expect(openings()).toEqual([])
    expect(history()).toBe(before + 1)
    expect(useEditor.getState().room).toEqual({ levelId: UPPER, zoneId: upperRoom })
  })
  test('closing the opening of a stair turns the stair off and lands on the stair', () => {
    const stair = StairNode.parse({
      id: 'stair_openings',
      parentId: GROUND,
      slabOpeningMode: 'destination',
    })
    useScene.getState().createNode(stair, GROUND)
    const owned = FloorOpeningNode.parse({
      id: 'floor-opening_owned',
      parentId: UPPER,
      source: 'stair',
      ownerId: stair.id,
      polygon: rect(2, 1, 3, 4),
    })
    useScene.getState().createNode(owned, UPPER)
    const before = history()
    expect(deleteFloorOpening(owned.id)).toBe(true)
    expect(openings()).toEqual([])
    expect(nodes()[stair.id]).toMatchObject({ slabOpeningMode: 'none' })
    expect(history()).toBe(before + 1)
    expect(useViewer.getState().selection.selectedIds).toEqual([stair.id])
  })
})

test('an opening drawn on the ceiling below is picked on the floor above, which it opens', () => {
  const host = describeOpeningHost(nodes(), groundRoom, 'ceiling')!
  const result = planFloorOpening(nodes(), host, 'ceiling', rect(2, 1, 4, 2))
  if ('message' in result) throw Error(result.message)
  useScene.getState().applyNodeChanges(structureChangeBatch(result.plan.changes))
  const id = result.plan.openingIds[0]!
  // Straight down on the storey above, its floor as high as the levels' own origin here.
  const down = (x: number, z: number) =>
    ({ localRay: { origin: [x, 5, z], direction: [0, -1, 0] } }) as unknown as GridEvent
  expect(upperPlateHoles()).toHaveLength(1)
  expect(openingUnderClick(nodes(), UPPER, down(3, 1.5))?.id as string).toBe(id)
  expect(openingUnderClick(nodes(), UPPER, down(6, 4))).toBeNull()
  useScene.getState().updateNode(id as FloorOpeningNode['id'], { cutsAdjacent: false })
  expect(openingUnderClick(nodes(), UPPER, down(3, 1.5))).toBeNull()
})
