import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { BUILT_IN_FLOOR_PLACED } from '../hooks/spatial-grid/built-in-floor-placed'
import { spatialGridManager } from '../hooks/spatial-grid/spatial-grid-manager'
import { initSpatialGridSync } from '../hooks/spatial-grid/spatial-grid-sync'
import { nodeRegistry, registerNode } from '../registry'
import { changedNodeKeys } from '../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  ItemNode,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
  type ZoneNode,
} from '../schema'
import useScene, { clearSceneHistory } from '../store/use-scene'
import {
  getPerpendicularWallMoveAxis,
  getPlannedLinkedWallUpdates,
  planAttachedWallUpdates,
  planWallMoveJunctions,
} from '../systems/wall/wall-move'
import { type ExtractedRoom, extractRooms, pointToTuple, polygonSignature } from './room-graph'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
} from './slab-polygon'
import { createRoomTopologyIndex, initSpaceDetectionSync, type Space } from './space-detection'
import { reconcileLevelStructure } from './structure-kernel'
import { reconcileSceneStructure } from './structure-reconcile'

// Fresh inputs bypass identity caches; full extraction skips component reuse.
const fullExtractRooms = (walls: Parameters<typeof extractRooms>[0]) =>
  extractRooms(structuredClone(walls), { bypassCache: true })
const fullSlabPolygon = (...args: Parameters<typeof getRenderableSlabPolygon>) =>
  getRenderableSlabPolygon(...structuredClone(args))
const fullLevelStructure = (input: Parameters<typeof reconcileLevelStructure>[0]) =>
  reconcileLevelStructure({
    ...input,
    nodes: structuredClone({ ...input.nodes }),
    previousNodes: input.previousNodes ? structuredClone({ ...input.previousNodes }) : undefined,
  })
const fullSceneStructure = (input: Parameters<typeof reconcileSceneStructure>[0]) =>
  reconcileSceneStructure({
    ...input,
    nodes: structuredClone({ ...input.nodes }),
    previousNodes: input.previousNodes ? structuredClone({ ...input.previousNodes }) : undefined,
  })

const savedSceneState = useScene.getState()
const cleanup: Array<() => void> = []

globalThis.requestAnimationFrame ??= ((cb: FrameRequestCallback) => {
  cb(0)
  return 0
}) as typeof requestAnimationFrame
globalThis.cancelAnimationFrame ??= () => {}

let restoreRegistry: (() => void) | undefined

beforeAll(() => {
  restoreRegistry = nodeRegistry._snapshot()
  for (const [kind, floorPlaced] of Object.entries(BUILT_IN_FLOOR_PLACED)) {
    if (!nodeRegistry.get(kind)) {
      registerNode({
        kind,
        schemaVersion: 1,
        schema: {} as never,
        capabilities: { floorPlaced },
      } as never)
    }
  }
})

afterAll(() => {
  restoreRegistry?.()
})

afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  spatialGridManager.clear()
  useScene.setState(savedSceneState, true)
  clearSceneHistory()
})

function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function addRectWalls(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
  prefix: string,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  thickness = 0.2,
): WallNode[] {
  const pts: [number, number][] = [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ]
  const created: WallNode[] = []
  for (let i = 0; i < 4; i++) {
    const wall = WallNode.parse({
      id: `wall_${prefix}_${i}`,
      parentId: level.id,
      start: pts[i]!,
      end: pts[(i + 1) % 4]!,
      thickness,
    })
    nodes[wall.id] = wall
    level.children.push(wall.id)
    created.push(wall)
  }
  return created
}

function buildMultiRoomScene() {
  const site = SiteNode.parse({ id: 'site_inc' })
  const building = BuildingNode.parse({ id: 'building_inc', parentId: site.id })
  const level0 = LevelNode.parse({ id: 'level_ground_inc', parentId: building.id, level: 0 })
  const level1 = LevelNode.parse({ id: 'level_upper_inc', parentId: building.id, level: 1 })
  site.children = [building.id]
  building.children = [level0.id, level1.id]

  const nodes: Record<AnyNodeId, AnyNode> = {
    [site.id]: site,
    [building.id]: building,
    [level0.id]: level0,
    [level1.id]: level1,
  }

  // Component A: 3-room main wing [0..12, 0..6] divided at x=4 and x=8
  addRectWalls(nodes, level0, 'main', 0, 0, 12, 6)
  for (const [suffix, x] of [
    ['div1', 4],
    ['div2', 8],
  ] as const) {
    const div = WallNode.parse({
      id: `wall_${suffix}`,
      parentId: level0.id,
      start: [x, 0],
      end: [x, 6],
      thickness: 0.16,
    })
    nodes[div.id] = div
    level0.children.push(div.id)
  }

  // Component B: detached 2-room annex [18..26, 0..6] divided at x=22
  addRectWalls(nodes, level0, 'annex', 18, 0, 26, 6)
  const annexDiv = WallNode.parse({
    id: 'wall_annex_div',
    parentId: level0.id,
    start: [22, 0],
    end: [22, 6],
    thickness: 0.16,
  })
  nodes[annexDiv.id] = annexDiv
  level0.children.push(annexDiv.id)

  // Component C: courtyard hall [0..10, 12..22] with disconnected interior island [3..6, 15..18]
  addRectWalls(nodes, level0, 'hall', 0, 12, 10, 22)
  addRectWalls(nodes, level0, 'island', 3, 15, 6, 18, 0.15)

  // Level 1: untouched upper suite [0..8, 0..6]
  addRectWalls(nodes, level1, 'upper', 0, 0, 8, 6)

  return {
    nodes,
    rootNodeIds: [site.id] as AnyNodeId[],
    level0Id: level0.id,
    level1Id: level1.id,
  }
}

function roundNum(v: number): number {
  return Math.abs(v) < 1e-6 ? 0 : Math.round(v * 1e4) / 1e4
}

function roundRing(ring: readonly [number, number][]): [number, number][] {
  return ring.map(([x, z]) => [roundNum(x), roundNum(z)])
}

function normalizeExtractedRooms(rooms: ExtractedRoom[]) {
  return rooms
    .map((r) => ({
      id: r.id,
      polygon: r.polygon.map((p) => [roundNum(p.x), roundNum(p.y)]),
      referencePolygon: roundRing(r.referencePolygon),
      holes: r.holes.map(roundRing),
      spans: r.spans.map((s) => ({
        roomId: s.roomId,
        boundaryId: s.boundaryId,
        kind: s.kind,
        face: s.face,
        t0: roundNum(s.t0),
        t1: roundNum(s.t1),
      })),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function expectedSpacesRecord(levelId: string, walls: WallNode[]): Record<string, Space> {
  const rooms = fullExtractRooms(walls)
  const out: Record<string, Space> = {}
  for (const room of rooms) {
    const sig = polygonSignature(room.polygon)
    const space: Space = {
      id: `space-${levelId}-${sig.slice(0, 12)}`,
      levelId,
      polygon: room.polygon.map(pointToTuple),
      holes: room.holes,
      wallIds: [...new Set(room.boundaryFaces.map((b) => b.wallId))],
      boundaryFaces: room.boundaryFaces,
      isExterior: false,
    }
    out[space.id] = space
  }
  return out
}

function sortObjectKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
}

function canonicalLevelStructure(nodes: Readonly<Record<string, AnyNode>>, levelId: string) {
  const walls: Record<string, unknown> = {}
  const zones: Array<Record<string, unknown>> = []
  const autoSlabs: Array<Record<string, unknown>> = []
  const autoCeilings: Array<Record<string, unknown>> = []

  for (const node of Object.values(nodes)) {
    if (node.parentId !== levelId) continue
    if (node.type === 'wall') {
      walls[node.id] = {
        start: [roundNum(node.start[0]), roundNum(node.start[1])],
        end: [roundNum(node.end[0]), roundNum(node.end[1])],
        thickness: roundNum(node.thickness ?? 0.2),
        justification: node.justification ?? 'center',
        frontSide: node.frontSide,
        backSide: node.backSide,
      }
    } else if (node.type === 'zone') {
      zones.push({
        polygon: roundRing(node.polygon),
        holes: (node.holes ?? []).map(roundRing),
        boundaryWallIds: [...(node.boundaryWallIds ?? [])].sort(),
        enclosureStatus: node.enclosureStatus,
        spaceRole: node.spaceRole,
      })
    } else if (node.type === 'slab' && (node.boundary === 'auto' || node.autoFromWalls)) {
      autoSlabs.push({
        plateRole: node.plateRole,
        elevation: roundNum(node.elevation ?? 0),
        thickness: roundNum(node.thickness ?? 0.05),
        polygon: roundRing(node.polygon),
        holes: (node.holes ?? []).map(roundRing),
      })
    } else if (node.type === 'ceiling' && (node.boundary === 'auto' || node.autoFromWalls)) {
      autoCeilings.push({
        polygon: roundRing(node.polygon),
        holes: (node.holes ?? []).map(roundRing),
      })
    }
  }

  const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))
  zones.sort(byJson)
  autoSlabs.sort(byJson)
  autoCeilings.sort(byJson)

  return {
    walls: sortObjectKeys(walls),
    zones,
    autoSlabs,
    autoCeilings,
  }
}

function buildLinkedWallMove(
  nodes: Readonly<Record<string, AnyNode>>,
  wall: WallNode,
  distance: number,
) {
  const levelWalls = Object.values(nodes).filter(
    (n): n is WallNode => n.type === 'wall' && n.parentId === wall.parentId,
  )
  const axis = getPerpendicularWallMoveAxis(wall.start, wall.end)
  if (!axis) return []
  const dx = axis[0] * distance
  const dz = axis[1] * distance
  const nextStart: [number, number] = [roundNum(wall.start[0] + dx), roundNum(wall.start[1] + dz)]
  const nextEnd: [number, number] = [roundNum(wall.end[0] + dx), roundNum(wall.end[1] + dz)]
  const otherWalls = levelWalls.filter((w) => w.id !== wall.id)
  const plan = planWallMoveJunctions(otherWalls, wall.start, wall.end, nextStart, nextEnd)
  const linked = getPlannedLinkedWallUpdates(plan, wall.start, wall.end, nextStart, nextEnd)
  const attached = planAttachedWallUpdates(
    otherWalls.filter((w) => !linked.some((u) => u.id === w.id)),
    wall.start,
    wall.end,
    nextStart,
    nextEnd,
  )
  const dedup = new Map<AnyNodeId, { start: [number, number]; end: [number, number] }>()
  dedup.set(wall.id, { start: nextStart, end: nextEnd })
  for (const u of [...linked, ...attached]) {
    dedup.set(u.id as AnyNodeId, {
      start: [roundNum(u.start[0]), roundNum(u.start[1])],
      end: [roundNum(u.end[0]), roundNum(u.end[1])],
    })
  }
  return [...dedup.entries()].map(([id, data]) => ({ id, data }))
}

describe('incremental structure and space detection parity', () => {
  test.each([0x5eed1234, 0x2026cafe, 0xdeadbeef])(
    'random multi-room wall edits (seed %i: move, add, delete, thickness, island, undo, redo) match uncached full recomputation',
    (seed) => {
      const fixture = buildMultiRoomScene()
      spatialGridManager.clear()
      useScene.getState().setScene(fixture.nodes, fixture.rootNodeIds)
      clearSceneHistory()

      let spaces: Record<string, Space> = {}
      const editorStore = {
        getState: () => ({
          spaces,
          setSpaces: (next: Record<string, Space>) => {
            spaces = next
          },
        }),
      }

      cleanup.push(initSpatialGridSync())
      cleanup.push(initSpaceDetectionSync(useScene, editorStore))

      // Initial full reconciliation on level0 and level1 via a benign touch so auto structure is seeded
      const seedWall = useScene.document.get('wall_div1' as AnyNodeId) as WallNode
      useScene.getState().updateNode(seedWall.id, { thickness: 0.18 })
      clearSceneHistory()

      const rand = mulberry32(seed)
      const snapshots: Array<{
        level0: ReturnType<typeof canonicalLevelStructure>
        level1: ReturnType<typeof canonicalLevelStructure>
        spaces: Record<string, Space>
      }> = []

      const captureSnapshot = () => {
        const current = useScene.document.retainedView().nodes
        return {
          level0: canonicalLevelStructure(current, fixture.level0Id),
          level1: canonicalLevelStructure(current, fixture.level1Id),
          spaces: sortObjectKeys({ ...spaces }),
        }
      }

      const level1BaselineSpaces = sortObjectKeys(
        Object.fromEntries(
          Object.entries(spaces).filter(([, s]) => s.levelId === fixture.level1Id),
        ),
      )
      const level1BaselineStruct = canonicalLevelStructure(
        useScene.document.retainedView().nodes,
        fixture.level1Id,
      )

      snapshots.push(captureSnapshot())
      let cursor = 0
      let seq = 0
      const removableWallIds: AnyNodeId[] = []

      const assertSpacesAndRoomsParity = (stepLabel: string) => {
        const current = useScene.document.retainedView().nodes
        for (const levelId of [fixture.level0Id, fixture.level1Id]) {
          const walls = Object.values(current).filter(
            (n): n is WallNode => n.type === 'wall' && n.parentId === levelId,
          )
          const cached = extractRooms(walls)
          const reference = fullExtractRooms(walls)
          expect(normalizeExtractedRooms(cached), `${stepLabel} ${levelId} extractRooms`).toEqual(
            normalizeExtractedRooms(reference),
          )

          const actualSpaces = sortObjectKeys(
            Object.fromEntries(Object.entries(spaces).filter(([, s]) => s.levelId === levelId)),
          )
          const expectedSpaces = sortObjectKeys(expectedSpacesRecord(levelId, walls))
          expect(actualSpaces, `${stepLabel} ${levelId} spaces`).toEqual(expectedSpaces)
        }
        // Untouched level 1 never drifts
        expect(
          canonicalLevelStructure(current, fixture.level1Id),
          `${stepLabel} untouched level1 structure`,
        ).toEqual(level1BaselineStruct)
        expect(
          sortObjectKeys(
            Object.fromEntries(
              Object.entries(spaces).filter(([, s]) => s.levelId === fixture.level1Id),
            ),
          ),
          `${stepLabel} untouched level1 spaces`,
        ).toEqual(level1BaselineSpaces)
      }

      const assertIncrementalMatchesFull = (
        beforeNodes: Readonly<Record<string, AnyNode>>,
        rawMutate: (draft: Record<string, AnyNode>) => void,
        stepLabel: string,
      ) => {
        const rawAfter: Record<string, AnyNode> = { ...beforeNodes }
        rawMutate(rawAfter)
        let mintSeq = 0
        const full = fullSceneStructure({
          nodes: rawAfter,
          previousNodes: beforeNodes,
          levelIds: [fixture.level0Id],
          mintId: (kind) => `${kind}_oracle_${++mintSeq}`,
        })
        const actual = canonicalLevelStructure(
          useScene.document.retainedView().nodes,
          fixture.level0Id,
        )
        const oracle = canonicalLevelStructure(full.nodes, fixture.level0Id)
        expect(actual, `${stepLabel} incremental vs reference reconcile`).toEqual(oracle)
      }

      for (let step = 0; step < 36; step++) {
        const roll = rand()
        const currentNodes = useScene.document.retainedView().nodes

        // 1. Undo
        if (roll < 0.22 && cursor > 0) {
          useScene.temporal.getState().undo()
          cursor -= 1
          assertSpacesAndRoomsParity(`step ${step} undo`)
          const snap = captureSnapshot()
          expect(snap.level0, `step ${step} undo level0`).toEqual(snapshots[cursor]!.level0)
          expect(snap.spaces, `step ${step} undo spaces`).toEqual(snapshots[cursor]!.spaces)
          continue
        }

        // 2. Redo
        if (roll < 0.34 && cursor < snapshots.length - 1) {
          useScene.temporal.getState().redo()
          cursor += 1
          assertSpacesAndRoomsParity(`step ${step} redo`)
          const snap = captureSnapshot()
          expect(snap.level0, `step ${step} redo level0`).toEqual(snapshots[cursor]!.level0)
          expect(snap.spaces, `step ${step} redo spaces`).toEqual(snapshots[cursor]!.spaces)
          continue
        }

        // Truncate redo tail before a new forward edit
        snapshots.length = cursor + 1

        if (roll < 0.62) {
          // Move a wall (divider, annex wall, or island wall) with linked endpoints
          const movableIds = [
            'wall_div1',
            'wall_div2',
            'wall_annex_div',
            'wall_annex_1',
            'wall_island_1',
            'wall_island_2',
          ].filter((id) => currentNodes[id]?.type === 'wall')
          const pickId = movableIds[Math.floor(rand() * movableIds.length)]!
          const wall = currentNodes[pickId] as WallNode
          const delta = rand() < 0.5 ? 0.3 : -0.3
          // Keep dividers and island comfortably inside their parent loops
          const updates = buildLinkedWallMove(currentNodes, wall, delta)
          const staysValid = updates.every((u) => {
            const len = Math.hypot(u.data.end[0] - u.data.start[0], u.data.end[1] - u.data.start[1])
            if (len < 0.8) return false
            if (pickId.startsWith('wall_island')) {
              return (
                u.data.start[0] > 1.2 &&
                u.data.start[0] < 8.8 &&
                u.data.end[0] > 1.2 &&
                u.data.end[0] < 8.8 &&
                u.data.start[1] > 13.2 &&
                u.data.start[1] < 20.8 &&
                u.data.end[1] > 13.2 &&
                u.data.end[1] < 20.8
              )
            }
            if (pickId === 'wall_div1') return u.data.start[0] > 1.2 && u.data.start[0] < 6.5
            if (pickId === 'wall_div2') return u.data.start[0] > 5.5 && u.data.start[0] < 10.8
            if (pickId === 'wall_annex_div') return u.data.start[0] > 19.2 && u.data.start[0] < 24.8
            return true
          })
          if (!updates.length || !staysValid) {
            // Fallback: change thickness on a random wall
            const fallback = currentNodes['wall_main_0'] as WallNode
            const nextThickness = roundNum(0.14 + Math.floor(rand() * 5) * 0.04)
            useScene.getState().updateNode(fallback.id, { thickness: nextThickness })
            assertIncrementalMatchesFull(
              currentNodes,
              (draft) => {
                draft[fallback.id] = { ...fallback, thickness: nextThickness }
              },
              `step ${step} fallback thickness`,
            )
          } else {
            useScene.getState().updateNodes(updates)
            assertIncrementalMatchesFull(
              currentNodes,
              (draft) => {
                for (const u of updates) {
                  draft[u.id] = { ...draft[u.id]!, ...u.data } as AnyNode
                }
              },
              `step ${step} move ${pickId}`,
            )
          }
        } else if (roll < 0.78 && removableWallIds.length < 3) {
          // Add a new divider wall in the annex or main wing
          const zSplit = roundNum(1.5 + (seq % 3) * 1.2)
          const id = `wall_extra_${++seq}` as AnyNodeId
          const extraWall = WallNode.parse({
            id,
            parentId: fixture.level0Id,
            start: [18, zSplit],
            end: [22, zSplit],
            thickness: 0.14,
          })
          removableWallIds.push(id)
          useScene.getState().createNode(extraWall, fixture.level0Id)
          assertIncrementalMatchesFull(
            currentNodes,
            (draft) => {
              draft[extraWall.id] = extraWall
              const level = draft[fixture.level0Id] as LevelNode
              draft[fixture.level0Id] = { ...level, children: [...level.children, extraWall.id] }
            },
            `step ${step} add ${id}`,
          )
        } else if (roll < 0.9 && removableWallIds.length > 0) {
          // Delete a previously added divider wall
          const existingRemovable = removableWallIds.filter(
            (id) => currentNodes[id]?.type === 'wall',
          )
          if (existingRemovable.length > 0) {
            const delId = existingRemovable[Math.floor(rand() * existingRemovable.length)]!
            useScene.getState().deleteNodes([delId])
            assertIncrementalMatchesFull(
              currentNodes,
              (draft) => {
                delete draft[delId]
                const level = draft[fixture.level0Id] as LevelNode
                draft[fixture.level0Id] = {
                  ...level,
                  children: level.children.filter((cid) => cid !== delId),
                }
              },
              `step ${step} delete ${delId}`,
            )
          } else {
            const wall = currentNodes['wall_annex_0'] as WallNode
            const nextJust = wall.justification === 'a' ? 'b' : 'a'
            useScene.getState().updateNode(wall.id, { justification: nextJust })
            assertIncrementalMatchesFull(
              currentNodes,
              (draft) => {
                draft[wall.id] = { ...wall, justification: nextJust }
              },
              `step ${step} justification`,
            )
          }
        } else {
          // Edit thickness / justification on an existing wall
          const targets = ['wall_main_0', 'wall_div1', 'wall_annex_0', 'wall_island_0'].filter(
            (id) => currentNodes[id]?.type === 'wall',
          )
          const target = currentNodes[targets[Math.floor(rand() * targets.length)]!] as WallNode
          const justifications = [undefined, 'a', 'b'] as const
          const nextJust = justifications[Math.floor(rand() * justifications.length)]
          const nextThickness = roundNum(0.12 + Math.floor(rand() * 5) * 0.04)
          useScene.getState().updateNode(target.id, {
            thickness: nextThickness,
            justification: nextJust,
          })
          assertIncrementalMatchesFull(
            currentNodes,
            (draft) => {
              draft[target.id] = {
                ...target,
                thickness: nextThickness,
                justification: nextJust,
              }
            },
            `step ${step} style ${target.id}`,
          )
        }

        assertSpacesAndRoomsParity(`step ${step}`)
        snapshots.push(captureSnapshot())
        cursor = snapshots.length - 1
      }

      // Walk all the way back with undo and forward again with redo
      while (cursor > 0) {
        useScene.temporal.getState().undo()
        cursor -= 1
        assertSpacesAndRoomsParity(`unwind undo ${cursor}`)
        expect(captureSnapshot().level0).toEqual(snapshots[cursor]!.level0)
        expect(captureSnapshot().spaces).toEqual(snapshots[cursor]!.spaces)
      }
      while (cursor < snapshots.length - 1) {
        useScene.temporal.getState().redo()
        cursor += 1
        assertSpacesAndRoomsParity(`replay redo ${cursor}`)
        expect(captureSnapshot().level0).toEqual(snapshots[cursor]!.level0)
        expect(captureSnapshot().spaces).toEqual(snapshots[cursor]!.spaces)
      }
    },
  )

  test('RoomTopologyIndex keeps nested courtyard/island holes identical to cold uncached extractRooms', () => {
    const level = LevelNode.parse({ id: 'level_courtyard' })
    const nodes: Record<AnyNodeId, AnyNode> = { [level.id]: level }
    addRectWalls(nodes, level, 'outer', 0, 0, 14, 14)
    addRectWalls(nodes, level, 'distant', 24, 0, 30, 6)

    const index = createRoomTopologyIndex()
    index.rebuild(nodes)

    const checkDelta = (
      before: Record<AnyNodeId, AnyNode>,
      after: Record<AnyNodeId, AnyNode>,
      changedIds: string[],
      label: string,
    ) => {
      const delta = index.applyWallDelta(level.id, new Set(changedIds), before, after)
      const levelWalls = Object.values(after).filter(
        (n): n is WallNode => n.type === 'wall' && n.parentId === level.id,
      )
      const expected = fullExtractRooms(levelWalls)
      expect(normalizeExtractedRooms(delta.allCurrentRooms), label).toEqual(
        normalizeExtractedRooms(expected),
      )
      return delta
    }

    // 1. Add a disconnected island room inside the outer room -> creates a hole in the outer room
    const withIsland: Record<AnyNodeId, AnyNode> = {
      ...nodes,
      [level.id]: { ...level, children: [...level.children] },
    }
    const islandWalls = addRectWalls(
      withIsland,
      withIsland[level.id] as LevelNode,
      'island',
      4,
      4,
      8,
      8,
    )
    const addDelta = checkDelta(
      nodes,
      withIsland,
      islandWalls.map((w) => w.id),
      'add island inside courtyard',
    )
    expect(addDelta.allCurrentRooms.some((r) => r.holes.length === 1)).toBe(true)
    expect(addDelta.examinedWallIds).not.toContain('wall_distant_0')

    // 2. Move one wall of the island (stretching adjacent island walls) -> outer room hole moves too
    const movedIsland: Record<AnyNodeId, AnyNode> = {
      ...withIsland,
      wall_island_1: {
        ...(withIsland['wall_island_1' as AnyNodeId] as WallNode),
        start: [9, 4],
        end: [9, 8],
      },
      wall_island_0: {
        ...(withIsland['wall_island_0' as AnyNodeId] as WallNode),
        end: [9, 4],
      },
      wall_island_2: {
        ...(withIsland['wall_island_2' as AnyNodeId] as WallNode),
        start: [9, 8],
      },
    }
    const moveDelta = checkDelta(
      withIsland,
      movedIsland,
      ['wall_island_0', 'wall_island_1', 'wall_island_2'],
      'move island wall inside courtyard',
    )
    expect(moveDelta.allCurrentRooms.some((r) => r.holes.length === 1)).toBe(true)
    expect(moveDelta.examinedWallIds).not.toContain('wall_distant_0')

    // 3. Delete one wall of the island -> island opens, hole disappears from outer room
    const openedIsland: Record<AnyNodeId, AnyNode> = { ...movedIsland }
    delete openedIsland['wall_island_1' as AnyNodeId]
    const deleteDelta = checkDelta(
      movedIsland,
      openedIsland,
      ['wall_island_1'],
      'open island removes hole',
    )
    expect(deleteDelta.allCurrentRooms.every((r) => r.holes.length === 0)).toBe(true)
  })

  test('merging and splitting disconnected wall components and deleting a room divider match full recomputation', () => {
    const fixture = buildMultiRoomScene()
    spatialGridManager.clear()
    useScene.getState().setScene(fixture.nodes, fixture.rootNodeIds)
    clearSceneHistory()

    let spaces: Record<string, Space> = {}
    const editorStore = {
      getState: () => ({
        spaces,
        setSpaces: (next: Record<string, Space>) => {
          spaces = next
        },
      }),
    }
    cleanup.push(initSpatialGridSync())
    cleanup.push(initSpaceDetectionSync(useScene, editorStore))

    // Seed auto structure
    useScene.getState().updateNode('wall_div1' as AnyNodeId, { thickness: 0.18 })
    clearSceneHistory()

    const assertMatchesCold = (
      beforeNodes: Readonly<Record<string, AnyNode>>,
      rawMutate: (draft: Record<string, AnyNode>) => void,
      label: string,
    ) => {
      const rawAfter: Record<string, AnyNode> = { ...beforeNodes }
      rawMutate(rawAfter)
      let mintSeq = 0
      const full = fullSceneStructure({
        nodes: rawAfter,
        previousNodes: beforeNodes,
        levelIds: [fixture.level0Id],
        mintId: (kind) => `${kind}_bridge_${++mintSeq}`,
      })
      const current = useScene.document.retainedView().nodes
      expect(canonicalLevelStructure(current, fixture.level0Id), label).toEqual(
        canonicalLevelStructure(full.nodes, fixture.level0Id),
      )
      const levelWalls = Object.values(current).filter(
        (n): n is WallNode => n.type === 'wall' && n.parentId === fixture.level0Id,
      )
      expect(
        sortObjectKeys(
          Object.fromEntries(
            Object.entries(spaces).filter(([, s]) => s.levelId === fixture.level0Id),
          ),
        ),
        `${label} spaces`,
      ).toEqual(sortObjectKeys(expectedSpacesRecord(fixture.level0Id, levelWalls)))
    }

    // 1. Add two bridge walls connecting main wing [x=12] to annex [x=18] -> merges two components & adds a room
    const bridgeNorth = WallNode.parse({
      id: 'wall_bridge_north',
      parentId: fixture.level0Id,
      start: [12, 0],
      end: [18, 0],
      thickness: 0.2,
    })
    const bridgeSouth = WallNode.parse({
      id: 'wall_bridge_south',
      parentId: fixture.level0Id,
      start: [12, 6],
      end: [18, 6],
      thickness: 0.2,
    })
    const beforeBridge = useScene.document.retainedView().nodes
    useScene.getState().createNodes([
      { node: bridgeNorth, parentId: fixture.level0Id },
      { node: bridgeSouth, parentId: fixture.level0Id },
    ])
    assertMatchesCold(
      beforeBridge,
      (draft) => {
        draft[bridgeNorth.id] = bridgeNorth
        draft[bridgeSouth.id] = bridgeSouth
        const level = draft[fixture.level0Id] as LevelNode
        draft[fixture.level0Id] = {
          ...level,
          children: [...level.children, bridgeNorth.id, bridgeSouth.id],
        }
      },
      'bridge two components',
    )

    // 2. Delete interior divider wall_div1 (room merge)
    const beforeMerge = useScene.document.retainedView().nodes
    useScene.getState().deleteNodes(['wall_div1' as AnyNodeId])
    // Note: user-initiated wall deletion can insert a room-preserving separator via planWallDeletion,
    // so assert spaces parity against uncached extractRooms and full undo/redo restoration.
    const mergedWalls = Object.values(useScene.document.retainedView().nodes).filter(
      (n): n is WallNode => n.type === 'wall' && n.parentId === fixture.level0Id,
    )
    expect(
      sortObjectKeys(
        Object.fromEntries(
          Object.entries(spaces).filter(([, s]) => s.levelId === fixture.level0Id),
        ),
      ),
    ).toEqual(sortObjectKeys(expectedSpacesRecord(fixture.level0Id, mergedWalls)))

    // 3. Undo divider deletion and bridge creation -> exact restoration
    useScene.temporal.getState().undo()
    expect(
      canonicalLevelStructure(useScene.document.retainedView().nodes, fixture.level0Id),
    ).toEqual(canonicalLevelStructure(beforeMerge, fixture.level0Id))

    useScene.temporal.getState().undo()
    expect(
      canonicalLevelStructure(useScene.document.retainedView().nodes, fixture.level0Id),
    ).toEqual(canonicalLevelStructure(beforeBridge, fixture.level0Id))
  })

  test('changedNodeKeys persistent treap diff matches full key scan under random creates, updates, deletes, and undo/redo', () => {
    const level = LevelNode.parse({ id: 'level_diff' })
    const initial: Record<AnyNodeId, AnyNode> = { [level.id]: level }
    for (let i = 0; i < 240; i++) {
      const item = ItemNode.parse({
        id: `item_${String(i).padStart(3, '0')}`,
        parentId: level.id,
        position: [i * 0.5, 0, 0],
        asset: { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' },
      })
      initial[item.id] = item
      level.children.push(item.id)
    }

    useScene.getState().setScene(initial, [level.id])
    clearSceneHistory()

    const rand = mulberry32(0xc0ffee)
    const bruteForceChanged = (
      before: Readonly<Record<string, AnyNode>>,
      after: Readonly<Record<string, AnyNode>>,
    ) => {
      const keys = new Set<string>([...Object.keys(before), ...Object.keys(after)])
      const diff: string[] = []
      for (const k of keys) {
        if (before[k] !== after[k]) diff.push(k)
      }
      return diff.sort()
    }

    let createdSeq = 0
    for (let step = 0; step < 30; step++) {
      const before = useScene.document.retainedView().nodes
      const r = rand()
      if (r < 0.25 && useScene.temporal.getState().pastStates.length > 0) {
        useScene.temporal.getState().undo()
      } else if (r < 0.38 && useScene.temporal.getState().futureStates.length > 0) {
        useScene.temporal.getState().redo()
      } else if (r < 0.72) {
        const count = 1 + Math.floor(rand() * 4)
        const existing = Object.values(before).filter((n) => n.type === 'item') as ItemNode[]
        const updates = Array.from({ length: count }, () => {
          const item = existing[Math.floor(rand() * existing.length)]!
          return {
            id: item.id,
            data: {
              position: [roundNum(rand() * 50), 0, roundNum(rand() * 50)] as [
                number,
                number,
                number,
              ],
            },
          }
        })
        useScene.getState().updateNodes(updates)
      } else if (r < 0.88) {
        const created = ItemNode.parse({
          id: `item_new_${++createdSeq}`,
          parentId: level.id,
          position: [1, 0, createdSeq],
          asset: { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' },
        })
        useScene.getState().createNode(created, level.id)
      } else {
        const existing = Object.values(before).filter((n) => n.type === 'item') as ItemNode[]
        if (existing.length > 10) {
          const target = existing[Math.floor(rand() * existing.length)]!
          useScene.getState().deleteNodes([target.id])
        }
      }

      const after = useScene.document.retainedView().nodes
      const fastDiff = [...changedNodeKeys(before, after)].sort()
      const oracleDiff = bruteForceChanged(before, after)
      expect(fastDiff, `step ${step} treap diff parity`).toEqual(oracleDiff)
    }
  })

  test('scoped slab polygon edge pre-filter and incremental spatialGridSync match full recomputation on move and undo', () => {
    const level = LevelNode.parse({ id: 'level_slabs' })
    const nodes: Record<AnyNodeId, AnyNode> = { [level.id]: level }
    addRectWalls(nodes, level, 'near', 0, 0, 8, 4)
    const divider = WallNode.parse({
      id: 'wall_near_div',
      parentId: level.id,
      start: [4, 0],
      end: [4, 4],
      thickness: 0.2,
    })
    nodes[divider.id] = divider
    level.children.push(divider.id)
    addRectWalls(nodes, level, 'far', 20, 0, 26, 4)

    const slabs = [
      SlabNode.parse({
        id: 'slab_left',
        parentId: level.id,
        elevation: 0.05,
        polygon: rectangle(0, 0, 4, 4),
      }),
      SlabNode.parse({
        id: 'slab_right',
        parentId: level.id,
        elevation: 0.25,
        polygon: rectangle(4, 0, 8, 4),
      }),
      SlabNode.parse({
        id: 'slab_far',
        parentId: level.id,
        elevation: 0.05,
        polygon: rectangle(20, 0, 26, 4),
      }),
    ]
    const items = [
      ItemNode.parse({
        id: 'item_on_seam',
        parentId: level.id,
        position: [4.05, 0, 2],
        asset: { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' },
      }),
      ItemNode.parse({
        id: 'item_far',
        parentId: level.id,
        position: [23, 0, 2],
        asset: { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' },
      }),
    ]
    for (const node of [...slabs, ...items]) {
      nodes[node.id] = node
      level.children.push(node.id)
    }

    // 1. Verify scoped + per-edge AABB getRenderableSlabPolygon matches the independent unfiltered reference
    const levelWalls = Object.values(nodes).filter((n): n is WallNode => n.type === 'wall')
    const prepared = prepareSlabPolygonContext({ walls: levelWalls, siblingSlabs: slabs })
    for (const slab of slabs) {
      const scoped = getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, prepared))
      const unfilteredReference = fullSlabPolygon(slab, {
        walls: levelWalls,
        siblingSlabs: slabs.filter((s) => s.id !== slab.id),
      })
      expect(scoped).toEqual(unfilteredReference)
    }

    // 2. Verify spatialGridSync dirty sets on move and undo
    spatialGridManager.clear()
    useScene.getState().setScene(nodes, [level.id])
    clearSceneHistory()
    cleanup.push(initSpatialGridSync())

    useScene.setState({ dirtyNodes: new Set() })
    useScene.getState().updateNode(divider.id, { start: [5, 0], end: [5, 4] })
    const moveDirty = new Set(useScene.getState().dirtyNodes)
    expect(moveDirty.has('item_on_seam' as AnyNodeId)).toBe(true)
    expect(moveDirty.has('item_far' as AnyNodeId)).toBe(false)

    useScene.setState({ dirtyNodes: new Set() })
    useScene.temporal.getState().undo()
    const undoDirty = new Set(useScene.getState().dirtyNodes)
    expect(undoDirty.has('item_on_seam' as AnyNodeId)).toBe(true)
    expect(undoDirty.has('item_far' as AnyNodeId)).toBe(false)

    // Repeat move/undo to exercise warm rendered-polygon LRU cache
    useScene.setState({ dirtyNodes: new Set() })
    useScene.getState().updateNode(divider.id, { start: [5, 0], end: [5, 4] })
    expect(useScene.getState().dirtyNodes).toEqual(moveDirty)
    useScene.setState({ dirtyNodes: new Set() })
    useScene.temporal.getState().undo()
    expect(useScene.getState().dirtyNodes).toEqual(undoDirty)
  })

  test('edge pre-filter and slabPolygonContextChanges match unfiltered reference across randomized geometries', () => {
    const rand = mulberry32(0x51ab900d)
    const justifications = [undefined, 'a', 'b'] as const

    for (let trial = 0; trial < 40; trial++) {
      const levelId = `level_slab_rand_${trial}` as AnyNodeId
      const walls: WallNode[] = []
      const slabs: SlabNode[] = []

      // Build a 2x2 grid of rooms with jittered wall thicknesses, justifications, elevations, and occasional curves/rotations
      const xSplit = roundNum(3 + rand() * 3)
      const zSplit = roundNum(3 + rand() * 3)
      const xMax = roundNum(xSplit + 3 + rand() * 3)
      const zMax = roundNum(zSplit + 3 + rand() * 3)
      const angle = trial % 4 === 0 ? (rand() - 0.5) * 0.8 : 0
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const rot = (x: number, z: number): [number, number] => [
        roundNum(x * cos - z * sin),
        roundNum(x * sin + z * cos),
      ]

      const segs: Array<[[number, number], [number, number]]> = [
        [rot(0, 0), rot(xMax, 0)],
        [rot(xMax, 0), rot(xMax, zMax)],
        [rot(xMax, zMax), rot(0, zMax)],
        [rot(0, zMax), rot(0, 0)],
        [rot(xSplit, 0), rot(xSplit, zMax)],
        [rot(0, zSplit), rot(xMax, zSplit)],
      ]
      for (let i = 0; i < segs.length; i++) {
        walls.push(
          WallNode.parse({
            id: `wall_r_${trial}_${i}`,
            parentId: levelId,
            start: segs[i]![0],
            end: segs[i]![1],
            thickness: roundNum(0.1 + rand() * 0.35),
            justification: justifications[Math.floor(rand() * justifications.length)],
            curveOffset: i === 0 && trial % 5 === 0 ? roundNum((rand() - 0.5) * 0.6) : 0,
          }),
        )
      }

      const rects = [
        [0, 0, xSplit, zSplit],
        [xSplit, 0, xMax, zSplit],
        [0, zSplit, xSplit, zMax],
        [xSplit, zSplit, xMax, zMax],
      ] as const
      for (let i = 0; i < rects.length; i++) {
        const [x0, z0, x1, z1] = rects[i]!
        // Occasional slight face inset to exercise band-sibling and wall-band rules
        const inset = rand() < 0.35 ? 0.08 : 0
        const elev = rand() < 0.3 ? roundNum(0.05 + Math.floor(rand() * 3) * 0.15) : 0.05
        const thickness = elev > 0.05 && rand() < 0.5 ? elev : 0.05
        slabs.push(
          SlabNode.parse({
            id: `slab_r_${trial}_${i}`,
            parentId: levelId,
            elevation: elev,
            thickness,
            recessed: rand() < 0.15,
            polygon: [
              rot(x0 + inset, z0 + inset),
              rot(x1 - inset, z0 + inset),
              rot(x1 - inset, z1 - inset),
              rot(x0 + inset, z1 - inset),
            ],
          }),
        )
      }

      const preparedBefore = prepareSlabPolygonContext({ walls, siblingSlabs: slabs })
      for (const slab of slabs) {
        const actualScoped = getRenderableSlabPolygon(
          slab,
          scopeSlabPolygonContext(slab, preparedBefore),
        )
        const expectedRef = fullSlabPolygon(slab, {
          walls,
          siblingSlabs: slabs.filter((s) => s.id !== slab.id),
        })
        expect(actualScoped, `trial ${trial} ${slab.id} initial`).toEqual(expectedRef)
      }

      // Mutate one wall (thickness or position) and check slabPolygonContextChanges + updated polygons
      const movedIndex = Math.floor(rand() * walls.length)
      const nextWalls = walls.map((wall, idx) =>
        idx === movedIndex
          ? {
              ...wall,
              thickness: roundNum(0.12 + rand() * 0.3),
              start: [roundNum(wall.start[0] + 0.04), wall.start[1]] as [number, number],
              end: [roundNum(wall.end[0] + 0.04), wall.end[1]] as [number, number],
            }
          : wall,
      )
      const preparedAfter = prepareSlabPolygonContext(
        { walls: nextWalls, siblingSlabs: slabs },
        preparedBefore,
      )
      const mayChange = slabPolygonContextChanges(preparedBefore, preparedAfter)
      for (const slab of slabs) {
        const beforeRef = fullSlabPolygon(slab, {
          walls,
          siblingSlabs: slabs.filter((s) => s.id !== slab.id),
        })
        const afterRef = fullSlabPolygon(slab, {
          walls: nextWalls,
          siblingSlabs: slabs.filter((s) => s.id !== slab.id),
        })
        const actualAfter = getRenderableSlabPolygon(
          slab,
          scopeSlabPolygonContext(slab, preparedAfter),
        )
        expect(actualAfter, `trial ${trial} ${slab.id} after wall edit`).toEqual(afterRef)
        if (JSON.stringify(beforeRef) !== JSON.stringify(afterRef)) {
          expect(mayChange(slab), `trial ${trial} ${slab.id} change filter`).toBe(true)
        }
      }
    }
  })

  test('reconcileLevelStructure handles an unlinked automatic ceiling when existing rooms already have linked ceilings', () => {
    const level = LevelNode.parse({ id: 'level_unlinked_ceiling' })
    const nodes: Record<AnyNodeId, AnyNode> = { [level.id]: level }
    addRectWalls(nodes, level, 'room', 0, 0, 6, 4, 0.2)

    // Seed initial room, auto floor plate, and linked auto ceiling
    let seedSeq = 0
    const initial = reconcileLevelStructure({
      levelId: level.id,
      nodes,
      mintId: (kind) => `${kind}_seed_${++seedSeq}`,
    })
    for (const patch of initial.patches) {
      if (patch.op === 'create') nodes[patch.node.id] = patch.node
      else if (patch.op === 'update')
        nodes[patch.id] = { ...nodes[patch.id]!, ...patch.data } as AnyNode
      else delete nodes[patch.id]
    }

    const linkedZone = Object.values(nodes).find((n): n is ZoneNode => n.type === 'zone')!
    const linkedCeiling = Object.values(nodes).find(
      (n): n is CeilingNode => n.type === 'ceiling' && n.zoneId === linkedZone.id,
    )
    expect(linkedCeiling).toBeDefined()

    // Add an extra automatic ceiling without zoneId (never visited by coversFace because the room already has a linked ceiling)
    const unlinkedCeiling = CeilingNode.parse({
      id: 'ceiling_unlinked_extra',
      parentId: level.id,
      name: 'Orphan Auto Ceiling',
      boundary: 'auto',
      autoFromWalls: true,
      polygon: rectangle(0.5, 0.5, 5.5, 3.5),
    })
    nodes[unlinkedCeiling.id] = unlinkedCeiling
    const updatedLevel = nodes[level.id] as LevelNode
    nodes[level.id] = { ...updatedLevel, children: [...updatedLevel.children, unlinkedCeiling.id] }

    // Change a wall's thickness so reconciliation must emit updates (zone/slab/ceiling/level) + delete the orphan ceiling
    const editedWall = nodes['wall_room_0' as AnyNodeId] as WallNode
    nodes[editedWall.id] = { ...editedWall, thickness: 0.35 }

    let actualSeq = 0
    const actual = reconcileLevelStructure({
      levelId: level.id,
      nodes,
      mintId: (kind) => `${kind}_chk_${++actualSeq}`,
    })
    let refSeq = 0
    const reference = fullLevelStructure({
      levelId: level.id,
      nodes,
      mintId: (kind) => `${kind}_chk_${++refSeq}`,
    })

    expect(actual.patches.length).toBeGreaterThan(0)
    expect(actual.patches).toEqual(reference.patches)
    expect(actual.events).toEqual(reference.events)
  })

  test('reconcileLevelStructure does not serve stale parsed slabs when a plain-node caller mutates a slab in place', () => {
    const level = LevelNode.parse({ id: 'level_mut_slab' })
    const nodes: Record<AnyNodeId, AnyNode> = { [level.id]: level }
    addRectWalls(nodes, level, 'mut', 0, 0, 5, 4, 0.2)

    let seq = 0
    const seeded = reconcileLevelStructure({
      levelId: level.id,
      nodes,
      mintId: (kind) => `${kind}_mut_${++seq}`,
    })
    for (const patch of seeded.patches) {
      if (patch.op === 'create') nodes[patch.node.id] = patch.node
      else if (patch.op === 'update')
        nodes[patch.id] = { ...nodes[patch.id]!, ...patch.data } as AnyNode
      else delete nodes[patch.id]
    }

    // Warm reconciliation on the plain mutable nodes object
    reconcileLevelStructure({
      levelId: level.id,
      nodes,
      mintId: (kind) => `${kind}_warm_${++seq}`,
    })

    const autoSlab = Object.values(nodes).find(
      (n): n is SlabNode => n.type === 'slab' && n.boundary === 'auto',
    )!
    expect(autoSlab.thickness).toBe(0.05)

    // Mutate the slab's thickness in place on the same object reference
    autoSlab.thickness = 0.4

    let actualSeq = 0
    const afterMutate = reconcileLevelStructure({
      levelId: level.id,
      nodes,
      mintId: (kind) => `${kind}_after_${++actualSeq}`,
    })
    let refSeq = 0
    const reference = fullLevelStructure({
      levelId: level.id,
      nodes,
      mintId: (kind) => `${kind}_after_${++refSeq}`,
    })

    // Must preserve 0.4 (never emit a patch reverting thickness to 0.05) and match the uncached reference
    const slabUpdate = afterMutate.patches.find(
      (patch) => patch.op === 'update' && patch.id === autoSlab.id,
    )
    expect(
      slabUpdate && 'data' in slabUpdate
        ? (slabUpdate.data as Partial<SlabNode>).thickness
        : undefined,
    ).toBeUndefined()
    expect(afterMutate.patches).toEqual(reference.patches)
  })
})

function rectangle(x0: number, z0: number, x1: number, z1: number): [number, number][] {
  return [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ]
}
