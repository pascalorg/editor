import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as portLinks from '@pascal-app/core'
import {
  type AnyNode,
  analyzePortConnectivity,
  corePorts,
  DuctFittingNode,
  DuctSegmentNode,
  DuctTerminalNode,
  HvacEquipmentNode,
  linksOf,
  nodeRegistry,
  PipeFittingNode,
  PipeSegmentNode,
  PipeTrapNode,
  registerNode,
  setPortLink,
  useScene,
} from '@pascal-app/core'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import { ductFittingDefinition } from '../duct-fitting/definition'
import { ductFittingParametrics } from '../duct-fitting/parametrics'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { editDuct } from '../duct-segment/edit-operation'
import { pipeFittingDefinition } from '../pipe-fitting/definition'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { offsetPipe } from '../pipe-segment/offset-operation'
import { createPipeRunEndCap, planRunEndCapFollowUpdates } from './automatic-run-end-cap'
import { detectFittingEndpoint } from './fitting-endpoint-reaim'
import { endpointLinkUpdates } from './linked-port'
import { planVerticalOffsets as planPipeVerticalOffsets } from './pipe-vertical-offset'
import { planVerticalOffsets } from './vertical-offset'

let restore: () => void
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  for (const def of [
    ductFittingDefinition,
    ductSegmentDefinition,
    pipeFittingDefinition,
    pipeSegmentDefinition,
  ])
    registerNode(def)
})
afterEach(() => {
  restore()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})
const pair = (
  nodes: Record<string, AnyNode>,
  a: AnyNode,
  port: string,
  b: AnyNode,
  targetPort: string,
  mode: 'linked' | 'free' = 'linked',
) => {
  for (const update of setPortLink((id) => nodes[id], a.id, port, b.id, targetPort, mode))
    Object.assign(nodes[update.id]!, update.data)
}
test.each(['pipe', 'duct'] as const)(
  '%s obstacle offset authors the whole route and transfers the far connection',
  (kind) => {
    const run = (kind === 'pipe' ? PipeSegmentNode : DuctSegmentNode).parse({
      path: [
        [0, 1, 0],
        [10, 1, 0],
      ],
      diameter: 4 * 0.0254,
    })
    const cap = (kind === 'pipe' ? PipeFittingNode : DuctFittingNode).parse({
      fittingType: 'end-cap',
      position: [10, 1, 0],
      diameter: 4 * 0.0254,
    })
    const collar = corePorts(cap)![0]!
    run.path[1] = [...collar.position]
    const nodes: Record<string, AnyNode> = { [run.id]: run, [cap.id]: cap }
    pair(nodes, run, 'end', cap, collar.id)
    const spy = spyOn(portLinks, 'derivePortLinks')
    try {
      const result =
        kind === 'pipe'
          ? offsetPipe(nodes, { nodeId: run.id, from: 2, to: 8, offset: 0.5 }, {})
          : editDuct(nodes, { nodeId: run.id, action: 'offset', from: 2, to: 8, offset: 0.5 }, {})
      expect(spy).not.toHaveBeenCalled()
      useScene.getState().setScene(nodes, [run.id, cap.id], familyVersionFields())
      useScene.temporal.getState().clear()
      useScene.getState().applyNodeChanges(result.changes!)
      const after = useScene.getState().nodes
      const graph = analyzePortConnectivity(after[run.id]!, after)
      expect(graph.connections).toHaveLength(9)
      expect(graph.connections.map((c) => c.nodeId)).toContain(cap.id)
      expect(linksOf(after[cap.id])[0]!.target).not.toBe(run.id)
      useScene.temporal.getState().undo()
      expect(linksOf(useScene.getState().nodes[cap.id])[0]!.target).toBe(run.id)
    } finally {
      spy.mockRestore()
    }
  },
)
test('parametric edits and routing ignore coincident free and lone halves', () => {
  const fitting = DuctFittingNode.parse({ fittingType: 'elbow' })
  const port = corePorts(fitting)![0]!
  const duct = DuctSegmentNode.parse({ path: [port.position, [-4, 0, 0]] })
  const nodes: Record<string, AnyNode> = { [fitting.id]: fitting, [duct.id]: duct }
  pair(nodes, duct, 'start', fitting, port.id, 'free')
  expect(
    ductFittingParametrics.reconcile!(fitting, { ...fitting, diameter: 12 * 0.0254 }, nodes),
  ).toEqual([])
  expect(
    planVerticalOffsets({
      duct,
      dy: 1,
      profile: duct,
      connections: [],
      scenePorts: [],
      nodesById: nodes,
    }),
  ).toBeNull()
  fitting.links = fitting.links.map((l) => ({ ...l, mode: 'linked' }))
  expect(
    ductFittingParametrics.reconcile!(fitting, { ...fitting, diameter: 12 * 0.0254 }, nodes),
  ).toEqual([])
})
test('endpoint detach persists free halves and an explicit snap authors the new pair', () => {
  const a = PipeSegmentNode.parse({
      path: [
        [0, 0, 0],
        [1, 0, 0],
      ],
    }),
    b = PipeSegmentNode.parse({
      path: [
        [1, 0, 0],
        [2, 0, 0],
      ],
    }),
    c = PipeSegmentNode.parse({
      path: [
        [1, 0, 1],
        [2, 0, 1],
      ],
    })
  const nodes: Record<string, AnyNode> = { [a.id]: a, [b.id]: b, [c.id]: c }
  pair(nodes, a, 'end', b, 'start')
  const updates = endpointLinkUpdates(
    nodes,
    [
      {
        id: a.id,
        data: {
          path: [
            [0, 0, 0],
            [1, 0, 1],
          ],
        },
      },
    ],
    a.id,
    'end',
    true,
    { nodeId: c.id, id: 'start' },
  )
  for (const u of updates) nodes[u.id] = { ...nodes[u.id], ...u.data } as AnyNode
  expect(linksOf(nodes[b.id])[0]!.mode).toBe('free')
  expect(analyzePortConnectivity(nodes[a.id]!, nodes).connections.map((c) => c.nodeId)).toEqual([
    c.id,
  ])
})

test('partial halves do not drive fitting reaim or cap follow', () => {
  const fitting = PipeFittingNode.parse({ fittingType: 'elbow' })
  const port = corePorts(fitting)![0]!
  const pipe = PipeSegmentNode.parse({ path: [port.position, [-3, 0, 0]] })
  const cap = createPipeRunEndCap(pipe)!
  const nodes: Record<string, AnyNode> = { [pipe.id]: pipe, [fitting.id]: fitting, [cap.id]: cap }
  pair(nodes, pipe, 'start', fitting, port.id)
  pair(nodes, pipe, 'end', cap, 'inlet')
  expect(detectFittingEndpoint(pipe.type, pipe.path, 1, nodes, pipe.id)).not.toBeNull()
  fitting.links = []
  cap.links = []
  expect(detectFittingEndpoint(pipe.type, pipe.path, 1, nodes, pipe.id)).toBeNull()
  expect(
    planRunEndCapFollowUpdates(pipe, { ...pipe, path: [port.position, [-4, 0, 0]] }, 'end', nodes),
  ).toEqual([])
})
test('straight merge transfers both far links and automatic cap ownership, including reversed start', () => {
  const tee = PipeFittingNode.parse({ fittingType: 'sanitary-tee' })
  const nodes: Record<string, AnyNode> = { [tee.id]: tee }
  const runs = corePorts(tee)!.map((port) => {
    const run = PipeSegmentNode.parse({
      path: [port.position, port.position.map((v, i) => v + port.direction[i]! * 3)],
    })
    nodes[run.id] = run
    pair(nodes, tee, port.id, run, 'start')
    const cap = createPipeRunEndCap(run)!
    nodes[cap.id] = cap
    pair(nodes, run, 'end', cap, 'inlet')
    return { run, cap }
  })
  const primary = runs[0]!,
    secondary = runs[1]!,
    branch = runs[2]!
  useScene.getState().setScene(nodes, Object.keys(nodes), familyVersionFields())
  useScene.temporal.getState().clear()
  useScene.getState().deleteNode(branch.run.id)
  const after = useScene.getState().nodes
  expect(after[tee.id]).toBeUndefined()
  expect(after[secondary.run.id]).toBeUndefined()
  expect(after[secondary.cap.id]).toBeDefined()
  expect(linksOf(after[primary.cap.id])[0]!.targetPort).toBe('start')
  expect(linksOf(after[secondary.cap.id])[0]!.target).toBe(primary.run.id)
  expect(after[secondary.cap.id]!.metadata.automaticRunEndCapOwnerId).toBe(primary.run.id)
  expect(after[primary.cap.id]!.metadata.automaticRunEndCapEndpoint).toBe('start')
  expect(analyzePortConnectivity(after[primary.run.id]!, after).connections).toHaveLength(2)
  useScene.temporal.getState().undo()
  expect(linksOf(useScene.getState().nodes[secondary.cap.id])[0]!.target).toBe(secondary.run.id)
})

test.each([DuctTerminalNode.parse({}), HvacEquipmentNode.parse({}), PipeTrapNode.parse({})])(
  'vertical offset skips anchored $type at one end',
  (anchor) => {
    const isPipe = anchor.type === 'pipe-trap'
    const port = corePorts(anchor)![0]!
    const start = [...port.position] as [number, number, number]
    const end: [number, number, number] = [start[0] + 4, start[1], start[2]]
    const run = (isPipe ? PipeSegmentNode : DuctSegmentNode).parse({
      path: [start, end],
      system: port.system,
    })
    const partner = (isPipe ? PipeSegmentNode : DuctSegmentNode).parse({
      path: [end, [end[0] + 4, end[1], end[2]]],
      system: port.system,
    })
    const nodes = { [run.id]: run, [partner.id]: partner, [anchor.id]: anchor }
    pair(nodes, run, 'start', anchor, port.id)
    pair(nodes, run, 'end', partner, 'start')
    const connections = analyzePortConnectivity(run, nodes).connections
    expect(connections.some((c) => c.nodeId === anchor.id)).toBe(false)
    expect(connections.some((c) => c.nodeId === partner.id)).toBe(true)
    const args = { dy: 1.2, connections, scenePorts: [], nodesById: nodes }
    const result = isPipe
      ? planPipeVerticalOffsets({
          ...args,
          pipe: run as PipeSegmentNode,
          profile: { diameter: 3 * 0.0254, system: 'waste', pipeMaterial: 'pvc' },
        })
      : planVerticalOffsets({
          ...args,
          duct: run as DuctSegmentNode,
          profile: { shape: 'round', diameter: 6 * 0.0254 },
        })
    expect(result?.status).toBe('valid')
    if (result?.status === 'valid') {
      expect(result.plan.risers).toHaveLength(1)
      expect(result.plan.updates.some((u) => u.id === anchor.id)).toBe(false)
    }
  },
)
