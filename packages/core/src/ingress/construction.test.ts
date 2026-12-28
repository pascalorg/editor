import { expect, test } from 'bun:test'
import { z } from 'zod'
import { discoverReferenceCandidates } from '../contracts/reference-discovery'
import {
  cutOpening,
  defineElementType,
  placeElement,
  SceneDocument,
  updateElementType,
} from '../document'
import { verticalMembership } from '../intent/vertical-levels'
import { resolveElementTransform } from '../lib/element-transform'
import { assertValidDefinition, nodeRegistry } from '../registry/registry'
import { cloneNodesInto } from '../registry/subtree'
import type { AnyNodeDefinition } from '../registry/types'
import { CabinetModuleNode, CabinetNode } from '../schema'
import { compiledNodeSchema, enableCompiledNodeParsers } from '../schema/compiled-node-parsers'
import { constructionBranch, constructionPipe, isConstructionPipe } from '../schema/construction'
import {
  ELEMENT_ACTIVATIONS,
  ELEMENT_BASE_KINDS,
  elementBaseKinds,
  nativeKindFor,
} from '../schema/element-base-kinds'
import { bimClassOf, isElementIn } from '../schema/element-classes'
import { LegacyCupolaNode } from '../schema/nodes/cupola'
import { DormerNode } from '../schema/nodes/dormer'
import { ElementNode, ElementTypeNode } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { PipeSegmentNode } from '../schema/nodes/pipe-segment'
import { LegacyRoofNode } from '../schema/nodes/roof'
import { LegacyRoofSegmentNode } from '../schema/nodes/roof-segment'
import { LegacySkylightNode } from '../schema/nodes/skylight'
import { LegacySlabNode } from '../schema/nodes/slab'
import { LegacyWallNode, WallNode } from '../schema/nodes/wall'
import { WindowNode } from '../schema/nodes/window'
import { type AnyNode, nodeKindsOf, nodeUnion } from '../schema/types'
import { cloneSceneGraph, forkSceneGraph, type SceneGraph } from '../utils/clone-scene-graph'
import { constructionProfile, upgradeNative } from './construction'
import { activationVersions, RETIRED_VENT_VERSIONS } from './family-versions'
import {
  BASELINE_FAMILY_VERSIONS,
  FAMILY_VERSIONS,
  familyVersionFields,
  familyVersionsCurrent,
  NewerSceneVersionError,
  normalizeScene,
  type StoredScene,
  upgradeFamilies,
} from './normalize-scene'

const levelId = 'level_ground'
const kinds = elementBaseKinds('slab', 'window', 'wall')
const options = { elementBase: kinds, strict: true }
const profile = constructionProfile(kinds)
const marker = (recipeId: string) => ({ kind: 'native', recipeId })
const native = LegacySlabNode.parse({
  id: 'slab_floor',
  parentId: levelId,
  polygon: [
    [0, 0],
    [2, 0],
    [0, 2],
  ],
})
const type = ElementTypeNode.parse({
  id: 'element-type_floor',
  bimClass: 'slab',
  shapeSource: { kind: 'recipe', recipeId: 'box', version: 1 },
})
const general = ElementNode.parse({
  id: 'element_floor',
  typeId: type.id,
  bimClass: 'slab',
  parentId: levelId,
  containedIn: levelId,
  rotation: [0.1, 0.2, 0.3],
  params: { height: 2 },
  placements: {
    generator: { kind: 'explicit' },
    rows: [{ pose: [1, 2, 3, 0, 0, 0], placementId: 'first' }],
  },
})
const window = ElementNode.parse({
  id: 'element_light',
  bimClass: 'window',
  parentId: levelId,
  containedIn: levelId,
  shapeSource: { kind: 'none' },
})
function floor(
  ...entries: Array<{ id: string; parentId?: string | null; [field: string]: unknown }>
): StoredScene {
  const level = LevelNode.parse({
    id: levelId,
    children: entries.filter((node) => node.parentId === levelId).map((node) => node.id),
  })
  return {
    nodes: Object.fromEntries([level, ...entries].map((node) => [node.id, node])),
    rootNodeIds: [
      levelId,
      ...entries.filter((node) => node.parentId == null).map((node) => node.id),
    ],
  }
}
test('one typed pipe per shared slug dispatches before stripping, with fresh ids and branch references', () => {
  expect(ELEMENT_BASE_KINDS).toEqual(
    elementBaseKinds(
      'stair',
      'stair-segment',
      'elevator',
      'wall',
      'door',
      'window',
      'roof',
      'roof-segment',
      'gutter',
      'downspout',
      'slab',
      'beam',
      'column',
      'pipe-segment',
      'duct-segment',
      'pipe-fitting',
      'duct-fitting',
      'pipe-trap',
      'duct-terminal',
      'hvac-equipment',
      'lineset',
      'liquid-line',
      'roof-vent',
      'cupola',
      'solar-panel',
      'skylight',
      'chimney',
    ),
  )
  const schema = profile.schemas.get('slab')!
  if (!isConstructionPipe(schema)) throw Error('Expected shared schema')
  expect(nodeKindsOf(schema)).toEqual(['slab'])
  const union = nodeUnion([schema, WindowNode])
  const base = { type: 'slab', containedIn: null }
  const a = { ...base, shapeSource: marker('slab'), polygon: [] }
  const b = { ...base, id: 'element_original', params: { height: 4 } }
  const cases = [
    a,
    b,
    { ...a, shapeSource: marker('wall') },
    { ...a, shapeSource: undefined },
    { ...a, shapeSource: { kind: 'recipe' } },
    { ...base, shapeSource: marker('slab') },
    { ...b, type: undefined },
  ]
  expect(cases.map((node) => union.safeParse(node).success)).toEqual([
    true,
    true,
    false,
    false,
    false,
    false,
    false,
  ])
  expect(union.parse(a).id).not.toEqual(union.parse(a).id)
  expect(union.parse(b)).not.toHaveProperty('holes')
  expect(union.parse(a)).not.toHaveProperty('position')
  const paths = discoverReferenceCandidates(schema)
  expect(paths).toContain('hostedBy.hostId')
  expect(paths).toContain('zoneIds[]')
  const distinct = constructionPipe(
    'slab',
    z.object({ type: z.literal('slab'), id: z.string(), wallId: z.string() }),
    z.object({ type: z.literal('slab'), id: z.string(), hostId: z.string() }),
  )
  const refs = discoverReferenceCandidates(distinct)
  expect(refs).toContain('hostId')
  expect(refs).toContain('wallId')
  expect(constructionBranch(schema, a).shape.polygon).toBeDefined()
  expect(constructionBranch(schema, b).shape.polygon).toBeUndefined()
  const opening = profile.schemas.get('window')!
  expect(
    constructionBranch(opening, { shapeSource: marker('window') }).shape.operationState.safeParse(
      1.5,
    ).success,
  ).toBe(false)
  expect(constructionBranch(opening, {}).shape.operationState).toBeUndefined()
  enableCompiledNodeParsers()
  try {
    for (const candidate of cases) {
      const fixed = { ...candidate, id: 'slab_fixed' }
      const result = (s: typeof schema) => {
        const parsed = s.safeParse(fixed)
        return parsed.success ? parsed.data : parsed.error.issues
      }
      expect(result(compiledNodeSchema(schema))).toEqual(result(schema))
    }
  } finally {
    enableCompiledNodeParsers(false)
  }
  const def = { kind: 'slab', schemaVersion: 2, elementBase: true, schema } as AnyNodeDefinition
  expect(() => assertValidDefinition(def, kinds)).not.toThrow()
  expect(() => assertValidDefinition(def, {})).toThrow('elementBase')
  expect(() => assertValidDefinition(def)).not.toThrow()
  expect(() => assertValidDefinition({ ...def, elementBase: undefined }, kinds)).toThrow(
    'elementBase',
  )
})
test('held and native histories stay separate through successive activations and canonical reload', () => {
  const input = floor(native, general, type, window)
  const first = normalizeScene(input, { elementBase: elementBaseKinds('slab') }).scene
  expect(first.familyVersions?.element).toBe(7)
  expect(first.nodes[window.id]).toMatchObject({ type: 'element', bimClass: 'window' })
  const next = normalizeScene(first, options).scene
  expect(next.nodes[window.id]).toMatchObject({ type: 'window', shapeSource: { kind: 'none' } })
  expect(next.nodes[window.id]).not.toHaveProperty('operationState')
  expect(next.nodes[native.id]).toMatchObject({
    shapeSource: marker('slab'),
    containedIn: levelId,
    polygon: native.polygon,
  })
  expect(next.nodes[general.id]).toMatchObject({
    type: 'slab',
    typeId: type.id,
    rotation: general.rotation,
    placements: general.placements,
    params: general.params,
  })
  for (const key of ['bimClass', 'polygon', 'holes', 'thickness', 'shapeSource'])
    expect(next.nodes[general.id]).not.toHaveProperty(key)
  expect(next.nodes[type.id]).toEqual(type)
  expect(JSON.stringify(normalizeScene(next, options).scene)).toEqual(JSON.stringify(next))
  expect(input.nodes[general.id]).toEqual(general)
  expect(isElementIn(native, kinds)).toBe(true)
  expect(bimClassOf(native, kinds)).toBe('slab')
  expect(nodeRegistry.get('slab')?.elementBase).toBeUndefined()
  const malformed = structuredClone(next)
  Reflect.deleteProperty(malformed.nodes[native.id] as object, 'shapeSource')
  expect(() => normalizeScene(malformed, options)).toThrow('Native field')
  expect(() => upgradeFamilies(malformed, options)).toThrow('Native field')
})
test('the legacy inline dormer window uses its real face and spatial ancestry, and an unhosted window stays on its level', () => {
  const { children: _, ...dormer } = DormerNode.parse({ id: 'dormer_old', parentId: levelId })
  const loose = WindowNode.parse({ id: 'window_loose', parentId: levelId })
  const scene = normalizeScene(floor(dormer, loose), options).scene
  expect(scene.nodes.window_old_default).toMatchObject({
    shapeSource: marker('window'),
    containedIn: levelId,
    parentId: dormer.id,
    dormerId: dormer.id,
    hostedBy: { hostId: dormer.id, surfaceId: 'front', cutMode: 'through' },
  })
  expect(scene.nodes[loose.id]).not.toHaveProperty('hostedBy')
  expect(JSON.stringify(normalizeScene(scene, options).scene)).toBe(JSON.stringify(scene))
  const bad = structuredClone(scene)
  Object.assign(bad.nodes.window_old_default as object, {
    hostedBy: { hostId: dormer.id, surfaceId: 'unknown', cutMode: 'through' },
  })
  expect(() => normalizeScene(bad, options)).toThrow('Unknown element surface')
})
test('native types are explicit and class and variant must agree at every reference', () => {
  const vent = elementBaseKinds('roof-vent')
  const opts = { elementBase: vent, strict: true }
  const t = { ...type, bimClass: 'air-terminal', shapeSource: marker('ridge-vent') }
  const v = {
    id: 'rvent_one',
    type: 'roof-vent',
    typeId: t.id,
    shapeSource: marker('ridge-vent'),
    parentId: levelId,
    containedIn: levelId,
  }
  const graph = { ...floor(t, v), ...familyVersionFields(activationVersions(vent)) }
  const orphanType = { ...t, bimClass: 'window' }
  expect(() =>
    normalizeScene({ ...floor(orphanType), familyVersions: graph.familyVersions }, opts),
  ).toThrow('Native type recipe')
  expect(normalizeScene(graph, opts).scene.nodes[v.id]).toMatchObject(v)
  expect(nativeKindFor('air-terminal', 'ridge-vent', vent)).toBe('roof-vent')
  for (const change of [
    { ...v, shapeSource: marker('box-vent') },
    { ...v, type: 'air-terminal', shapeSource: undefined },
    { ...v, type: 'air-terminal', shapeSource: marker('ridge-vent') },
  ]) {
    expect(() =>
      normalizeScene({ ...graph, nodes: { ...graph.nodes, [v.id]: change } }, opts),
    ).toThrow()
  }
  expect(() =>
    normalizeScene(
      { ...graph, nodes: { ...graph.nodes, [t.id]: { ...t, bimClass: 'window' } } },
      opts,
    ),
  ).toThrow()
  const assembly = {
    ...type,
    id: 'element-type_assembly',
    parts: [
      {
        partId: 'a',
        namePattern: 'A',
        bimClass: 'air-terminal',
        typeId: t.id,
        localPosition: [0, 0, 0],
        localRotation: [0, 0, 0],
      },
    ],
  }
  expect(() =>
    normalizeScene({ ...graph, nodes: { ...graph.nodes, [assembly.id]: assembly } }, opts),
  ).toThrow('construction mismatch')
})
test('absent, baseline, previous, current, retired, future and held versions are checked before side effects', () => {
  const all = elementBaseKinds(
    ...(Object.keys(ELEMENT_ACTIVATIONS) as (keyof typeof ELEMENT_ACTIVATIONS)[]),
  )
  const current = activationVersions(all)
  expect(current).toMatchObject({
    element: 7,
    'element-type': 4,
    wall: 13,
    slab: 2,
    column: 4,
    beam: 2,
    roof: 5,
    'roof-segment': 8,
    door: 3,
    window: 5,
    skylight: 3,
    'roof-vent': 1,
    cupola: 6,
    chimney: 3,
    'solar-panel': 3,
    gutter: 6,
    downspout: 4,
    'pipe-segment': 4,
    'duct-segment': 4,
    'pipe-fitting': 4,
    'duct-fitting': 5,
    'pipe-trap': 4,
    'duct-terminal': 4,
    'hvac-equipment': 4,
    lineset: 3,
    'liquid-line': 3,
    stair: 3,
    'stair-segment': 3,
    elevator: 3,
    site: 2,
  })
  const empty = { nodes: {}, rootNodeIds: [] }
  for (const familyVersions of [undefined, BASELINE_FAMILY_VERSIONS, FAMILY_VERSIONS, current]) {
    const next = normalizeScene<StoredScene>(
      { ...empty, familyVersions },
      { elementBase: all },
    ).scene
    expect(next.familyVersions).toEqual(familyVersionFields(current).familyVersions)
    expect(next.familyVersions?.['roof-vent']).toBe(1)
    expect(next.familyVersions?.elevator).toBe(3)
    expect(familyVersionsCurrent(next.familyVersions, current)).toBe(true)
  }
  for (const [kind, v] of Object.entries(RETIRED_VENT_VERSIONS)) {
    const familyVersions = { ...current, [kind]: v }
    expect(familyVersionsCurrent(familyVersions, current)).toBe(false)
    expect(
      normalizeScene({ ...empty, familyVersions }, { elementBase: all }).scene.familyVersions,
    ).not.toHaveProperty(kind)
  }
  let touched = false
  const opts = {
    elementBase: all,
    pluginNormalizers: [
      (nodes: Record<string, unknown>) => {
        touched = true
        return nodes
      },
    ],
  }
  for (const [kind, v] of Object.entries({ ...current, ...RETIRED_VENT_VERSIONS })) {
    const future = { ...empty, familyVersions: { [kind]: v + 1 } }
    expect(() => normalizeScene(future, opts)).toThrow(NewerSceneVersionError)
    expect(() => upgradeFamilies(future, opts)).toThrow(NewerSceneVersionError)
  }
  const held = {
    ...empty,
    quarantine: {
      nodes: { [general.id]: general },
      versions: { [general.id]: 8 },
      links: {},
      rootNodeIds: [],
    },
  }
  expect(() => normalizeScene(held, opts)).toThrow(NewerSceneVersionError)
  expect(touched).toBe(false)
})

test('quarantine keeps the source family, slots and reverse references, including cloned held roots', () => {
  const bad = { ...type, shapeSource: { kind: 'invalid' } }
  const source = {
    ...floor(native, general, bad, window),
    ...familyVersionFields(activationVersions({})),
  }
  const held = normalizeScene(source, { ...options, strict: false }).scene
  expect(held.quarantine?.versions).toEqual({ [general.id]: 6, [type.id]: 3 })
  expect(held.quarantine?.nodes[general.id]).toEqual(general)
  expect(held.quarantine?.links[general.id]).toEqual({ parentId: levelId, index: 1 })
  expect(held.quarantine?.rootNodeIds).toEqual([type.id])
  expect(JSON.stringify(normalizeScene(held, { ...options, strict: false }).scene)).toBe(
    JSON.stringify(held),
  )
  for (const clone of [cloneSceneGraph, forkSceneGraph]) {
    const copy = clone(held as SceneGraph)
    const q = copy.quarantine!
    const root = q.rootNodeIds[0]!
    const child = Object.keys(q.nodes).find((id) => id !== root)!
    expect(root).not.toBe(type.id)
    expect(q.versions[child]).toBe(6)
    expect(q.links[child]).toEqual({ parentId: copy.rootNodeIds[0]!, index: 1 })
    expect(q.nodes[child]).toMatchObject({ id: child, parentId: copy.rootNodeIds[0], typeId: root })
    Object.assign(q.nodes[root] as object, { shapeSource: type.shapeSource })
    const retry = normalizeScene(copy, options).scene
    expect(retry.quarantine).toBeUndefined()
    expect(retry.nodes[child]).toMatchObject({ type: 'slab', typeId: root })
    expect((retry.nodes[copy.rootNodeIds[0]!] as { children: string[] }).children[1]).toBe(child)
    expect(held.quarantine?.nodes[type.id]).toEqual(bad)
  }
})
test('one failed wall projects surviving joins, and retry respects edits and saved incidences', () => {
  const walls = ['a', 'b', 'c'].map((key, i) =>
    LegacyWallNode.parse({
      id: `wall_${key}`,
      parentId: levelId,
      start: [0, 0],
      end: [
        [3, 0],
        [0, 2],
        [-3, 0],
      ][i],
    }),
  )
  const source = floor(...walls)
  Object.assign(source.nodes.wall_a as object, { loadBearing: 'invalid' })
  const opts = { ...options, strict: false }
  const held = normalizeScene(source, opts).scene
  expect(Object.keys(held.quarantine!.nodes)).toEqual(['wall_a'])
  expect(held.nodes.wall_b).toMatchObject({ links: [{ target: 'wall_c' }] })
  expect(held.quarantine?.wallLinks?.wall_a).toHaveLength(2)
  expect(JSON.stringify(normalizeScene(held, opts).scene)).toBe(JSON.stringify(held))
  const repaired = structuredClone(held)
  Object.assign(repaired.quarantine!.nodes.wall_a as object, { loadBearing: true })
  const restored = normalizeScene(repaired, options).scene
  expect(restored.quarantine).toBeUndefined()
  expect(restored.nodes.wall_b).toMatchObject({
    links: [{ target: 'wall_a' }, { target: 'wall_c' }],
  })
  const edited = structuredClone(repaired)
  Object.assign(edited.nodes.wall_b as object, { start: [0, 1], links: [] })
  Object.assign(edited.nodes.wall_c as object, { links: [] })
  const conflict = normalizeScene(edited, opts).scene
  expect(conflict.quarantine?.nodes.wall_a).toBeDefined()
  expect(conflict.nodes.wall_c).toMatchObject({ links: [] })
  expect(JSON.stringify(normalizeScene(conflict, opts).scene)).toBe(JSON.stringify(conflict))
  const separated = structuredClone(restored)
  for (const wall of walls) Object.assign(separated.nodes[wall.id] as object, { links: [] })
  expect(normalizeScene(separated, options).scene.nodes.wall_b).toMatchObject({ links: [] })
})
test('distribution quarantine follows the network and reverse dependants, without claiming unrelated nodes', () => {
  const parts = ['a', 'b', 'c'].map((suffix, i) =>
    PipeSegmentNode.parse({
      id: `pipe-segment_${suffix}`,
      parentId: levelId,
      path: [
        [i, 0, 0],
        [i + 1, 0, 0],
      ],
    }),
  )
  const input = floor(...parts, native)
  for (let i = 0; i < 2; i++) {
    const a = parts[i]!,
      b = parts[i + 1]!
    a.links.push({ port: 'end', target: b.id, targetPort: 'start', mode: 'linked' })
    b.links.push({ port: 'start', target: a.id, targetPort: 'end', mode: 'linked' })
  }
  Object.assign(parts[0]!, { loadBearing: 42 })
  const held = normalizeScene(
    { ...input, ...familyVersionFields(activationVersions({})) },
    { elementBase: elementBaseKinds('pipe-segment'), strict: false },
  ).scene
  expect(Object.keys(held.quarantine!.nodes)).toEqual(parts.map((p) => p.id))
  expect(held.nodes[native.id]).toBeDefined()
})

test('common properties retain disagreements and wall sidedness wins over imported flags', () => {
  const metadata = {
    ifcPsets: {
      Pset_WallCommon: {
        IsExternal: { value: false },
        FireRating: { value: '60' },
        LoadBearing: { value: true },
        ThermalTransmittance: { value: 1.3 },
      },
      Pset_BuildingElementCommon: { FireRating: { value: '90' }, LoadBearing: { value: true } },
    },
  }
  const wall = LegacyWallNode.parse({
    id: 'wall_props',
    parentId: levelId,
    start: [0, 0],
    end: [2, 0],
    frontSide: 'exterior',
    metadata,
  })
  const saved = normalizeScene(floor(wall), options).scene
  expect(saved.nodes[wall.id]).toMatchObject({
    isExternal: true,
    loadBearing: true,
    thermalTransmittance: 1.3,
    metadata,
  })
  expect(saved.nodes[wall.id]).not.toHaveProperty('fireRating')
  const authored = {
    ...wall,
    loadBearing: false,
    mark: 'W-1',
    classification: { system: 'Office', code: 'A' },
  }
  expect(normalizeScene(floor(authored), options).scene.nodes[wall.id]).toMatchObject({
    loadBearing: false,
    mark: 'W-1',
    classification: authored.classification,
  })
  expect(() =>
    normalizeScene(floor({ ...wall, classification: { system: 'Office' } }), options),
  ).toThrow()
  expect(() =>
    normalizeScene(floor({ ...general, shapeSource: marker('slab') }, type), options),
  ).toThrow()
  expect(() => normalizeScene(floor({ ...wall, parentId: null }), options)).toThrow(
    'spatial container',
  )
})

test('native frames and inherited general features resolve without registrations', () => {
  const surface = {
    surfaceId: 'face',
    frame: { origin: [1, 0, 0], uAxis: [1, 0, 0], normal: [0, 0, 1] },
    polygon: [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
    thickness: 0.2,
    cutMode: 'analytic-2d',
  }
  const host = { ...general, rotation: [0, 0, 0], position: [3, 0, 0], children: [window.id] }
  const contract = { ...type, contracts: { hostsOpening: [surface] } }
  const opening = {
    ...window,
    parentId: host.id,
    hostedBy: { hostId: host.id, hostPlacementId: 'first', surfaceId: 'face', cutMode: 'through' },
    position: [2, 1, 0],
  }
  const wall = WallNode.parse({
    id: 'wall_host',
    parentId: levelId,
    start: [3, 5],
    end: [3, 9],
    children: ['window_native'],
  })
  const light = WindowNode.parse({
    id: 'window_native',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1, 0],
  })
  const scene = normalizeScene(floor(contract, host, opening, wall, light), options).scene
  const nodes = scene.nodes as Record<string, AnyNode>
  const reader = { get: (id: string) => nodes[id], query: () => [], view: () => ({ nodes }) }
  const origin = (nodeId: string) =>
    Array.from(resolveElementTransform(reader, { nodeId }, kinds).slice(12, 15))
  expect(origin(opening.id)).toEqual([7, 3, 3])
  expect(origin(wall.id)).toEqual([3, 0, 5])
  expect(origin(light.id)[2]).toBeCloseTo(7)
  expect(scene.nodes[light.id]).toMatchObject({
    hostedBy: { hostId: wall.id, surfaceId: 'a', cutMode: 'through' },
  })
  for (const change of [
    { hostPlacementId: 'missing' },
    { hostId: wall.id },
    { surfaceId: 'no-face' },
  ]) {
    const broken = { ...opening, hostedBy: { ...opening.hostedBy, ...change } }
    expect(() => normalizeScene(floor(contract, host, broken, wall, light), options)).toThrow()
  }
  const uncut = { ...type, contracts: { hostsOpening: [{ ...surface, cutMode: 'none' }] } }
  expect(() => normalizeScene(floor(uncut, host, opening), options)).toThrow(
    'does not accept opening cuts',
  )
  // Check the source projection before schema parsing can discard or rewrite the conflict.
  const source = floor(wall, light)
  expect(() =>
    upgradeNative(
      { ...light, dormerId: 'dormer_other' },
      profile,
      (id) => source.nodes[id] as Record<string, unknown>,
    ),
  ).toThrow('Contradictory host projection: dormerId')
  expect(() => upgradeFamilies(floor(wall, { ...light, wallId: 'wall_other' }), options)).toThrow(
    'Contradictory',
  )
})

test('type changes and reassignment recheck existing users and roll back the whole edit', () => {
  const document = new SceneDocument(undefined, { elementBase: kinds })
  const shape = { kind: 'none' } as const
  const slab = defineElementType(document, { bimClass: 'slab', shape }).node
  const beam = defineElementType(document, { bimClass: 'beam', shape }).node
  const occurrence = placeElement(document, { typeId: slab.id }).node
  const before = document.snapshot()
  expect(() => updateElementType(document, slab.id, { bimClass: 'window' })).toThrow(
    'class mismatch',
  )
  expect(() =>
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(occurrence.id, { typeId: beam.id }),
    ),
  ).toThrow('class mismatch')
  expect(() => placeElement(document, { bimClass: 'beam', typeId: slab.id })).toThrow(
    'class or construction mismatch',
  )
  expect(document.snapshot()).toEqual(before)
})

test('indexed edits revalidate a native occurrence against its shared type and reject a peer deletion', () => {
  const root = { ...type, shapeSource: marker('slab') }
  const next = normalizeScene(floor(root, { ...native, typeId: root.id }), options).scene
  const doc = new SceneDocument(
    {
      ...next,
      nodes: next.nodes as Record<string, AnyNode>,
      materials: {},
      collections: {},
      installedPlugins: [],
    },
    { elementBase: kinds },
  )
  const before = doc.snapshot()
  expect(() => updateElementType(doc, type.id, { shape: { kind: 'none' } })).toThrow(
    'construction mismatch',
  )
  expect(() =>
    doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.deleteNode(type.id)),
  ).toThrow()
  expect(doc.snapshot()).toEqual(before)
  expect(doc.hasElements()).toBe(true)
})

test('a document cut on a legacy dormer shares feature lookup and inherited containment with restore', () => {
  const doc = new SceneDocument()
  const level = LevelNode.parse({ id: levelId })
  const dormer = DormerNode.parse({ id: 'dormer_form', parentId: level.id })
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([{ node: level }, { node: dormer }]),
  )
  const opening = cutOpening(doc, { hostId: dormer.id, surfaceId: 'front' }).node
  expect(opening).toMatchObject({
    containedIn: level.id,
    parentId: dormer.id,
    hostedBy: { surfaceId: 'front', cutMode: 'through' },
  })
  const before = doc.snapshot()
  expect(() => cutOpening(doc, { hostId: dormer.id, surfaceId: 'missing' })).toThrow(
    'Unknown element surface',
  )
  expect(doc.snapshot()).toEqual(before)
})

test('staged wall activation keeps the existing room, its plate and ceiling on retry', async () => {
  const input: StoredScene = await Bun.file(
    new URL('../lib/__fixtures__/plate-corpus/legacy-load/scene-22.json', import.meta.url),
  ).json()
  const first = normalizeScene(input, { elementBase: elementBaseKinds('slab') }).scene
  const ids = (scene: StoredScene) => Object.keys(scene.nodes).sort()
  const upgraded = normalizeScene(first, options).scene
  expect(ids(upgraded)).toEqual(ids(first))
  const retried = normalizeScene(upgraded, { ...options, storedGraph: 'repair' }).scene
  expect(ids(retried)).toEqual(ids(first))
  expect(JSON.stringify(normalizeScene(retried, options).scene)).toBe(JSON.stringify(retried))
})

test('repair keeps healed children of current general and native hosts', () => {
  const scene = normalizeScene(floor(native, general, type), options).scene
  for (const id of [native.id, general.id])
    Object.assign(scene.nodes[id] as object, { children: [null] })
  const repaired = normalizeScene(scene, { ...options, storedGraph: 'repair' }).scene
  for (const id of [native.id, general.id])
    expect(repaired.nodes[id]).toMatchObject({ children: [] })
})

test('active API validates inactive built-ins on both historical and current input', () => {
  for (const versions of [{}, familyVersionFields(profile.versions)]) {
    const scene = { ...floor(), ...versions }
    Object.assign(scene.nodes[levelId] as object, { height: 'invalid' })
    expect(() => upgradeFamilies(scene, options)).toThrow('height')
  }
})

test('a current envelope cannot smuggle a held class or retired vent through migration', () => {
  const elementBase = elementBaseKinds('slab', 'roof-vent')
  for (const node of [general, { type: 'box-vent', id: 'bvent_one', parentId: levelId }]) {
    const scene = { ...floor(type, node), ...familyVersionFields(activationVersions(elementBase)) }
    expect(() => upgradeFamilies(scene, { elementBase })).toThrow('Non-canonical')
    expect(() => normalizeScene(scene, { elementBase, strict: true })).toThrow('Non-canonical')
  }
})

test('active inspection exposes current schema defects without bypassing strict validation', () => {
  const scene = normalizeScene(floor(native), options).scene
  Object.assign(scene.nodes[native.id] as object, { loadBearing: 'unknown' })
  expect(() => upgradeFamilies(scene, options)).toThrow('loadBearing')
  expect(
    normalizeScene(scene, { ...options, storedGraph: 'inspect' }).scene.nodes[native.id],
  ).toMatchObject({ loadBearing: 'unknown' })
})

test('stored provenance above the writer cap survives active upgrades and reload', () => {
  const provenance = { refs: [{ id: 'a'.repeat(161) }] }
  const scene = normalizeScene(floor({ ...native, provenance }), options).scene
  expect(normalizeScene(scene, options).scene.nodes[native.id]).toMatchObject({ provenance })
  expect(() => upgradeFamilies(scene, options)).toThrow('provenance')
})

test('an unknown family at zero is rejected before plugins run', () => {
  let called = false
  const scene = { ...floor(), familyVersions: { 'future-kind': 0 } }
  expect(() =>
    normalizeScene(scene, {
      ...options,
      pluginNormalizers: [
        (nodes) => {
          called = true
          return nodes
        },
      ],
    }),
  ).toThrow(NewerSceneVersionError)
  expect(called).toBe(false)
  expect(() => upgradeFamilies(scene, options)).toThrow(NewerSceneVersionError)
})

test('version zero reserves the roof vent family without inventing a variant', () => {
  const elementBase = elementBaseKinds('roof-vent')
  for (const familyVersions of [undefined, { 'roof-vent': 0 }]) {
    const scene = {
      ...floor({ type: 'roof-vent', id: 'roof-vent_one', parentId: levelId }),
      familyVersions,
    }
    expect(() => upgradeFamilies(scene, { elementBase })).toThrow('roof-vent')
    expect(() => normalizeScene(scene, { elementBase, strict: true })).toThrow('roof-vent')
  }
})

test('a curved native wall retains the back opening chart across upgrade and reload', () => {
  const wall = WallNode.parse({
    id: 'wall_curve',
    parentId: levelId,
    start: [0, 0],
    end: [4, 0],
    curveOffset: 0.8,
    children: ['window_curve'],
  })
  const child = WindowNode.parse({
    id: 'window_curve',
    wallId: wall.id,
    parentId: wall.id,
    side: 'back',
    position: [2, 1, 0],
  })
  const scene = normalizeScene(floor(wall, child), options).scene
  expect(normalizeScene(scene, options).scene.nodes[child.id]).toMatchObject({
    wallId: wall.id,
    position: child.position,
    hostedBy: { surfaceId: 'b', cutMode: 'through' },
  })
})

test.each(['skylight', 'cupola'] as const)(
  'a %s uses the roof slope chart without gable fields',
  (kind) => {
    const roof = LegacyRoofNode.parse({
      id: 'roof_main',
      parentId: levelId,
      children: ['rseg_main'],
    })
    const segment = LegacyRoofSegmentNode.parse({
      id: 'rseg_main',
      parentId: roof.id,
      children: [`${kind}_one`],
    })
    const child = (kind === 'skylight' ? LegacySkylightNode : LegacyCupolaNode).parse({
      id: `${kind}_one`,
      parentId: segment.id,
      roofSegmentId: segment.id,
      surfaceBinding: { target: segment.id, feature: 'slope:front', u: 0, v: 1, pose: 'normal' },
    })
    const opts = { elementBase: elementBaseKinds('roof', 'roof-segment', kind), strict: true }
    const scene = normalizeScene(floor(roof, segment, child), opts).scene
    const saved = normalizeScene(scene, opts).scene.nodes[child.id]
    expect(saved).toMatchObject({
      roofSegmentId: segment.id,
      hostedBy: { surfaceId: 'slope:front', cutMode: kind === 'skylight' ? 'through' : 'none' },
    })
    expect(saved).not.toHaveProperty('roofFace')
    const unbound = { ...child, surfaceBinding: undefined, position: [0, 0, 1] }
    expect(normalizeScene(floor(roof, segment, unbound), opts).scene.nodes[child.id]).toMatchObject(
      {
        hostedBy: { surfaceId: 'slope:front' },
      },
    )
    const invalid = structuredClone(scene)
    Object.assign(invalid.nodes[child.id] as object, {
      hostedBy: { hostId: segment.id, surfaceId: 'slope:unknown', cutMode: 'through' },
    })
    expect(() => upgradeFamilies(invalid, opts)).toThrow('Unknown element surface')
    Object.assign(invalid.nodes[child.id] as object, {
      hostedBy: {
        hostId: segment.id,
        surfaceId: 'slope:back',
        cutMode: kind === 'skylight' ? 'through' : 'none',
      },
    })
    expect(() => upgradeFamilies(invalid, opts)).toThrow('Contradictory surface binding')
  },
)

test('a held legacy roof cannot create a live segment and a held wall cannot mint a material', () => {
  const opts = { elementBase: elementBaseKinds('roof', 'wall'), strict: false }
  const roof = { id: 'roof_held', type: 'roof', parentId: levelId, loadBearing: 'bad' }
  const wall = {
    ...WallNode.parse({ id: 'wall_held', parentId: levelId, start: [0, 0], end: [2, 0] }),
    material: { color: '#abcdef' },
    loadBearing: 'bad',
  }
  const source: StoredScene = {
    ...floor(),
    ...familyVersionFields(activationVersions({})),
    quarantine: {
      nodes: { [roof.id]: roof, [wall.id]: wall },
      versions: { [roof.id]: 4, [wall.id]: 12 },
      links: {
        [roof.id]: { parentId: levelId, index: 0 },
        [wall.id]: { parentId: levelId, index: 1 },
      },
      rootNodeIds: [],
    },
  }
  const result = normalizeScene(source, { ...opts, storedGraph: 'repair' }).scene
  expect(Object.keys(result.quarantine!.nodes).sort()).toEqual([roof.id, wall.id])
  expect(result.materials).toBeUndefined()
  expect(Object.keys(result.nodes)).toEqual([levelId])
  expect(JSON.stringify(normalizeScene(result, opts).scene)).toBe(JSON.stringify(result))
})

test('held identity collisions never replace or re-upgrade a live node', () => {
  const scene = normalizeScene(floor(native), options).scene
  const quarantine = {
    nodes: { [native.id]: { ...native, name: 'obsolete' } },
    versions: { [native.id]: 1 },
    links: { [native.id]: { parentId: null, index: 0 } },
    rootNodeIds: [native.id],
  }
  const result = normalizeScene({ ...scene, quarantine }, options).scene
  expect(result.nodes[native.id]).toEqual(scene.nodes[native.id])
  expect(result.rootNodeIds).toEqual(scene.rootNodeIds)
  expect(result.quarantine).toBeUndefined()
})

test('historical walls held before derivation recover their joins in saved order', () => {
  const walls = ['a', 'b'].map((id, i) =>
    WallNode.parse({
      id: `wall_${id}`,
      parentId: levelId,
      start: [0, 0],
      end: i ? [2, 0] : [0, 2],
    }),
  )
  const scene: StoredScene = {
    ...floor(),
    ...familyVersionFields(profile.versions),
    quarantine: {
      nodes: Object.fromEntries(walls.map((w) => [w.id, w])),
      versions: { wall_a: 12, wall_b: 12 },
      links: { wall_a: { parentId: levelId, index: 1 }, wall_b: { parentId: levelId, index: 0 } },
      rootNodeIds: [],
    },
  }
  const result = normalizeScene(scene, options).scene
  expect(result.nodes[levelId]).toMatchObject({ children: ['wall_b', 'wall_a'] })
  expect(result.nodes.wall_a).toMatchObject({ links: [{ target: 'wall_b' }] })
  expect(result.nodes.wall_b).toMatchObject({ links: [{ target: 'wall_a' }] })
})

test('a broken live incidence during restoration is held instead of aborting recovery', () => {
  const walls = ['a', 'b'].map((id, i) =>
    WallNode.parse({
      id: `wall_${id}`,
      parentId: levelId,
      start: [0, 0],
      end: i ? [2, 0] : [0, 2],
    }),
  )
  const opts = { ...options, strict: false }
  const scene = normalizeScene(floor({ ...walls[0]!, loadBearing: 'bad' }, walls[1]!), opts).scene
  Object.assign(scene.quarantine!.nodes.wall_a as object, { loadBearing: true })
  Object.assign(scene.nodes.wall_b as object, {
    links: [{ port: 'start', target: 'wall_missing', targetPort: 'start', mode: 'linked' }],
  })
  const result = normalizeScene(scene, opts).scene
  expect(Object.keys(result.quarantine!.nodes).sort()).toEqual(['wall_a', 'wall_b'])
  expect(result.nodes[levelId]).toMatchObject({ children: [] })
  expect(() => normalizeScene(scene, options)).toThrow('Cannot upgrade wall')
})

test('legacy proxy class overrides remain valid for placement and cuts only before activation', () => {
  const doc = new SceneDocument(undefined, { elementBase: {} })
  const root = defineElementType(doc, {
    bimClass: 'building-element-proxy',
    shape: { kind: 'none' },
  }).node
  const dormer = DormerNode.parse({ id: 'dormer_proxy' })
  doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.createNode(dormer))
  expect(placeElement(doc, { bimClass: 'slab', typeId: root.id }).node.typeId).toBe(root.id)
  expect(
    cutOpening(doc, { hostId: dormer.id, surfaceId: 'front', typeId: root.id, bimClass: 'window' })
      .node.typeId,
  ).toBe(root.id)
})

test('transaction validation reads countertop modules from the ordered cabinet children', () => {
  const doc = new SceneDocument()
  const cabinet = CabinetNode.parse({ withCountertop: true })
  const module = CabinetModuleNode.parse({ parentId: cabinet.id, position: [0, 0.1, 0] })
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([{ node: cabinet }, { node: module }]),
  )
  const hostedBy = {
    hostId: cabinet.id,
    surfaceId: `countertop:${module.id}`,
    cutMode: 'none',
  } as const
  expect(placeElement(doc, { bimClass: 'furniture', hostedBy }).node.hostedBy).toEqual(hostedBy)
})

test('forking away the last held scan or guide drops the empty quarantine', () => {
  const source: SceneGraph = {
    nodes: {},
    rootNodeIds: [],
    quarantine: {
      nodes: { scan_a: { id: 'scan_a', type: 'scan' }, guide_a: { id: 'guide_a', type: 'guide' } },
      versions: { scan_a: 4, guide_a: 1 },
      links: {},
      rootNodeIds: ['scan_a', 'guide_a'],
    },
  }
  expect(forkSceneGraph(source)).not.toHaveProperty('quarantine')
  expect(forkSceneGraph(source, { preserveScans: true }).quarantine?.rootNodeIds).toHaveLength(2)
})

test('general walls cross storeys without claiming native wall ending levels', () => {
  const graph = floor({ ...window, bimClass: 'wall' })
  const scene = normalizeScene(graph, options).scene
  const node = {
    ...(scene.nodes[window.id] as object),
    top: { value: 4 },
    position: [0, 0.5, 0],
  } as AnyNode
  const elevations = new Map(
    [levelId, 'level_upper'].map((id, ordinal) => [
      id,
      { ordinal, buildingId: null, height: 3, baseY: ordinal * 3 },
    ]),
  )
  expect(
    verticalMembership(node, scene.nodes as Record<string, AnyNode>, elevations, kinds),
  ).toMatchObject({
    baseY: 0.5,
    topY: 4,
    crossed: ['level_upper'],
    top: [],
  })
})

test('legacy windows read face coordinates from an already activated roof segment', () => {
  const roof = LegacyRoofNode.parse({ id: 'roof_old', parentId: levelId, children: ['rseg_old'] })
  const segment = LegacyRoofSegmentNode.parse({ id: 'rseg_old', parentId: roof.id })
  const first = normalizeScene(floor(roof, segment), {
    elementBase: elementBaseKinds('roof', 'roof-segment'),
  }).scene
  const child = WindowNode.parse({
    id: 'window_gable',
    parentId: segment.id,
    roofSegmentId: segment.id,
    rotation: [0, Math.PI, 0],
    position: [1, 0.2, -3],
  })
  first.nodes[child.id] = child
  const next = normalizeScene(first, {
    elementBase: elementBaseKinds('roof', 'roof-segment', 'window'),
    strict: true,
  }).scene
  expect(next.nodes[segment.id]).toMatchObject({ children: [child.id] })
  expect(next.nodes[child.id]).toMatchObject({
    roofFace: 'back',
    rotation: [0, 0, 0],
    hostedBy: { surfaceId: 'back' },
  })
})

test('legacy repair creates a marked dormer window even when the saved window family is current', () => {
  const { children: _, ...dormer } = DormerNode.parse({ id: 'dormer_repair', parentId: levelId })
  const scene = { ...floor(dormer), ...familyVersionFields(profile.versions) }
  const result = normalizeScene(scene, { ...options, storedGraph: 'repair' }).scene
  expect(result.nodes.window_repair_default).toMatchObject({
    shapeSource: marker('window'),
    hostedBy: { hostId: dormer.id, surfaceId: 'front' },
  })
})

test('non-cutting copies onto a wall retain only their shared host reference', () => {
  const wall = WallNode.parse({ id: 'wall_target', start: [0, 0], end: [3, 0] })
  const follower = ElementNode.parse({
    id: 'element_copy',
    bimClass: 'building-element-proxy',
    parentId: 'wall_source',
    containedIn: null,
    hostedBy: { hostId: 'wall_source', surfaceId: 'a', cutMode: 'none' },
  })
  const copy = cloneNodesInto([follower], { rootId: follower.id, parentId: wall.id }, (id) =>
    id === wall.id ? wall : undefined,
  )
  expect(copy.nodes[0]).toMatchObject({ hostedBy: { hostId: wall.id } })
  expect(copy.nodes[0]).not.toHaveProperty('wallId')
})

test('an inactive malformed run is quarantined before historical port geometry is evaluated', () => {
  const pipe = PipeSegmentNode.parse({
    id: 'pipe-segment_bad',
    parentId: levelId,
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  })
  const source = floor({ ...pipe, path: null }, native)
  expect(() => upgradeFamilies(source, options)).toThrow('Cannot upgrade pipe-segment')
  const result = normalizeScene(source, { ...options, strict: false }).scene
  expect(result.quarantine?.nodes[pipe.id]).toEqual(source.nodes[pipe.id])
  expect(result.nodes[native.id]).toBeDefined()
})

test.each([null, 'wall_0', {}, 7])(
  'a level whose stored child list reads %p loads with what stands on it',
  (children) => {
    const level = LevelNode.parse({ id: 'level_1' })
    const walls = [0, 1].map((i) =>
      WallNode.parse({ id: `wall_${i}`, parentId: level.id, start: [0, i], end: [4, i] }),
    )
    const nodes = Object.fromEntries([{ ...level, children }, ...walls].map((n) => [n.id, n]))
    for (const storedGraph of ['repair', 'inspect'] as const) {
      const { scene } = normalizeScene(
        { nodes, rootNodeIds: [level.id], ...familyVersionFields() },
        { storedGraph },
      )
      expect(scene.quarantine).toBeUndefined()
      expect(scene.nodes[level.id]).toMatchObject({ children: ['wall_0', 'wall_1'] })
      expect(scene.nodes.wall_1).toBeDefined()
    }
  },
)
