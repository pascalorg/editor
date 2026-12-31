import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { addObjectTool } from '../agent-tools'
import { createBaseSlabIndex, liftedManualSlab } from '../lib/floor-construction-lift'
import {
  type Bounds2DBranch,
  createPreparedSupportSlabIndex,
  type PreparedSupportSlab,
  polygonBounds,
  selectFromPreparedSupportSlabs,
} from '../lib/item-slab-support'
import { withHostedCutterHoles } from '../lib/object-cuts'
import {
  type AnyNode,
  BuildingNode,
  ItemNode,
  LevelNode,
  RockNode,
  SiteNode,
  SlabNode,
  ZoneNode,
} from '../schema'
import { setSdfChecks } from '../spatial/usage-field/flag'
import './index'
import { compiledSolid } from './__fixtures__/add-object-cases'
import { addObject } from './add-object'
import { applySceneChanges } from './apply-changes'
import { floorObjectObservations, resolvePureFloorSupportSlab } from './floor-object-observations'
import type { SceneNodes } from './types'
import { verifyScene } from './verify-scene'

const BUILDING_ID = 'building_main'
const LEVEL_ID = 'level_0'
const SITE_ID = 'site_main'

function square(x0: number, z0: number, x1: number, z1: number): [number, number][] {
  return [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ]
}

type ItemFields = Partial<Omit<ItemNode, 'source'>> & { source?: unknown }

function makeFloorItem(
  id: string,
  position: [number, number, number],
  { attachTo, ...fields }: ItemFields & { attachTo?: 'ceiling' } = {},
): ItemNode {
  return ItemNode.parse({
    id,
    name: id,
    parentId: LEVEL_ID,
    position,
    asset: {
      id: `asset_${id}`,
      name: id,
      category: 'seating',
      thumbnail: '/t.webp',
      src: '/m.glb',
      dimensions: [1.6, 0.75, 0.9],
      ...(attachTo ? { attachTo } : {}),
    },
    ...fields,
  })
}

/** An item that opens a square of `2 * half` in the slab it is mounted on. */
function makeCutter(
  id: string,
  position: [number, number, number],
  half = 0.8,
  fields: ItemFields = {},
): ItemNode {
  return makeFloorItem(id, position, {
    source: {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      manifest: {
        bounds: { min: [-half, -half, -half], max: [half, half, half] },
        triangles: 12,
        cutters: [
          { host: 'mounted', polygon: square(-half, -half, half, half), minY: -half, maxY: half },
        ],
      },
    },
    ...fields,
  })
}

const makeSlab = (
  id: string,
  polygon: [number, number][],
  fields: Partial<SlabNode> = {},
): SlabNode => SlabNode.parse({ id, parentId: LEVEL_ID, polygon, ...fields })

const sunkenSlab = (id: string, elevation: number) =>
  makeSlab(id, square(0, 0, 5, 5), { elevation, thickness: 0.15, recessed: true })

const recordOf = (nodes: AnyNode[]) =>
  Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<string, AnyNode>

function makeScene(onLevel: AnyNode[], siteId?: string): Record<string, AnyNode> {
  const building = BuildingNode.parse({
    id: BUILDING_ID,
    ...(siteId && { parentId: siteId }),
    children: [LEVEL_ID],
  })
  const level = LevelNode.parse({
    id: LEVEL_ID,
    parentId: building.id,
    level: 0,
    children: onLevel.map((node) => node.id),
  })
  return recordOf([building, level, ...onLevel])
}

/** The same scene on a site, with `onSite` beside the building. */
function makeSiteScene(onLevel: AnyNode[], onSite: AnyNode[] = []): Record<string, AnyNode> {
  const site = SiteNode.parse({
    id: SITE_ID,
    polygon: { type: 'polygon', points: square(-20, -20, 150, 20) },
    children: [BUILDING_ID, ...onSite.map((node) => node.id)],
  })
  return { ...recordOf([site, ...onSite]), ...makeScene(onLevel, SITE_ID) }
}

const makeRock = (polygon: [number, number][]) =>
  RockNode.parse({ id: 'rock_cut', parentId: SITE_ID, polygon, height: 1.8, seed: 1 })

describe('floorObjectObservations & add_object double-offset detection', () => {
  test('flags negative position[1] on a recessed sunken slab and clears when position[1] = 0', () => {
    const sunken = sunkenSlab('slab_sunken', -0.35)
    const doubleDroppedSofa = makeFloorItem('item_sofa_bad', [2.5, -0.35, 2.5])
    const flushSofa = makeFloorItem('item_sofa_ok', [2.5, 0, 2.5])

    const badNodes = makeScene([sunken, doubleDroppedSofa])
    const badIssues = floorObjectObservations(badNodes)
    expect(badIssues).toHaveLength(1)
    expect(badIssues[0]).toMatchObject({
      type: 'item_slab_double_offset',
      itemId: 'item_sofa_bad',
      slabId: 'slab_sunken',
      positionY: -0.35,
      slabElevation: -0.35,
      effectiveElevation: -0.7,
    })

    const okNodes = makeScene([sunken, flushSofa])
    expect(floorObjectObservations(okNodes)).toEqual([])
  })

  test('compares magnitudes on negative slabs so shallow recessed offsets do not false-positive', () => {
    const deepSunken = sunkenSlab('slab_deep_sunken', -1.5)
    const recessedBasin = makeFloorItem('item_recessed_basin', [2.5, -0.06, 2.5])
    expect(floorObjectObservations(makeScene([deepSunken, recessedBasin]))).toEqual([])

    const mediumSunken = sunkenSlab('slab_med_sunken', -0.2)
    expect(floorObjectObservations(makeScene([mediumSunken, recessedBasin]))).toEqual([])

    const doubleOffsetBasin = makeFloorItem('item_double_offset_basin', [2.5, -1.4, 2.5])
    const doubleIssues = floorObjectObservations(makeScene([deepSunken, doubleOffsetBasin]))
    expect(doubleIssues).toHaveLength(1)
    expect(doubleIssues[0]).toMatchObject({
      type: 'item_slab_double_offset',
      itemId: 'item_double_offset_basin',
      slabId: 'slab_deep_sunken',
      positionY: -1.4,
      slabElevation: -1.5,
    })
  })

  test('flags matching positive position[1] on a raised terrace/platform slab without false positives', () => {
    const terrace = makeSlab('slab_terrace', square(0, 0, 6, 6), {
      elevation: 0.45,
      thickness: 0.45,
    })
    const standard = makeSlab('slab_standard', square(10, 0, 16, 6), {
      elevation: 0.05,
      thickness: 0.05,
    })

    // Double-lifted on +0.45 terrace -> flagged.
    const badLounger = makeFloorItem('item_lounger_bad', [3, 0.45, 3])
    // Intentionally raised high pedestal/bar at y = 1.5 -> NOT close to +0.45, allowed.
    const highCounter = makeFloorItem('item_high_ok', [3, 1.5, 3])
    // Item on standard 0.05 slab at y = 0.8 -> allowed (standard slab elevation <= 0.05).
    const pedestal = makeFloorItem('item_pedestal_ok', [13, 0.8, 3])
    // Non-floor attachment or transversal -> ignored.
    const ceilingFan = makeFloorItem('item_fan', [3, 0.45, 3], { attachTo: 'ceiling' })

    const nodes = makeScene([terrace, standard, badLounger, highCounter, pedestal, ceilingFan])
    const issues = floorObjectObservations(nodes)
    expect(issues.map((i) => i.itemId)).toEqual(['item_lounger_bad'])
    expect(issues[0]).toMatchObject({
      type: 'item_slab_double_offset',
      slabId: 'slab_terrace',
      positionY: 0.45,
      slabElevation: 0.45,
      effectiveElevation: 0.9,
    })
  })

  test('verifyScene includes item_slab_double_offset and marks hasIssues: true', () => {
    setSdfChecks(false)
    const sunken = sunkenSlab('slab_pit', -0.4)
    const zone = ZoneNode.parse({
      id: 'zone_pit',
      parentId: LEVEL_ID,
      name: 'Conversation Pit',
      polygon: square(0, 0, 5, 5),
    })
    const pitTable = makeFloorItem('item_pit_table', [2.5, -0.4, 2.5])
    const nodes = makeScene([sunken, pitTable, zone])

    const report = verifyScene(nodes as SceneNodes, {}, { activeLevelId: LEVEL_ID })
    const issues = report.result.issues as Array<{ type: string; itemId?: string }>
    expect(
      issues.some((i) => i.type === 'item_slab_double_offset' && i.itemId === 'item_pit_table'),
    ).toBe(true)
    expect(report.result.hasIssues).toBe(true)
  })

  test('addObject emits a slab double-offset warning hint on create and edit, and none at y = 0', () => {
    const sunken = sunkenSlab('slab_pit', -0.35)
    const initialNodes = makeScene([sunken])
    const compiled = compiledSolid([1.2, 0.45, 0.8])

    const parseInput = (extra: Record<string, unknown>) => ({
      ...z.object(addObjectTool.input).parse({
        code: 'export default function build() {}',
        name: 'Pit Sofa',
        reason: 'Sunken living seating',
        ...extra,
      }),
      compiled,
    })

    const badCreate = addObject(
      initialNodes,
      parseInput({ parentId: LEVEL_ID, position: [2.5, -0.35, 2.5] }),
      { activeLevelId: LEVEL_ID },
    )
    expect(String(badCreate.result.hint)).toContain('double-applies')
    expect(String(badCreate.result.hint)).toContain('position[1] = 0')

    const afterBadCreate = applySceneChanges(initialNodes, badCreate.changes)
    const fixedEdit = addObject(
      afterBadCreate,
      parseInput({ nodeId: badCreate.result.nodeId as string, position: [2.5, 0, 2.5] }),
      { activeLevelId: LEVEL_ID },
    )
    expect(fixedEdit.result.hint).toBeUndefined()

    const cleanCreate = addObject(
      initialNodes,
      parseInput({ parentId: LEVEL_ID, position: [2.5, 0, 2.5] }),
      { activeLevelId: LEVEL_ID },
    )
    expect(cleanCreate.result.hint).toBeUndefined()
  })

  test('finds the one double offset on a large tiled floor', () => {
    const slabs: SlabNode[] = []
    for (let i = 0; i < 200; i += 1) {
      const col = i % 20
      const row = Math.floor(i / 20)
      const x0 = col * 4
      const z0 = row * 4
      const raised = i === 123
      slabs.push(
        makeSlab(raised ? 'slab_raised' : `slab_${i}`, square(x0, z0, x0 + 4, z0 + 4), {
          elevation: raised ? 0.4 : 0,
        }),
      )
    }

    const items: ItemNode[] = []
    for (let i = 0; i < 1600; i += 1) {
      const slabIndex = i % 200
      const col = slabIndex % 20
      const row = Math.floor(slabIndex / 20)
      const lane = Math.floor(i / 200)
      const cx = col * 4 + 0.5 + (lane % 4) * 0.8
      const cz = row * 4 + 1 + Math.floor(lane / 4) * 1.5
      const doubleOffsetItem = slabIndex === 123 && lane === 0
      items.push(
        makeFloorItem(doubleOffsetItem ? 'item_double_offset' : `item_${i}`, [
          cx,
          doubleOffsetItem ? 0.4 : 0.08,
          cz,
        ]),
      )
    }

    const observations = floorObjectObservations(makeScene([...slabs, ...items]))
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({
      type: 'item_slab_double_offset',
      itemId: 'item_double_offset',
      slabId: 'slab_raised',
      levelId: LEVEL_ID,
      positionY: 0.4,
      slabElevation: 0.4,
      effectiveElevation: 0.8,
    })
  })

  /** `count` raised slabs side by side, each opened by the cutter that stands on it. */
  const slabsWithCutters = (count: number, y: number) =>
    Array.from({ length: count }, (_, i) => [
      makeSlab(`slab_raised_${i}`, square(i * 6, 0, i * 6 + 5, 5), { elevation: 0.4 }),
      makeCutter(`item_cutter_${i}`, [i * 6 + 2.5, y, 2.5]),
    ]).flat()

  /** Manual slabs that one base plate lifts, with an item standing on the first. */
  const coveredSlabs = (count: number, datum: Partial<SlabNode> = {}) => [
    makeSlab('slab_base', square(0, 0, count * 6, 10), {
      plateRole: 'base',
      floorHeight: 1.05,
      ...datum,
    }),
    ...Array.from({ length: count }, (_, i) =>
      makeSlab(`slab_covered_${i}`, square(i * 6 + 0.5, 1, i * 6 + 4.5, 5), { elevation: 0.2 }),
    ),
    makeFloorItem('item_covered', [2.5, 1.2, 3]),
  ]

  /** Manual slabs that each stand on a base plate without a datum, with an item on the first. */
  const raisedBases = (count: number, withZones: boolean) => [
    ...Array.from({ length: count }, (_, i) => {
      const room = square(i * 8, 0, i * 8 + 6, 6)
      const zone = ZoneNode.parse({
        id: `zone_${i}`,
        name: `Room ${i}`,
        parentId: LEVEL_ID,
        polygon: room,
        spaceRole: 'room',
      })
      return [
        ...(withZones ? [zone] : []),
        makeSlab(`slab_base_${i}`, room, {
          plateRole: 'base',
          floorHeight: 1.05,
          ...(withZones ? { zoneIds: [zone.id] } : {}),
        }),
        makeSlab(`slab_manual_${i}`, square(i * 8 + 0.5, 0.5, i * 8 + 5.5, 5.5), {
          elevation: 0.2,
        }),
      ]
    }).flat(),
    makeFloorItem('item_raised', [3, 1.2, 3]),
  ]

  const datum = { referenceFloorElevation: 0.05 }
  const rock = () => makeRock(square(1.5, 2, 3.5, 4))

  test.each<[string, (count: number) => Record<string, AnyNode>]>([
    ['mounted cutters', (count) => makeSiteScene(slabsWithCutters(count, 0.1))],
    ['covered slabs', (count) => makeSiteScene(coveredSlabs(count, datum))],
    ['covered slabs and a rock', (count) => makeSiteScene(coveredSlabs(count, datum), [rock()])],
    [
      'covered slabs and a rock, without a datum',
      (count) => makeSiteScene(coveredSlabs(count), [rock()]),
    ],
    ['raised bases', (count) => makeSiteScene(raisedBases(count, false))],
    ['raised bases in rooms', (count) => makeSiteScene(raisedBases(count, true))],
  ])('enumerates the whole record as often for 16 floors as for 4: %s', (_, sceneOf) => {
    const enumerations = (count: number) => {
      let seen = 0
      floorObjectObservations(
        new Proxy(sceneOf(count), {
          ownKeys(target) {
            seen += 1
            return Reflect.ownKeys(target)
          },
        }),
      )
      return seen
    }
    const few = enumerations(4)
    expect(few).toBeLessThanOrEqual(12)
    expect(enumerations(16)).toBe(few)
  })

  test('reads the holes of each slab as often for 16 mounted cutters as for 4', () => {
    const holeReads = (count: number) => {
      let reads = 0
      const nodes = slabsWithCutters(count, 0.4).map((node) =>
        node.type === 'slab'
          ? new Proxy(node, {
              get(target, prop, receiver) {
                if (prop === 'holes') reads += 1
                return Reflect.get(target, prop, receiver)
              },
            })
          : node,
      )
      expect(floorObjectObservations(makeSiteScene(nodes))).toEqual([])
      return reads / count
    }
    const few = holeReads(4)
    expect(few).toBeGreaterThan(0)
    expect(holeReads(16)).toBe(few)
  })

  test('a manual slab stands on the floor height of the base under it, in a room or not', () => {
    for (const withZones of [false, true])
      expect(floorObjectObservations(makeSiteScene(raisedBases(4, withZones)))).toMatchObject([
        { itemId: 'item_raised', slabElevation: 1.2 },
      ])
  })

  test('an item in the opening of a mounted cutter does not stand on that slab', () => {
    const detected = floorObjectObservations(
      makeSiteScene([
        makeSlab('slab_raised_cut', square(0, 0, 8, 8), { elevation: 0.4 }),
        makeCutter('item_pool_cutter', [2, 0.02, 2], 1),
        makeFloorItem('item_in_hole', [2, 0.4, 2]),
        makeFloorItem('item_on_raised', [6, 0.4, 6]),
      ]),
    )
    expect(detected.map((o) => o.itemId)).toEqual(['item_on_raised'])
  })

  test('a slab edited in place is read afresh by the next verification', () => {
    const slab = makeSlab('slab_edited', square(0, 0, 8, 8), { elevation: 0.05 })
    const nodes = makeScene([slab, makeFloorItem('item_edited', [4, 0.4, 4])])
    expect(floorObjectObservations(nodes)).toEqual([])
    slab.elevation = 0.4
    expect(floorObjectObservations(nodes).map((o) => o.itemId)).toEqual(['item_edited'])
  })

  test('applies construction lift once for rock holes in covered manual slabs (parity with withHostedCutterHoles)', () => {
    const manualSlab = makeSlab('slab_manual_covered', square(1, 1, 11, 11), { elevation: 0.2 })
    const itemInRockHole = makeFloorItem('item_in_rock_hole', [4, 1.2, 4])
    const itemOnManualSlab = makeFloorItem('item_on_manual_slab', [9, 1.2, 9])
    // The 1.8 m rock cuts through the lifted manual slab at y = 1.2 m (1.0 lift + 0.2 elevation),
    // but would miss if construction lift were double-applied (2.2 m > 1.8 m).
    const nodes = makeSiteScene(
      [
        makeSlab('slab_base', square(0, 0, 12, 12), {
          plateRole: 'base',
          floorHeight: 1.05,
          referenceFloorElevation: 0.05,
        }),
        manualSlab,
        itemInRockHole,
        itemOnManualSlab,
      ],
      [makeRock(square(2, 2, 6, 6))],
    )
    const level = nodes[LEVEL_ID] as LevelNode

    const uncachedWithHoles = withHostedCutterHoles(manualSlab, nodes)
    expect(uncachedWithHoles.holes).toHaveLength(1)

    const supportAtHole = resolvePureFloorSupportSlab(nodes, level, {
      position: itemInRockHole.position,
      dimensions: [0.6, 0.75, 0.6],
      rotation: [0, 0, 0],
    })
    expect(supportAtHole?.slab.id).not.toBe(manualSlab.id)

    const supportOutsideHole = resolvePureFloorSupportSlab(nodes, level, {
      position: itemOnManualSlab.position,
      dimensions: [0.6, 0.75, 0.6],
      rotation: [0, 0, 0],
    })
    expect(supportOutsideHole?.slab.id).toBe(manualSlab.id)
    expect(supportOutsideHole?.elevation).toBeCloseTo(1.2, 6)

    const observations = floorObjectObservations(nodes)
    expect(observations.filter((o) => o.slabId === manualSlab.id).map((o) => o.itemId)).toEqual([
      'item_on_manual_slab',
    ])
    expect(observations.find((o) => o.itemId === 'item_on_manual_slab')?.slabElevation).toBe(1.2)
  })

  test('does not poison hidden-level construction lifts during floorObjectObservations', () => {
    const HIDDEN_LEVEL_ID = 'level_hidden'
    const parentId = HIDDEN_LEVEL_ID
    const hiddenDeck = makeSlab('slab_deck_hidden', square(1, 1, 9, 9), {
      parentId,
      elevation: 0.2,
    })
    const hidden = [
      makeSlab('slab_base_hidden', square(0, 0, 10, 10), {
        parentId,
        plateRole: 'base',
        floorHeight: 1.05,
        referenceFloorElevation: 0.05,
      }),
      hiddenDeck,
      makeCutter('item_cutter_hidden', [4, 0.1, 4], 0.8, { parentId }),
    ]
    const nodes = {
      ...makeSiteScene([
        makeSlab('slab_vis', square(0, 0, 6, 6), { elevation: 0.4 }),
        makeFloorItem('item_vis', [3, 0.4, 3]),
      ]),
      ...recordOf([
        LevelNode.parse({
          id: HIDDEN_LEVEL_ID,
          parentId: BUILDING_ID,
          level: 1,
          visible: false,
          children: hidden.map((node) => node.id),
        }),
        ...hidden,
      ]),
    }
    ;(nodes[BUILDING_ID] as BuildingNode).children.push(HIDDEN_LEVEL_ID)

    const observations = floorObjectObservations(nodes)
    expect(observations.map((o) => o.itemId)).toEqual(['item_vis'])
    expect(liftedManualSlab(nodes, hiddenDeck).elevation).toBeCloseTo(1.2, 6)
    expect(liftedManualSlab({ ...nodes }, hiddenDeck).elevation).toBeCloseTo(1.2, 6)
  })

  test('avoids quadratic BVH traversals for elongated stacked plates inserted in bit-reversed order', () => {
    const bitReverseOrder = (count: number) => {
      const bits = Math.round(Math.log2(count))
      return Array.from({ length: count }, (_, i) => {
        let rev = 0
        for (let b = 0; b < bits; b += 1) rev = (rev << 1) | ((i >> b) & 1)
        return rev
      })
    }

    const instrumentBranchVisits = <T>(root: Bounds2DBranch<T> | null) => {
      let visits = 0
      const wrap = (branch: Bounds2DBranch<T> | undefined) => {
        if (!branch) return
        let maxXValue = branch.maxX
        Object.defineProperty(branch, 'maxX', {
          configurable: true,
          enumerable: true,
          get() {
            visits += 1
            return maxXValue
          },
          set(next: number) {
            maxXValue = next
          },
        })
        wrap(branch.left)
        wrap(branch.right)
      }
      wrap(root ?? undefined)
      return () => visits
    }

    const runBasePlateQueries = (count: number, jitterX: boolean) => {
      const order = bitReverseOrder(count)
      const plates: SlabNode[] = []
      const manuals: SlabNode[] = []
      for (const idx of order) {
        const x0 = jitterX ? ((idx * 37) % count) * (40 / count) : 0
        const z0 = idx * 0.25
        plates.push(
          makeSlab(`slab_plate_${idx}`, square(x0, z0, x0 + 40, z0 + 0.2), {
            plateRole: 'base',
            floorHeight: 1.05 + idx * 0.01,
            referenceFloorElevation: 0.05,
          }),
        )
        manuals.push(
          makeSlab(`slab_inset_${idx}`, square(x0 + 1, z0 + 0.02, x0 + 39, z0 + 0.18), {
            elevation: 0.2,
          }),
        )
      }
      const nodes = makeSiteScene([...plates, ...manuals])
      let plateReads = 0
      const index = createBaseSlabIndex(
        plates.map(
          (plate) =>
            new Proxy(plate, {
              get(target, prop, receiver) {
                if (prop === 'polygon') plateReads += 1
                return Reflect.get(target, prop, receiver)
              },
            }),
        ),
      )
      plateReads = 0
      const getVisits = instrumentBranchVisits(index.root)
      for (let i = 0; i < manuals.length; i += 1) {
        const idx = order[i]!
        const lifted = liftedManualSlab(nodes, manuals[i]!, index)
        expect(lifted.elevation).toBeCloseTo(1.2 + idx * 0.01, 6)
      }
      return { visits: getVisits(), plateReads }
    }

    for (const count of [16, 32, 64, 128]) {
      const maxExpected = count * (2 * Math.ceil(Math.log2(count)) + 2)
      const { visits, plateReads } = runBasePlateQueries(count, false)
      expect(visits).toBeGreaterThan(0)
      expect(visits).toBeLessThanOrEqual(maxExpected)
      // Each slab reads the one plate under it, however many the level has.
      expect(plateReads / count).toBe(runBasePlateQueries(1, false).plateReads)
    }
    expect(runBasePlateQueries(64, true).visits).toBeLessThanOrEqual(
      64 * (2 * Math.ceil(Math.log2(64)) + 2),
    )

    const runPreparedSupportQueries = (count: number) => {
      const order = bitReverseOrder(count)
      const prepared: PreparedSupportSlab[] = []
      const items: { id: string; expectedElevation: number; pos: [number, number, number] }[] = []
      for (const idx of order) {
        const z0 = idx * 0.25
        const poly = square(0, z0, 40, z0 + 0.2)
        const elevation = 0.4 + idx * 0.01
        const slab = makeSlab(`slab_sup_${idx}`, poly, { elevation })
        prepared.push({
          slab,
          renderedPolygon: poly,
          bounds: polygonBounds(poly),
        })
        items.push({ id: slab.id, expectedElevation: elevation, pos: [20, elevation, z0 + 0.1] })
      }
      const index = createPreparedSupportSlabIndex(prepared)
      const getVisits = instrumentBranchVisits(index.root)
      for (const item of items) {
        const hit = selectFromPreparedSupportSlabs(index, {
          position: item.pos,
          dimensions: [0.1, 0.1, 0.1],
          rotation: [0, 0, 0],
        })
        expect(hit?.slab.id).toBe(item.id)
        expect(hit?.elevation).toBeCloseTo(item.expectedElevation, 6)
      }
      return getVisits()
    }

    for (const count of [16, 32, 64, 128]) {
      const maxExpected = count * (2 * Math.ceil(Math.log2(count)) + 2)
      expect(runPreparedSupportQueries(count)).toBeLessThanOrEqual(maxExpected)
    }
  })
})
