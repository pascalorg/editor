import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { SceneDocument } from '../document/scene-document'
import { SceneSaveReplica } from '../document/serialization'
import { loadCanonicalSnapshot } from '../runtime/scene-runtime'
import { ElementNode, ElementTypeNode, LevelNode } from '../schema'
import { sceneSnapshotBoundary } from '../store/history-control'
import { createSceneEnvironment } from '../store/scene-environment'
import { createSceneStore, prepareSceneSnapshot, sceneDocumentOf } from '../store/use-scene'
import { loadMigration, withLoadMigrationPolicy } from '../utils/load-migration'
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
    expect(canonical).not.toHaveProperty('familyVersions')
    expect(createHash('sha256').update(JSON.stringify(canonical)).digest('hex')).toBe(hash)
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
  const element = ElementNode.parse({
    id: 'element_ingress',
    bimClass: 'column',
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

test('strict legacy failures and schema-invalid upgrader output throw with family and node', () => {
  const broken = loadMigration(
    'broken-family',
    () => {
      throw new Error('bad legacy data')
    },
    (nodes) => ({ nodes }),
  )
  expect(() => withLoadMigrationPolicy(true, () => broken({}))).toThrow(SceneUpgradeError)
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
  const held = normalizeScene(source, { versions: nextVersions, strict: false }).scene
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
  expect(sceneDocumentOf(store).familyVersions).toEqual(FAMILY_VERSIONS)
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
