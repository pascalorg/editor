import { scriptSource } from '../../lib/geometry-script-node'
import { type AnyNode, type CeilingNode, GeometryArtifactManifest, type LevelNode, ShelfNode } from '../../schema'
import { compiledSolid } from './add-object-cases'
import type { AgentToolCase, SceneGraph } from './cases'
import { at, HOSTED_CATALOG, hosted, hostScene, hosts, near, placed } from './place-items-cases'

/**
 * `place_items` on a ceiling and a shelf, and where items land on one another. What went wrong
 * first: scripted pendants hung their whole height too low, inside the dining table; a shelf took
 * no item; 41 items were accepted at one point without a word.
 */

/** A scripted ceiling object as the compiler leaves it: origined at its top, its body below. */
const scriptedCeiling = (id: string, [w, h, d]: [number, number, number], recessed = false) => {
  const solid = compiledSolid([w, h, d], 'ceiling')
  return {
    ...hosted(id, [w, h, d], 'ceiling'),
    recessed,
    script: scriptSource({
      ...solid,
      manifest: GeometryArtifactManifest.parse({
        ...solid.manifest,
        bounds: { min: [-w / 2, -h, -d / 2], max: [w / 2, 0, d / 2] },
      }),
    }),
  }
}
const ceilingScripts = {
  activeLevelId: null,
  catalog: [
    ...HOSTED_CATALOG,
    scriptedCeiling('woven-pendant', [0.6, 1.1, 0.6]),
    scriptedCeiling('downlight', [0.1, 0.08, 0.1], true),
  ],
}

/** The host scene with a bookcase of four boards, 1 × 0.35 m, at (3, 2), turned 90°. */
export function shelfScene(): SceneGraph {
  const scene = hostScene()
  const shelf = ShelfNode.parse({
    id: 'shelf_books',
    parentId: 'level_h',
    name: 'Bookcase',
    position: [3, 0, 2],
    rotation: [0, Math.PI / 2, 0],
    style: 'bookshelf',
    width: 1,
    depth: 0.35,
    height: 1.8,
    rows: 3,
    withBottom: true,
  })
  const level = scene.nodes.level_h as LevelNode
  return {
    ...scene,
    nodes: {
      ...scene.nodes,
      [shelf.id]: shelf,
      level_h: { ...level, children: [...level.children, shelf.id] },
    },
  }
}

export const PLACE_ITEMS_HOST_CASES: AgentToolCase[] = [
  {
    name: 'a scripted pendant hangs from its top, not its height below the ceiling',
    tool: 'place_items',
    scene: hostScene,
    input: {
      items: [
        { assetId: 'woven-pendant', targetNodeId: 'ceiling_room', x: 2, z: 2 },
        { assetId: 'downlight', targetNodeId: 'ceiling_room', x: 5, z: 4, y: 1 },
      ],
    },
    context: ceilingScripts,
    expect: {
      result: { ok: true },
      check: (_result, nodes) => [
        ...at(placed(nodes, 'woven-pendant'), [2, 0, 2], 'pendant'),
        ...at(placed(nodes, 'downlight'), [5, 0, 4], 'recessed downlight'),
      ],
    },
  },
  {
    name: 'a scripted pendant hangs from a vault by its top too',
    tool: 'place_items',
    scene: hostScene,
    input: { items: [{ assetId: 'woven-pendant', targetNodeId: 'item_porch', x: 4.5, z: 3 }] },
    context: ceilingScripts,
    expect: {
      result: { ok: true },
      check: (_result, nodes) => at(placed(nodes, 'woven-pendant'), [0.5, 2.65, 0], 'pendant'),
    },
  },
  {
    name: 'a height on a ceiling is that of the bottom above the floor, never above the seat',
    tool: 'place_items',
    scene: () => {
      const scene = hostScene()
      const ceiling = { ...(scene.nodes.ceiling_room as CeilingNode), height: 2.61 }
      return { ...scene, nodes: { ...scene.nodes, ceiling_room: ceiling } }
    },
    input: {
      items: [
        // The ceiling is drawn at 2.6 m: bottoms at 1.4 m are 1.2 m below it.
        { assetId: 'woven-pendant', targetNodeId: 'ceiling_room', x: 2, z: 2, y: 1.4 },
        { assetId: 'pendant', targetNodeId: 'ceiling_room', x: 5, z: 4, y: 2.6 },
      ],
    },
    context: ceilingScripts,
    expect: {
      result: { ok: true },
      check: (_result, nodes) => [
        ...at(placed(nodes, 'woven-pendant'), [2, -0.1, 2], 'scripted pendant'),
        ...at(placed(nodes, 'pendant'), [5, -0.5, 4], 'catalog pendant'),
      ],
    },
  },
  {
    name: 'a shelf holds items on the board nearest the height given, else its top one',
    tool: 'place_items',
    scene: shelfScene,
    input: {
      items: [
        { assetId: 'table-lamp', targetNodeId: 'shelf_books', x: 3, z: 2.3, y: 1.2, rotation: 90 },
        { assetId: 'sconce', targetNodeId: 'shelf_books', x: 3, z: 2 },
      ],
    },
    context: hosts,
    expect: {
      result: { ok: true },
      contains: {
        items: [
          { ok: true, hostId: 'shelf_books', restingOn: 'board 3 of 4' },
          { ok: true, hostId: 'shelf_books', restingOn: 'board 4 of 4' },
        ],
      },
      check: (result, nodes) => {
        const lamp = placed(nodes, 'table-lamp')
        const shelf = nodes.shelf_books as ShelfNode
        return [
          ...at(lamp, [-0.3, 1.24, 0], 'lamp'),
          ...at(placed(nodes, 'sconce'), [0, 1.84, 0], 'sconce'),
          ...(near(lamp?.rotation[1], 0) ? [] : [`lamp turned ${lamp?.rotation[1]}`]),
          ...(lamp && shelf.children.includes(lamp.id) ? [] : ['the shelf does not hold the lamp']),
          ...(result.warnings === undefined ? [] : ['items apart are said to be stacked']),
        ]
      },
    },
  },
  {
    name: 'a point past the edge of a shelf is refused with its boards',
    tool: 'place_items',
    scene: shelfScene,
    // 0.4 m along x is within the 1 m width of an unturned shelf, past the depth of this turned one.
    input: { items: [{ assetId: 'table-lamp', targetNodeId: 'shelf_books', x: 3.4, z: 2 }] },
    context: hosts,
    expect: {
      result: { ok: false },
      contains: { items: [{ ok: false, code: 'outside_host' }] },
      mentions: ['shelf_books', '0.35 m'],
    },
  },
  {
    name: 'items at one point of a host are placed and said, with one already there',
    tool: 'place_items',
    scene: hostScene,
    input: {
      items: [
        { assetId: 'wool-rug', x: 5, z: 4 },
        { assetId: 'wardrobe', x: 5, z: 4 },
        { assetId: 'table-lamp', targetNodeId: 'item_nightstand', x: 1, z: 4.01 },
        { assetId: 'bench', x: 3, z: 2 },
        { assetId: 'bench', x: 3.01, z: 2 },
        { assetId: 'bench', x: 3, z: 3 },
        { assetId: 'art', targetNodeId: 'wall_south', x: 1, z: 0.4, y: 1.2 },
        { assetId: 'art', targetNodeId: 'wall_south', x: 1, z: -0.4, y: 1.2 },
      ],
    },
    context: { ...hosts, catalog: [...HOSTED_CATALOG, hosted('wool-rug', [2, 0.02, 1.5])] },
    expect: {
      result: { ok: true },
      mentions: ['see warnings', 'item_vase'],
      check: (result) => {
        const warnings = (result.warnings ?? []) as { code: string; itemIds: string[] }[]
        return warnings.length === 2 &&
          warnings.every((w) => w.code === 'items_stacked' && w.itemIds.length === 2)
          ? []
          : [`warnings: ${JSON.stringify(warnings)}`]
      },
    },
  },
]
