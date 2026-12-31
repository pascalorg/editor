import { describe, expect, test } from 'bun:test'
import { artifactUrl } from '../lib/artifact-store'
import { scriptSource } from '../lib/geometry-script-node'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  SiteNode,
  SlabNode,
} from '../schema'
import { compiledSolid } from './__fixtures__/add-object-cases'
import { detachedStructureIssues } from './detached-structure-check'
import { nearCoplanarIssues, requiredGapAt } from './near-coplanar-check'
import type { SceneNodes } from './types'

type Square = [number, number][]
const square = (half: number, [x, z] = [0, 0]): Square => [
  [x - half, z - half],
  [x + half, z - half],
  [x + half, z + half],
  [x - half, z + half],
]

const scene = (...nodes: AnyNode[]): SceneNodes =>
  Object.fromEntries(nodes.map((node) => [node.id, node]))

/** A building of `storeys` floors of 4 m, a 40 m square plate on each. */
function tower(storeys: number, linked = false): AnyNode[] {
  const levels = Array.from({ length: storeys }, (_, at) => `level_${at}` as const)
  return [
    SiteNode.parse({ id: 'site_a', children: ['building_a'] }),
    BuildingNode.parse({ id: 'building_a', parentId: 'site_a', children: levels }),
    ...levels.map((id, at) =>
      LevelNode.parse({
        id,
        parentId: 'building_a',
        level: at,
        height: 4,
        ...(linked && at > 0 ? { instanceOf: { prototypeLevelId: 'level_0' } } : {}),
      }),
    ),
    ...levels
      .filter((_, at) => !linked || at === 0)
      .map((id, at) =>
        SlabNode.parse({
          id: `slab_${at}`,
          parentId: id,
          polygon: square(20),
          elevation: 0,
          thickness: 0.3,
        }),
      ),
  ]
}

function scripted(
  id: string,
  size: [number, number, number],
  position: [number, number, number],
  fields: Record<string, unknown> & { manifest?: Record<string, unknown> } = {},
) {
  const { manifest, ...node } = fields
  const compiled = compiledSolid(size)
  return ItemNode.parse({
    id,
    name: id,
    parentId: 'building_a',
    position,
    source: scriptSource({
      ...compiled,
      manifest: GeometryArtifactManifest.parse({ ...compiled.manifest, ...manifest }),
    }),
    asset: {
      id,
      category: 'structure',
      name: id,
      thumbnail: '',
      src: artifactUrl(compiled.sha256),
      dimensions: size,
    },
    ...node,
  })
}

const face = (part: string, y: number, polygon: Square) => ({ part, y, polygon })

describe('near-coplanar faces', () => {
  const deckWithMarking = (gap: number, at: [number, number, number]) =>
    scripted('item_deck', [30, 1 + gap, 30], at, {
      transversal: 'structure',
      manifest: { surfaces: [face('deck', 1, square(15)), face('marking', 1 + gap, square(5))] },
    })

  test('the gap asked for grows with the square of the distance, up to 50 mm', () => {
    expect(requiredGapAt(150)).toBeCloseTo(0.0089, 3)
    expect(requiredGapAt(350)).toBeCloseTo(0.0487, 3)
    expect(requiredGapAt(900)).toBe(0.05)
  })

  test('a marking 30 mm over its deck is named on a tower, with both parts and what to do', () => {
    const issues = nearCoplanarIssues(scene(...tower(75), deckWithMarking(0.03, [0, 300, 0])))
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      severity: 'warning',
      nodeIds: ['item_deck'],
      details: { gapMeters: 0.03, overlapSquareMeters: 100, parts: ['marking', 'deck'] },
    })
    expect(issues[0]!.message).toContain('Cut the lower face')
  })

  test('the same stack is silent on a house, and with 60 mm between its faces', () => {
    expect(nearCoplanarIssues(scene(...tower(2), deckWithMarking(0.03, [0, 8, 0])))).toEqual([])
    expect(nearCoplanarIssues(scene(...tower(75), deckWithMarking(0.06, [0, 300, 0])))).toEqual([])
  })

  test('two slabs, and a platform on a slab, are read across nodes', () => {
    const terrace = SlabNode.parse({
      id: 'slab_terrace',
      parentId: 'level_74',
      polygon: square(6),
      elevation: 0.025,
    })
    const platform = scripted('item_platform', [4, 0.02, 4], [12, 0, 12], {
      parentId: 'level_74',
      manifest: { surfaces: [face('top', 0.02, square(2))] },
    })
    const issues = nearCoplanarIssues(scene(...tower(75), terrace, platform))
    expect(issues.map((issue) => issue.nodeIds)).toEqual([
      ['slab_terrace', 'slab_74'],
      ['item_platform', 'slab_74'],
    ])
  })

  test('a floor finish under a ceiling is seen from the room, not from afar', () => {
    const finish = SlabNode.parse({
      id: 'slab_finish',
      parentId: 'level_74',
      polygon: square(6),
      elevation: 0.02,
    })
    const ceiling = CeilingNode.parse({
      id: 'ceiling_a',
      parentId: 'level_74',
      polygon: square(8),
    })
    expect(nearCoplanarIssues(scene(...tower(75), finish))).toHaveLength(1)
    expect(nearCoplanarIssues(scene(...tower(75), finish, ceiling))).toEqual([])
  })

  test("a rim round a basin does not lie over the basin's water", () => {
    const pool = (shape?: object) =>
      scripted('item_pool', [12, 1, 12], [0, 300, 0], {
        transversal: 'structure',
        manifest: {
          surfaces: [face('rim', 1, square(6)), face('water', 0.97, square(5))],
          ...shape,
        },
      })
    const shape = {
      tolerance: 0.01,
      bands: [
        { y0: 0, y1: 0.97, polygons: [{ outer: square(6) }] },
        { y0: 0.97, y1: 1, polygons: [{ outer: square(6), holes: [square(5)] }] },
      ],
    }
    expect(nearCoplanarIssues(scene(...tower(75), pool()))).toHaveLength(1)
    expect(nearCoplanarIssues(scene(...tower(75), pool({ shape })))).toEqual([])
  })
})

describe('detached structure', () => {
  const truss = (id: string, x: number, y = 9, fields = {}) =>
    scripted(id, [2, 3, 1], [x, y, 0], { name: `Roof truss ${id}`, ...fields })

  test('a truss short of the slab edge is named with the gap; one that meets it is not', () => {
    const issues = detachedStructureIssues(
      scene(...tower(4), truss('item_short', 21.3), truss('item_joined', -21)),
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      severity: 'warning',
      nodeIds: ['item_short'],
      details: { loosePieces: 1, pieces: 1, gapMeters: 0.3 },
    })
    expect(issues[0]!.details.nearestNodeId).toStartWith('slab_')
  })

  test('a build split into objects joined only to each other is loose as a whole', () => {
    const issues = detachedStructureIssues(
      scene(...tower(4), truss('item_a', 21.3), truss('item_b', 23.3), truss('item_c', 25.3)),
    )
    expect(issues.map((issue) => [issue.nodeIds[0], issue.details.joinedOnlyTo])).toEqual([
      ['item_a', ['item_b']],
      ['item_b', ['item_a', 'item_c']],
      ['item_c', ['item_b']],
    ])
  })

  test('a chain of members carries as far as its last one, from a slab or the ground', () => {
    expect(
      detachedStructureIssues(
        scene(
          ...tower(4),
          truss('item_a', 21),
          truss('item_b', 23),
          truss('item_c', 25),
          truss('item_pylon', 60, 0),
        ),
      ),
    ).toEqual([])
  })

  test('a slab that only a linked storey shows still carries', () => {
    const nodes = scene(...tower(4, true), truss('item_high', 21, 11))
    expect(nodes.slab_3).toBeUndefined()
    expect(detachedStructureIssues(nodes)).toEqual([])
  })

  test('a loose member inside one object is counted apart from the joined ones', () => {
    const shape = {
      tolerance: 0.01,
      bands: [
        {
          y0: 0,
          y1: 3,
          polygons: [{ outer: square(0.5, [-1.5, 0]) }, { outer: square(0.5, [2, 0]) }],
        },
      ],
    }
    const issues = detachedStructureIssues(
      scene(
        ...tower(4),
        scripted('item_frame', [5, 3, 1], [22, 9, 0], {
          transversal: 'envelope',
          manifest: { shape },
        }),
      ),
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]!.details).toMatchObject({ loosePieces: 1, pieces: 2 })
    expect(issues[0]!.message).toContain('1 of the 2 separate pieces')
  })

  test('furniture and other objects off the building are not structure', () => {
    expect(
      detachedStructureIssues(
        scene(...tower(4), scripted('item_kite', [2, 1, 1], [40, 20, 0], { name: 'Kite' })),
      ),
    ).toEqual([])
  })
})
