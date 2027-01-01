import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BaseNode,
  BuildingNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  SiteNode,
  StairNode,
  useScene,
} from '@pascal-app/core'
import { normalizeScene, upgradeFamilies } from '@pascal-app/core/scene-migrations'
import { z } from 'zod'
import { builtinPlugin } from '../index'

// What the editor holds, a save accepts and a load gives back: for each kind, alone and with a
// part of another package on it.

type Graph = {
  nodes: Record<string, AnyNode>
  rootNodeIds: string[]
  familyVersions?: Record<string, number>
}

/** What a kind cannot make up by itself. */
const NEEDED: Record<string, object> = {
  zone: {
    name: 'Room',
    polygon: [
      [0, 0],
      [3, 0],
      [3, 3],
    ],
  },
  guide: { url: 'asset://plan' },
  'roof-vent': { type: 'roof-vent', containedIn: 'level_a' },
  element: { containedIn: 'level_a' },
  'element-type': { parentId: null },
  'stair-segment': { parentId: 'stair_a' },
  ramp: { parentId: 'site_a' },
  'terrain-break': {
    parentId: 'site_a',
    line: [
      [-15, 0],
      [15, 0],
    ],
  },
  'terrain-tile': { parentId: 'site_a' },
}
const PART = 'other-package:part'

let restore: () => void
let scene: ReturnType<typeof useScene.getState>
beforeEach(() => {
  scene = useScene.getState()
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  for (const definition of builtinPlugin.nodes) registerNode(definition as never)
  registerNode({
    ...nodeRegistry.get('shelf')!,
    kind: PART,
    schema: BaseNode.extend({ type: z.literal(PART), children: z.array(z.string()).default([]) }),
  } as never)
})
afterEach(() => {
  restore()
  useScene.setState(scene, true)
})

/** A project with one node of a kind in it, and what else is given. */
function project(kind: string): Graph & { host: AnyNode } {
  const definition = builtinPlugin.nodes.find((one) => one.kind === kind)!
  let defaults = {}
  try {
    defaults = definition.defaults()
  } catch {}
  const site = SiteNode.parse({ id: 'site_a', children: ['building_a'] })
  const building = BuildingNode.parse({
    id: 'building_a',
    parentId: site.id,
    children: ['level_a'],
  })
  const level = LevelNode.parse({ id: 'level_a', parentId: building.id, level: 0 })
  const own = { site, building, level }[kind]
  const host = (own ??
    definition.schema.parse({
      ...defaults,
      parentId: level.id,
      ...NEEDED[kind],
    })) as AnyNode
  const stair = StairNode.parse({ id: 'stair_a', parentId: level.id, children: [] })
  const flight = host.parentId === stair.id
  if (flight) stair.children = [host.id] as never
  const ground = host.parentId === site.id
  if (ground) site.children.push(host.id)
  else if (!own && host.parentId) level.children = [flight ? stair.id : host.id] as never
  const nodes = [site, building, level, host, ...(flight ? [stair] : [])]
  return {
    host,
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: [site.id, ...(host.parentId || own ? [] : [host.id])],
  }
}

const part = (parentId: string) =>
  ({
    object: 'node',
    id: 'part_a',
    type: PART,
    parentId,
    visible: true,
    metadata: {},
    children: [],
  }) as never

const load = (graph: Graph) => normalizeScene(graph as never).scene as unknown as Graph
const save = (graph: Graph) => upgradeFamilies(graph as never) as unknown as Graph
const inEditor = () => {
  const { nodes, rootNodeIds, familyVersions } = useScene.getState()
  return structuredClone({ nodes, rootNodeIds, familyVersions }) as unknown as Graph
}
/** Opened in the editor and renamed there. */
function edited(graph: Graph, id: string): Graph {
  const { nodes, rootNodeIds, familyVersions } = load(graph)
  useScene.getState().setScene(nodes as never, rootNodeIds as never, { familyVersions })
  useScene.getState().updateNode(id as AnyNodeId, { name: 'Renamed' } as never)
  expect(useScene.getState().nodes[id as AnyNodeId]?.name).toBe('Renamed')
  return inEditor()
}

const kinds = builtinPlugin.nodes.map(({ kind }) => kind)
const hosts = kinds.filter((kind) => {
  try {
    return 'children' in project(kind).host
  } catch {
    return false
  }
})

test.each(kinds)('%s: what is edited is saved, and comes back as it was', (kind) => {
  const { host, ...graph } = project(kind)
  const live = edited(graph, host.id)
  const saved = save(live)
  expect(saved.nodes).toEqual(live.nodes)
  expect(load(structuredClone(saved)).nodes).toEqual(live.nodes)
})

// These two say themselves what goes on them: the editor refuses the rest, so none is ever stored.
const choosy = ['procedural-item', 'roof']

test.each(hosts.filter((kind) => !choosy.includes(kind)))(
  '%s keeps a part of another package put on it',
  (kind) => {
    const { host, ...graph } = project(kind)
    edited(graph, host.id)
    useScene.getState().createNode(part(host.id), host.id as AnyNodeId)
    const live = edited(inEditor(), host.id)
    const { children } = live.nodes[host.id] as unknown as { children: string[] }
    expect(children).toContain('part_a')
    expect(live.nodes.part_a?.parentId).toBe(host.id)
    const saved = save(live)
    expect(saved.nodes).toEqual(live.nodes)
    expect(load(structuredClone(saved)).nodes).toEqual(live.nodes)
  },
)

test('a host that names its parts takes none that is missing or belongs elsewhere', () => {
  const strict = hosts.filter((kind) => {
    const { schema } = builtinPlugin.nodes.find((one) => one.kind === kind)!
    return !schema.safeParse({ ...project(kind).host, children: ['part_a'] }).success
  })
  expect(strict).toContain('wall')
  for (const kind of strict)
    for (const parts of [{}, { part_a: part('level_z') }]) {
      const { host, nodes, rootNodeIds } = project(kind)
      const broken = { ...nodes, ...parts, [host.id]: { ...host, children: ['part_a'] } }
      expect(() => save({ nodes: broken as never, rootNodeIds }), kind).toThrow(kind)
    }
})
