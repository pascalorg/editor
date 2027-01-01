import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  ItemNode,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '../../schema'
import type { AgentToolCase, SceneGraph } from './cases'

/**
 * `lighting_facts`: a storey of three rooms 6 m square and 3 m high, repeated by a linked storey.
 * The lounge has a bare bulb, the gallery one downlight, the hall nothing. What a lamp reaches is
 * worked out by hand: a downlight 3 m up lights a disc under 2 m round it and neither the walls,
 * 3 m away, nor the ceiling.
 */

const SIDE = 6
const room = (x: number): [number, number][] => [
  [x, 0],
  [x + SIDE, 0],
  [x + SIDE, SIDE],
  [x, SIDE],
]

export function lamp(
  id: string,
  name: string,
  position: [number, number, number],
  light: Record<string, unknown> = {},
  fields: Record<string, unknown> = {},
) {
  return ItemNode.parse({
    id,
    name,
    parentId: 'level_a',
    position,
    asset: {
      id,
      category: 'lighting',
      name: 'Fitting',
      thumbnail: '',
      src: 'https://example.com/lamp.glb',
      dimensions: [0.2, 0.2, 0.2],
      interactive: {
        effects: [{ kind: 'light', color: '#ffffff', intensityRange: [0, 8], ...light }],
      },
    },
    ...fields,
  })
}

export const BULB = lamp('item_bulb', 'Bare bulb', [3, 2, 3])
export const DOWNLIGHT = lamp('item_down', 'Gallery downlight', [9, 3, 3])

export function litStorey(...more: AnyNode[]): SceneGraph {
  const rooms = ['lounge', 'gallery', 'hall'].map((name, at) => ({ name, at: at * SIDE }))
  const nodes: AnyNode[] = [
    SiteNode.parse({ id: 'site_a', children: ['building_a'] }),
    BuildingNode.parse({
      id: 'building_a',
      parentId: 'site_a',
      children: ['level_a', 'level_b'],
    }),
    LevelNode.parse({ id: 'level_a', parentId: 'building_a', level: 0, name: 'Low', height: 3 }),
    LevelNode.parse({
      id: 'level_b',
      parentId: 'building_a',
      level: 1,
      height: 3,
      instanceOf: { prototypeLevelId: 'level_a' },
    }),
    ...rooms.flatMap(({ name, at }) => {
      const polygon = room(at)
      return [
        ZoneNode.parse({
          id: `zone_${name}`,
          parentId: 'level_a',
          name: `${name[0]!.toUpperCase()}${name.slice(1)}`,
          polygon,
          spaceRole: 'room',
        }),
        SlabNode.parse({ id: `slab_${name}`, parentId: 'level_a', polygon, elevation: 0 }),
        CeilingNode.parse({ id: `ceiling_${name}`, parentId: 'level_a', polygon, height: 3 }),
        ...polygon.map((start, side) =>
          WallNode.parse({
            id: `wall_${name}_${side}`,
            parentId: 'level_a',
            start,
            end: polygon[(side + 1) % 4]!,
          }),
        ),
      ]
    }),
    ...more,
  ]
  const byId = Object.fromEntries(nodes.map((node) => [node.id, { ...node }])) as Record<
    string,
    AnyNode & { children?: string[] }
  >
  for (const node of Object.values(byId)) {
    const parent = node.parentId ? byId[node.parentId] : undefined
    if (parent && !parent.children?.includes(node.id))
      parent.children = [...(parent.children ?? []), node.id]
  }
  return { nodes: byId, rootNodeIds: ['site_a'] }
}

export const LIGHTING_FACTS_CASES: AgentToolCase[] = [
  {
    name: 'each room with its lamps, the one with none first, counted once more for the linked storey',
    tool: 'lighting_facts',
    scene: () => litStorey(BULB, DOWNLIGHT),
    input: {},
    readOnly: true,
    expect: {
      result: { lamps: { authored: 2, projected: 4, wide: 1, narrow: 1, beamFromWords: 1 } },
      contains: {
        rooms: [
          { id: 'zone_hall', lamps: 0, storeys: 2, concerns: ['unlit'] },
          { id: 'zone_lounge', lamps: 1, lampsProjected: 2, enclosed: true, concerns: [] },
          {
            id: 'zone_gallery',
            // Up to the 50 mm floor of the storey above.
            heightM: 2.95,
            beams: { wide: 0, narrow: 1 },
            concerns: ['narrow_beams', 'dark_ceiling', 'dark_walls', 'recolored'],
          },
        ],
        naming: [{ optic: 'recessed_downlight', kelvin: 3000 }],
      },
      mentions: ['1 of 3 indoor rooms have no lamp'],
      check: ({ rooms }) =>
        (rooms as { id: string }[])[0]!.id === 'zone_hall' ? [] : ['the unlit room is not first'],
    },
  },
  {
    name: 'one room by its name, with each lamp’s authored colour beside the one it is drawn in',
    tool: 'lighting_facts',
    scene: () => litStorey(BULB, DOWNLIGHT),
    input: { room: 'gallery' },
    readOnly: true,
    expect: {
      result: {
        rooms: [
          {
            id: 'zone_gallery',
            fixtures: [
              {
                name: 'Gallery downlight',
                nodeIds: ['item_down'],
                authoredColor: '#ffffff',
                optic: 'recessed_downlight',
                opticFrom: 'name',
                drawnKelvin: 3000,
                recolored: true,
              },
            ],
          },
        ],
      },
      absent: ['streetLights'],
    },
  },
  {
    name: 'a lamp whose name outdoes its model’s words, with what a new name would leave it with',
    tool: 'lighting_facts',
    scene: () => {
      const model = { ...(DOWNLIGHT as { asset: object }).asset, name: 'Recessed downlight' }
      return litStorey(lamp('item_sconce', 'Wall sconce', [3, 2, 3], {}, { asset: model }))
    },
    input: { room: 'lounge' },
    readOnly: true,
    expect: {
      result: {
        rooms: [
          {
            id: 'zone_lounge',
            fixtures: [
              {
                name: 'Wall sconce',
                optic: 'wall_washer_sconce',
                opticFrom: 'name',
                modelOptic: 'recessed_downlight',
              },
            ],
          },
        ],
      },
    },
  },
  {
    name: 'a room that is not there is refused with the ones that are',
    tool: 'lighting_facts',
    scene: () => litStorey(BULB),
    input: { room: 'Ballroom' },
    expect: { refusal: 'room_not_found', mentions: ['Ballroom', 'zone_hall'] },
  },
  {
    name: 'a level that is not there is refused with its id',
    tool: 'lighting_facts',
    scene: () => litStorey(BULB),
    input: { levelId: 'level_missing' },
    expect: { refusal: 'level_not_found', mentions: ['level_missing'] },
  },
]
