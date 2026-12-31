import { describe, expect, test } from 'bun:test'
import { graph } from '../coherence/__fixtures__/enclosure-scenes'
import { artifactUrl } from '../lib/artifact-store'
import { scriptSource } from '../lib/geometry-script-node'
import {
  type AnyNode,
  BeamNode,
  BuildingNode,
  CabinetNode,
  ColumnNode,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  SlabNode,
  StairNode,
  ZoneNode,
} from '../schema'
import { compiledSolid } from './__fixtures__/add-object-cases'
import './index'
import { ROOM_CHECK_CODES, roomCheckIssues } from './room-checks'
import { unpopulatedRoomIssue } from './room-empty'
import { readRooms } from './room-readings'
import type { SceneNodes } from './types'

type Vec3 = [number, number, number]
type Room = {
  name: string
  level?: number
  /** x0, z0, x1, z1; 6 m by 6 m at the origin when absent. */
  at?: [number, number, number, number]
  floor?: boolean
}

const STOREY = 4
const rect = ([x0, z0, x1, z1]: [number, number, number, number]): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

/** A building of five 4 m storeys, L0 to L4, holding these rooms over their slabs. */
function tower(rooms: Room[], ...extra: AnyNode[]): SceneNodes {
  return graph(
    BuildingNode.parse({ id: 'building_a', position: [100, 2, 50] }),
    ...[0, 1, 2, 3, 4].map((level) =>
      LevelNode.parse({
        id: `level_${level}`,
        parentId: 'building_a',
        level,
        name: `L${level}`,
        height: STOREY,
      }),
    ),
    ...rooms.flatMap(({ name, level = 0, at = [0, 0, 6, 6], floor = true }, index) => [
      ZoneNode.parse({
        id: `zone_${index}`,
        parentId: `level_${level}`,
        name,
        polygon: rect(at),
        spaceRole: 'room',
      }),
      ...(floor
        ? [
            SlabNode.parse({
              id: `slab_${index}`,
              parentId: `level_${level}`,
              polygon: rect(at),
            }),
          ]
        : []),
    ]),
    ...extra,
  ).nodes as SceneNodes
}

const asset = (id: string, dimensions: Vec3) => ({
  id,
  category: 'furniture',
  name: id,
  thumbnail: '',
  src: 'https://example.com/x.glb',
  dimensions,
})

const item = (
  id: string,
  parentId: string,
  position: Vec3,
  size: Vec3 = [1, 1, 1],
  extra: Record<string, unknown> = {},
) => ItemNode.parse({ id: `item_${id}`, parentId, position, asset: asset(id, size), ...extra })

/** A scripted build whose matter is `bounds` in its own frame, wherever its origin stands. */
const built = (
  id: string,
  parentId: string,
  position: Vec3,
  bounds: { min: Vec3; max: Vec3 },
  { shape, ...extra }: Record<string, unknown> = {},
) => {
  const size = bounds.max.map((high, axis) => high - bounds.min[axis]!) as Vec3
  const compiled = compiledSolid(size)
  const manifest = GeometryArtifactManifest.parse({
    ...compiled.manifest,
    bounds,
    ...(shape ? { shape } : {}),
  })
  return ItemNode.parse({
    id: `item_${id}`,
    parentId,
    position,
    source: scriptSource({ ...compiled, manifest }),
    asset: { ...asset(id, size), src: artifactUrl(compiled.sha256) },
    ...extra,
  })
}

/** The furnished room every scene here has, away from the rooms under test. */
const SALON: Room = { name: 'Grand salon', at: [40, 0, 46, 6] }
const SOFA = item('sofa', 'level_0', [43, 0, 3])

const read = (nodes: SceneNodes) => unpopulatedRoomIssue(readRooms(nodes), nodes)
/** The rooms named empty beside the furnished one. */
const empty = (rooms: Room[], ...extra: AnyNode[]) => {
  const nodes = tower([...rooms, SALON], SOFA, ...extra)
  return (read(nodes)?.nodeIds ?? []).map((id) => nodes[id]!.name)
}

const ATTIC: Room = { name: 'Roof Attic / Combles', level: 3, at: [0, 0, 20, 8] }
const BELFRY: Room = { name: 'Beffroi Nord', level: 4 }

describe('a floored room with nothing in it', () => {
  test.each([
    'Roof Attic / Combles',
    'Beffroi Nord',
    'Tribune Nef Sud',
    'Tour chambre haute',
    'Chapelle',
    'Sacristy',
    'Cellar',
    'Garage',
    'Workshop',
    'Purchase office',
    "Chase's room",
  ])('%s is named once another room is furnished', (name) => {
    expect(empty([{ name }])).toEqual([name])
  })

  test('up to six are named with their level, the largest first, then how many more', () => {
    const belfries = [1, 2, 3, 4, 5, 6, 7].map(
      (n): Room => ({ name: `Beffroi ${n}`, level: 4, at: [n * 7, 20, n * 7 + 6, 26] }),
    )
    const nodes = tower([...belfries, ATTIC, SALON], SOFA)
    const issue = read(nodes)
    expect(issue).toMatchObject({ type: 'rooms_unpopulated', severity: 'warning' })
    expect(issue?.message).toStartWith(
      'Nothing stands in Roof Attic / Combles (L3), Beffroi 1 (L4), Beffroi 2 (L4), Beffroi 3 (L4), Beffroi 4 (L4), Beffroi 5 (L4) and 2 more: 8 of the 9 floored indoor rooms are empty',
    )
    expect(issue?.message).toContain('Keep a room bare only if that is intended.')
    expect(issue?.nodeIds).toHaveLength(8)
  })

  test('verify_scene is told it by the room checks', () => {
    const types = roomCheckIssues(tower([ATTIC, SALON], SOFA)).map((issue) => issue.type)
    expect(types).toContain('rooms_unpopulated')
    expect(ROOM_CHECK_CODES).toContain('rooms_unpopulated')
  })
})

describe('nothing is said', () => {
  test('of a structure no room of which is furnished', () => {
    expect(read(tower([ATTIC, BELFRY, SALON]))).toBeNull()
  })

  test('of a scene of one room, or of one room and a void', () => {
    expect(read(tower([SALON], SOFA))).toBeNull()
    expect(empty([{ name: 'Vide sur nef' }])).toEqual([])
  })

  test.each([
    'Vide sur séjour',
    'Atrium void',
    'Double-height nave',
    'Open to below',
    'Trémie',
    'Stairwell',
    'Cage d’escalier',
    'Elevator shaft',
    'Gaine technique',
    'Service chase',
    'Plenum',
    'Crawlspace',
    'Terrace',
  ])('of a void, a shaft or an outdoor room: %s', (name) => {
    expect(empty([{ name }, ATTIC])).toEqual([ATTIC.name])
  })

  test('of a room with no floor, nor of one under 4 m²', () => {
    expect(empty([{ name: 'Nef haute', floor: false }, ATTIC])).toEqual([ATTIC.name])
    expect(empty([{ name: 'Closet', at: [0, 0, 1.9, 2] }])).toEqual([])
    expect(empty([{ name: 'Cellar', at: [0, 0, 2, 2] }])).toEqual(['Cellar'])
  })

  test('of a room on a hidden level', () => {
    const nodes = tower([ATTIC, SALON], SOFA)
    const hidden = { ...nodes, level_3: { ...nodes.level_3, visible: false } } as SceneNodes
    expect(read(hidden)).toBeNull()
  })
})

describe('what fills a room', () => {
  const structure = { transversal: 'structure' }

  test('a roof truss of the building fills the attic it stands in, and no storey above or below', () => {
    const rooms = [ATTIC, { ...ATTIC, name: 'Nave gallery', level: 2 }, BELFRY]
    const truss = item('foret', 'building_a', [10, 12, 4], [20, 4, 8], structure)
    expect(empty(rooms, truss)).toEqual(['Nave gallery', 'Beffroi Nord'])
  })

  test('a build is where its matter is, not where its origin is', () => {
    const matter = { min: [1, 12, 1], max: [19, 15, 7] } as { min: Vec3; max: Vec3 }
    expect(
      empty([ATTIC, BELFRY], built('foret', 'building_a', [0, 0, 0], matter, structure)),
    ).toEqual(['Beffroi Nord'])
    // Its origin is in the attic and its matter stands beside it.
    const beside = { min: [30, 0, 0], max: [38, 3, 6] } as { min: Vec3; max: Vec3 }
    expect(empty([ATTIC], built('pier', 'building_a', [1, 12, 1], beside, structure))).toEqual([
      ATTIC.name,
    ])
  })

  test('a structure read by its height bands fills only the rooms its matter is in', () => {
    const bounds = { min: [0, 0, 0], max: [20, 20, 8] } as { min: Vec3; max: Vec3 }
    const band = (y0: number, y1: number, at: [number, number, number, number]) => ({
      y0,
      y1,
      polygons: [{ outer: rect(at) }],
    })
    const shape = {
      tolerance: 0.01,
      bands: [band(0, 12, [21, 0, 22, 8]), band(12, 16, [2, 2, 18, 2.4])],
    }
    const nave: Room = { ...ATTIC, name: 'Nave', level: 1 }
    expect(
      empty(
        [ATTIC, nave],
        built('frame', 'building_a', [0, 0, 0], bounds, { ...structure, shape }),
      ),
    ).toEqual(['Nave'])
  })

  test('a shell around the building and a roof’s own geometry fill no room', () => {
    const shell = item('shell', 'building_a', [10, 0, 4], [30, 24, 20], { transversal: 'envelope' })
    const roof = item('roof', 'building_a', [10, 12, 4], [22, 5, 10], {
      ...structure,
      metadata: { role: 'roof' },
    })
    expect(empty([ATTIC, BELFRY], shell, roof)).toEqual([ATTIC.name, 'Beffroi Nord'])
  })

  test('a roof’s own framing fills the attic', () => {
    const framing = item('charpente', 'level_3', [30, 0, 4], [44, 4, 8], {
      name: 'Charpente du comble',
      metadata: { role: 'roof' },
    })
    expect(empty([ATTIC], framing)).toEqual([])
    expect(empty([ATTIC], { ...framing, name: 'Slate roof' })).toEqual([ATTIC.name])
  })

  test('a mezzanine is a floor, and an empty one is named', () => {
    const nodes = tower([{ name: 'Mezzanine', level: 1, floor: false }, SALON], SOFA)
    const zone = { ...nodes.zone_0, floor: { support: 'open', elevation: 1.4 } }
    expect(read({ ...nodes, zone_0: zone } as SceneNodes)?.nodeIds).toEqual(['zone_0'])
  })

  test('a hidden piece of the building fills no room', () => {
    const truss = item('foret', 'building_a', [10, 12, 4], [20, 4, 8], {
      ...structure,
      visible: false,
    })
    expect(empty([ATTIC], truss)).toEqual([ATTIC.name])
  })

  test('a pier that ends at the floor, or passes beside the room, does not fill it', () => {
    const under = item('pier', 'building_a', [3, 0, 3], [2, 16, 2], structure)
    const beside = item('stack', 'building_a', [9, 16, 3], [2, 4, 2], structure)
    expect(empty([BELFRY], under, beside)).toEqual(['Beffroi Nord'])
  })

  test('one piece across two rooms fills both, and one that pokes through the wall does not', () => {
    const [west, east]: Room[] = [
      { name: 'Combles ouest', level: 3 },
      { name: 'Combles est', level: 3, at: [6, 0, 12, 6] },
    ]
    expect(empty([west!, east!], item('truss', 'level_3', [5, 0, 3], [8, 2, 0.3]))).toEqual([])
    expect(empty([west!, east!], item('chest', 'level_3', [5.52, 0, 3], [1, 1, 1]))).toEqual([
      'Combles est',
    ])
  })

  const spiral = (extra: Record<string, unknown>) =>
    StairNode.parse({
      id: 'stair_a',
      parentId: 'level_1',
      position: [3, 0, 3],
      stairType: 'spiral',
      ...extra,
    })
  test('a stair fills the rooms it climbs through, not the one it arrives in', () => {
    const rooms = [1, 2, 3].map((level): Room => ({ name: `Tour ${level}`, level }))
    expect(empty(rooms, spiral({ toLevelId: 'level_3' }))).toEqual(['Tour 3'])
    expect(empty(rooms, spiral({}))).toEqual(['Tour 2', 'Tour 3'])
    expect(empty(rooms, spiral({ stairType: 'straight' }))).toEqual(['Tour 2', 'Tour 3'])
  })

  test('a cabinet run that reaches in from the next room', () => {
    const rooms: Room[] = [
      { name: 'Kitchen' },
      { name: 'Scullery', at: [6, 0, 12, 6] },
      { name: 'Cellar', at: [12, 0, 18, 6] },
    ]
    const run = CabinetNode.parse({
      id: 'cabinet_a',
      parentId: 'level_0',
      position: [5.5, 0, 3],
      width: 3,
    })
    expect(empty(rooms, run)).toEqual(['Cellar'])
  })

  test('native framing: a beam at an angle and a framing post, not an ornamental column', () => {
    const beam = BeamNode.parse({
      id: 'beam_a',
      parentId: 'level_4',
      start: [1, 1],
      end: [5, 5],
    })
    expect(empty([BELFRY], beam)).toEqual([])
    // The same beam over the other diagonal of a room it only shares a bounding box with.
    expect(empty([{ ...BELFRY, at: [3.5, 0, 6, 2.5] }], beam)).toEqual(['Beffroi Nord'])
    const column = (role?: 'post') =>
      ColumnNode.parse({ id: 'column_a', parentId: 'level_4', position: [3, 0, 3], role })
    expect(empty([BELFRY], column('post'))).toEqual([])
    expect(empty([BELFRY], column())).toEqual(['Beffroi Nord'])
  })
})
