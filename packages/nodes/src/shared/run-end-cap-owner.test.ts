import { expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, PipeFittingNode, PipeSegmentNode } from '@pascal-app/core'
import { findAutomaticRunEndCapIds, transferRunEndCapOwnership } from './automatic-run-end-cap'

const run = (name: string) =>
  PipeSegmentNode.parse({
    id: `pipe-segment_${name}`,
    path: [
      [0, 0, 0],
      [4, 0, 0],
    ],
  })
const a = run('a')
const b = run('b')
const joint = (target: string, targetPort: string) =>
  ({ port: 'inlet', target, targetPort, mode: 'linked' }) as const
const cap = (links: ReturnType<typeof joint>[]) =>
  PipeFittingNode.parse({
    id: 'pipe-fitting_cap',
    fittingType: 'end-cap',
    position: [9, 0, 0],
    metadata: { automaticRunEndCapOwnerId: a.id, automaticRunEndCapEndpoint: 'end' },
    links,
  })

for (const [name, links, owner] of [
  ['without a joint, the recorded run, wherever it is', [], a],
  ['joined to it and another', [joint(b.id, 'start'), joint(a.id, 'end')], a],
  ['joined to another run only, that run', [joint(b.id, 'start')], b],
] as const)
  test(`an end cap goes with its run: ${name}`, () => {
    const end = cap([...links])
    // A joint counts when both sides name it.
    const joined = [a, b].map((node) => ({
      ...node,
      links: links
        .filter((link) => link.target === node.id)
        .map((link) => ({ ...link, port: link.targetPort, target: end.id, targetPort: 'inlet' })),
    }))
    const nodes = Object.fromEntries([...joined, end].map((n) => [n.id, n])) as Record<
      string,
      AnyNode
    >
    const other = owner === a ? b : a
    expect(findAutomaticRunEndCapIds(owner.id, nodes, 'pipe-fitting')).toEqual([end.id])
    expect(findAutomaticRunEndCapIds(other.id, nodes, 'pipe-fitting')).toEqual([])
    const at = owner === a ? 'end' : 'start'
    const next = 'pipe-segment_next' as AnyNodeId
    expect(transferRunEndCapOwnership(nodes, owner.id, next, at)).toMatchObject([
      { id: end.id, data: { metadata: { automaticRunEndCapOwnerId: next } } },
    ])
    expect(transferRunEndCapOwnership(nodes, other.id, next, 'end')).toEqual([])
  })
