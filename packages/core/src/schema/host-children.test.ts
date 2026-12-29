import { afterEach, describe, expect, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import { PORT_NODE_KINDS } from '../services/ports'
import useScene from '../store/use-scene'
import { authoredNodeSchemas, NODE_KINDS, NODE_REQUIRED_FIELDS } from './__fixtures__/node-fixtures'
import baseline from './__fixtures__/pre-host-children.json'
import { generateId } from './base'
import {
  compiledNodeParsersEnabled,
  enableCompiledNodeParsers,
  parseNode,
} from './compiled-node-parsers'
import { isElementNode } from './element-classes'
import { ColumnNode, LegacyColumnNode } from './nodes/column'
import { ElementTypeNode } from './nodes/element'
import { AnyNode } from './types'

const hosts = ['shelf', 'cabinet', 'cabinet-module', 'block', 'item', 'column'] as const
const schemas = authoredNodeSchemas()
const previous = useScene.getState()
const previousCompiled = compiledNodeParsersEnabled()
afterEach(() => {
  useScene.setState(previous)
  useScene.temporal.getState().clear()
  enableCompiledNodeParsers(previousCompiled)
})
globalThis.requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}

function node(kind: string) {
  return AnyNode.parse(schemas.get(kind)!.parse(NODE_REQUIRED_FIELDS[kind] ?? {}))
}
function load(nodes: Record<string, unknown>, rootId: string, current = false) {
  useScene
    .getState()
    .setScene(
      JSON.parse(JSON.stringify(nodes)),
      [rootId as AnyNode['id']],
      current ? familyVersionFields() : undefined,
    )
  return JSON.parse(JSON.stringify(useScene.getState().nodes))
}

const vents = ['box-vent', 'ridge-vent', 'eyebrow-vent', 'turbine-vent']
const roofMembers = new Set([
  'roof',
  'roof-segment',
  'downspout',
  'gutter',
  'cupola',
  'chimney',
  'solar-panel',
  'skylight',
  ...vents,
])
const members = new Set<string>([
  'stair',
  'stair-segment',
  'elevator',
  'wall',
  'door',
  'window',
  'column',
  'slab',
])
const services = new Set<string>(PORT_NODE_KINDS)
function currentService(saved: Record<string, unknown>) {
  const fields = { ...saved }
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'number') continue
    if (
      /diameter/i.test(name) ||
      /^(collar|supply|return)(Width|Height)$/.test(name) ||
      (String(saved.type).startsWith('duct-') &&
        saved.type !== 'duct-terminal' &&
        /^(width|height)2?$/.test(name))
    )
      fields[name] = value * 0.0254
  }
  return {
    ...fields,
    shapeSource: { kind: 'native', recipeId: saved.type },
    containedIn: null,
    params: {},
    slots: {},
    children: [],
    links: [],
  }
}

test('frozen pre-slice corpus covers every kind predating separators', () => {
  expect(baseline.map((n) => n.type).sort()).toEqual(
    [
      ...NODE_KINDS.filter(
        (kind) =>
          (!isElementNode({ type: kind }) ||
            services.has(kind) ||
            members.has(kind) ||
            roofMembers.has(kind)) &&
          kind !== 'element-type' &&
          kind !== 'separator' &&
          kind !== 'ramp' &&
          kind !== 'terrain-break' &&
          kind !== 'terrain-tile' &&
          kind !== 'floor-opening' &&
          kind !== 'fence-gate' &&
          kind !== 'fence-opening' &&
          kind !== 'beam' &&
          kind !== 'hedge' &&
          kind !== 'planting' &&
          kind !== 'tree' &&
          kind !== 'lawn' &&
          kind !== 'rock' &&
          kind !== 'robot',
      ),
      ...vents,
    ].sort(),
  )
})
test.each(baseline)(
  'pre-slice $type parses, saves and loads without changing existing fields',
  (saved) => {
    const vent = vents.includes(saved.type)
    const type = vent
      ? ElementTypeNode.parse({
          id: `element-type_${saved.type}`,
          bimClass: 'air-terminal',
          predefinedType: 'USERDEFINED',
          name: saved.type[0]!.toUpperCase() + saved.type.slice(1).replace('-', ' '),
          shapeSource: { kind: 'native', recipeId: saved.type },
        })
      : undefined
    const expected = roofMembers.has(saved.type)
      ? {
          ...saved,
          ...(type ? { type: 'roof-vent', typeId: type.id } : {}),
          ...(['solar-panel', 'skylight', 'chimney'].includes(saved.type) ? { slots: {} } : {}),
          children: [],
          params: {},
          containedIn: null,
          shapeSource: { kind: 'native', recipeId: saved.type },
          ...(['gutter', 'downspout'].includes(saved.type) ? { links: [] } : {}),
        }
      : services.has(saved.type)
        ? currentService(saved)
        : members.has(saved.type)
          ? {
              ...saved,
              ...(saved.type === 'wall' ? { links: [] } : {}),
              children: [],
              params: {},
              containedIn: null,
              shapeSource: { kind: 'native', recipeId: saved.type },
            }
          : saved
    const parsedExpected =
      saved.type === 'zone'
        ? { ...expected, boundarySeparatorIds: [], holes: [] }
        : saved.type === 'door' || saved.type === 'window'
          ? {
              ...expected,
              floorThresholdVersion: 1,
              ...(saved.type === 'door' ? { panicBarStyle: 'crossbar', panicBarRods: false } : {}),
            }
          : saved.type === 'fence'
            ? {
                ...expected,
                children: [],
                surfaceMode: 'auto',
                transitionMode: 'slope',
                transitionWidth: 0.8,
                picketSpacing: 0.27,
                patternDistribution: 'automatic',
                patternAlignment: 'center',
                patternCount: 4,
                patternRemainder: 'leave',
                picketWidth: 0.07,
                picketTop: 'flat',
                picketProfile: 'level',
                picketTopClearance: 0.2,
                picketVariation: 0.23,
                picketRailProjection: 0.001,
                picketRailCount: 2,
                infillPlacement: 'center',
              }
            : expected
    expect(
      JSON.parse(
        JSON.stringify(
          AnyNode.parse(
            roofMembers.has(saved.type) || services.has(saved.type) || members.has(saved.type)
              ? parsedExpected
              : saved,
          ),
        ),
      ),
    ).toEqual(parsedExpected)
    // Loading fills the schema defaults a stored node leaves out, nothing else.
    const graph = { [saved.id]: parsedExpected, ...(type ? { [type.id]: type } : {}) }
    expect(load({ [saved.id]: saved }, saved.id)).toEqual(graph)
    expect(load(graph, saved.id, true)).toEqual(graph)
  },
)

describe.each([false, true])('host children with compiled parsers = %s', (compiled) => {
  test.each(hosts)('%s accepts every built-in child id and an undeclared plugin id', (kind) => {
    enableCompiledNodeParsers(compiled)
    const host = node(kind)
    const children = [...baseline.map((n) => n.id), generateId('fixture:plugin')]
    const candidate = { ...host, children }
    expect(schemas.get(kind)!.parse(candidate)).toEqual(candidate)
    expect(AnyNode.parse(candidate)).toEqual(candidate)
    expect(parseNode(candidate)).toMatchObject({ success: true, data: candidate })
  })

  test.each(hosts)('legacy %s without children gains an empty array on load', (kind) => {
    enableCompiledNodeParsers(compiled)
    const host = node(kind)
    const legacy = { ...host } as Record<string, unknown>
    delete legacy.children
    expect(AnyNode.parse(legacy)).toEqual({ ...host, children: [] })
    expect(load({ [host.id]: legacy }, host.id)[host.id]).toEqual({ ...host, children: [] })
  })

  test.each(hosts)('%s load keeps unknown-kind children and their order', (kind) => {
    enableCompiledNodeParsers(compiled)
    const host = node(kind)
    const child = node('procedural-item')
    const foreign = {
      ...node('item'),
      id: generateId('fixture'),
      type: 'fixture:plugin',
      parentId: host.id,
    }
    const graph = {
      [host.id]: { ...host, children: [foreign.id, child.id] },
      [foreign.id]: foreign,
      [child.id]: { ...child, parentId: host.id },
    }
    const saved = JSON.parse(JSON.stringify(graph))
    if (kind === 'shelf') delete saved[host.id].rows
    expect(load(saved, host.id)).toEqual(graph)
  })
})

test.each(hosts)('%s still rejects malformed own ids and non-string children', (kind) => {
  const host = node(kind)
  for (const patch of [
    { id: 'wrong-prefix' },
    { children: [null] },
    { children: [42] },
    { children: {} },
  ]) {
    expect(AnyNode.safeParse({ ...host, ...patch }).success).toBe(false)
  }
})

test('block topology, shelf dimensions, cabinet compartments and item URLs remain validated', () => {
  for (const [kind, patch] of [
    [
      'block',
      {
        topology: {
          vertices: [],
          edges: [],
          faces: [{ id: 'face', vertexIds: ['missing', 'also-missing', 'third'] }],
        },
      },
    ],
    ['shelf', { width: -1 }],
    ['cabinet', { stack: [{ id: 'hob', type: 'cooktop-gas', cooktopLayout: 'induction-2zone' }] }],
    [
      'item',
      { asset: { ...(node('item') as { asset: object }).asset, src: 'javascript:alert(1)' } },
    ],
  ] as const) {
    expect(AnyNode.safeParse({ ...node(kind), ...patch }).success).toBe(false)
  }
})

test.each([
  ['shelf', 'procedural-item'],
  ['cabinet', 'item'],
])('%s hosting %s passes the core schema', (hostKind, childKind) => {
  const host = node(hostKind)
  const child = { ...node(childKind), parentId: host.id }
  const candidate = { ...host, children: [child.id] }
  expect(AnyNode.parse(candidate)).toEqual(candidate)
  expect(load({ [host.id]: candidate, [child.id]: child }, host.id)).toEqual({
    [host.id]: candidate,
    [child.id]: child,
  })
})

test.each([
  ['shelf', 'item'],
  ['block', 'item'],
  ['item', 'item'],
  ['item', 'procedural-item'],
  ['cabinet', 'cabinet'],
  ['cabinet', 'cabinet-module'],
  ['cabinet-module', 'cabinet'],
  ['cabinet-module', 'cabinet-module'],
])('previously accepted %s → %s still round-trips', (hostKind, childKind) => {
  const host = node(hostKind)
  const child = { ...node(childKind), parentId: host.id }
  const candidate = { ...host, children: [child.id] }
  expect(AnyNode.parse(candidate)).toEqual(candidate)
  const graph = { [host.id]: candidate, [child.id]: child }
  expect(load(graph, host.id)).toEqual(graph)
})

test('column children is now validated rather than discarded as an unknown field', () => {
  const legacySchema = LegacyColumnNode.omit({ children: true })
  const malformed = { ...node('column'), children: 42 }
  expect(legacySchema.safeParse(malformed).success).toBe(true)
  expect(ColumnNode.safeParse(malformed).success).toBe(false)
})
