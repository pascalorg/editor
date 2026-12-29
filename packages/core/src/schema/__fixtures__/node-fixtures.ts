import { z } from 'zod'
import { encodeTerrainField } from '../../lib/terrain-codec'
import { createTerrainField } from '../../lib/terrain-field'
import { shelfRecipe } from '../../procedural-items/fixtures'
import { constructionBranch, isConstructionPipe } from '../construction'
import { FREE_ELEMENT_CLASSES } from '../element-classes'
import * as schema from '../index'
import { AnyNode, type AnyNodeType, nodeKindsOf } from '../types'

/**
 * Minimal valid instances of every node kind, built from the kinds' own
 * schemas. Shared by the `AnyNode` contract test, the compiled-parser parity
 * test, and the schema bench so all three cover the same kinds without
 * three copies of the table drifting apart.
 */

/** Fields a kind requires beyond the defaults its own schema fills in. */
export const NODE_REQUIRED_FIELDS: Record<string, Record<string, unknown>> = {
  'roof-vent': {
    type: 'roof-vent',
    shapeSource: { kind: 'native', recipeId: 'box-vent' },
    containedIn: null,
  },
  element: { bimClass: 'building-element-proxy', containedIn: null },
  'element-type': { bimClass: 'column', shapeSource: { kind: 'none' } },
  beam: { start: [0, 0], end: [4, 0] },
  'terrain-break': {
    parentId: 'site_terrain',
    line: [[-15, 0], [15, 0]],
    kind: 'cliff',
    left: 2,
    right: 'ground',
  },
  'terrain-tile': {
    ix: 0,
    iz: 0,
    heights: encodeTerrainField(createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })).heights,
  },
  ceiling: {
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  },
  'duct-segment': {
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  },
  fence: { start: [0, 0], end: [4, 0] },
  'floor-opening': {
    polygon: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
  },
  guide: { url: 'asset://guide.png' },
  hedge: {
    path: [
      [0, 0],
      [4, 0],
    ],
  },
  item: {
    asset: {
      id: 'asset-1',
      category: 'furniture',
      name: 'Chair',
      thumbnail: 'asset://chair.png',
      src: 'asset://chair.glb',
    },
  },
  lawn: {
    outline: [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ],
  },
  lineset: {
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  },
  'liquid-line': {
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  },
  measurement: {
    measurement: {
      kind: 'distance',
      points: [
        [0, 0, 0],
        [1, 0, 0],
      ],
    },
  },
  'pipe-segment': {
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  },
  planting: { area: 4 },
  'procedural-item': { recipe: shelfRecipe },
  rock: {
    polygon: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ],
  },
  ramp: {
    start: [0, 0],
    segments: [{ type: 'line', end: [10, 0] }],
    endHeight: -1,
  },
  slab: {
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  },
  separator: { start: [0, 0], end: [4, 0] },
  wall: { start: [0, 0], end: [4, 0] },
  zone: {
    name: 'Kitchen',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  },
}

for (const kind of FREE_ELEMENT_CLASSES)
  NODE_REQUIRED_FIELDS[kind] = { type: kind, id: `${kind}_fixture`, containedIn: null }

/** Every kind `AnyNode` discriminates on. */
export const NODE_KINDS: AnyNodeType[] = AnyNode.options.flatMap(nodeKindsOf)

/** A node schema as authored — discriminator still wrapped by `nodeType()`. */
export type AuthoredNodeSchema = z.ZodObject<
  { type: z.ZodDefault<z.ZodLiteral<string>> | z.ZodEnum } & z.core.$ZodLooseShape
>

export function isAuthoredNodeSchema(value: unknown): value is AuthoredNodeSchema {
  if (!(value instanceof z.ZodObject)) return false
  const discriminator = (value.shape as Record<string, unknown>).type
  return (
    discriminator instanceof z.ZodEnum ||
    (discriminator instanceof z.ZodDefault && discriminator.unwrap() instanceof z.ZodLiteral)
  )
}

let authored: Map<string, AuthoredNodeSchema> | undefined

/** kind → the per-kind schema the package exports, keyed off its own default. */
export function authoredNodeSchemas(): Map<string, AuthoredNodeSchema> {
  if (authored) return authored

  authored = new Map()
  for (const exported of Object.values(schema) as unknown[]) {
    if (exported instanceof z.ZodPipe && isConstructionPipe(exported)) {
      const input = NODE_REQUIRED_FIELDS[exported.slug]
      authored.set(exported.slug, constructionBranch(exported, input) as AuthoredNodeSchema)
      continue
    }
    if (!isAuthoredNodeSchema(exported)) continue
    const discriminator = exported.shape.type
    if (discriminator instanceof z.ZodEnum) {
      for (const kind of discriminator.options) authored.set(String(kind), exported)
    } else {
      const kind = discriminator.unwrap().value
      const input = NODE_REQUIRED_FIELDS[kind]
      if (!input?.shapeSource || exported.safeParse(input).success) authored.set(kind, exported)
    }
  }
  return authored
}

let fixtures: Map<AnyNodeType, Record<string, unknown>> | undefined

/**
 * kind → a minimal valid node with every schema default materialized.
 *
 * Always parsed through the raw authored schema, which `z.compile` leaves
 * untouched (it returns a clone), so the fixtures are an interpreted baseline
 * regardless of whether compiled parsers are enabled.
 */
export function nodeFixtures(): Map<AnyNodeType, Record<string, unknown>> {
  if (fixtures) return fixtures

  const schemas = authoredNodeSchemas()
  fixtures = new Map()
  for (const kind of NODE_KINDS) {
    const perKind = schemas.get(kind)
    if (!perKind) throw new Error(`no per-kind schema exported for "${kind}"`)

    const parsed = perKind.safeParse({ ...NODE_REQUIRED_FIELDS[kind] })
    if (!parsed.success) {
      throw new Error(
        `fixture for "${kind}" does not satisfy its own schema: ${parsed.error.message}`,
      )
    }
    fixtures.set(kind, parsed.data as Record<string, unknown>)
  }
  return fixtures
}
