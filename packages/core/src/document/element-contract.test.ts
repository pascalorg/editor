import { describe, expect, test } from 'bun:test'
import { resolveElementTransform } from '../lib/element-transform'
import { createSceneApi } from '../registry/scene-api'
import { cloneNodesInto } from '../registry/subtree'
import { validateNodeRelations } from '../registry/validate-relations'
import { applyPatchWithDependencies } from '../runtime/apply'
import { diffSceneDocuments } from '../runtime/patch'
import { SiteNode, SlabNode, WallNode, ZoneNode } from '../schema'
import { BimClass, ELEMENT_CLASSES } from '../schema/element-classes'
import { BuildingNode } from '../schema/nodes/building'
import { ElementNode, ElementTypeNode, PlacementTable } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { AnyNode } from '../schema/types'
import { getLevelElevations } from '../services/storey'
import { createSceneEnvironment } from '../store/scene-environment'
import useScene, {
  applySceneOperationPatch,
  createSceneStore,
  nextSceneOperationState,
  type SceneOperationPatch,
  sceneDocumentOf,
} from '../store/use-scene'
import { cloneLevelSubtree, cloneSceneGraph } from '../utils/clone-scene-graph'
import { computeSceneBoundsXZ } from '../utils/scene-bounds'
import { validateBuildJson } from '../validation/validate-build-json'
import { DocumentIndexes } from './indexes'
import { SceneDocument } from './scene-document'
import type { DocumentPatch } from './types'

const local = { origin: 'local', history: 'record' } as const
const surface = {
  surfaceId: 'front',
  frame: { origin: [0, 0, 1], uAxis: [1, 0, 0], normal: [0, 0, 1] },
  polygon: [
    [-4, -4],
    [4, -4],
    [4, 4],
    [-4, 4],
  ],
  thickness: 0.2,
  cutMode: 'analytic-2d',
}
function fixture() {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({
    id: 'building_b',
    position: [10, 0, 0],
    rotation: [0, Math.PI / 2, 0],
  })
  const level = LevelNode.parse({
    id: 'level_l',
    parentId: building.id,
    baseElevation: 2,
    height: 3,
  })
  const partType = ElementTypeNode.parse({
    id: 'element-type_part',
    bimClass: 'column',
    shape: { kind: 'none' },
  })
  const type = ElementTypeNode.parse({
    id: 'element-type_t',
    bimClass: 'assembly',
    shape: { kind: 'none' },
    contracts: { hostsOpening: [surface] },
    parts: [
      {
        partId: 'pier',
        typeId: partType.id,
        bimClass: 'column',
        namePattern: 'Pier',
        localPosition: [1, 0, 0],
        localRotation: [0, 0, Math.PI / 2],
      },
    ],
  })
  const host = ElementNode.parse({
    id: 'element_host',
    bimClass: 'assembly',
    parentId: level.id,
    containedIn: level.id,
    typeId: type.id,
    position: [2, 0, 0],
    rotation: [0, Math.PI / 2, 0],
    placements: {
      generator: { kind: 'explicit' },
      rows: [
        {
          placementId: 'row',
          slotKey: 'i:0',
          pose: [3, 0, 0, 0, 0, Math.PI / 2],
          poseDelta: [99, 0, 0, 0, 0, 0],
          partOverrides: { pier: { poseDelta: [2, 0, 0, 0, 0, 0] } },
        },
      ],
    },
  })
  const child = ElementNode.parse({
    id: 'element_child',
    bimClass: 'window',
    parentId: host.id,
    containedIn: level.id,
    hostedBy: { hostId: host.id, hostPlacementId: 'row', surfaceId: 'front', cutMode: 'none' },
    position: [1, 2, 0.5],
    rotation: [0, Math.PI / 2, 0],
  })
  doc.transact(local, (tx) =>
    tx.createNodes([building, level, partType, type, host, child].map((node) => ({ node }))),
  )
  doc.history.clear()
  return { doc, building, level, partType, type, host, child }
}
const patch = (data: Partial<DocumentPatch>): DocumentPatch => ({
  nodeCreates: [],
  nodeUpdates: [],
  nodeDeletes: [],
  materialChanges: [],
  ...data,
})
function unchangedOnFailure(doc: SceneDocument, run: () => void) {
  const before = doc.snapshot(),
    revision = doc.revision()
  expect(run).toThrow()
  expect(doc.snapshot()).toEqual(before)
  expect(doc.revision()).toEqual(revision)
}
function close(actual: ArrayLike<number>, expected: readonly number[]) {
  expect(actual.length).toBe(expected.length)
  expected.forEach((n, i) => {
    expect(actual[i]).toBeCloseTo(n, 10)
  })
}

describe('element schemas and vocabulary', () => {
  test('all source element classes have unique slugs, IFC names and sentence-case labels', () => {
    // The referenced IFC source currently has 126 entries (the draft contract says 122).
    expect(Object.keys(ELEMENT_CLASSES)).toHaveLength(126)
    expect(new Set(Object.values(ELEMENT_CLASSES).map((c) => c.ifcClass)).size).toBe(126)
    expect(ELEMENT_CLASSES['communications-appliance']).toEqual({
      ifcClass: 'IfcCommunicationsAppliance',
      label: 'Communications appliance',
    })
    expect(ELEMENT_CLASSES.assembly.ifcClass).toBe('IfcElementAssembly')
    expect(BimClass.safeParse('made-up').success).toBe(false)
    for (const [slug, row] of Object.entries(ELEMENT_CLASSES)) {
      expect(BimClass.parse(slug)).toBe(slug)
      expect(slug).toMatch(/^[a-z]+(?:-[a-z]+)*$/)
      expect(row.label.slice(1)).toBe(row.label.slice(1).toLowerCase())
    }
  })
  test('new union members parse all shape arms, reject invalid discriminators and relationship shapes', () => {
    const { host, type } = fixture()
    expect(AnyNode.parse(host)).toEqual(host)
    expect(AnyNode.parse(type)).toEqual(type)
    expect(ElementTypeNode.safeParse({ ...type, parentId: 'level_l' }).success).toBe(false)
    const { doc } = fixture()
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.createNode(LevelNode.parse({ parentId: type.id }))),
    )
    expect(ElementNode.safeParse({ ...host, parentId: null }).success).toBe(false)
    expect(ElementNode.safeParse({ ...host, containedIn: 'element_other' }).success).toBe(false)
    expect(ElementNode.safeParse({ ...host, rotation: [0, Infinity, 0] }).success).toBe(false)
    const plainGeometry = {
      geometryHash: 'empty',
      bounds: [0, 0, 0, 0, 0, 0],
      materialSlots: [],
      parts: [],
    }
    const shapes = [
      {
        kind: 'script',
        source: {
          kind: 'script',
          script: 'a'.repeat(64),
          artifact: 'b'.repeat(64),
          manifest: { bounds: { min: [0, 0, 0], max: [0, 0, 0] }, triangles: 0 },
        },
        plainGeometry,
      },
      { kind: 'none' },
      { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      { kind: 'template', pin: { id: 'box', v: 1 } },
      { kind: 'mesh', plainGeometry },
    ]
    for (const shape of shapes)
      expect(ElementTypeNode.parse({ ...type, shape }).shape).toMatchObject(shape)
    expect(ElementTypeNode.safeParse({ ...type, shape: { kind: 'script' } }).success).toBe(false)
  })
  test('placement tables preserve complete retained rows, overrides and tombstones through JSON', () => {
    const table = PlacementTable.parse({
      generator: {
        kind: 'linear',
        count: 0,
        axis: [1, 0, 0],
        pitch: 2,
        align: 'start',
        namePattern: 'Rack',
      },
      rows: [],
      retainedOverrides: {
        'i:11': {
          placementId: 'old',
          slotKey: 'i:11',
          pose: [22, 0, 0, 0, 1, 0],
          poseMode: 'offset',
          poseDelta: [0, 1, 0, 0, 0, 0],
          paramOverrides: { height: 2.6 },
          partOverrides: { pier: { slotOverrides: { body: 'scene:mat_red' } } },
          detachedParts: ['pier'],
          suppressed: true,
        },
      },
    })
    expect(PlacementTable.parse(JSON.parse(JSON.stringify(table)))).toEqual(table)
    expect(
      PlacementTable.safeParse({ ...table, rows: Object.values(table.retainedOverrides!) }).success,
    ).toBe(false)
    expect(
      PlacementTable.safeParse({
        generator: { kind: 'explicit' },
        rows: [{ placementId: 'a', pose: [0, 0, 0, 0, 0, 0], poseMode: 'pinned' }],
      }).success,
    ).toBe(false)
  })
})

describe('transaction boundary', () => {
  test('parent, container and byLevel agree, including nested elements and detached roots', () => {
    const { doc, level, host, child } = fixture()
    expect(doc.byLevel(level.id).map((n) => n.id)).toContain(child.id)
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.updateNode(host.id, { containedIn: null })),
    )
    unchangedOnFailure(doc, () => doc.transact(local, (tx) => tx.reparentNode(child.id, level.id)))
    // A spatial id of the wrong runtime kind and ancestry disagree even if the id prefix parses.
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.updateNode(level.id, { type: 'item' })),
    )
    const root = ElementNode.parse({ bimClass: 'column', containedIn: null })
    doc.transact(local, (tx) => tx.createNode(root))
    expect(doc.byLevel(null).map((n) => n.id)).toContain(root.id)
    // A spatial container nested under a level cannot claim a null level for its elements.
    const nested = BuildingNode.parse({ parentId: level.id })
    const inBuilding = ElementNode.parse({
      bimClass: 'column',
      containedIn: nested.id,
      parentId: nested.id,
    })
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => {
        tx.createNode(nested)
        tx.createNode(inBuilding)
      }),
    )

    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) =>
        tx.updateNode(host.id, { containedIn: 'building_b', parentId: level.id }),
      ),
    )
  })
  test('direct updates and deletes reject every dangling reference and roll back indexes', () => {
    const { doc, type, partType, host, child } = fixture()
    for (const id of [type.id, partType.id])
      unchangedOnFailure(doc, () => doc.transact(local, (tx) => tx.deleteNode(id)))
    for (const data of [
      { typeId: 'element-type_missing' },
      { supportedBy: { nodeId: 'element_missing' } },
      { supportedBy: { nodeId: type.id } },
      {
        hostedBy: {
          hostId: host.id,
          hostPlacementId: 'missing',
          surfaceId: 'front',
          cutMode: 'none',
        },
      },
      {
        hostedBy: {
          hostId: host.id,
          hostPlacementId: 'row',
          surfaceId: 'missing',
          cutMode: 'none',
        },
      },
      { partOf: { assemblyId: 'element_missing', partId: 'p' } },
    ])
      unchangedOnFailure(doc, () =>
        doc.transact(local, (tx) => tx.updateNode(child.id, data as Partial<AnyNode>)),
      )
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.updateNode(type.id, { contracts: { hostsOpening: [] } })),
    )
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) =>
        tx.updateNode(host.id, { placements: { generator: { kind: 'explicit' }, rows: [] } }),
      ),
    )
    // Failed removals restore reverse references: repeated deletion must still fail.
    unchangedOnFailure(doc, () => doc.transact(local, (tx) => tx.deleteNode(partType.id)))
    doc.transact(local, (tx) => {
      tx.updateNode(host.id, {}, ['typeId'])
      tx.updateNode(child.id, {}, ['hostedBy'])
      tx.updateNode(child.id, { parentId: 'level_l' })
      tx.deleteNode(type.id)
      tx.deleteNode(partType.id)
    })
    expect(doc.get(type.id)).toBeUndefined()
    doc.history.undo()
    expect(doc.get(type.id)).toBeDefined()
    doc.history.redo()
    expect(doc.get(partType.id)).toBeUndefined()
  })
  test('support and assembly reverse references guard changes outside parent ancestry', () => {
    const { doc, host, child } = fixture()
    const support = ElementNode.parse({
      id: 'element_support',
      bimClass: 'slab',
      containedIn: 'level_l',
      parentId: 'level_l',
    })
    doc.transact(local, (tx) => {
      tx.createNode(support)
      tx.updateNode(child.id, {
        supportedBy: { nodeId: support.id },
        partOf: { assemblyId: support.id, partId: 'p' },
      })
    })
    unchangedOnFailure(doc, () => doc.transact(local, (tx) => tx.deleteNode(support.id)))
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.updateNode(support.id, { containedIn: null, parentId: null })),
    )
    doc.transact(local, (tx) => {
      tx.updateNode(child.id, {
        supportedBy: { nodeId: 'ground' },
        partOf: { assemblyId: host.id, partId: 'p' },
      })
      tx.deleteNode(support.id)
    })
    expect(doc.get(child.id)).toBeDefined()
  })
  test('raw replay deletes and updates are guarded, including a live host', () => {
    const { doc, type, host, child } = fixture()
    for (const node of [type, host])
      unchangedOnFailure(doc, () =>
        doc.apply(patch({ nodeDeletes: [{ node, position: -1 }] }), doc.revision(), local),
      )
    unchangedOnFailure(doc, () =>
      doc.apply(
        patch({ nodeUpdates: [{ id: child.id, data: { typeId: 'element-type_missing' } }] }),
        doc.revision(),
        local,
      ),
    )
    const before = doc.snapshot()
    const commit = doc.transact(local, (tx) => tx.updateNode(host.id, { name: 'Changed' })).commit!
    const copy = new SceneDocument(before)
    copy.apply(commit.patch, copy.revision(), local)
    expect(copy.snapshot()).toEqual(doc.snapshot())
    copy.apply(commit.inverse, copy.revision(), local)
    expect(copy.snapshot()).toEqual(before)
  })
  test('settlers cannot publish invalid references; legacy loads remain tolerant', () => {
    const { doc, host, child } = fixture()
    const stop = doc.registerSettler((_, tx) =>
      tx.updateNode(child.id, { typeId: 'element-type_missing' }),
    )
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.updateNode(host.id, { name: 'Trigger' })),
    )
    stop()
    const saved = doc.snapshot()
    const malformed = {
      ...saved,
      nodes: {
        ...saved.nodes,
        [child.id]: { ...saved.nodes[child.id], typeId: 'element-type_missing' },
      },
    } as typeof saved
    const legacy = new SceneDocument(malformed)
    expect(legacy.get(child.id)).toEqual(malformed.nodes[child.id])
    // An unrelated edit must not start validating this legacy branch.
    const unrelated = ElementNode.parse({ bimClass: 'plate', containedIn: null })
    legacy.transact(local, (tx) => tx.createNode(unrelated))
    unchangedOnFailure(legacy, () =>
      legacy.transact(local, (tx) => tx.updateNode(child.id, { name: 'Touched' })),
    )
  })
  test('reverse indexes cover type parts, hosts, assembly and supports with removal', () => {
    const { doc, type, partType, host, child } = fixture()
    const nodes = new Map(Object.values(doc.snapshot().nodes).map((n) => [n.id, n]))
    const indexes = new DocumentIndexes(nodes)
    for (const node of nodes.values()) indexes.node(undefined, node)
    expect(indexes.byType.get(type.id)?.has(host.id)).toBe(true)
    expect(indexes.byType.get(partType.id)?.has(type.id)).toBe(true)
    expect(indexes.byHost.get(host.id)?.has(child.id)).toBe(true)
    const linked = {
      ...child,
      partOf: { assemblyId: host.id, partId: 'p' },
      supportedBy: { nodeId: host.id },
    }
    indexes.node(child, linked)
    expect(indexes.byAssembly.get(host.id)?.has(child.id)).toBe(true)
    expect(indexes.bySupport.get(host.id)?.has(child.id)).toBe(true)
    indexes.node(linked, undefined)
    expect(indexes.byAssembly.has(host.id)).toBe(false)
    expect(indexes.bySupport.has(host.id)).toBe(false)
    expect(indexes.byHost.has(host.id)).toBe(false)
  })
  test('legacy relation entry point shares element validation', () => {
    const { doc, host } = fixture(),
      before = doc.snapshot().nodes
    const next = {
      ...before,
      [host.id]: { ...host, typeId: 'element-type_missing' },
    } as typeof before
    expect(() => validateNodeRelations(before, next, [host.id])).toThrow('Missing element type')
  })
})

describe('effective rigid transforms', () => {
  test('composes a hosted row beneath rotated ancestors in the surface chart', () => {
    const { doc, child } = fixture()
    const matrix = resolveElementTransform(doc, { nodeId: child.id })
    // Building and host yaw combine to pi; row roll maps [u,v] to [-v,u].
    close(matrix.slice(12, 15), [9, 3, -3.5])
    close(matrix.slice(0, 3), [0, 0, 1])
    close(matrix.slice(4, 7), [1, 0, 0])
    close(matrix.slice(8, 11), [0, 1, 0])
  })
  test('composes row, part local pose and part delta exactly once', () => {
    const { doc, host } = fixture()
    close(
      resolveElementTransform(doc, { nodeId: host.id, placementId: 'row' }).slice(12, 15),
      [7, 2, -2],
    )
    close(
      resolveElementTransform(doc, { nodeId: host.id, placementId: 'row', partId: 'pier' }).slice(
        12,
        15,
      ),
      [9, 3, -2],
    )
    expect(() =>
      resolveElementTransform(doc, { nodeId: host.id, placementId: 'unknown' }),
    ).toThrow()
    expect(() => resolveElementTransform(doc, { nodeId: host.id, partId: 'unknown' })).toThrow()
  })
  test('rejects missing surfaces, bad frames and cyclic legacy ancestry explicitly', () => {
    const { doc, host, child, type } = fixture()
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) =>
        tx.updateNode(type.id, {
          contracts: {
            hostsOpening: [
              { ...surface, frame: { origin: [0, 0, 0], uAxis: [2, 0, 0], normal: [0, 0, 1] } },
            ],
          },
        } as Partial<AnyNode>),
      ),
    )
    const broken = new SceneDocument({
      ...doc.snapshot(),
      nodes: { ...doc.snapshot().nodes, [host.id]: { ...host, parentId: child.id } },
    })
    expect(() => resolveElementTransform(broken, { nodeId: child.id })).toThrow('cycle')
  })
})

describe('clone and nonphysical policies', () => {
  test('whole scenes remap types and relationships but preserve local identities and authored strings', () => {
    const { doc, host, child, type } = fixture()
    doc.transact(local, (tx) => tx.updateNode(host.id, { params: { mark: type.id } }))
    const snapshot = doc.snapshot(),
      clone = cloneSceneGraph(snapshot)
    const newHost = Object.values(clone.nodes).find(
      (n) => n.type === 'element' && !n.hostedBy,
    ) as ElementNode
    const newChild = Object.values(clone.nodes).find(
      (n) => n.type === 'element' && n.hostedBy,
    ) as ElementNode
    const newType = clone.nodes[newHost.typeId!] as ElementTypeNode
    expect(newHost.id).not.toBe(host.id)
    expect(newHost.typeId).not.toBe(type.id)
    expect(newHost.params.mark).toBe(type.id)
    expect(newHost.placements).toEqual(host.placements)
    expect(newChild.hostedBy).toEqual({ ...child.hostedBy!, hostId: newHost.id })
    expect(clone.nodes[newType.parts![0]!.typeId!]?.type).toBe('element-type')
    const copy = new SceneDocument({ ...snapshot, ...clone })
    copy.transact(local, (tx) => tx.updateNode(newHost.id, { name: 'Valid copy' }))
  })
  test('level and clipboard clones preserve shared external types and remap internal links', () => {
    const { doc, host, child, level, type } = fixture(),
      snapshot = doc.snapshot()
    const levelClone = cloneLevelSubtree(snapshot.nodes, level.id)
    const newHost = levelClone.clonedNodes.find(
      (n) => n.type === 'element' && !n.hostedBy,
    ) as ElementNode
    expect(newHost.typeId).toBe(type.id)
    expect(newHost.containedIn).toBe(levelClone.newLevelId)
    const paste = cloneNodesInto([doc.get(host.id)!, doc.get(child.id)!], {
      rootId: host.id,
      parentId: 'level_other',
    })
    const pasted = paste.nodes[0] as ElementNode,
      pastedChild = paste.nodes[1] as ElementNode
    expect(pasted.typeId).toBe(type.id)
    expect(pasted.containedIn).toBe('level_other')
    expect(pastedChild.containedIn).toBe('level_other')
    expect(pastedChild.hostedBy?.hostId).toBe(pasted.id)
    const typeCopy = cloneNodesInto([type], {
      rootId: type.id,
      parentId: level.id,
      position: [100, 0, 0],
    }).nodes[0]!
    expect(typeCopy.parentId).toBeNull()
    expect('position' in typeCopy).toBe(false)
  })
  test('type definitions contribute no scene bounds or physical build counts', () => {
    const { type } = fixture()
    const malformed = { ...type, position: [1e9, 0, 1e9] } as AnyNode
    expect(computeSceneBoundsXZ([malformed])).toBeNull()
    const result = validateBuildJson({ nodes: { [type.id]: type }, rootNodeIds: [type.id] })
    expect(result.stats.total).toBe(0)
    expect(result.stats.byType['element-type']).toBeUndefined()
    expect(result.schemaIssueCount).toBe(0)
  })
})

describe('element persistence and mutation regressions', () => {
  test.each(['document', 'store', 'patch'] as const)(
    'unrelated sibling writes tolerate a malformed loaded element through %s',
    (writer) => {
      const { doc, level, host } = fixture()
      const snapshot = structuredClone(doc.snapshot())
      snapshot.nodes[host.id] = { ...host, typeId: 'element-type_missing' }
      const environment = createSceneEnvironment('element-tolerant-siblings')
      const store = createSceneStore(environment)
      try {
        store.document.load(snapshot)
        doc.load(snapshot)
        const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
        const valid = ElementNode.parse({
          parentId: level.id,
          containedIn: level.id,
          bimClass: 'column',
        })
        for (const sibling of [wall, valid]) {
          if (writer === 'document') {
            doc.transact(local, (tx) => tx.createNode(sibling))
            doc.transact(local, (tx) => tx.deleteNode(sibling.id))
          } else if (writer === 'store') {
            store.getState().createNode(sibling)
            store.getState().deleteNode(sibling.id)
          } else {
            const before = store.document.snapshot()
            const position = (before.nodes[level.id] as LevelNode).children.length
            const created = nextSceneOperationState(
              before,
              patch({ nodeCreates: [{ node: sibling, position }] }),
            )
            expect(created).not.toBeNull()
            expect(
              nextSceneOperationState(
                { ...before, ...created! },
                patch({ nodeDeletes: [{ node: sibling, position }] }),
              ),
            ).not.toBeNull()
          }
        }
        expect(store.document.get(host.id)?.type).toBe('element')
      } finally {
        environment.dispose()
      }
    },
  )
  test.each(['hostedBy', 'partOf'] as const)(
    'in-place duplication preserves %s and containment without a destination reader',
    (binding) => {
      const { doc, host, child } = fixture()
      const original =
        binding === 'hostedBy'
          ? child
          : ElementNode.parse({
              ...child,
              hostedBy: undefined,
              partOf: { assemblyId: host.id, partId: 'pier' },
            })
      const copied = cloneNodesInto([original], {
        rootId: original.id,
        parentId: original.parentId,
      })
      expect(copied.nodes[0]).toMatchObject({
        parentId: original.parentId,
        containedIn: original.containedIn,
        [binding]: original[binding],
      })
      expect(() =>
        doc.transact(local, (tx) => tx.createNodes(copied.nodes.map((node) => ({ node })))),
      ).not.toThrow()
    },
  )
  test.each(['absent', 'different', 'suppressed', 'matching'] as const)(
    'pasting onto a host with %s placements keeps only an active destination placement',
    (rows) => {
      const { doc, host, child } = fixture()
      const destination = ElementNode.parse({
        ...host,
        id: 'element_destination',
        placements:
          rows === 'absent'
            ? undefined
            : {
                ...host.placements,
                rows: host.placements!.rows.map((row) => ({
                  ...row,
                  placementId: rows === 'different' ? 'other_row' : row.placementId,
                  suppressed: rows === 'suppressed',
                })),
              },
      })
      doc.transact(local, (tx) => tx.createNode(destination))
      const environment = createSceneEnvironment('element-placement-paste')
      const store = createSceneStore(environment)
      try {
        store.document.load(doc.snapshot())
        const id = createSceneApi(store).cloneNodesInto!([child], {
          rootId: child.id,
          parentId: destination.id,
        })!
        const copied = store.getState().nodes[id] as ElementNode
        expect(copied.hostedBy?.hostId).toBe(destination.id)
        expect(copied.hostedBy?.hostPlacementId).toBe(rows === 'matching' ? 'row' : undefined)
      } finally {
        environment.dispose()
      }
    },
  )
  test('site loads retain type definitions and detached elements through save and reload', () => {
    const { doc, building, type, host } = fixture()
    const site = SiteNode.parse({ id: 'site_s' })
    const detached = ElementNode.parse({ bimClass: 'column', containedIn: null })
    doc.transact(local, (tx) => {
      tx.createNode(site)
      tx.reparentNode(building.id, site.id)
      tx.createNode(detached)
    })
    const environment = createSceneEnvironment('element-load')
    const store = createSceneStore(environment)
    try {
      const snapshot = doc.snapshot()
      store.getState().setScene(snapshot.nodes, snapshot.rootNodeIds)
      expect(store.getState().rootNodeIds[0]).toBe(site.id)
      expect(store.getState().nodes[type.id]).toEqual(type)
      expect(store.getState().nodes[detached.id]).toEqual(detached)
      const saved = sceneDocumentOf(store)
      store.getState().setScene(saved.nodes, saved.rootNodeIds)
      expect(sceneDocumentOf(store)).toEqual(saved)
      expect(() => store.getState().updateNode(host.id, { name: 'Reloaded' })).not.toThrow()
    } finally {
      environment.dispose()
    }
  })
  test('element types reject raw child orders, empty children and attachments after tolerant load', () => {
    const { doc, type } = fixture()
    const wall = WallNode.parse({ start: [0, 0], end: [4, 0], parentId: type.id })
    unchangedOnFailure(doc, () =>
      doc.apply(
        patch({
          nodeCreates: [{ node: wall, position: -1 }],
          orderChanges: [
            { parentId: type.id, id: wall.id, position: { previous: null, next: null } },
          ],
        }),
        doc.revision(),
        local,
      ),
    )
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.updateNode(type.id, { children: [] } as Partial<AnyNode>)),
    )
    const saved = doc.snapshot()
    doc.load({
      ...saved,
      nodes: { ...saved.nodes, [type.id]: { ...type, children: [] } as AnyNode },
    })
    unchangedOnFailure(doc, () => doc.transact(local, (tx) => tx.createNode(wall)))
    const rootWall = WallNode.parse({ start: [0, 0], end: [4, 0] })
    doc.transact(local, (tx) => tx.createNode(rootWall))
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) => tx.reparentNode(rootWall.id, type.id)),
    )
  })
  test('all patch entry points reject broken reverse references without publishing or throwing', () => {
    const { doc, type, child, level } = fixture()
    const support = WallNode.parse({ start: [0, 0], end: [4, 0], parentId: level.id })
    doc.transact(local, (tx) => {
      tx.createNode(support)
      tx.updateNode(child.id, { supportedBy: { nodeId: support.id } })
    })
    const before = doc.snapshot()
    const patches: SceneOperationPatch[] = [
      patch({
        nodeDeletes: [{ node: type, position: before.rootNodeIds.indexOf(type.id) }],
      }) as SceneOperationPatch,
      {
        ...patch({}),
        nodeUpdates: [{ id: type.id, data: { contracts: { hostsOpening: [] } }, removeFields: [] }],
      },
      patch({
        nodeDeletes: [
          {
            node: support,
            position: (before.nodes[level.id] as LevelNode).children.indexOf(support.id),
          },
        ],
      }) as SceneOperationPatch,
    ]
    const saved = useScene.document.snapshot()
    try {
      useScene.document.load(before)
      for (const change of patches) {
        const next = { ...before.nodes }
        for (const entry of change.nodeDeletes) delete next[entry.node.id]
        for (const entry of change.nodeUpdates)
          next[entry.id] = { ...next[entry.id]!, ...entry.data } as AnyNode
        const ids = [
          ...change.nodeDeletes.map((entry) => entry.node.id),
          ...change.nodeUpdates.map((entry) => entry.id),
        ]
        expect(() => validateNodeRelations(before.nodes, next, ids)).toThrow()
        expect(nextSceneOperationState(before, change)).toBeNull()
        expect(applyPatchWithDependencies(before, change, [], before).ok).toBe(false)
        expect(applySceneOperationPatch(change)).toBe(false)
        expect(useScene.document.snapshot()).toEqual(before)
      }
    } finally {
      useScene.document.load(saved)
    }
  })
  test('building-contained elements survive schema validation, build validation and patch diffs', () => {
    const { doc, building } = fixture()
    const element = ElementNode.parse({
      bimClass: 'column',
      containedIn: building.id,
      parentId: building.id,
    })
    doc.transact(local, (tx) => tx.createNode(element))
    const before = doc.snapshot()
    expect(AnyNode.safeParse(before.nodes[building.id]).success).toBe(true)
    expect(validateBuildJson(before).ok).toBe(true)
    doc.transact(local, (tx) => tx.updateNode(building.id, { name: 'Building' }))
    expect(
      nextSceneOperationState(before, diffSceneDocuments(before, doc.snapshot())),
    ).not.toBeNull()
  })
  test('pasted type definitions remain roots through the scene API', () => {
    const { doc, type, level } = fixture()
    const environment = createSceneEnvironment('element-paste')
    const store = createSceneStore(environment)
    try {
      store.document.load(doc.snapshot())
      const id = createSceneApi(store).cloneNodesInto!([type], {
        rootId: type.id,
        parentId: level.id,
      })!
      expect(store.getState().nodes[id]?.parentId).toBeNull()
    } finally {
      environment.dispose()
    }
  })
  test('pasting hosted elements onto another element retargets the host and containment', () => {
    const { doc, host, child } = fixture()
    const destination = ElementNode.parse({ ...host, id: 'element_destination' })
    doc.transact(local, (tx) => tx.createNode(destination))
    const environment = createSceneEnvironment('element-host-paste')
    const store = createSceneStore(environment)
    try {
      store.document.load(doc.snapshot())
      const id = createSceneApi(store).cloneNodesInto!([child], {
        rootId: child.id,
        parentId: destination.id,
      })!
      expect(store.getState().nodes[id]).toMatchObject({
        parentId: destination.id,
        hostedBy: { hostId: destination.id },
        containedIn: destination.containedIn,
      })
    } finally {
      environment.dispose()
    }
  })
  test('moving a pasted subtree clears external assembly links on descendants', () => {
    const { doc, host, child, level } = fixture()
    const assembly = ElementNode.parse({ ...host, id: 'element_external' })
    const destination = LevelNode.parse({ ...level, id: 'level_other' })
    doc.transact(local, (tx) => {
      tx.createNode(assembly)
      tx.createNode(destination)
      tx.updateNode(child.id, { partOf: { assemblyId: assembly.id, partId: 'p' } })
    })
    const result = cloneNodesInto([doc.get(host.id)!, doc.get(child.id)!], {
      rootId: host.id,
      parentId: destination.id,
    })
    expect((result.nodes[1] as ElementNode).partOf).toBeUndefined()
    expect(() =>
      doc.transact(local, (tx) => tx.createNodes(result.nodes.map((node) => ({ node })))),
    ).not.toThrow()
  })
  test('element transforms include the shared foundation lift of upper storeys', () => {
    const building = BuildingNode.parse({ id: 'building_lift' })
    const ground = LevelNode.parse({
      id: 'level_ground',
      parentId: building.id,
      level: 0,
      height: 3,
    })
    const upper = LevelNode.parse({ id: 'level_upper', parentId: building.id, level: 1 })
    const polygon = [
      [0, 0],
      [8, 0],
      [8, 8],
      [0, 8],
    ]
    const zone = ZoneNode.parse({ name: 'Room', parentId: ground.id, polygon, spaceRole: 'room' })
    const slab = SlabNode.parse({
      parentId: ground.id,
      polygon,
      plateRole: 'base',
      zoneIds: [zone.id],
      foundation: { type: 'solid', height: 0.5 },
      elevation: 0.7,
      floorHeight: 0.7,
    })
    const wall = WallNode.parse({
      parentId: upper.id,
      start: [1, 1],
      end: [7, 1],
    })
    const element = ElementNode.parse({
      parentId: upper.id,
      containedIn: upper.id,
      bimClass: 'column',
    })
    const doc = new SceneDocument()
    doc.transact(local, (tx) =>
      tx.createNodes(
        [building, ground, upper, zone, slab, wall, element].map((node) => ({ node })),
      ),
    )
    const expected = getLevelElevations(doc.snapshot().nodes).get(upper.id)!.baseY
    expect(expected).toBeGreaterThan(3)
    expect(resolveElementTransform(doc, { nodeId: element.id })[13]).toBeCloseTo(expected, 10)
    doc.transact(local, (tx) => {
      tx.updateNode(ground.id, { height: 4 })
      expect(resolveElementTransform(doc, { nodeId: element.id })[13]).toBeCloseTo(expected + 1, 10)
    })
    expect(resolveElementTransform(doc, { nodeId: element.id })[13]).toBeCloseTo(expected + 1, 10)
    doc.history.undo()
    expect(resolveElementTransform(doc, { nodeId: element.id })[13]).toBeCloseTo(expected, 10)
  })
  test('type parts, assembly and support links reject self references and mutual cycles', () => {
    const { doc, type, partType, child } = fixture()
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) =>
        tx.updateNode(partType.id, { parts: [{ ...type.parts![0]!, typeId: type.id }] }),
      ),
    )
    unchangedOnFailure(doc, () =>
      doc.transact(local, (tx) =>
        tx.updateNode(type.id, { parts: [{ ...type.parts![0]!, typeId: type.id }] }),
      ),
    )
    for (const data of [
      { partOf: { assemblyId: child.id, partId: 'loop' } },
      { supportedBy: { nodeId: child.id } },
    ])
      unchangedOnFailure(doc, () => doc.transact(local, (tx) => tx.updateNode(child.id, data)))
    const sibling = ElementNode.parse({ ...child, id: 'element_sibling' })
    doc.transact(local, (tx) => tx.createNode(sibling))
    for (const key of ['partOf', 'supportedBy'] as const) {
      const link = (id: string) =>
        key === 'partOf' ? { assemblyId: id, partId: 'p' } : { nodeId: id }
      unchangedOnFailure(doc, () =>
        doc.transact(local, (tx) => {
          tx.updateNode(child.id, { [key]: link(sibling.id) })
          tx.updateNode(sibling.id, { [key]: link(child.id) })
        }),
      )
    }
  })
  test('bulk reparenting onto a type rejects with a relation error and leaves the scene intact', () => {
    const { doc, type, level } = fixture()
    const wall = WallNode.parse({ start: [0, 0], end: [4, 0], parentId: level.id })
    doc.transact(local, (tx) => tx.createNode(wall))
    const environment = createSceneEnvironment('element-reparent')
    const store = createSceneStore(environment)
    try {
      store.document.load(doc.snapshot())
      expect(() =>
        store
          .getState()
          .applyNodeChanges({ update: [{ id: wall.id, data: { parentId: type.id } }] }),
      ).toThrow('Element types cannot contain spatial children')
      expect(store.document.snapshot()).toEqual(doc.snapshot())
    } finally {
      environment.dispose()
    }
  })
  test('element scale is rejected by create, update, bulk, raw and patch writers', () => {
    const { doc, host } = fixture()
    const environment = createSceneEnvironment('element-scale')
    const store = createSceneStore(environment)
    const scaled = { ...host, id: 'element_scaled', scale: [2, 2, 2] } as unknown as AnyNode
    const data = { scale: [2, 2, 2] } as Partial<AnyNode>
    try {
      store.document.load(doc.snapshot())
      for (const write of [
        () => store.getState().createNode(scaled),
        () => store.getState().createNodes([{ node: scaled }]),
        () => store.getState().updateNode(host.id, data),
        () => store.getState().updateNodes([{ id: host.id, data }]),
        () => store.getState().applyNodeChanges({ update: [{ id: host.id, data }] }),
        () =>
          store.setState({ nodes: { ...store.getState().nodes, [host.id]: { ...host, ...data } } }),
      ])
        expect(write).toThrow('scale')
      expect(store.document.snapshot()).toEqual(doc.snapshot())
      expect(
        nextSceneOperationState(doc.snapshot(), {
          ...patch({}),
          nodeUpdates: [{ id: host.id, data, removeFields: [] }],
        }),
      ).toBeNull()
    } finally {
      environment.dispose()
    }
  })
})
