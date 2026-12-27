import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { SceneDocument } from '../document/scene-document'
import { SceneSaveReplica } from '../document/serialization'
import { loadCanonicalSnapshot } from '../runtime/scene-runtime'
import {
  DoorNode,
  DormerNode,
  ElementNode,
  ElementTypeNode,
  ItemNode,
  LevelNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { isNativeConstruction } from '../schema/element-base-kinds'
import { sceneSnapshotBoundary } from '../store/history-control'
import { createSceneEnvironment } from '../store/scene-environment'
import { createSceneStore, prepareSceneSnapshot, sceneDocumentOf } from '../store/use-scene'
import { loadMigration } from '../utils/load-migration'
import activations from './corpus-activations.json'
import baseline from './corpus-baseline.json'
import {
  BASELINE_FAMILY_VERSIONS,
  FAMILY_VERSIONS,
  type FamilyUpgrader,
  NewerSceneVersionError,
  normalizeIncomingNode,
  normalizeScene,
  SceneUpgradeError,
  sparseFamilyVersions,
  upgradeFamilies,
} from './normalize-scene'

// Trigonometry differs in the last bits across platforms' math libraries, so numbers are hashed
// at 1e-6 (a micrometre in scene units); any real change to the saved scene still changes it.
const portableSceneHash = (payload: unknown) =>
  createHash('sha256')
    .update(
      JSON.stringify(payload, (_key, value) =>
        typeof value === 'number' && !Number.isInteger(value)
          ? Math.round(value * 1e6) / 1e6 || 0
          : value,
      ),
    )
    .digest('hex')

for (const [file, hash] of Object.entries(baseline)) {
  test(`legacy corpus is byte-identical and canonical reload is idempotent: ${file}`, () => {
    const raw = JSON.parse(
      readFileSync(new URL(`../lib/__fixtures__/plate-corpus/${file}`, import.meta.url), 'utf8'),
    )
    const source = raw.sceneGraph ?? raw
    const roots =
      source.rootNodeIds ??
      Object.values(source.nodes)
        .filter((node: any) => node.parentId == null)
        .map((node: any) => node.id)
    const canonical = prepareSceneSnapshot(source.nodes, roots, source)
    expect(canonical.familyVersions).toEqual({
      site: 2,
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
      element: 7,
      shelf: 3,
      'procedural-item': 2,
      spawn: 2,
      robot: 2,
      item: 3,
      block: 6,
      elevator: 3,
      stair: 3,
      'stair-segment': 3,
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
    })
    const { familyVersions: _versions, ...payload } = canonical
    // Preserve the original byte gate, including old target ids and paint
    // payloads. A second digest pins every addition and replacement across
    // activation, including join membership and the migrated target values.
    const delta = activations[file as keyof typeof activations]
    const previous: Record<string, Record<string, unknown>> = 'previous' in delta
      ? delta.previous
      : {}
    const additions: Record<string, Record<string, unknown>> = {}
    const nodes = Object.fromEntries(
      Object.entries(payload.nodes).map(([id, node]) => {
        if (!isNativeConstruction(node)) return [id, node]
        const legacy: Record<string, unknown> = { ...node }
        const before = previous[id] ?? {}
        const added = new Set([
          'shapeSource',
          'containedIn',
          'params',
          'supportedBy',
          'partOf',
          'hostedBy',
          'base',
          'top',
          'isExternal',
          'links',
        ])
        if (node.type !== 'wall' && node.type !== 'stair') added.add('children')
        if ('crown' in before) added.add('slots')
        for (const key of Object.keys(legacy)) {
          if (!(added.has(key) || Object.hasOwn(before, key))) continue
          additions[id] ??= {}
          additions[id]![key] = legacy[key] ?? null
          if (Object.hasOwn(before, key)) legacy[key] = before[key]
          else delete legacy[key]
        }
        if (node.type === 'slab')
          expect(additions[id]).toEqual({
            shapeSource: { kind: 'native', recipeId: 'slab' },
            containedIn: node.parentId,
            params: {},
            children: [],
          })
        return [id, legacy]
      }),
    )
    expect(portableSceneHash(additions)).toBe(delta.additions)
    expect(portableSceneHash({ ...payload, nodes })).toBe(hash)
    const again = normalizeScene(canonical).scene
    expect(JSON.stringify(again)).toBe(JSON.stringify(canonical))
    expect(again.nodes).toBe(canonical.nodes)
  })
}

export function versionedFixture() {
  const level = LevelNode.parse({ id: 'level_ingress' })
  const type = ElementTypeNode.parse({
    id: 'element-type_ingress',
    bimClass: 'column',
    shapeSource: { kind: 'none' },
  })
  const element = normalizeIncomingNode({
    id: 'element_ingress',
    type: 'column',
    typeId: type.id,
    parentId: level.id,
    containedIn: level.id,
  })
  level.children = [element.id]
  return {
    nodes: { [level.id]: level, [type.id]: type, [element.id]: element },
    rootNodeIds: [level.id, type.id],
    familyVersions: { ...FAMILY_VERSIONS },
  }
}
const nextVersions = { ...FAMILY_VERSIONS, 'element-type': FAMILY_VERSIONS['element-type'] + 1 }
const upgrader: FamilyUpgrader = {
  kind: 'element-type',
  from: FAMILY_VERSIONS['element-type'],
  to: nextVersions['element-type'],
  upgrade: (node) => ({ ...node, name: 'Upgraded type' }),
}

test('baseline is frozen; the version chain executes exactly once and keeps root order', () => {
  expect(Object.isFrozen(BASELINE_FAMILY_VERSIONS)).toBe(true)
  const source = versionedFixture()
  const upgraded = normalizeScene(source, {
    versions: nextVersions,
    upgraders: [upgrader],
    strict: true,
  }).scene
  expect((upgraded.nodes['element-type_ingress'] as { name: string }).name).toBe('Upgraded type')
  expect(upgraded.rootNodeIds).toEqual(source.rootNodeIds)
  expect(upgraded.familyVersions).toEqual(sparseFamilyVersions(nextVersions))
  const again = normalizeScene(upgraded, {
    versions: nextVersions,
    upgraders: [
      {
        ...upgrader,
        upgrade: () => {
          throw new Error('must not run twice')
        },
      },
    ],
  }).scene
  expect(JSON.stringify(again)).toBe(JSON.stringify(upgraded))
})

test('legacy failures report while invalid family upgrader output throws with family and node', () => {
  const broken = loadMigration(
    'broken-family',
    () => {
      throw new Error('bad legacy data')
    },
    (nodes) => ({ nodes }),
  )
  const warning = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const nodes = {}
    expect(broken(nodes).nodes).toBe(nodes)
    expect(warning).toHaveBeenCalled()
  } finally {
    warning.mockRestore()
  }
  const source = versionedFixture()
  expect(() =>
    normalizeScene(source, {
      versions: nextVersions,
      strict: true,
      upgraders: [{ ...upgrader, upgrade: (node) => ({ ...node, parentId: 'level_ingress' }) }],
    }),
  ).toThrow('element-type_ingress')
  expect(() => upgradeFamilies(source, { versions: nextVersions })).toThrow('Missing upgrader')
  expect(() =>
    normalizeIncomingNode({ type: 'element', id: 'element_bad', shapeSource: { kind: 'invalid' } }),
  ).toThrow()
})

test('failed type and referenced subtree stay verbatim outside the live graph, then retry', () => {
  const source = versionedFixture()
  const held = normalizeScene(source, {
    versions: nextVersions,
    upgraders: [
      {
        ...upgrader,
        upgrade: () => {
          throw new Error('bad type')
        },
      },
    ],
    strict: false,
  }).scene
  expect(Object.keys(held.nodes)).toEqual(['level_ingress'])
  expect((held.nodes.level_ingress as { children: string[] }).children).toEqual([])
  expect(held.rootNodeIds).toEqual(['level_ingress'])
  expect(held.quarantine?.rootNodeIds).toEqual(['element-type_ingress'])
  expect(held.quarantine?.nodes['element-type_ingress']).toBe(source.nodes['element-type_ingress'])
  expect(held.quarantine?.nodes.element_ingress).toBe(source.nodes.element_ingress)
  const restored = normalizeScene(held, {
    versions: nextVersions,
    upgraders: [upgrader],
    strict: true,
  }).scene
  expect(restored.quarantine).toBeUndefined()
  expect(restored.rootNodeIds).toEqual(source.rootNodeIds)
  expect((restored.nodes.level_ingress as { children: string[] }).children).toEqual([
    'element_ingress',
  ])
  const orphaned = normalizeScene(
    { ...held, nodes: {}, rootNodeIds: [] },
    { versions: nextVersions, upgraders: [upgrader], strict: false },
  )
  expect(orphaned.report.orphaned).toContain('element_ingress')
  expect(orphaned.scene.quarantine?.nodes.element_ingress).toEqual(source.nodes.element_ingress)
  expect(orphaned.scene.nodes.element_ingress).toBeUndefined()
})

test('version headers and opaque held data survive document, history, serializer and store', () => {
  const source = versionedFixture()
  const quarantine = {
    nodes: { old: { type: 'unreadable', payload: [1, 2] } },
    versions: { old: 9 },
    links: { old: { parentId: 'deleted', index: 0 } },
    rootNodeIds: [],
  }
  const snapshot = { ...source, quarantine, collections: {}, materials: {}, installedPlugins: [] }
  const doc = new SceneDocument(snapshot)
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode('element_ingress', { name: 'Edited' }),
  )
  doc.history.undo()
  for (const boundary of [doc.snapshot(), sceneSnapshotBoundary(doc.snapshot())]) {
    expect(boundary.familyVersions).toEqual(FAMILY_VERSIONS)
    expect(boundary.quarantine).toEqual(quarantine)
  }
  const environment = createSceneEnvironment('versioned-ingress')
  const store = createSceneStore(environment)
  loadCanonicalSnapshot(store, snapshot)
  expect(JSON.parse(JSON.stringify(sceneDocumentOf(store))).quarantine).toEqual(quarantine)
  expect(sceneDocumentOf(store).familyVersions).toEqual(sparseFamilyVersions())
  store.getState().clearScene()
  expect(sceneDocumentOf(store).quarantine).toBeUndefined()
  environment.dispose()
  const replica = new SceneSaveReplica()
  replica.receive({ kind: 'reset', snapshot: doc.snapshot(), revision: doc.revision() })
  expect(JSON.parse(replica.checkpoint().json).quarantine).toEqual(quarantine)
  expect(
    () => new SceneDocument({ ...snapshot, familyVersions: { ...FAMILY_VERSIONS, element: 1 } }),
  ).toThrow('normalize at ingress')
})

test('newer data is refused before plugins, legacy repair or quarantine even in production mode', () => {
  const source = { ...versionedFixture(), familyVersions: { element: FAMILY_VERSIONS.element + 1 } }
  const before = JSON.stringify(source)
  let ran = false
  expect(() =>
    normalizeScene(source, {
      strict: false,
      pluginNormalizers: [
        (nodes) => {
          ran = true
          return nodes
        },
      ],
    }),
  ).toThrow(NewerSceneVersionError)
  expect(ran).toBe(false)
  expect(JSON.stringify(source)).toBe(before)
})

test.each([true, false])(
  'wall upgrades validate malformed legacy walls and retain failed payloads and hosted doors in quarantine: strict=%s',
  (strict) => {
    const level = LevelNode.parse({ id: 'level_malformed' })
    const wall = WallNode.parse({ id: 'wall_bad', parentId: level.id, start: [0, 0], end: [4, 0] })
    const door = DoorNode.parse({ id: 'door_kept', parentId: wall.id })
    const zone = ZoneNode.parse({ id: 'zone_bad', parentId: level.id, name: 'Room', polygon: [] })
    wall.children = [door.id]
    level.children = [wall.id, zone.id]
    const source = prepareSceneSnapshot(
      { [level.id]: level, [wall.id]: wall, [door.id]: door, [zone.id]: zone },
      [level.id],
    )
    source.nodes[wall.id] = { ...source.nodes[wall.id], start: null } as never
    source.nodes[zone.id] = { ...source.nodes[zone.id], polygon: null } as never
    delete source.familyVersions
    const savedBytes = JSON.stringify(source)
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      if (strict) {
        expect(() => normalizeScene(source, { strict })).toThrow(SceneUpgradeError)
        expect(() =>
          normalizeScene({ ...source, familyVersions: { wall: 1 } }, { strict }),
        ).toThrow(SceneUpgradeError)
      } else {
        const result = normalizeScene(source, { strict })
        expect(result.scene.nodes[zone.id]).toEqual(source.nodes[zone.id])
        expect(result.scene.nodes[wall.id]).toBeUndefined()
        expect(result.scene.nodes[door.id]).toBeUndefined()
        expect(result.scene.quarantine?.nodes[wall.id]).toEqual(source.nodes[wall.id])
        expect(result.scene.quarantine?.nodes[door.id]).toEqual(source.nodes[door.id])
        expect(result.report.failures.map((error) => error.nodeId)).toEqual([wall.id])
        const olderWall = normalizeScene({ ...source, familyVersions: { wall: 1 } }, { strict })
        expect(olderWall.scene.nodes).toEqual(result.scene.nodes)
        expect(olderWall.scene.quarantine?.nodes).toEqual(result.scene.quarantine?.nodes)
      }
      expect(JSON.stringify(source)).toBe(savedBytes)
      expect(warning).toHaveBeenCalled()
    } finally {
      warning.mockRestore()
    }
  },
)

test.each([true, false])(
  'a failed inline dormer migration keeps its node and continues later migrations in strict=%s',
  (strict) => {
    const dormer = { ...DormerNode.parse({ id: 'dormer_bad' }), children: undefined, width: null }
    const item = {
      ...ItemNode.parse({
        id: 'item_later',
        asset: {
          id: 'fixture',
          category: 'test',
          name: 'Fixture',
          thumbnail: '',
          src: 'asset://fixture',
          dimensions: [1, 1, 1],
        },
      }),
      scale: undefined,
    }
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = normalizeScene(
        { nodes: { [dormer.id]: dormer, [item.id]: item }, rootNodeIds: [dormer.id, item.id] },
        { strict },
      )
      expect(result.scene.nodes[dormer.id]).toMatchObject({ width: null })
      const reloaded = normalizeScene(JSON.parse(JSON.stringify(result.scene)), { strict })
      expect(reloaded.scene.nodes[dormer.id]).toMatchObject({ width: null })
      expect(reloaded.scene.quarantine).toBeUndefined()
      expect(result.scene.nodes[item.id]).toMatchObject({ scale: [1, 1, 1] })
      expect(result.scene.quarantine).toBeUndefined()
      expect(result.report.failures).toEqual([])
      expect(warning).toHaveBeenCalled()
    } finally {
      warning.mockRestore()
    }
  },
)

test('a failed family parent holds its hosted subtree and keeps unrelated nodes live', () => {
  const level = LevelNode.parse({ id: 'level_family', children: ['element_bad_parent'] })
  const parent = ElementNode.parse({
    id: 'element_bad_parent',
    bimClass: 'column',
    parentId: level.id,
    containedIn: level.id,
    children: ['element_child', 'item_child'],
  })
  const child = ElementNode.parse({
    id: 'element_child',
    bimClass: 'column',
    parentId: parent.id,
    containedIn: null,
    hostedBy: { hostId: parent.id, surfaceId: 'top', cutMode: 'none' },
  })
  const item = ItemNode.parse({
    id: 'item_child',
    parentId: parent.id,
    asset: {
      id: 'fixture',
      category: 'test',
      name: 'Fixture',
      thumbnail: '',
      src: 'asset://fixture',
      dimensions: [1, 1, 1],
    },
  })
  const source = {
    nodes: { [level.id]: level, [parent.id]: parent, [child.id]: child, [item.id]: item },
    rootNodeIds: [level.id],
    familyVersions: { element: 3, item: FAMILY_VERSIONS.item },
  }
  const options = {
    strict: false,
    versions: { ...FAMILY_VERSIONS, element: 4 },
    upgraders: [
      {
        kind: 'element' as const,
        from: 3,
        to: 4,
        upgrade(node: Record<string, unknown>) {
          if (node.id === parent.id) throw new Error('bad parent')
          return node
        },
      },
    ],
  }
  const result = normalizeScene(source, options)
  expect(Object.keys(result.scene.quarantine!.nodes)).toEqual([parent.id, child.id, item.id])
  expect(Object.keys(result.scene.nodes)).toEqual([level.id])
  expect(Object.keys(normalizeScene(result.scene, options).scene.nodes)).toEqual([level.id])
  const orphaned = normalizeScene(
    { ...result.scene, nodes: {}, rootNodeIds: [] },
    { ...options, upgraders: [{ ...options.upgraders[0]!, upgrade: (node) => node }] },
  )
  expect(orphaned.report.orphaned).toContain(parent.id)
  expect(orphaned.scene.quarantine).toEqual(result.scene.quarantine)
  expect(orphaned.scene.nodes).toEqual({})
  const restored = normalizeScene(result.scene, {
    ...options,
    upgraders: [{ ...options.upgraders[0]!, upgrade: (node) => node }],
  }).scene
  expect(restored.quarantine).toBeUndefined()
  expect(Object.keys(restored.nodes).sort()).toEqual(Object.keys(source.nodes).sort())
  const { bimClass, ...rest } = parent
  expect(restored.nodes[parent.id]).toEqual({ ...rest, type: bimClass })
  // Baseline families must also report an orphan without a registered upgrader.
  const orphanItem = normalizeScene({
    ...result.scene,
    familyVersions: { element: 3 },
    quarantine: {
      nodes: { [item.id]: item },
      versions: { [item.id]: FAMILY_VERSIONS.item },
      links: { [item.id]: { parentId: parent.id, index: 1 } },
      rootNodeIds: [],
    },
  })
  expect(orphanItem.report.orphaned).toEqual([item.id])
  expect(orphanItem.scene.quarantine?.nodes[item.id]).toEqual(item)
  expect(() => normalizeScene(source, { ...options, strict: true })).toThrow(parent.id)
})

test('a bumped family without a registered upgrader fails strict load and API ingress', () => {
  const source = versionedFixture()
  for (const upgraders of [undefined, []]) {
    const options = { versions: nextVersions, upgraders, strict: true }
    expect(() => normalizeScene(source, options)).toThrow('Missing upgrader')
    expect(() => upgradeFamilies(source, options)).toThrow('Missing upgrader')
  }
})
