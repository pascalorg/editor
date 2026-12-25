import { afterEach, expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { FAMILY_VERSIONS } from '../ingress/family-versions'
import { normalizeIncomingNode, normalizeScene } from '../ingress/normalize-scene'
import {
  getInspectorExtensions,
  getSelectableKinds,
  kindsWithBakePolicy,
  kindsWithFloorplanScope,
  loadPlugin,
  nodeRegistry,
  registerNode,
} from '../registry/registry'
import type { AnyNodeDefinition } from '../registry/types'
import { nodeFixtures } from './__fixtures__/node-fixtures'
import { elementBaseKind } from './element-base-kinds'
import {
  bimClassOf,
  ELEMENT_CLASSES,
  elementTypeFor,
  FREE_ELEMENT_CLASSES,
  HELD_ELEMENT_CLASSES,
  isElementNode,
} from './element-classes'
import { BuildingNode } from './nodes/building'
import { ClassElementNode, ElementNode } from './nodes/element'
import { ANY_NODE_KINDS, AnyNode, nodeKindsOf } from './types'

const restore = nodeRegistry._snapshot()
afterEach(restore)
const definition: AnyNodeDefinition = {
  kind: 'element',
  schemaVersion: 3,
  schema: ElementNode,
  classKinds: { kinds: FREE_ELEMENT_CLASSES, schema: ClassElementNode },
  category: 'structure',
  defaults: () => ({ bimClass: 'building-element-proxy', containedIn: null }),
  capabilities: { selectable: {} },
}

test('all classes have one canonical spelling; legacy family schemas remain disjoint', () => {
  expect(FREE_ELEMENT_CLASSES).toHaveLength(112)
  expect(HELD_ELEMENT_CLASSES).toHaveLength(13)
  const regularKinds = AnyNode.options
    .filter((schema) => schema !== ClassElementNode)
    .flatMap(nodeKindsOf)
  for (const kind of FREE_ELEMENT_CLASSES) expect(regularKinds).not.toContain(kind)
  for (const bimClass of Object.keys(ELEMENT_CLASSES) as (keyof typeof ELEMENT_CLASSES)[]) {
    const type = elementTypeFor(bimClass)
    const candidate = {
      id: `${type}_test`,
      type,
      containedIn: null,
      ...(type === definition.kind ? { bimClass } : {}),
    }
    const node = normalizeIncomingNode(candidate)
    expect(isElementNode(node)).toBe(true)
    if (!isElementNode(node)) throw new Error('Expected element')
    expect(bimClassOf(node)).toBe(bimClass)
    expect('bimClass' in node).toBe(type === definition.kind)
    if (FREE_ELEMENT_CLASSES.includes(bimClass as never))
      expect(
        ElementNode.safeParse({ ...candidate, id: 'element_old', type: 'element' }).success,
      ).toBe(false)
  }
  for (const type of HELD_ELEMENT_CLASSES)
    expect(isElementNode({ type })).toBe(!!elementBaseKind(type))
  expect(isElementNode(undefined)).toBe(false)
})

test('registry dispatches each kind, caches refined class views and registers systems once', () => {
  nodeRegistry._reset()
  for (const schema of AnyNode.options) {
    if (schema === ClassElementNode) continue
    const kind = nodeKindsOf(schema)[0]!
    registerNode(
      kind === definition.kind
        ? definition
        : {
            ...definition,
            kind,
            schema,
            classKinds: undefined,
            elementBase: Boolean(elementBaseKind(kind)),
            schemaVersion: elementBaseKind(kind)?.version ?? definition.schemaVersion,
          },
    )
  }
  const fixtures = nodeFixtures()
  for (const kind of ANY_NODE_KINDS) {
    const view = nodeRegistry.get(kind)!
    expect(nodeRegistry.has(kind)).toBe(true)
    expect(view.schema.safeParse(fixtures.get(kind as AnyNode['type'])).success, kind).toBe(true)
    const other = kind === 'pump' ? 'fan' : 'pump'
    expect(view.schema.safeParse(fixtures.get(other)).success, kind).toBe(false)
    expect(nodeRegistry.get(kind)).toBe(view)
  }
  expect(
    nodeRegistry.get('pump')!.schema.safeParse({ ...fixtures.get('pump'), parentId: 'missing' })
      .success,
  ).toBe(false)
  expect([...nodeRegistry.entries()]).toHaveLength(61)
  expect(nodeRegistry.size).toBe(61)
  expect(nodeRegistry.schemas()).toHaveLength(62)
  expect(new Set(nodeRegistry.schemas()).size).toBe(62)
  expect([...nodeRegistry.kindEntries()]).toHaveLength(173)
  for (const kind of FREE_ELEMENT_CLASSES) {
    expect(getSelectableKinds()).toContain(kind)
    expect(kindsWithFloorplanScope('level')).toContain(kind)
    expect(kindsWithBakePolicy('static')).toContain(kind)
  }
  registerNode({ ...definition, category: 'utility' })
  expect(nodeRegistry.get('pump')!.category).toBe('utility')
})

test('reserved class collisions fail through direct and plugin registration in every mode', async () => {
  const previous = process.env.NODE_ENV
  try {
    for (const mode of ['test', 'production']) {
      process.env.NODE_ENV = mode
      nodeRegistry._reset()
      const collision = { ...definition, kind: 'pump' }
      expect(() => registerNode(collision)).toThrow('reserved element class')
      await expect(
        loadPlugin({ id: 'test:collision', apiVersion: 1, nodes: [collision] }),
      ).rejects.toThrow('reserved element class')
      expect(nodeRegistry.size).toBe(0)
    }
  } finally {
    process.env.NODE_ENV = previous
  }
})

test('version 2 upgrades preserve identities, root order and shape migration; current reload is stable', () => {
  const source = {
    nodes: Object.fromEntries(
      ['pump', 'column', 'building-element-proxy'].map((bimClass) => {
        const node = {
          id: `element_${bimClass}`,
          type: 'element',
          bimClass,
          containedIn: null,
          parentId: null,
          shape: { kind: 'none' },
        }
        return [node.id, node]
      }),
    ),
    rootNodeIds: ['element_column', 'element_pump', 'element_building-element-proxy'],
  }
  const before = JSON.stringify(source)
  const upgraded = normalizeScene(source, { strict: true }).scene
  expect(upgraded.nodes.element_pump).toMatchObject({
    id: 'element_pump',
    type: 'pump',
    shapeSource: { kind: 'none' },
  })
  expect(upgraded.nodes.element_pump).not.toHaveProperty('bimClass')
  expect(upgraded.nodes.element_column).toMatchObject({ type: 'column', id: 'element_column' })
  expect(upgraded.nodes.element_column).not.toHaveProperty('bimClass')
  expect(upgraded.rootNodeIds).toEqual(source.rootNodeIds)
  expect(upgraded.familyVersions).toEqual({
    'procedural-item': 2,
    dormer: 5,
    'duct-fitting': 5,
    'duct-segment': 4,
    'duct-terminal': 4,
    'hvac-equipment': 4,
    lineset: 3,
    'liquid-line': 3,
    'pipe-fitting': 4,
    'pipe-segment': 4,
    'pipe-trap': 4,
    site: 2,
    element: 7,
    shelf: 3,
    'roof-vent': 1,
    cupola: 6,
    'solar-panel': 3,
    chimney: 3,
    roof: 5,
    'roof-segment': 8,
    gutter: 6,
    downspout: 4,
    skylight: 3,
    'element-type': 4,
    wall: 13,
    door: 3,
    window: 5,
    column: 4,
    slab: 2,
    beam: 2,
    'structural-grid': 2,
    block: 6,
    elevator: 3,
    stair: 3,
    'stair-segment': 3,
    item: 3,
    robot: 2,
    spawn: 2,
  })
  expect(JSON.stringify(source)).toBe(before)
  const reloaded = normalizeScene(JSON.parse(JSON.stringify(upgraded)), { strict: true }).scene
  expect(reloaded).toEqual(upgraded)
  expect(normalizeScene(upgraded).scene).toBe(upgraded)
})

test('class-only documents validate references and newly authored saves carry the version', () => {
  const doc = new SceneDocument()
  const pump = ClassElementNode.parse({ id: 'pump_one', type: 'pump', containedIn: null })
  doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.createNode(pump))
  expect(() =>
    doc.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(pump.id, { typeId: 'element-type_missing' }),
    ),
  ).toThrow('Missing element type')
  const saved = doc.snapshot()
  expect(saved.familyVersions).toEqual({
    'procedural-item': 2,
    dormer: 5,
    'duct-fitting': 5,
    'duct-segment': 4,
    'duct-terminal': 4,
    'hvac-equipment': 4,
    lineset: 3,
    'liquid-line': 3,
    'pipe-fitting': 4,
    'pipe-segment': 4,
    'pipe-trap': 4,
    site: 2,
    element: 7,
    shelf: 3,
    'roof-vent': 1,
    cupola: 6,
    'solar-panel': 3,
    chimney: 3,
    roof: 5,
    'roof-segment': 8,
    gutter: 6,
    downspout: 4,
    skylight: 3,
    'element-type': 4,
    wall: 13,
    door: 3,
    window: 5,
    column: 4,
    slab: 2,
    beam: 2,
    'structural-grid': 2,
    block: 6,
    elevator: 3,
    stair: 3,
    'stair-segment': 3,
    item: 3,
    robot: 2,
    spawn: 2,
  })
  expect(new SceneDocument(JSON.parse(JSON.stringify(saved))).snapshot()).toEqual(saved)
  doc.history.undo()
  expect(doc.hasElements()).toBe(false)
  doc.history.redo()
  expect(doc.hasElements()).toBe(true)
})

test('unrelated plugin registration retains class view identity and element inspector extensions', async () => {
  nodeRegistry._reset()
  registerNode(definition)
  const views = FREE_ELEMENT_CLASSES.map((kind) => nodeRegistry.get(kind))
  const extension = { id: 'test:element-panel', kinds: ['element'], component: () => null }
  await loadPlugin({
    id: 'test:unrelated',
    apiVersion: 1,
    nodes: [{ ...definition, kind: 'test:unrelated', classKinds: undefined }],
    inspectorExtensions: [extension],
  })
  for (const [index, kind] of FREE_ELEMENT_CLASSES.entries()) {
    expect(nodeRegistry.get(kind)).toBe(views[index])
    expect(getInspectorExtensions(kind)).toContain(extension)
  }
  registerNode({ ...definition, category: 'utility' })
  expect(nodeRegistry.get('pump')).not.toBe(views[FREE_ELEMENT_CLASSES.indexOf('pump')])
})

test('class writes reject stray bimClass and export class from the discriminator', () => {
  const pump = ClassElementNode.parse({ id: 'pump_clean', type: 'pump', containedIn: null })
  const doc = new SceneDocument()
  for (const bimClass of ['fan', 'column']) {
    const leaked = { ...pump, bimClass }
    expect(ClassElementNode.safeParse(leaked).success).toBe(false)
    expect(() =>
      doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.createNode(leaked as never)),
    ).toThrow()
    expect(bimClassOf(leaked as never)).toBe('pump')
  }
  expect(bimClassOf({ ...pump, bimClass: undefined })).toBe('pump')
})

test('class-named nodes use their element family for future upgrades and quarantine retries', () => {
  const pump = ClassElementNode.parse({ id: 'pump_upgrade', type: 'pump', containedIn: null })
  const source = {
    nodes: { [pump.id]: pump },
    rootNodeIds: [pump.id],
    familyVersions: { element: 3 },
  }
  const options = {
    versions: { ...FAMILY_VERSIONS, element: 4 },
    upgraders: [
      {
        kind: 'element' as const,
        from: 3,
        to: 4,
        upgrade: (node: Record<string, unknown>) => ({ ...node, name: 'Upgraded pump' }),
      },
    ],
  }
  const upgraded = normalizeScene(source, options).scene
  expect(upgraded.nodes[pump.id]).toMatchObject({ name: 'Upgraded pump' })
  const held = normalizeScene(source, {
    ...options,
    upgraders: [
      {
        ...options.upgraders[0]!,
        upgrade: () => {
          throw new Error('bad pump')
        },
      },
    ],
    strict: false,
  }).scene
  expect(held.quarantine?.versions[pump.id]).toBe(3)
  expect(normalizeScene(held, options).scene).toEqual(upgraded)
  const malformed = {
    ...source,
    nodes: {},
    quarantine: {
      nodes: { [pump.id]: { ...pump, containedIn: 'missing' } },
      versions: { [pump.id]: 3 },
      links: { [pump.id]: { parentId: null, index: 0 } },
      rootNodeIds: [pump.id],
    },
  }
  expect(normalizeScene(malformed, { strict: false }).scene.quarantine?.nodes[pump.id]).toEqual(
    malformed.quarantine.nodes[pump.id],
  )
})

test('subset classKinds updates invalidate all old views and expose only advertised kinds', async () => {
  nodeRegistry._reset()
  registerNode({ ...definition, classKinds: { kinds: ['pump'], schema: ClassElementNode } })
  const pump = nodeRegistry.get('pump')
  expect(pump?.category).toBe('structure')
  expect(nodeRegistry.get('fan')).toBeUndefined()
  expect([...nodeRegistry.kindEntries()].map(([kind]) => kind)).toEqual(['element', 'pump'])
  await loadPlugin({
    id: 'test:subset',
    apiVersion: 1,
    nodes: [
      {
        ...definition,
        category: 'utility',
        classKinds: { kinds: ['fan'], schema: ClassElementNode },
      },
    ],
  })
  const fan = nodeRegistry.get('fan')
  expect(fan?.category).toBe('utility')
  expect(nodeRegistry.get('pump')).toBeUndefined()
  expect([...nodeRegistry.kindEntries()].map(([kind]) => kind)).toEqual(['element', 'fan'])
  registerNode({ ...definition, classKinds: { kinds: ['fan', 'pump'], schema: ClassElementNode } })
  expect(nodeRegistry.get('fan')).not.toBe(fan)
  expect(nodeRegistry.get('fan')?.category).toBe('structure')
  expect(nodeRegistry.get('pump')).not.toBe(pump)
  registerNode({ ...definition, classKinds: undefined })
  expect(nodeRegistry.get('fan')).toBeUndefined()
  expect(nodeRegistry.get('pump')).toBeUndefined()
})

test('buildings accept existing child prefixes and free element classes only', () => {
  const children = [
    'level_one',
    'elevator_one',
    'unit_one',
    'element_legacy',
    ...FREE_ELEMENT_CLASSES.map((kind) => `${kind}_child`),
  ]
  expect(BuildingNode.parse({ children }).children).toEqual(children)
  for (const id of [
    'arbitrary',
    'tree_plugin',
    'trees:tree_plugin',
    'pump',
    'pumpish_child',
    'building-element-proxy_child',
    ...HELD_ELEMENT_CLASSES.map((kind) => `${kind}_child`),
  ]) {
    expect(BuildingNode.safeParse({ children: [id] }).success, id).toBe(false)
  }
})
