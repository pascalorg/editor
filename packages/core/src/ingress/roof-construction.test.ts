import { expect, test } from 'bun:test'
import { applySceneWrites } from '../agent-operations/apply-changes'
import { SceneDocument } from '../document/scene-document'
import { gutterSurfaceHost } from '../node-behaviors/gutter-surfaces'
import { cloneNodesInto } from '../registry/subtree'
import { LegacyDownspoutNode } from '../schema/nodes/downspout'
import { ElementNode } from '../schema/nodes/element'
import { LegacyGutterNode } from '../schema/nodes/gutter'
import { LevelNode } from '../schema/nodes/level'
import { LegacyRoofNode } from '../schema/nodes/roof'
import { LegacyRoofSegmentNode } from '../schema/nodes/roof-segment'
import { LegacySkylightNode as SkylightNode } from '../schema/nodes/skylight'
import { LegacyWindowNode as WindowNode } from '../schema/nodes/window'
import type { AnyNode } from '../schema/types'
import { supportsPortLinks } from '../services/port-links'
import { createSceneEnvironment } from '../store/scene-environment'
import { createSceneStore } from '../store/use-scene'
import {
  FAMILY_VERSIONS,
  normalizeIncomingNode,
  normalizeScene,
  type StoredScene,
  upgradeFamilies,
} from './normalize-scene'

const roof = LegacyRoofNode.parse({
  id: 'roof_top',
  parentId: 'level_one',
  children: ['rseg_main'],
  support: { kind: 'walls' },
})
const part = LegacyRoofSegmentNode.parse({
  id: 'rseg_main',
  parentId: roof.id,
  pitch: 37,
  children: ['gutter_edge', 'downspout_rain', 'downspout_free', 'skylight_glass', 'window_gable'],
})
const run = LegacyGutterNode.parse({
  id: 'gutter_edge',
  parentId: part.id,
  roofSegmentId: part.id,
  position: [0, 0, 3],
  length: 6,
  arc: { radius: 8, centerZ: 8, centerX: 0 },
  outlets: [
    { id: 'spare', offset: -1 },
    { id: 'bore', offset: 1 },
  ],
})
const drop = {
  ...LegacyDownspoutNode.parse({
    id: 'downspout_rain',
    parentId: part.id,
    lengthMode: 'manual',
    length: 1.83,
  }),
  gutterId: run.id,
  outletId: 'bore',
}
const free = LegacyDownspoutNode.parse({ id: 'downspout_free', parentId: part.id })
const skylight = SkylightNode.parse({
  id: 'skylight_glass',
  parentId: part.id,
  roofSegmentId: part.id,
})
const window = WindowNode.parse({
  id: 'window_gable',
  parentId: part.id,
  roofSegmentId: part.id,
  roofFace: 'left',
})
const level = LevelNode.parse({ id: 'level_one', children: [roof.id] })
const old = {
  ...FAMILY_VERSIONS,
  window: 4,
  roof: 4,
  'roof-segment': 7,
  gutter: 5,
  downspout: 3,
  skylight: 2,
}
function scene(familyVersions?: Record<string, number>): StoredScene {
  return {
    nodes: Object.fromEntries(
      [drop, free, skylight, window, run, part, roof, level].map((n) => [n.id, n]),
    ),
    rootNodeIds: [level.id],
    familyVersions,
  }
}
const options = { strict: true }
for (const versions of [undefined, old])
  test(`roof ingress from ${versions ? 'previous' : 'absent'} versions preserves authored geometry and pairs drops in either dictionary order`, () => {
    const input = scene(versions)
    const snapshot = structuredClone(input)
    const current = normalizeScene(input, options).scene
    const nodes = current.nodes as Record<string, AnyNode>
    expect(input).toEqual(snapshot)
    expect(current.familyVersions).toMatchObject({
      roof: 5,
      'roof-segment': 8,
      gutter: 6,
      downspout: 4,
    })
    expect(nodes[roof.id]).toMatchObject({
      containedIn: level.id,
      support: { kind: 'walls' },
      children: [part.id],
    })
    expect(nodes[part.id]).toMatchObject({
      partOf: { assemblyId: roof.id, partId: part.id },
      pitch: 37,
      children: part.children,
    })
    expect(nodes[skylight.id]).toMatchObject({ parentId: part.id, roofSegmentId: part.id })
    expect(nodes[window.id]).toMatchObject({
      parentId: part.id,
      roofSegmentId: part.id,
      roofFace: 'left',
    })
    const gutter = nodes[run.id]
    if (gutter?.type !== 'gutter') throw Error('Missing run')
    const hostedBy = { hostId: part.id, surfaceId: 'eave:+Z', cutMode: 'none' }
    expect(gutter).toMatchObject({
      hostedBy,
      outlets: run.outlets,
      links: [{ port: 'outlet:bore', target: drop.id, targetPort: 'top', mode: 'linked' }],
    })
    expect(nodes[drop.id]).toMatchObject({
      hostedBy,
      links: [{ port: 'top', target: run.id, targetPort: 'outlet:bore', mode: 'linked' }],
      length: 1.83,
      lengthMode: 'manual',
    })
    expect(nodes[drop.id]).not.toHaveProperty('gutterId')
    expect(nodes[drop.id]).not.toHaveProperty('outletId')
    expect(nodes[free.id]).toMatchObject({ links: [] })
    expect(supportsPortLinks(gutter)).toBe(false)
    expect(gutterSurfaceHost.features!(gutter, (id) => nodes[id])).toEqual([
      'run',
      'outlet:spare',
      'outlet:bore',
    ])
    expect(
      gutterSurfaceHost.evaluate!(gutter, 'outlet:bore', 0, 0, (id) => nodes[id]).position[0],
    ).not.toBeCloseTo(1, 4)
    const saved = JSON.parse(JSON.stringify(current))
    expect(JSON.parse(JSON.stringify(normalizeScene(saved, options).scene))).toEqual(saved)
  })
test('a copied roof keeps local outlet keys and remaps its glazing, parts and both peers', () => {
  const nodes = upgradeFamilies(scene(old), options).nodes as Record<string, AnyNode>
  const { nodes: copies, idMap } = cloneNodesInto(
    Object.values(nodes).filter((n) => n.id !== level.id),
    { rootId: roof.id, parentId: level.id },
    (id) => nodes[id],
  )
  const copy = (id: string) => copies.find((n) => n.id === idMap.get(id))
  expect(copy(part.id)).toMatchObject({
    partOf: { partId: idMap.get(part.id), assemblyId: idMap.get(roof.id) },
  })
  for (const id of [window.id, skylight.id, run.id])
    expect(copy(id)).toMatchObject({ roofSegmentId: idMap.get(part.id) })
  expect(copy(run.id)).toMatchObject({
    links: [{ port: 'outlet:bore', target: idMap.get(drop.id) }],
  })
  expect(copy(drop.id)).toMatchObject({
    links: [{ targetPort: 'outlet:bore', target: idMap.get(run.id) }],
  })
})
test('duplicate bores, occupied, one-sided and absent outlets fail closed without rewriting current data', () => {
  const current = upgradeFamilies(scene(old), options)
  const nodes = current.nodes as Record<string, AnyNode>
  const gutter = nodes[run.id],
    drain = nodes[drop.id]
  if (gutter?.type !== 'gutter' || drain?.type !== 'downspout') throw Error('Missing pair')
  expect(() => normalizeIncomingNode({ ...drain, gutterId: run.id, outletId: 'bore' })).toThrow()
  for (const patch of [
    { outlets: [...gutter.outlets, ...gutter.outlets] },
    { links: [] },
    { outlets: [] },
  ]) {
    expect(() =>
      upgradeFamilies(
        { ...current, nodes: { ...nodes, [gutter.id]: { ...gutter, ...patch } } },
        options,
      ),
    ).toThrow()
  }
  const occupied = {
    ...current,
    nodes: {
      ...nodes,
      [free.id]: { ...drain, id: free.id },
      [run.id]: { ...gutter, links: [...gutter.links, { ...gutter.links[0], target: free.id }] },
    },
  }
  expect(() => upgradeFamilies(occupied, options)).toThrow('occupied')
  const held = normalizeScene(occupied, { strict: false }).scene
  expect(held.quarantine?.nodes[run.id]).toEqual(occupied.nodes[run.id])
  expect(held.quarantine?.nodes[drop.id]).toEqual(occupied.nodes[drop.id])
})
test('a held general roof keeps its construction when the native recipe activates', () => {
  const general = ElementNode.parse({
    id: 'element_flat',
    bimClass: 'roof',
    parentId: level.id,
    containedIn: level.id,
    shapeSource: { kind: 'none' },
  })
  const current = upgradeFamilies(
    {
      ...scene(old),
      nodes: { [level.id]: { ...level, children: [general.id] }, [general.id]: general },
    },
    options,
  )
  expect(current.nodes[general.id]).toMatchObject({ type: 'roof', shapeSource: { kind: 'none' } })
  expect(current.nodes[general.id]).not.toHaveProperty('support')
})

test('an indexed deletion removes only the matching bore and undo restores the full attachment', () => {
  const data = normalizeScene(scene(old), options).scene
  const doc = new SceneDocument({
    ...data,
    nodes: data.nodes as Record<string, AnyNode>,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  const initial = doc.snapshot()
  const preview = applySceneWrites(initial.nodes, [{ op: 'delete', id: drop.id }])
  expect(preview[run.id]).toMatchObject({ links: [], outlets: [run.outlets[0]] })
  expect(initial.nodes[run.id]).toMatchObject({ outlets: run.outlets })
  doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.deleteNode(drop.id))
  expect(doc.get(drop.id)).toBeUndefined()
  expect(doc.get(run.id)).toMatchObject({ links: [], outlets: [run.outlets[0]] })
  doc.history.undo()
  expect(doc.snapshot().nodes).toEqual(initial.nodes)
  doc.history.redo()
  expect(doc.get(run.id)).toMatchObject({ links: [], outlets: [run.outlets[0]] })
})

test('curb support rejects self-support and a lost host releases its roof at the authored pose', () => {
  const support = { kind: 'roof', roofSegmentId: part.id, localPosition: [0, 1], curbHeight: 0.32 }
  const source = scene(old)
  expect(() =>
    upgradeFamilies({ ...source, nodes: { ...source.nodes, [roof.id]: { ...roof, support } } }),
  ).toThrow('Roof support cycle')
  const cap = LegacyRoofNode.parse({
    id: 'roof_cap',
    parentId: level.id,
    position: [0, 4, 1],
    support,
  })
  const graph = normalizeScene(
    {
      ...source,
      nodes: {
        ...source.nodes,
        [level.id]: { ...level, children: [roof.id, cap.id] },
        [cap.id]: cap,
      },
    },
    options,
  ).scene
  const graphNodes = graph.nodes as Record<string, AnyNode>
  for (const [removed, survivor, expected] of [
    [run.id, drop.id, { links: [] }],
    [part.id, cap.id, { support: { kind: 'level' }, position: cap.position }],
  ] as const) {
    const preview = applySceneWrites(graphNodes, [{ op: 'delete', id: removed }])
    expect(preview[survivor]).toMatchObject(expected)
    expect(preview[survivor]).not.toHaveProperty('supportedBy')
    const doc = new SceneDocument({
      ...graph,
      nodes: graphNodes,
      materials: {},
      collections: {},
      installedPlugins: [],
    })
    const initial = doc.snapshot()
    doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.deleteNode(removed))
    expect(doc.get(survivor)).toMatchObject(expected)
    doc.history.undo()
    expect(doc.snapshot().nodes).toEqual(initial.nodes)
  }
  const store = createSceneStore(createSceneEnvironment('roof-support'))
  store.getState().setScene(graph.nodes as never, graph.rootNodeIds as never, graph)
  const before = store.getState().nodes[cap.id]
  expect(before).toMatchObject({ supportedBy: { nodeId: part.id, offset: 0.32 } })
  store.getState().deleteNode(roof.id)
  expect(store.getState().nodes[cap.id]).toMatchObject({
    support: { kind: 'level' },
    position: cap.position,
  })
  expect(store.getState().nodes[cap.id]).not.toHaveProperty('supportedBy')
  store.temporal.getState().undo()
  expect(store.getState().nodes[cap.id]).toEqual(before)
})
