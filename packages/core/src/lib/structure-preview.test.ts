import { afterEach, expect, test } from 'bun:test'
import { createZone, setZoneIntent, structureChangeBatch } from '../commands/structure'
import type { StructurePlan } from '../commands/structure/types'
import { editRecord } from '../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  DoorNode,
  LevelNode,
  type WallNode,
} from '../schema'
import useScene, { clearSceneHistory } from '../store/use-scene'
import { planStableStructureWrites } from '../utils/structure-id'
import { previewLevelWalls } from './__fixtures__/preview-level-walls'
import { initSpaceDetectionSync } from './space-detection'
import { createStructurePreview } from './structure-preview'

// A drag's live floors are the kernel run on the moved walls. They must be the
// floors its release commits, and only those: a room raised through a doorway
// (its plate steps down through the opening) next to the moved room keeps its
// stored shape while the other room's wall moves.

globalThis.requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}

const LEVEL = 'level_preview'
let stop = () => {}
afterEach(() => {
  stop()
  clearSceneHistory()
})

const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const apply = (plan: StructurePlan) =>
  useScene.getState().applyNodeChanges(structureChangeBatch(plan.changes))

function seed() {
  const level = LevelNode.parse({ id: LEVEL, parentId: 'building_preview' })
  const building = BuildingNode.parse({ id: 'building_preview', children: [level.id] })
  useScene.setState({
    nodes: { [level.id]: level, [building.id]: building },
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    collections: {},
    materials: {},
    readOnly: false,
  })
  useScene.temporal.getState().resume()
  stop = initSpaceDetectionSync(useScene, { getState: () => ({ spaces: {}, setSpaces: () => {} }) })
  let i = 0
  const mintId = (kind: string) => `${kind}_preview${++i}`
  const room = (polygon: [number, number][]) => {
    const plan = createZone(nodes(), { levelId: LEVEL, polygon, enclose: true, mintId })
    apply(plan)
    return plan.zoneId
  }
  room([
    [0, 0],
    [6, 0],
    [6, 4],
    [0, 4],
  ])
  const raised = room([
    [-4, 0],
    [0, 0],
    [0, 4],
    [-4, 4],
  ])
  const shared = Object.values(nodes()).find(
    (n): n is WallNode => n.type === 'wall' && n.start[0] === 0 && n.end[0] === 0,
  )!
  const door = DoorNode.parse({ parentId: shared.id, wallId: shared.id, position: [2, 0, 0] })
  useScene.getState().applyNodeChanges({ create: [{ node: door, parentId: shared.id }] })
  apply(setZoneIntent(nodes(), { zoneId: raised, patch: { floor: { elevation: 0.45 } } }))
  clearSceneHistory()
  return raised
}

/** The east wall at x = 6 moved to x = 7, its neighbours' corners following. */
function movedWalls(): WallNode[] {
  const move = ([x, z]: [number, number]): [number, number] => [x === 6 ? 7 : x, z]
  return Object.values(nodes()).flatMap((n) =>
    n.type === 'wall' && n.parentId === LEVEL
      ? [{ ...n, start: move(n.start), end: move(n.end) }]
      : [],
  )
}

test('a live wall move previews exactly the floors its release commits, and no others', () => {
  const raised = seed()
  const raisedPlate = Object.values(nodes()).find(
    (n) => n.type === 'slab' && n.plateRole === 'platform' && n.zoneIds?.includes(raised),
  )!
  // The doorway step is part of the raised plate's stored outline.
  expect((raisedPlate as { polygon: unknown[] }).polygon.length).toBeGreaterThan(4)

  const before = nodes()
  const preview = previewLevelWalls(LEVEL, before)
  // Nothing moved yet: nothing to draw from a preview.
  expect(preview(Object.values(before).filter((n): n is WallNode => n.type === 'wall'))).toEqual([])
  const walls = movedWalls()
  const patches = preview(walls)
  expect(patches.map((patch) => patch.id)).not.toContain(raisedPlate.id)
  expect(patches.length).toBeGreaterThan(0)

  useScene.getState().updateNodes(walls.map(({ id, start, end }) => ({ id, data: { start, end } })))
  const after = nodes()
  const json = (value: unknown) => JSON.stringify(value ?? null)
  for (const patch of patches) {
    if (patch.op !== 'update') continue
    for (const [key, value] of Object.entries(patch.data))
      expect(`${patch.id}.${key}=${json(value)}`).toBe(
        `${patch.id}.${key}=${json((after[patch.id] as Record<string, unknown>)[key])}`,
      )
  }
  const reshaped = Object.keys(after).filter(
    (id) =>
      ['slab', 'ceiling', 'zone'].includes(after[id]!.type) &&
      before[id] &&
      json((before[id] as { polygon?: unknown }).polygon) !==
        json((after[id] as { polygon?: unknown }).polygon),
  )
  expect(reshaped.sort()).toEqual(
    patches
      .filter((patch) => patch.op === 'update' && 'polygon' in patch.data)
      .map((patch) => patch.id)
      .sort(),
  )
})

/** An edit as the store writes it: planned first to be shown, or not. */
function written(moves: Record<string, number>, planned?: Record<string, number>) {
  stop()
  seed()
  const update = (by: Record<string, number>) =>
    Object.values(nodes()).flatMap((n) => {
      if (n.type !== 'wall') return []
      const to = ([x, z]: [number, number]): [number, number] => [by[x] ?? x, z]
      return [{ id: n.id as AnyNodeId, data: { start: to(n.start), end: to(n.end) } }]
    })
  if (planned) createStructurePreview(nodes())({ create: [], update: update(planned), delete: [] })
  useScene.getState().updateNodes(update(moves))
  return Object.values(nodes())
    .filter((n) => n.type === 'zone' || n.type === 'slab' || n.type === 'ceiling')
    .map((n) => JSON.stringify([n.type, n.polygon]))
    .sort()
}

test('an edit is written as itself, whatever was planned before it', () => {
  const alone = written({ 6: 7 })
  expect(written({ 6: 7 }, { 6: 7 })).toEqual(alone)
  // Another place, another wall, and more walls than were planned.
  expect(written({ 6: 7 }, { 6: 8 })).toEqual(alone)
  expect(written({ 6: 7 }, { [-4]: -5 })).toEqual(alone)
  expect(written({ 6: 7 }, { 6: 7, [-4]: -5 })).toEqual(alone)
  expect(written({ 6: 8 }, { 6: 7 })).not.toEqual(alone)
})

/** The numbers of an edit or a plan that sit in a list or an object of their own, each to be changed. */
function innerNumbers(
  value: unknown,
  inner = false,
): { at: Record<string, number>; key: string }[] {
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, entry]) =>
    typeof entry === 'number' && inner
      ? [{ at: value as Record<string, number>, key }]
      : innerNumbers(entry, true),
  )
}

type Edit = Parameters<ReturnType<typeof createStructurePreview>>[0]

/** What an edit makes of the scene when nothing was planned before it. */
function plannedAlone(edit: Edit) {
  const preview = createStructurePreview(nodes())
  preview({ create: [], update: [], delete: Object.keys(nodes()) as AnyNodeId[] })
  return structuredClone(createStructurePreview(nodes())(structuredClone(edit)))
}

test('an edit whose own coordinates are changed and planned again is written as it is now', () => {
  stop()
  seed()
  // A room of 4 m, shown at 5 m and then, in the same lists, at 6 m.
  const walls = Object.values(nodes()).filter((n): n is WallNode => n.type === 'wall')
  const update = walls.map(({ id, start, end }) => ({
    id: id as AnyNodeId,
    data: { start: [...start], end: [...end] } as Partial<WallNode>,
  }))
  const points = update.flatMap(({ data }) => [data.start!, data.end!]).filter(([, z]) => z === 4)
  const widen = (z: number) => {
    for (const point of points) point[1] = z
    return createStructurePreview(nodes())({ create: [], update, delete: [] })
  }
  widen(5)
  const shown = structuredClone(widen(6))
  useScene.getState().updateNodes(structuredClone(update))
  const reach = (type: string) =>
    Math.max(
      ...Object.values(nodes()).flatMap((n) =>
        n.type === type ? (n as { polygon: number[][] }).polygon.map(([, z]) => z!) : [],
      ),
    )
  expect(reach('zone')).toBeGreaterThan(5.9)
  expect(reach('slab')).toBeGreaterThan(5.9)
  expect(reach('ceiling')).toBeGreaterThan(5.9)
  expect(shown.length).toBeGreaterThan(0)
})

test('nothing inside an edit, nor inside the plan handed out, changes the plan that is kept', () => {
  seed()
  let turn = 7
  const random = () => {
    turn = (turn * 16_807) % 2_147_483_647
    return turn / 2_147_483_647
  }
  const east = Object.values(nodes()).filter(
    (n): n is WallNode => n.type === 'wall' && (n.start[0] === 6 || n.end[0] === 6),
  )
  const zone = Object.values(nodes()).find((n) => n.type === 'zone' && n.floor)!
  let differed = 0
  // One preview serves a whole gesture, with the floors it keeps for it.
  const gesture = createStructurePreview(nodes())
  for (let round = 0; round < 60; round++) {
    const x = 6 + random()
    const edit = {
      create: [
        {
          node: DoorNode.parse({
            parentId: east[0]!.id,
            wallId: east[0]!.id,
            position: [1 + random(), 1, 0],
          }),
        },
      ],
      update: [
        ...east.map(({ id, start, end, metadata }) => ({
          id: id as AnyNodeId,
          data: {
            start: [start[0] === 6 ? x : start[0], start[1]],
            end: [end[0] === 6 ? x : end[0], end[1]],
            metadata: { ...(metadata as object), nested: { list: [round, { deep: 1 }] } },
          },
        })),
        { id: zone.id as AnyNodeId, data: { floor: { elevation: random() / 4 } } },
      ],
      delete: [],
    } as unknown as Edit
    const preview = round % 2 ? gesture : createStructurePreview(nodes())
    preview(edit)
    for (const { at, key } of innerNumbers(edit))
      if (random() < 0.5) at[key] = at[key]! + (random() - 0.5) / 4
    const now = preview(edit)
    const kept = structuredClone(now)
    // The one worked out, then the one handed out again.
    for (let handed = now, times = 0; times < 2; times++) {
      for (const { at, key } of innerNumbers(handed)) at[key] = at[key]! + 100
      handed = preview(edit)
      expect(structuredClone(handed)).toEqual(kept)
    }
    expect(kept).toEqual(plannedAlone(edit))
    if (kept.length) differed++
  }
  expect(differed).toBeGreaterThan(50)
})

test('one structure is worked out for an edit that is planned and then asked for again', () => {
  seed()
  const before = nodes()
  const east = Object.values(before).find(
    (n): n is WallNode => n.type === 'wall' && n.start[0] === 6 && n.end[0] === 6,
  )!
  // What the kernel is given is read only when it runs.
  let runs = 0
  const plan = (x: number, previousNodes = before, levelIds = [LEVEL]) => {
    const after = editRecord(previousNodes)
    after[east.id] = { ...east, start: [x, east.start[1]], end: [x, east.end[1]] }
    const ran = runs
    const { patches } = planStableStructureWrites({
      nodes: after,
      previousNodes,
      levelIds,
      get floorPreviewCacheByLevel() {
        runs++
        return undefined
      },
    })
    return { patches, worked: runs > ran }
  }
  const first = plan(7)
  expect(first.worked).toBe(true)
  expect(plan(7)).toEqual({ patches: first.patches, worked: false })
  expect(plan(8).worked).toBe(true)
  expect(plan(7)).toEqual(first)
  expect(plan(7, before, []).worked).toBe(true)
  // The scene it starts from has changed since.
  const west = Object.values(before).find(
    (n): n is WallNode => n.type === 'wall' && n.start[0] === -4 && n.end[0] === -4,
  )!
  useScene.getState().updateNodes([{ id: west.id as AnyNodeId, data: { thickness: 0.3 } }])
  const later = nodes()
  plan(7)
  expect(plan(7, later).worked).toBe(true)
})
