import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { normalizeScene } from '../ingress/normalize-scene'
import { upgradeServiceProfile } from '../ingress/service-units'
import { AnyNode } from '../schema/types'
import { analyzePortConnectivity } from './port-connectivity'
import { linksOf, type PortLinkUpdate } from './port-links'
import { corePorts, PORT_NODE_KINDS } from './ports'

// Enumerate every checked-in JSON fixture, including corpora outside core.
const root = new URL('../../../', import.meta.url).pathname
const fixtures = [...new Bun.Glob('*/src/**/__fixtures__/**/*.json').scanSync(root)]
let mepFixtures = 0
for (const file of fixtures) {
  const text = readFileSync(`${root}/${file}`, 'utf8')
  if (
    !/"type"\s*:\s*"(?:pipe-segment|duct-segment|pipe-fitting|duct-fitting|lineset|liquid-line|duct-terminal|hvac-equipment|pipe-trap)"/.test(
      text,
    )
  )
    continue
  const raw = JSON.parse(text)
  const scene = raw.sceneGraph ?? raw
  const values = Array.isArray(scene) ? scene : Object.values(scene.nodes ?? {})
  const nodes = values
    .filter((n: AnyNode) => n && PORT_NODE_KINDS.some((kind) => kind === n.type))
    .map((n: any) =>
      AnyNode.parse({
        ...upgradeServiceProfile(n.type, n),
        containedIn: n.parentId ?? null,
        shapeSource: { kind: 'native', recipeId: n.type },
      }),
    )
  if (!nodes.length) continue
  mepFixtures++
  test(`spatial derivation equals the pre-link coincidence graph: ${file}`, () => {
    const expected = new Map<string, PortLinkUpdate['data']['links']>(
      nodes.map((n: AnyNode) => [n.id, []]),
    )
    // Frozen old rule: all pairs, <= 5 cm, system-compatible, without direction or level filtering.
    for (const a of nodes)
      for (const b of nodes) {
        if (a.id === b.id) continue
        for (const p of corePorts(a) ?? [])
          for (const q of corePorts(b) ?? []) {
            const distance = p.position.reduce((sum, v, i) => sum + (v - q.position[i]!) ** 2, 0)
            if (distance <= 0.05 ** 2 && (!p.system || !q.system || p.system === q.system))
              expected
                .get(a.id)!
                .push({ port: p.id, target: b.id, targetPort: q.id, mode: 'linked' })
          }
      }
    const input = Array.isArray(scene)
      ? {
          nodes: Object.fromEntries(
            values
              .filter((n: AnyNode) => n && PORT_NODE_KINDS.some((kind) => kind === n.type))
              .map((n: AnyNode) => [n.id, { ...n, parentId: null }]),
          ),
          rootNodeIds: nodes.map((n: AnyNode) => n.id),
        }
      : scene
    const loaded = normalizeScene(input).scene
    const actual = new Map(
      nodes.map((node: AnyNode) => [node.id, [...linksOf(loaded.nodes[node.id] as AnyNode)]]),
    )
    const canonical = (value: Map<string, PortLinkUpdate['data']['links']>) =>
      [...value].map(([id, links]) => [id, links.map((l) => JSON.stringify(l)).sort()]).sort()
    expect(canonical(actual)).toEqual(canonical(expected))
  })
}
test('MEP corpus gate discovers real fixtures', () => expect(mepFixtures).toBeGreaterThan(0))

test('connected legacy MEP corpus loads multi-hop, caps, risers, loops and refrigerant neighbours', () => {
  const raw = JSON.parse(
    readFileSync(new URL('./__fixtures__/legacy-connected-mep.json', import.meta.url), 'utf8'),
  )
  const { scene, report } = normalizeScene(raw)
  expect(report.quarantined).toEqual([])
  const nodes = scene.nodes as Record<string, AnyNode>
  const branch = analyzePortConnectivity(nodes['pipe-fitting_branch']!, nodes)
  expect(branch.connections.map((c) => c.nodeId)).toEqual(
    expect.arrayContaining(['pipe-fitting_cap', 'pipe-segment_riser', 'pipe-segment_upper']),
  )
  const loop = analyzePortConnectivity(nodes['pipe-fitting_loop0']!, nodes)
  expect(loop.connections).toHaveLength(7)
  expect(linksOf(nodes['lineset_refrigerant'])).toEqual([
    { port: 'end', target: 'liquid-line_refrigerant', targetPort: 'start', mode: 'linked' },
  ])
})
