import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { renderVocabulary, VOCABULARY_PAGE } from '../../../../scripts/generate-vocabulary'
import { discoverReferenceCandidates } from '../contracts/reference-discovery'
import { EXISTING_REFERENCES, NON_REFERENCES } from '../contracts/reference-inventory'
import { BaseNode } from './base'
import { Binding, PlanBinding, Reference, ShowOnLevels, SurfaceBinding } from './intent'
import { BuildingNode } from './nodes/building'
import { ElementBaseShape, ElementTypeNode, ParamSpec } from './nodes/element'
import { LevelNode } from './nodes/level'
import { SiteNode } from './nodes/site'
import { StructuralGridNode } from './nodes/structural-grid'
import { UnitNode } from './nodes/unit'
import { ZoneNode } from './nodes/zone'
import { PortLink } from './port-link'
import { AnyNode, type AnyNodeOption, nodeKindsOf } from './types'
import { VOCABULARY } from './vocabulary'
import ratchet from './vocabulary-ratchet.json'

type Scope =
  | { prefix: string; shape: z.ZodRawShape; fields?: readonly string[] }
  | { module: string }

// One scope list, including future modules: adding their exported object/shape requires rows.
const SCOPES: readonly Scope[] = [
  { prefix: 'base', shape: BaseNode.shape },
  { prefix: 'element', shape: ElementBaseShape },
  { prefix: 'element-type', shape: ElementTypeNode.shape },
  { prefix: 'ParamSpec', shape: ParamSpec.shape, fields: ['scope'] },
  { prefix: 'site', shape: SiteNode.shape },
  { prefix: 'building', shape: BuildingNode.shape },
  { prefix: 'level', shape: LevelNode.shape },
  { prefix: 'structural-grid', shape: StructuralGridNode.shape },
  { prefix: 'zone', shape: ZoneNode.shape },
  { prefix: 'unit', shape: UnitNode.shape },
  { module: './intent.ts' },
  { prefix: 'PortLink', shape: PortLink.shape },
  { module: './common.ts' },
  { module: './common-traits.ts' },
]

async function scopedFields() {
  const fields = new Set<string>()
  const prefixes = new Set<string>()
  for (const scope of SCOPES) {
    if ('shape' in scope) {
      prefixes.add(scope.prefix)
      for (const field of Object.keys(scope.shape)) {
        if (scope.fields && !scope.fields.includes(field)) continue
        const owner = Object.hasOwn(BaseNode.shape, field) ? 'base' : scope.prefix
        fields.add(`${owner}.${field}`)
      }
      continue
    }
    const url = new URL(scope.module, import.meta.url)
    if (!existsSync(url)) continue
    const exports: Record<string, unknown> = await import(url.href)
    for (const [name, value] of Object.entries(exports)) {
      const shape = value instanceof z.ZodObject ? value.shape : value
      if (!shape || typeof shape !== 'object' || Array.isArray(shape)) continue
      const entries = Object.entries(shape)
      if (!entries.every(([, field]) => field instanceof z.ZodType)) continue
      prefixes.add(name)
      for (const [field] of entries) fields.add(`${name}.${field}`)
    }
  }
  return { fields, prefixes }
}

function referenceSpellings(schemas: readonly AnyNodeOption[] = AnyNode.options) {
  const spellings = new Set<string>()
  const unclassified: string[] = []
  for (const schema of schemas) {
    const paths = discoverReferenceCandidates(schema)
    const nonCanonical = new Set(
      discoverReferenceCandidates(
        schema,
        (owner, field) =>
          ((owner === Reference ||
            owner === Binding ||
            owner === SurfaceBinding ||
            owner === PortLink) &&
            field === 'target') ||
          (owner === SurfaceBinding && field === 'feature'),
        (candidate, path) => candidate === ShowOnLevels && path === 'showOnLevels',
      ),
    )
    for (const kind of nodeKindsOf(schema)) {
      const applies = (row: { kind: string }) => row.kind === '*' || row.kind === kind
      for (const path of paths) {
        const references = EXISTING_REFERENCES.filter((row) => applies(row) && row.path === path)
        const classified =
          references.length > 0 ||
          NON_REFERENCES.some((row) => applies(row) && row.path === path) ||
          EXISTING_REFERENCES.some((row) => applies(row) && row.dependents?.includes(path))
        if (!classified) {
          unclassified.push(`${kind}.${path}`)
          // Do not let a missing inventory row hide a new spelling from the ratchet.
          if (nonCanonical.has(path)) spellings.add(path)
        }
        if (
          nonCanonical.has(path) &&
          (references.some((row) => row.namespace === 'node') ||
            path === 'provenance.lineage.fromIds[]')
        )
          spellings.add(path)
      }
    }
  }
  return { spellings: [...spellings].sort(), unclassified }
}

function checkRatchet(name: keyof typeof ratchet, actual: number) {
  const stored = ratchet[name]
  if (actual > stored)
    throw new Error(
      `${name} rose from ${stored} to ${actual}. Remove or consolidate ${actual - stored} ${name}; ` +
        'do not raise vocabulary-ratchet.json. Once debt falls, lower that file to the measured count.',
    )
  if (actual < stored)
    throw new Error(
      `${name} fell from ${stored} to ${actual}. Lower ${name} in vocabulary-ratchet.json to ${actual} to lock in the improvement.`,
    )
}

describe('vocabulary', () => {
  test('every scoped field has exactly one implemented row', async () => {
    const problems: string[] = []
    const { fields, prefixes } = await scopedFields()
    for (const field of fields) {
      const rows = VOCABULARY.filter((row) => row.pascal === field)
      if (rows.length !== 1) problems.push(`${field}: expected one row, found ${rows.length}`)
      else if (rows[0]!.status === 'to-add')
        problems.push(`${field}: exists, promote its to-add row`)
    }
    for (const row of VOCABULARY) {
      const [prefix, field] = row.pascal.split('.')
      if (field && prefixes.has(prefix!) && row.status !== 'to-add' && !fields.has(row.pascal))
        problems.push(`${row.pascal}: stale row, scoped field no longer exists`)
    }
    expect(problems).toEqual([])
  })

  test('concepts are unique and each has one spelling', () => {
    const concepts = VOCABULARY.map((row) => row.concept.trim().toLowerCase())
    const spellings = VOCABULARY.map((row) => row.pascal.trim())
    expect(concepts.every(Boolean)).toBe(true)
    expect(spellings.every(Boolean)).toBe(true)
    expect(new Set(concepts).size).toBe(concepts.length)
    expect(new Set(spellings).size).toBe(spellings.length)
  })

  test('kept and to-fix rows explain their choice', () => {
    expect(
      VOCABULARY.filter(
        (row) => (row.status === 'kept' || row.status === 'to-fix') && !row.why?.trim(),
      ).map((row) => row.pascal),
    ).toEqual([])
  })

  test('every reference candidate across all core nodes has a classification', () => {
    expect(referenceSpellings().unclassified).toEqual([])
  })

  test('to-fix ratchet only falls and records every improvement', () => {
    checkRatchet('toFix', VOCABULARY.filter((row) => row.status === 'to-fix').length)
  })

  test('reference spelling ratchet only falls and records every improvement', () => {
    checkRatchet('referenceSpellings', referenceSpellings().spellings.length)
  })

  test.each([
    ['root', { strayId: z.string() }, 'strayId'],
    ['renamed ShowOnLevels', { floorIds: ShowOnLevels }, 'floorIds[]'],
    [
      'nested ShowOnLevels',
      { extra: z.object({ showOnLevels: ShowOnLevels }) },
      'extra.showOnLevels[]',
    ],
    ['array ShowOnLevels', { floorIds: z.array(ShowOnLevels) }, 'floorIds[][]'],
    ['array under canonical name', { showOnLevels: z.array(ShowOnLevels) }, 'showOnLevels[][]'],
    ['nested array', { extra: z.array(z.object({ strayId: z.string() })) }, 'extra[].strayId'],
    [
      'union',
      { extra: z.union([z.object({ strayId: z.string() }), z.object({ label: z.string() })]) },
      'extra.strayId',
    ],
    ['target outside shared shapes', { target: z.string() }, 'target'],
    [
      'copied ShowOnLevels shape',
      { showOnLevels: z.array(z.templateLiteral(['level_', z.string()])).optional() },
      'showOnLevels[]',
    ],
    [
      'copied levels beside a canonical union branch',
      { showOnLevels: z.union([ShowOnLevels, z.array(z.templateLiteral(['level_', z.string()]))]) },
      'showOnLevels[]',
    ],
    ['copied PortLink shape', { extra: z.object(PortLink.shape) }, 'extra.target'],
    ['copied Binding shape', { extra: z.object(Binding.shape) }, 'extra.target'],
    [
      'target beside a canonical union branch',
      { extra: z.union([Binding, z.object({ target: z.string() })]) },
      'extra.target',
    ],
  ] as const)('mutation: %s raises reference spellings and fails the gate', (_, fields, path) => {
    const result = referenceSpellings([
      ...AnyNode.options,
      SiteNode.extend({ ...fields, type: z.literal('site') }),
    ])
    expect(result.spellings).toContain(path)
    expect(result.spellings.length).toBe(ratchet.referenceSpellings + 1)
    expect(result.unclassified).toContain(`site.${path}`)
    expect(() => checkRatchet('referenceSpellings', result.spellings.length)).toThrow(
      'referenceSpellings rose from 53 to 54',
    )
  })

  test.each([
    ['PortLink', PortLink, ['extra.target']],
    ['Reference', Reference, ['extra.target']],
    ['Binding', Binding.optional(), ['extra.target']],
    ['SurfaceBinding', SurfaceBinding, ['extra.feature', 'extra.target']],
    ['PlanBinding', PlanBinding, ['extra.primary.target', 'extra.secondary.target']],
    ['nested bindings', z.array(Binding), ['extra[].target']],
  ] as const)(
    '%s references are canonical but still require classification',
    (_, schema, paths) => {
      const result = referenceSpellings([
        ...AnyNode.options,
        SiteNode.extend({ extra: schema, type: z.literal('site') }),
      ])
      for (const path of paths) {
        expect(result.spellings).not.toContain(path)
        expect(result.unclassified).toContain(`site.${path}`)
      }
      // Reference's other ID fields still count until classified in their own namespaces.
      const otherIds = schema === Reference ? ['extra.partId', 'extra.placementId'] : []
      expect(result.spellings).toEqual([...referenceSpellings().spellings, ...otherIds].sort())
    },
  )

  test('only the shared top-level showOnLevels field is exempt', () => {
    const result = referenceSpellings([
      ...AnyNode.options,
      SiteNode.extend({ showOnLevels: ShowOnLevels, type: z.literal('site') }),
    ])
    expect(result.spellings).toEqual(referenceSpellings().spellings)
    expect(result.unclassified).toContain('site.showOnLevels[]')
  })

  test('committed vocabulary page matches the generator', () => {
    expect(readFileSync(VOCABULARY_PAGE, 'utf8')).toBe(renderVocabulary())
  })
})
