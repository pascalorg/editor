import { describe, expect, spyOn, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import { normalizeScene } from '../ingress/normalize-scene'
import { DuctTerminalNode } from '../schema/nodes/duct-terminal'
import { HvacEquipmentNode } from '../schema/nodes/hvac-equipment'
import { LevelNode } from '../schema/nodes/level'
import { PipeFittingNode } from '../schema/nodes/pipe-fitting'
import { PipeSegmentNode } from '../schema/nodes/pipe-segment'
import { PipeTrapNode } from '../schema/nodes/pipe-trap'
import { WallNode } from '../schema/nodes/wall'
import type { AnyNode } from '../schema/types'
import useScene from '../store/use-scene'
import { remapNodeReferences } from '../utils/clone-scene-graph'
import { analyzePortConnectivity, resolveConnectivityUpdates } from './port-connectivity'
import * as links from './port-links'
import { corePorts } from './ports'
import { buildPortComponents } from './system-graph'

// Persist the previous writer's inches and field set when exercising a v2 or earlier load.
function legacyProfile(node: AnyNode) {
  const { shapeSource: _source, containedIn: _container, ...fields } = node as PipeSegmentNode
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      typeof value === 'number' &&
      /^(diameter2?|(?:supply|return|collar)(Diameter|Width|Height))$/.test(key)
        ? value / 0.0254
        : value,
    ]),
  )
}

function fixture() {
  const fitting = PipeFittingNode.parse({
    id: 'pipe-fitting_a',
    position: [0, 0, 0],
    fittingType: 'coupling',
  })
  const end = corePorts(fitting)![1]!.position
  const pipe = PipeSegmentNode.parse({ id: 'pipe-segment_a', path: [end, [3, 0, 0]] })
  const nodes: Record<string, AnyNode> = { [fitting.id]: fitting, [pipe.id]: pipe }
  for (const patch of links.setPortLink(
    (id) => nodes[id],
    fitting.id,
    'outlet',
    pipe.id,
    'start',
    'linked',
  ))
    Object.assign(nodes[patch.id]!, patch.data)
  return { fitting, pipe, nodes }
}
describe('stored port links', () => {
  test('fitting carries linked runs without coincidence queries; free stays put', () => {
    const { fitting, pipe, nodes } = fixture()
    const spy = spyOn(links, 'portsCoincide')
    try {
      const updates = resolveConnectivityUpdates(analyzePortConnectivity(fitting, nodes), {
        ...fitting,
        position: [0, 0, 1],
      })!
      expect(updates.find((u) => u.id === pipe.id)?.data).toEqual({
        path: pipe.path.map((p) => [p[0], p[1], p[2] + 1]),
      })
      expect(spy).not.toHaveBeenCalled()
      for (const patch of links.setPortLink(
        (id) => nodes[id],
        fitting.id,
        'outlet',
        pipe.id,
        'start',
        'free',
      ))
        Object.assign(nodes[patch.id]!, patch.data)
      expect(analyzePortConnectivity(fitting, nodes).connections).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
  test('unlinked pipes 2 cm apart stay unlinked', () => {
    const a = PipeSegmentNode.parse({
      id: 'pipe-segment_a',
      path: [
        [0, 0, 0],
        [1, 0, 0],
      ],
    })
    const b = PipeSegmentNode.parse({
      id: 'pipe-segment_b',
      path: [
        [1.02, 0, 0],
        [2, 0, 0],
      ],
    })
    expect(analyzePortConnectivity(a, { [a.id]: a, [b.id]: b }).connections).toEqual([])
  })
  test('one-sided and mismatched halves remain inert', () => {
    const { fitting, pipe, nodes } = fixture()
    links.validatePortLinkChanges(
      [fitting.id, pipe.id],
      (id) => nodes[id],
      () => undefined,
    )
    const next = { ...nodes, [pipe.id]: { ...pipe, links: [] } }
    expect(() =>
      links.validatePortLinkChanges(
        [pipe.id],
        (id) => next[id],
        (id) => nodes[id],
      ),
    ).not.toThrow()
    expect(analyzePortConnectivity(fitting, next).connections).toEqual([])
    next[pipe.id] = { ...pipe, links: pipe.links.map((l) => ({ ...l, mode: 'free' as const })) }
    expect(analyzePortConnectivity(fitting, next).connections).toEqual([])
  })
  test('copy remaps internal links and drops external links', () => {
    const { fitting, pipe } = fixture()
    const copy = remapNodeReferences(
      pipe,
      new Map([
        [pipe.id, 'pipe-segment_copy'],
        [fitting.id, 'pipe-fitting_copy'],
      ]),
    )
    expect(links.linksOf(copy)[0]?.target).toBe('pipe-fitting_copy')
    expect(
      links.linksOf(remapNodeReferences(pipe, new Map([[pipe.id, 'pipe-segment_copy']]))),
    ).toEqual([])
  })
  test('deleting one side removes the mirror in one undo step', () => {
    const { fitting, pipe, nodes } = fixture()
    useScene.getState().setScene(nodes, [fitting.id, pipe.id], familyVersionFields())
    useScene.temporal.getState().clear()
    useScene.getState().deleteNodes([fitting.id])
    expect(links.linksOf(useScene.getState().nodes[pipe.id])).toEqual([])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(links.linksOf(useScene.getState().nodes[pipe.id])).toEqual(pipe.links)
  })
  test('legacy ingress derives once; current ingress preserves free mode and inert halves', () => {
    const { fitting, pipe, nodes } = fixture()
    const legacy = Object.fromEntries(
      Object.entries(nodes).map(([id, node]) => {
        const { links: _links, ...rest } = node as typeof pipe
        return [id, legacyProfile(rest as AnyNode)]
      }),
    )
    const scene = normalizeScene({ nodes: legacy, rootNodeIds: [fitting.id, pipe.id] }).scene
    expect(links.linksOf(scene.nodes[pipe.id] as AnyNode)).toEqual(pipe.links)
    const free = { ...nodes }
    for (const patch of links.setPortLink(
      (id) => free[id],
      fitting.id,
      'outlet',
      pipe.id,
      'start',
      'free',
    ))
      free[patch.id] = { ...free[patch.id], ...patch.data } as AnyNode
    expect(
      links.linksOf(normalizeScene({ ...scene, nodes: free }).scene.nodes[pipe.id] as AnyNode)[0]
        ?.mode,
    ).toBe('free')
    const broken = { ...scene, nodes: { ...nodes, [pipe.id]: { ...pipe, links: [] } } }
    expect(normalizeScene(broken, { strict: false }).report.quarantined).toEqual([])
  })
  test('placement writes a symmetric pair in the same change', () => {
    const { fitting, pipe } = fixture()
    const changes: { create: { node: AnyNode }[]; update?: links.PortLinkUpdate[] } =
      links.withPortPlacementLinks(
        { [fitting.id]: { ...fitting, links: [] } },
        { create: [{ node: { ...pipe, links: [] } }] },
      )
    const nodes: Record<string, AnyNode> = {
      [fitting.id]: { ...fitting, ...changes.update![0]!.data },
      [pipe.id]: changes.create![0]!.node,
    }
    expect(links.linksOf(nodes[pipe.id])).toHaveLength(1)
    links.validatePortLinkChanges(
      Object.keys(nodes),
      (id) => nodes[id],
      () => undefined,
    )
  })
  test.each(['linked', 'free'] as const)(
    'splitting transfers the far-end %s mirror to the new tail',
    (mode) => {
      const a = PipeSegmentNode.parse({
        id: 'pipe-segment_split',
        path: [
          [0, 0, 0],
          [1, 0, 0],
        ],
      })
      const b = PipeSegmentNode.parse({
        id: 'pipe-segment_far',
        path: [
          [1, 0, 0],
          [2, 0, 0],
        ],
      })
      const nodes: Record<string, AnyNode> = { [a.id]: a, [b.id]: b }
      for (const patch of links.setPortLink((id) => nodes[id], a.id, 'end', b.id, 'start', mode))
        Object.assign(nodes[patch.id]!, patch.data)
      const tail = PipeSegmentNode.parse({
        ...a,
        id: 'pipe-segment_tail',
        path: [
          [0.5, 0, 0],
          [1, 0, 0],
        ],
      })
      const change = links.withPortPlacementLinks(nodes, {
        create: [{ node: tail }],
        update: [
          {
            id: a.id,
            data: {
              path: [
                [0, 0, 0],
                [0.5, 0, 0],
              ] as [number, number, number][],
            },
          },
        ],
      })
      for (const op of change.create!) nodes[op.node.id] = op.node
      for (const update of change.update!)
        nodes[update.id] = { ...nodes[update.id], ...update.data } as AnyNode
      links.validatePortLinkChanges(
        Object.keys(nodes),
        (id) => nodes[id],
        () => undefined,
      )
      expect(links.linksOf(nodes[b.id])[0]?.target).toBe(tail.id)
      expect(links.linksOf(nodes[b.id])[0]?.mode).toBe(mode)
      expect(links.linksOf(nodes[a.id]).map((l) => l.target)).toEqual([tail.id])
    },
  )

  test('10k MEP derivation yields bounded work and matches a chain', () => {
    const nodes = Array.from({ length: 10000 }, (_, i) =>
      PipeSegmentNode.parse({
        id: `pipe-segment_${i}`,
        path: [
          [i, 0, 0],
          [i + 1, 0, 0],
        ],
      }),
    )
    let reads = 0
    for (const node of nodes)
      node.path = node.path.map(
        (point) =>
          new Proxy(point, {
            get(target, key, receiver) {
              if (typeof key === 'string' && /^[0-2]$/.test(key)) {
                reads++
                if (reads > nodes.length * 80) throw new Error('Nonlinear coordinate work')
              }
              return Reflect.get(target, key, receiver)
            },
          }),
      )
    const work = links.derivePortLinksSteps(nodes)
    // Work per step, not wall-clock time, is the signal: a step that scanned earlier nodes would
    // read thousands of coordinates, while a GC pause on a loaded runner reads none.
    let maxStepReads = 0,
      count = 0
    let result: ReturnType<typeof work.next>
    do {
      const start = reads
      result = work.next()
      maxStepReads = Math.max(maxStepReads, reads - start)
      count++
    } while (!result.done)
    expect(result.value.size).toBe(10000)
    expect([...result.value.values()].reduce((n, l) => n + l.length, 0)).toBe(19998)
    expect(reads).toBeLessThan(nodes.length * 80)
    expect(count).toBeLessThan(40002)
    expect(maxStepReads).toBeLessThan(32)
  })
})

test('placement does not join a run two centimeters away', () => {
  const a = PipeSegmentNode.parse({
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  })
  const b = PipeSegmentNode.parse({
    path: [
      [1.02, 0, 0],
      [2, 0, 0],
    ],
  })
  const changes = links.withPortPlacementLinks({ [a.id]: a }, { create: [{ node: b }] })
  expect(links.linksOf(changes.create![0]!.node)).toEqual([])
})
test.each(['linked', 'free'] as const)(
  'system edits prune both %s halves and undo together',
  (mode) => {
    const { fitting, pipe, nodes } = fixture()
    for (const patch of links.setPortLink(
      (id) => nodes[id],
      fitting.id,
      'outlet',
      pipe.id,
      'start',
      mode,
    ))
      Object.assign(nodes[patch.id]!, patch.data)
    useScene.getState().setScene(nodes, [fitting.id, pipe.id], familyVersionFields())
    useScene.temporal.getState().clear()
    useScene.getState().updateNodes([{ id: pipe.id, data: { system: 'vent' } }])
    expect(links.linksOf(useScene.getState().nodes[pipe.id])).toEqual([])
    expect(links.linksOf(useScene.getState().nodes[fitting.id])).toEqual([])
    useScene.temporal.getState().undo()
    expect(links.linksOf(useScene.getState().nodes[pipe.id])[0]?.mode).toBe(mode)
  },
)
test('atomic deletion removes even an incoming lone half', () => {
  const { fitting, pipe, nodes } = fixture()
  fitting.links = []
  useScene.getState().setScene(nodes, [fitting.id, pipe.id], familyVersionFields())
  useScene.getState().applyNodeChanges({ delete: [fitting.id] })
  expect(links.linksOf(useScene.getState().nodes[pipe.id])).toEqual([])
})
test('ingress drops missing targets, attributes malformed halves to their owner', () => {
  const { fitting, pipe, nodes } = fixture()
  const missing = normalizeScene({
    nodes: { [pipe.id]: pipe },
    rootNodeIds: [pipe.id],
    ...familyVersionFields(),
  })
  expect(links.linksOf(missing.scene.nodes[pipe.id] as AnyNode)).toEqual([])
  nodes[pipe.id] = { ...pipe, links: [{ ...pipe.links[0]!, port: 'missing' }] }
  const result = normalizeScene(
    { nodes, rootNodeIds: [fitting.id, pipe.id], ...familyVersionFields() },
    { strict: false },
  )
  expect(result.report.failures.map((error) => error.nodeId)).toEqual([pipe.id])
})

test('ingress validates every hub and leaf once; system graph reads each port once', () => {
  const nodes: Record<string, AnyNode> = {}
  const hub = PipeSegmentNode.parse({
    id: 'pipe-segment_hub',
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  })
  nodes[hub.id] = hub
  for (let i = 0; i < 1200; i++) {
    const leaf = PipeSegmentNode.parse({
      id: `pipe-segment_leaf${i}`,
      path: [
        [1, 0, 0],
        [2, i + 1, 0],
      ],
      links: [{ port: 'start', target: hub.id, targetPort: 'end', mode: 'linked' }],
    })
    hub.links.push({ port: 'end', target: leaf.id, targetPort: 'start', mode: 'linked' })
    nodes[leaf.id] = leaf
  }
  let reads = 0
  for (const node of Object.values(nodes) as PipeSegmentNode[])
    node.path = node.path.map(
      (p) =>
        new Proxy(p, {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^[0-2]$/.test(key)) {
              reads++
              if (reads > 120000) throw new Error('Repeated hub evaluation')
            }
            return Reflect.get(target, key, receiver)
          },
        }),
    )
  const scene = normalizeScene({
    nodes,
    rootNodeIds: Object.keys(nodes),
    ...familyVersionFields(),
  }).scene
  expect(links.linksOf(scene.nodes[hub.id] as AnyNode)).toHaveLength(1200)
  expect(reads).toBeLessThan(120000)
  let scans = 0
  const indexed = new Proxy(scene.nodes as Record<string, AnyNode>, {
    ownKeys(value) {
      scans++
      if (scans > 3) throw new Error('Repeated whole-scene scan')
      return Reflect.ownKeys(value)
    },
  })
  expect(buildPortComponents(indexed)).toHaveLength(1)
  expect(scans).toBeLessThanOrEqual(3)
})

test('ingress quarantines only the malformed owner and drops healthy incoming halves', () => {
  const { fitting, pipe, nodes } = fixture()
  pipe.links = [{ ...pipe.links[0]!, port: 'unknown' }]
  const result = normalizeScene(
    { nodes, rootNodeIds: [fitting.id, pipe.id], ...familyVersionFields() },
    { strict: false },
  )
  expect(Object.keys(result.scene.nodes)).toEqual([fitting.id])
  expect(result.scene.quarantine?.nodes).toEqual({ [pipe.id]: pipe })
  expect(links.linksOf(result.scene.nodes[fitting.id] as AnyNode)).toEqual([])
})
test.each(['placement', 'topology'] as const)('%s repairs or drops touched lone halves', (kind) => {
  const author = kind === 'placement' ? links.withPortPlacementLinks : links.withPortTopologyLinks
  const { fitting, pipe, nodes } = fixture()
  fitting.links = []
  const changes = author(nodes, { update: [{ id: pipe.id, data: { name: 'Touched' } }] })
  const after = { ...nodes }
  for (const update of changes.update)
    after[update.id] = { ...after[update.id], ...update.data } as AnyNode
  expect(links.matchingPortLinks(after[pipe.id]!, (id) => after[id])).toHaveLength(1)
  const dropped = author(
    { [pipe.id]: pipe },
    { update: [{ id: pipe.id, data: { name: 'Touched' } }] },
  )
  expect(dropped.update.find((u) => u.id === pipe.id)?.data).toMatchObject({ links: [] })
})

for (const schema of [DuctTerminalNode, HvacEquipmentNode, PipeTrapNode]) {
  test(`${schema.parse({}).type} v2 ingress preserves deliberately disconnected ports`, () => {
    const node = schema.parse({})
    const scene = normalizeScene({
      nodes: { [node.id]: legacyProfile(node) },
      rootNodeIds: [node.id],
      familyVersions: { [node.type]: 2 },
    }).scene
    expect(scene.nodes[node.id]).toMatchObject({ links: [] })
    expect(scene.familyVersions?.[node.type]).toBe(4)
  })
}

for (const schema of [DuctTerminalNode, HvacEquipmentNode, PipeTrapNode]) {
  test(`${schema.parse({}).type} v2 ingress retains authored free links`, () => {
    const a = schema.parse({}),
      b = schema.parse({ position: [10, 0, 10] })
    const nodes: Record<string, AnyNode> = { [a.id]: a, [b.id]: b }
    for (const patch of links.setPortLink(
      (id) => nodes[id],
      a.id,
      corePorts(a)![0]!.id,
      b.id,
      corePorts(b)![0]!.id,
      'free',
    ))
      Object.assign(nodes[patch.id]!, patch.data)
    const scene = normalizeScene({
      nodes: { [a.id]: legacyProfile(a), [b.id]: legacyProfile(b) },
      rootNodeIds: [a.id, b.id],
      familyVersions: { [a.type]: 2 },
    }).scene
    expect(scene.nodes[a.id]).toMatchObject({ links: a.links })
    expect(scene.nodes[b.id]).toMatchObject({ links: b.links })
  })
}

test('non-port changes never enumerate the scene for placement or topology', () => {
  const node = LevelNode.parse({ id: 'level_plain' })
  const nodes = new Proxy(
    { [node.id]: node },
    {
      ownKeys() {
        throw new Error('full scene scan')
      },
    },
  )
  for (const changes of [
    { create: [{ node }] },
    { update: [{ id: node.id, data: { name: 'Renamed' } }] },
    { delete: [node.id] },
  ])
    expect(links.withPortPlacementLinks(nodes, changes)).toBe(changes)
})

test('distribution cleanup and mixed placements leave wall junctions alone', () => {
  const { pipe, nodes } = fixture()
  const a = {
    ...WallNode.parse({ id: 'wall_a', start: [0, 0], end: [1, 0] }),
    links: [{ port: 'start', target: 'wall_b', targetPort: 'start', mode: 'linked' as const }],
  }
  const b = {
    ...WallNode.parse({ id: 'wall_b', start: [0, 0], end: [0, 1] }),
    links: [{ ...a.links[0]!, target: a.id }],
  }
  nodes[a.id] = a
  nodes[b.id] = b
  expect(links.removeDeletedPortLinks(nodes, new Set([b.id]), [a])).toEqual([])
  expect(nodes[a.id]).toBe(a)
  expect(() =>
    links.setPortLink((id) => nodes[id], a.id, 'start', pipe.id, 'start', 'linked'),
  ).toThrow()
  for (const plan of [links.withPortPlacementLinks, links.withPortTopologyLinks]) {
    const update = [
      { id: pipe.id, data: { visible: true } },
      { id: a.id, data: { visible: true } },
    ]
    expect(plan(nodes, { update }).update).toEqual(update)
    expect(plan(nodes, { update, delete: [b.id] }).update).toEqual(update)
    expect(plan(nodes, { create: [{ node: a }], update: [update[0]!] }).create[0]!.node).toEqual(a)
  }
})

describe('links that were there before', () => {
  /** A fitting and a pipe joined long ago, whose ends have drifted this far apart. */
  const drifted = (gap: number) => {
    const { fitting, pipe, nodes } = fixture()
    const [start, end] = (nodes[pipe.id] as PipeSegmentNode).path
    nodes[pipe.id] = {
      ...nodes[pipe.id],
      path: [[start![0] + gap, start![1], start![2]], end],
    } as AnyNode
    return { fitting, pipe, nodes }
  }
  const joined = (nodes: Record<string, AnyNode>, id: string) =>
    links.matchingPortLinks(nodes[id]!, (key) => nodes[key]).length
  const after = (
    nodes: Record<string, AnyNode>,
    update: { id: AnyNode['id']; data: Partial<AnyNode> }[],
    author = links.withPortPlacementLinks,
  ) => {
    const next = { ...nodes }
    for (const { id, data } of author(nodes, { update }).update)
      next[id] = { ...next[id], ...data } as AnyNode
    return next
  }

  test.each([1e-3, 0.05])(
    'a joint drifted by %d m outlives any edit but pulling it apart',
    (gap) => {
      const { fitting, pipe, nodes } = drifted(gap)
      const path = (nodes[pipe.id] as PipeSegmentNode).path
      const named = [{ id: pipe.id, data: { name: 'Touched' } }]
      expect(joined(after(nodes, named), pipe.id)).toBe(1)
      expect(joined(after(nodes, named, links.withPortTopologyLinks), pipe.id)).toBe(1)
      const lifted = [
        { id: fitting.id, data: { position: [0, 1, 0] } },
        { id: pipe.id, data: { path: path.map(([x, y, z]) => [x, y + 1, z]) } },
      ] as { id: AnyNode['id']; data: Partial<AnyNode> }[]
      expect(joined(after(nodes, lifted), pipe.id)).toBe(1)
      const apart = after(nodes, [lifted[1]!])
      expect(links.linksOf(apart[pipe.id])).toEqual([])
      expect(links.linksOf(apart[fitting.id])).toEqual([])
    },
  )

  test('two that lie on each other are not joined, by a copy or by a later edit', () => {
    const { fitting } = fixture()
    const old = { ...fitting, links: [] } as AnyNode
    const twin = { ...old, id: 'pipe-fitting_b' } as PipeFittingNode
    const made = links.withPortPlacementLinks({ [old.id]: old }, { create: [{ node: twin }] })
    expect(links.linksOf(made.create[0]!.node)).toEqual([])
    const both = { [old.id]: old, [twin.id]: twin }
    const edited = after(both, [{ id: twin.id, data: { diameter: 1.5 * 0.0254 } }])
    expect(links.linksOf(edited[twin.id])).toEqual([])
    expect(links.linksOf(edited[old.id])).toEqual([])
  })

  test.each(['a hidden pipe', 'a pipe of another system'])(
    'a joint whose ends still meet outlives a nudge: %s',
    (how) => {
      const { fitting, pipe, nodes } = fixture()
      nodes[pipe.id] = {
        ...nodes[pipe.id],
        ...(how === 'a hidden pipe' ? { visible: false } : { system: 'vent' }),
      } as AnyNode
      const nudged = after(nodes, [{ id: fitting.id, data: { position: [5e-4, 0, 0] } }])
      expect(joined(nudged, pipe.id)).toBe(1)
    },
  )
})

describe('one connection has one joint', () => {
  const run = (id: string, path: [number, number, number][]) =>
    PipeSegmentNode.parse({ id: `pipe-segment_${id}`, path })
  const [one, other, third] = [
    run('one', [
      [0, 0, 0],
      [1, 0, 0],
    ]),
    run('other', [
      [1, 0, 0],
      [2, 0, 0],
    ]),
    run('third', [
      [1, 0, 0],
      [1, 0, 2],
    ]),
  ]
  const write = (nodes: Record<string, AnyNode>, updates: links.PortLinkUpdate[]) => {
    for (const { id, data } of updates) nodes[id] = { ...nodes[id], ...data } as AnyNode
    return nodes
  }
  const link = (nodes: Record<string, AnyNode>, from: string, to: string) =>
    links.setPortLink((id) => nodes[id], from, 'end', to, 'start', 'linked')
  const pair = () => {
    const nodes: Record<string, AnyNode> = { [one.id]: one, [other.id]: other, [third.id]: third }
    return write(nodes, link(nodes, one.id, other.id))
  }
  const targets = (node: AnyNode | undefined) => links.linksOf(node).map(({ target }) => target)

  test('a third part does not take it, whichever end asks', () => {
    const nodes = pair()
    expect(link(nodes, one.id, third.id)).toEqual([])
    const turned = links.setPortLink(
      (id) => nodes[id],
      third.id,
      'start',
      other.id,
      'start',
      'linked',
    )
    expect(turned).toEqual([])
  })

  test.each([links.withPortPlacementLinks, links.withPortTopologyLinks])(
    'a lone half on an end that has its joint is retired by the next edit',
    (author) => {
      const nodes = pair()
      const half = { port: 'start', target: one.id, targetPort: 'end', mode: 'linked' as const }
      nodes[third.id] = { ...third, links: [half] }
      const update = [{ id: third.id, data: { name: 'Touched' } }]
      const made = author(nodes, { update }).update as links.PortLinkUpdate[]
      write(nodes, made)
      expect(targets(nodes[one.id])).toEqual([other.id])
      expect(targets(nodes[other.id])).toEqual([one.id])
      expect(targets(nodes[third.id])).toEqual([])
    },
  )

  test('runs on the same line are not joined, however it was drawn', () => {
    const same: [number, number, number][][] = [
      [...one.path],
      [...one.path].reverse(),
      [
        [1, 0, 0],
        [0.4, 0, 0],
        [0, 0, 0],
      ],
    ]
    for (const path of same) {
      const twin = run('twin', path)
      const nodes = { [one.id]: one as AnyNode }
      const made = links.withPortPlacementLinks(nodes, { create: [{ node: twin as AnyNode }] })
      expect(targets(made.create[0]!.node)).toEqual([])
      for (const targetPort of ['start', 'end'])
        expect(
          links.setPortLink(
            (id) => (id === twin.id ? twin : nodes[id]),
            one.id,
            'end',
            twin.id,
            targetPort,
            'linked',
          ),
        ).toEqual([])
    }
    const bow = run('bow', [
      [1, 0, 0],
      [0.5, 0, 0.5],
      [0, 0, 0],
    ])
    const made = links.withPortPlacementLinks({ [one.id]: one }, { create: [{ node: bow }] })
    expect(targets(made.create[0]!.node)).toEqual([one.id, one.id])
  })
})
