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
} from '../schema'
import { elementBaseKind } from '../schema/element-base-kinds'
import useScene, { clearSceneHistory } from '../store/use-scene'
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

// Every oracle is a fresh full computation: cloned inputs bypass identity caches.
type Nodes = Record<string, AnyNode>
type Pt = [number, number]
const box = { id: 'box', name: 'Box', category: 'decor', src: '/box.glb', thumbnail: '' }
const fullExtractRooms = (walls: WallNode[]) =>
  extractRooms(structuredClone(walls), { bypassCache: true })
const fullSlabPolygon = (...args: Parameters<typeof getRenderableSlabPolygon>) =>
  getRenderableSlabPolygon(...structuredClone(args))
const fullLevelStructure = (input: Parameters<typeof reconcileLevelStructure>[0]) =>
  reconcileLevelStructure({ ...input, nodes: structuredClone({ ...input.nodes }) })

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
        schemaVersion: elementBaseKind(kind)?.version ?? 1,
        elementBase: !!elementBaseKind(kind),
        schema: {},
        capabilities: { floorPlaced },
      } as never)
    }
  }
})
afterAll(() => restoreRegistry?.())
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

const round = (v: number) => (Math.abs(v) < 1e-6 ? 0 : Math.round(v * 1e4) / 1e4)
const roundRing = (ring: readonly Pt[]) => ring.map(([x, z]) => [round(x), round(z)])
const rect = (x0: number, z0: number, x1: number, z1: number) =>
  [x0, x1, x1, x0].map((x, i): Pt => [x, i < 2 ? z0 : z1])
const sortKeys = <T>(r: Record<string, T>) =>
  Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))
const wallsOf = (nodes: Nodes, levelId: string) =>
  Object.values(nodes).filter((n): n is WallNode => n.type === 'wall' && n.parentId === levelId)

const wall = (parentId: string, id: string, start: Pt, end: Pt, thickness = 0.2) =>
  WallNode.parse({ id, parentId, start, end, thickness })
const item = (parentId: string, id: string, position: [number, number, number]) =>
  ItemNode.parse({ id, parentId, position, asset: box })

function put<T extends AnyNode>(nodes: Nodes, level: LevelNode, node: T): T {
  nodes[node.id] = node
  level.children.push(node.id)
  return node
}
const addWall = (nodes: Nodes, level: LevelNode, id: string, a: Pt, b: Pt, t = 0.2) =>
  put(nodes, level, wall(level.id, id, a, b, t))

function addRectWalls(nodes: Nodes, level: LevelNode, prefix: string, r: Pt[], t = 0.2) {
  return r.map((p, i) => addWall(nodes, level, `wall_${prefix}_${i}`, p, r[(i + 1) % 4]!, t))
}

function buildMultiRoomScene() {
  const site = SiteNode.parse({ id: 'site_inc' })
  const building = BuildingNode.parse({ id: 'building_inc', parentId: site.id })
  const l0 = LevelNode.parse({ id: 'level_ground_inc', parentId: building.id, level: 0 })
  const l1 = LevelNode.parse({ id: 'level_upper_inc', parentId: building.id, level: 1 })
  site.children = [building.id]
  building.children = [l0.id, l1.id]
  const nodes: Nodes = { [site.id]: site, [building.id]: building, [l0.id]: l0, [l1.id]: l1 }
  // Three-room wing, detached two-room annex, courtyard hall with an island, untouched upper level.
  addRectWalls(nodes, l0, 'main', rect(0, 0, 12, 6))
  addWall(nodes, l0, 'wall_div1', [4, 0], [4, 6], 0.16)
  addWall(nodes, l0, 'wall_div2', [8, 0], [8, 6], 0.16)
  addRectWalls(nodes, l0, 'annex', rect(18, 0, 26, 6))
  addWall(nodes, l0, 'wall_annex_div', [22, 0], [22, 6], 0.16)
  addRectWalls(nodes, l0, 'hall', rect(0, 12, 10, 22))
  addRectWalls(nodes, l0, 'island', rect(3, 15, 6, 18), 0.15)
  addRectWalls(nodes, l1, 'upper', rect(0, 0, 8, 6))
  return { nodes, roots: [site.id] as AnyNodeId[], l0: l0.id, l1: l1.id }
}

function normalizeRooms(rooms: ExtractedRoom[]) {
  return rooms
    .map((r) => ({
      id: r.id,
      polygon: r.polygon.map((p) => [round(p.x), round(p.y)]),
      referencePolygon: roundRing(r.referencePolygon),
      holes: r.holes.map(roundRing),
      spans: r.spans.map((s) => ({ ...s, t0: round(s.t0), t1: round(s.t1) })),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function expectedSpaces(levelId: string, walls: WallNode[]): Record<string, Space> {
  const out: Record<string, Space> = {}
  for (const room of fullExtractRooms(walls)) {
    const id = `space-${levelId}-${polygonSignature(room.polygon).slice(0, 12)}`
    out[id] = {
      id,
      levelId,
      polygon: room.polygon.map(pointToTuple),
      holes: room.holes,
      wallIds: [...new Set(room.boundaryFaces.map((b) => b.wallId))],
      boundaryFaces: room.boundaryFaces,
      isExterior: false,
    }
  }
  return sortKeys(out)
}

function canonicalStructure(nodes: Readonly<Nodes>, levelId: string) {
  const walls: Record<string, unknown> = {}
  const rest: Record<'zone' | 'slab' | 'ceiling', unknown[]> = { zone: [], slab: [], ceiling: [] }
  for (const n of Object.values(nodes)) {
    if (n.parentId !== levelId) continue
    if (n.type === 'wall') {
      const { start, end, thickness, justification, frontSide, backSide } = n
      walls[n.id] = { start, end, thickness, justification, frontSide, backSide }
    } else if (n.type === 'zone') {
      const { enclosureStatus, spaceRole } = n
      const boundaryWallIds = [...(n.boundaryWallIds ?? [])].sort()
      rest.zone.push({ polygon: roundRing(n.polygon), boundaryWallIds, enclosureStatus, spaceRole })
    } else if (
      (n.type === 'slab' || n.type === 'ceiling') &&
      (n.boundary === 'auto' || n.autoFromWalls)
    ) {
      const shape = { polygon: roundRing(n.polygon), holes: (n.holes ?? []).map(roundRing) }
      const plate = n.type === 'slab' ? { role: n.plateRole, e: n.elevation, t: n.thickness } : {}
      rest[n.type].push({ ...shape, ...plate })
    }
  }
  const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))
  return {
    walls: sortKeys(walls),
    ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v.sort(byJson)])),
  }
}

/** One edit applied both to the live store and to a raw copy for the full oracle. */
type Change = {
  create?: WallNode[]
  update?: Array<{ id: AnyNodeId; data: Partial<WallNode> }>
  remove?: AnyNodeId[]
}

function applyRaw(nodes: Readonly<Nodes>, levelId: string, change: Change): Nodes {
  const { create = [], update = [], remove = [] } = change
  const next: Nodes = { ...nodes }
  for (const w of create) next[w.id] = w
  for (const u of update) next[u.id] = { ...next[u.id]!, ...u.data } as AnyNode
  for (const id of remove) delete next[id]
  const level = next[levelId] as LevelNode
  const children = [...level.children, ...create.map((w) => w.id)]
  next[levelId] = { ...level, children: children.filter((c) => !remove.includes(c as AnyNodeId)) }
  return next
}

function applyStore(levelId: string, { create, update, remove }: Change) {
  const scene = useScene.getState()
  if (create) scene.createNodes(create.map((node) => ({ node, parentId: levelId as AnyNodeId })))
  if (update) scene.updateNodes(update)
  if (remove) scene.deleteNodes(remove)
}

describe('incremental structure and space detection parity', () => {
  test.each([0x5eed1234, 0x2026cafe, 0xdeadbeef])(
    'seeded wall edits with undo/redo match a full recomputation (seed %i)',
    (seed) => {
      const fx = buildMultiRoomScene()
      useScene.getState().setScene(fx.nodes, fx.roots)
      let spaces: Record<string, Space> = {}
      const editorStore = {
        getState: () => ({ spaces, setSpaces: (s: Record<string, Space>) => (spaces = s) }),
      }
      cleanup.push(initSpatialGridSync(), initSpaceDetectionSync(useScene, editorStore))
      useScene.getState().updateNode('wall_div1' as AnyNodeId, { thickness: 0.18 }) // seed auto structure
      clearSceneHistory()

      const live = () => useScene.document.retainedView().nodes
      const snapshot = () => ({ l0: canonicalStructure(live(), fx.l0), spaces: sortKeys(spaces) })
      const upper = canonicalStructure(live(), fx.l1)

      const expectSpacesParity = (label: string) => {
        let expected: Record<string, Space> = {}
        for (const levelId of [fx.l0, fx.l1]) {
          const walls = wallsOf(live(), levelId)
          expect(normalizeRooms(extractRooms(walls)), `${label} rooms`).toEqual(
            normalizeRooms(fullExtractRooms(walls)),
          )
          expected = { ...expected, ...expectedSpaces(levelId, walls) }
        }
        expect(sortKeys(spaces), `${label} spaces`).toEqual(sortKeys(expected))
        expect(canonicalStructure(live(), fx.l1), `${label} upper untouched`).toEqual(upper)
      }

      const rand = mulberry32(seed)
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!
      const bounds = { wall_div1: [1.2, 6.5], wall_div2: [5.5, 10.8], wall_annex_div: [19.2, 25] }
      const extras: AnyNodeId[] = []
      let seq = 0
      const nextChange = (nodes: Nodes, roll: number): Change => {
        if (seq === 0) {
          // Bridge the wing and the annex: merges two wall components and adds a room.
          seq++
          const bridge = (id: string, z: number) => wall(fx.l0, id, [12, z], [18, z])
          return { create: [bridge('wall_bridge_n', 0), bridge('wall_bridge_s', 6)] }
        }
        if (roll < 0.5) {
          const id = pick(Object.keys(bounds)) as keyof typeof bounds
          const w = nodes[id] as WallNode
          const x = round(w.start[0] + (rand() < 0.5 ? 0.3 : -0.3))
          if (x > bounds[id][0]! && x < bounds[id][1]!) {
            return { update: [{ id: w.id, data: { start: [x, w.start[1]], end: [x, w.end[1]] } }] }
          }
          // Translate the island: its hole in the hall room moves with it.
          const dz = (nodes.wall_island_0 as WallNode).start[1] > 15.5 ? -0.3 : 0.3
          return {
            update: [0, 1, 2, 3].map((i) => {
              const iw = nodes[`wall_island_${i}`] as WallNode
              const shift = (p: Pt): Pt => [p[0], round(p[1] + dz)]
              return { id: iw.id, data: { start: shift(iw.start), end: shift(iw.end) } }
            }),
          }
        }
        const live = extras.filter((id) => nodes[id])
        if (roll < 0.68 && live.length < 3) {
          const z = round(1.5 + (seq % 3) * 1.2)
          const extra = wall(fx.l0, `wall_extra_${++seq}`, [18, z], [22, z], 0.14)
          extras.push(extra.id)
          return { create: [extra] }
        }
        if (roll < 0.82 && live.length > 0) return { remove: [pick(live)] }
        const id = pick(['wall_main_0', 'wall_div1', 'wall_annex_0', 'wall_island_0']) as AnyNodeId
        const thickness = round(0.12 + Math.floor(rand() * 5) * 0.04)
        const justification = pick([undefined, 'a', 'b'] as const)
        return { update: [{ id, data: { thickness, justification } }] }
      }

      const snapshots = [snapshot()]
      let cursor = 0
      const step = (dir: 'undo' | 'redo', label: string) => {
        useScene.temporal.getState()[dir]()
        cursor += dir === 'undo' ? -1 : 1
        expectSpacesParity(label)
        expect(snapshot(), `${label} exact restoration`).toEqual(snapshots[cursor]!)
      }

      for (let i = 0; i < 36; i++) {
        const roll = rand()
        const canRedo = cursor < snapshots.length - 1
        const dir = roll < 0.22 && cursor > 0 ? 'undo' : roll < 0.34 && canRedo ? 'redo' : null
        if (dir) {
          step(dir, `step ${i} ${dir}`)
          continue
        }
        snapshots.length = cursor + 1
        const before = live()
        const change = nextChange(before, rand())
        const pastBefore = useScene.temporal.getState().pastStates.length
        applyStore(fx.l0, change)
        let mint = 0
        const full = reconcileSceneStructure({
          nodes: structuredClone(applyRaw(before, fx.l0, change)),
          previousNodes: structuredClone({ ...before }),
          levelIds: [fx.l0],
          mintId: (kind) => `${kind}_oracle_${++mint}`,
        })
        expect(canonicalStructure(live(), fx.l0), `step ${i} structure`).toEqual(
          canonicalStructure(full.nodes, fx.l0),
        )
        expectSpacesParity(`step ${i}`)
        // A no-op edit records no history entry.
        if (useScene.temporal.getState().pastStates.length > pastBefore) snapshots.push(snapshot())
        cursor = snapshots.length - 1
      }
      while (cursor > 0) step('undo', `unwind ${cursor}`)
      while (cursor < snapshots.length - 1) step('redo', `replay ${cursor}`)
    },
  )

  test('room topology index deltas keep island holes identical to full extraction and stay local', () => {
    const level = LevelNode.parse({ id: 'level_courtyard' })
    const base: Nodes = { [level.id]: level }
    addRectWalls(base, level, 'outer', rect(0, 0, 14, 14))
    addRectWalls(base, level, 'distant', rect(24, 0, 30, 6))
    const withIsland: Nodes = { ...base, [level.id]: { ...level, children: [...level.children] } }
    addRectWalls(withIsland, withIsland[level.id] as LevelNode, 'island', rect(4, 4, 8, 8))
    const isl = (i: number, d: Partial<WallNode>) => ({
      ...(withIsland[`wall_island_${i}`] as WallNode),
      ...d,
    })
    const moved: Nodes = {
      ...withIsland,
      wall_island_0: isl(0, { end: [9, 4] }),
      wall_island_1: isl(1, { start: [9, 4], end: [9, 8] }),
      wall_island_2: isl(2, { start: [9, 8] }),
    }
    const opened: Nodes = { ...moved }
    delete opened.wall_island_1

    const index = createRoomTopologyIndex()
    index.rebuild(base)
    const cases: Array<[string, Nodes, Nodes, number[], number]> = [
      ['add island', base, withIsland, [0, 1, 2, 3], 1],
      ['move island wall', withIsland, moved, [0, 1, 2], 1],
      ['open island', moved, opened, [1], 0],
    ]
    for (const [label, before, after, changed, holes] of cases) {
      const ids = new Set(changed.map((i) => `wall_island_${i}`))
      const delta = index.applyWallDelta(level.id, ids, before, after)
      expect(normalizeRooms(delta.allCurrentRooms), label).toEqual(
        normalizeRooms(fullExtractRooms(wallsOf(after, level.id))),
      )
      expect(Math.max(...delta.allCurrentRooms.map((r) => r.holes.length)), label).toBe(holes)
      expect(delta.examinedWallIds, label).not.toContain('wall_distant_0')
    }
  })

  test('changedNodeKeys matches a full key scan under seeded creates, updates, deletes, undo and redo', () => {
    const level = LevelNode.parse({ id: 'level_diff' })
    const initial: Nodes = { [level.id]: level }
    for (let i = 0; i < 240; i++) put(initial, level, item(level.id, `item_${i}`, [i * 0.5, 0, 0]))
    useScene.getState().setScene(initial, [level.id])
    clearSceneHistory()
    const rand = mulberry32(0xc0ffee)
    const temporal = useScene.temporal.getState
    let created = 0
    for (let step = 0; step < 30; step++) {
      const before = useScene.document.retainedView().nodes
      const items = Object.values(before).filter((n): n is ItemNode => n.type === 'item')
      const r = rand()
      if (r < 0.25 && temporal().pastStates.length > 0) temporal().undo()
      else if (r < 0.38 && temporal().futureStates.length > 0) temporal().redo()
      else if (r < 0.72) {
        const updates = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => ({
          id: items[Math.floor(rand() * items.length)]!.id,
          data: {
            position: [round(rand() * 50), 0, round(rand() * 50)] as [number, number, number],
          },
        }))
        useScene.getState().updateNodes(updates)
      } else if (r < 0.88) {
        const node = item(level.id, `item_new_${++created}`, [1, 0, created])
        useScene.getState().createNode(node, level.id)
      } else if (items.length > 10) {
        useScene.getState().deleteNodes([items[Math.floor(rand() * items.length)]!.id])
      }
      const after = useScene.document.retainedView().nodes
      const scan = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (k) => before[k] !== after[k],
      )
      expect([...changedNodeKeys(before, after)].sort(), `step ${step}`).toEqual(scan.sort())
    }
  })

  test('scoped slab polygons and the change filter match the unfiltered reference on seeded layouts', () => {
    const rand = mulberry32(0x51ab900d)
    for (let trial = 0; trial < 40; trial++) {
      const levelId = `level_slab_${trial}`
      const [xs, zs] = [round(3 + rand() * 3), round(3 + rand() * 3)]
      const [xm, zm] = [round(xs + 3 + rand() * 3), round(zs + 3 + rand() * 3)]
      const angle = trial % 4 === 0 ? (rand() - 0.5) * 0.8 : 0
      const rot = (x: number, z: number): Pt => [
        round(x * Math.cos(angle) - z * Math.sin(angle)),
        round(x * Math.sin(angle) + z * Math.cos(angle)),
      ]
      const seg = (x0: number, z0: number, x1: number, z1: number) => [rot(x0, z0), rot(x1, z1)]
      const segs = [seg(0, 0, xm, 0), seg(xm, 0, xm, zm), seg(xm, zm, 0, zm), seg(0, zm, 0, 0)]
      segs.push(seg(xs, 0, xs, zm), seg(0, zs, xm, zs))
      const walls = segs.map(([start, end], i) =>
        WallNode.parse({
          id: `wall_${trial}_${i}`,
          parentId: levelId,
          start,
          end,
          thickness: round(0.1 + rand() * 0.35),
          justification: [undefined, 'a', 'b'][Math.floor(rand() * 3)],
          curveOffset: i === 0 && trial % 5 === 0 ? round((rand() - 0.5) * 0.6) : 0,
        }),
      )
      const slabs = [0, 1, 2, 3].map((i) => {
        const [x0, x1] = i % 2 ? [xs, xm] : [0, xs]
        const [z0, z1] = i < 2 ? [0, zs] : [zs, zm]
        const inset = rand() < 0.35 ? 0.08 : 0
        const elevation = rand() < 0.3 ? round(0.05 + Math.floor(rand() * 3) * 0.15) : 0.05
        return SlabNode.parse({
          id: `slab_${trial}_${i}`,
          parentId: levelId,
          elevation,
          thickness: elevation > 0.05 && rand() < 0.5 ? elevation : 0.05,
          recessed: rand() < 0.15,
          polygon: rect(x0 + inset, z0 + inset, x1 - inset, z1 - inset).map(([x, z]) => rot(x, z)),
        })
      })
      const reference = (slab: SlabNode, ws: WallNode[]) =>
        fullSlabPolygon(slab, { walls: ws, siblingSlabs: slabs.filter((s) => s.id !== slab.id) })

      const before = prepareSlabPolygonContext({ walls, siblingSlabs: slabs })
      const edited = Math.floor(rand() * walls.length)
      const thickness = round(0.12 + rand() * 0.3)
      const nudge = ([x, z]: Pt): Pt => [round(x + 0.04), z]
      const nextWalls = walls.map((w, i) =>
        i === edited ? { ...w, thickness, start: nudge(w.start), end: nudge(w.end) } : w,
      )
      const after = prepareSlabPolygonContext({ walls: nextWalls, siblingSlabs: slabs }, before)
      const mayChange = slabPolygonContextChanges(before, after)
      for (const slab of slabs) {
        const [refBefore, refAfter] = [reference(slab, walls), reference(slab, nextWalls)]
        const scoped = (ctx: typeof before) =>
          getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, ctx))
        expect(scoped(before), `${slab.id} before`).toEqual(refBefore)
        expect(scoped(after), `${slab.id} after`).toEqual(refAfter)
        if (JSON.stringify(refBefore) !== JSON.stringify(refAfter))
          expect(mayChange(slab), `${slab.id} filter`).toBe(true)
      }
    }
  })

  // Regressions: an orphan auto ceiling beside a linked one, and a slab mutated in place on a plain-node map.
  test.each(['orphan auto ceiling', 'slab mutated in place'] as const)(
    'reconcileLevelStructure matches a full reconcile after: %s',
    (scenario) => {
      const level = LevelNode.parse({ id: 'level_regression' })
      const nodes: Nodes = { [level.id]: level }
      addRectWalls(nodes, level, 'room', rect(0, 0, 6, 4))
      let seq = 0
      const mintId = (kind: string) => `${kind}_${++seq}`
      for (let pass = 0; pass < 2; pass++) {
        for (const p of reconcileLevelStructure({ levelId: level.id, nodes, mintId }).patches) {
          if (p.op === 'create') nodes[p.node.id] = p.node
          else if (p.op === 'update') nodes[p.id] = { ...nodes[p.id]!, ...p.data } as AnyNode
          else delete nodes[p.id]
        }
      }
      const slab = Object.values(nodes).find(
        (n): n is SlabNode => n.type === 'slab' && n.boundary === 'auto',
      )!
      if (scenario === 'orphan auto ceiling') {
        const polygon = rect(0.5, 0.5, 5.5, 3.5)
        const orphan = CeilingNode.parse({ id: 'ceiling_orphan', boundary: 'auto', polygon })
        put(nodes, level, { ...orphan, parentId: level.id, autoFromWalls: true })
        nodes.wall_room_0 = { ...(nodes.wall_room_0 as WallNode), thickness: 0.35 }
      } else {
        slab.thickness = 0.4
      }
      const run = (fn: typeof reconcileLevelStructure) => {
        let n = 0
        return fn({ levelId: level.id, nodes, mintId: (kind) => `${kind}_chk_${++n}` })
      }
      const actual = run(reconcileLevelStructure)
      const reference = run(fullLevelStructure)
      expect(actual.patches).toEqual(reference.patches)
      expect(actual.events).toEqual(reference.events)
      const revertsSlab = actual.patches.some((p) => p.op === 'update' && p.id === slab.id)
      if (scenario === 'orphan auto ceiling') expect(actual.patches.length).toBeGreaterThan(0)
      else expect(revertsSlab).toBe(false)
    },
  )
})
