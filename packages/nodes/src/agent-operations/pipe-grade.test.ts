import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  createSceneApi,
  LevelNode,
  nodeRegistry,
  PipeFittingNode,
  PipeSegmentNode,
  type PointHandle,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  applyPatchWithDependencies,
  captureRegistryVersions,
  effectIds,
  openDetachedScene,
  type SceneSnapshot,
} from '@pascal-app/core/runtime'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import { startPlanHandleDrag, useEditor, usePlacementPreview } from '@pascal-app/editor'
import { pipeFittingDefinition, pipeSegmentDefinition } from '@pascal-app/nodes'
import { builtinAgentOperations } from '@pascal-app/nodes/agent-operations'
import { linkedPortFixture } from '../__tests__/linked-ports'
import { pipeGradeBlockedNotice } from '../pipe-segment/grade-operation'

let restore: ReturnType<typeof nodeRegistry._snapshot>
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  registerNode(pipeSegmentDefinition)
  registerNode(pipeFittingDefinition)
})
const originalRaf = globalThis.requestAnimationFrame
const originalCancelRaf = globalThis.cancelAnimationFrame
beforeEach(() => {
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
})
afterEach(() => {
  restore()
  globalThis.requestAnimationFrame = originalRaf
  globalThis.cancelAnimationFrame = originalCancelRaf
})
const level = LevelNode.parse({})
const makePipe = (
  path: number[][] = [
    [0, 2, 0],
    [4, 1.92, 0],
  ],
) => PipeSegmentNode.parse({ parentId: level.id, path, diameter: 2 * 0.0254, system: 'waste' })
const scene = (...nodes: AnyNode[]) =>
  linkedPortFixture(Object.fromEntries([level, ...nodes].map((node) => [node.id, node])))
const edit = builtinAgentOperations.pipe_grade
const context = { activeLevelId: level.id }
function editedPath(pipe: PipeSegmentNode, input: Parameters<typeof edit>[1]) {
  const result = edit(scene(pipe), input, context)
  return (result.changes!.update!.find((entry) => entry.id === pipe.id)!.data as PipeSegmentNode)
    .path
}

test('changing grade can preserve either endpoint elevation', () => {
  const pipe = makePipe()
  const start = editedPath(pipe, {
    nodeId: pipe.id,
    action: 'grade',
    gradePercent: 3,
    anchor: 'start',
  })
  expect(start[0]![1]).toBe(2)
  expect(start[1]![1]).toBeCloseTo(1.88)
  const end = editedPath(pipe, { nodeId: pipe.id, action: 'grade', gradePercent: 3, anchor: 'end' })
  expect(end[1]![1]).toBeCloseTo(1.92)
  expect(end[0]![1]).toBeCloseTo(2.04)
})
test('reversing downhill flow changes elevation rather than only a label', () => {
  const pipe = makePipe()
  expect(
    editedPath(pipe, { nodeId: pipe.id, action: 'grade', gradePercent: 2, flow: 'reverse' })[1]![1],
  ).toBeCloseTo(2.08)
})
test('extending either endpoint preserves signed grade and the opposite elevation', () => {
  const pipe = makePipe()
  const end = editedPath(pipe, {
    nodeId: pipe.id,
    action: 'endpoint',
    pointIndex: 1,
    point: [8, 1.92, 0],
  })
  expect(end[1]![1]).toBeCloseTo(1.84)
  const start = editedPath(pipe, {
    nodeId: pipe.id,
    action: 'endpoint',
    pointIndex: 0,
    point: [-4, 2, 0],
  })
  expect(start[0]![1]).toBeCloseTo(2.08)
  expect(start[1]![1]).toBe(1.92)
})
test('elevation edits translate every vertex without flattening mixed grades', () => {
  const pipe = makePipe([
    [0, 2, 0],
    [2, 1.96, 0],
    [2, 1.96, 3],
  ])
  const path = editedPath(pipe, { nodeId: pipe.id, action: 'elevation', elevation: 4 })
  expect(path).toEqual([
    [0, 4, 0],
    [2, 3.96, 0],
    [2, 3.96, 3],
  ])
})
test('polyline edits preserve each leg grade, rather than averaging the whole run', () => {
  const pipe = makePipe([
    [0, 2, 0],
    [2, 1.96, 0],
    [2, 1.87, 3],
  ])
  const path = editedPath(pipe, {
    nodeId: pipe.id,
    action: 'endpoint',
    pointIndex: 1,
    point: [4, 1.96, 0],
  })
  expect(path[1]![1]).toBeCloseTo(1.92)
  expect((path[1]![1] - path[2]![1]) / Math.hypot(2, 3)).toBeCloseTo(0.03)
})
test('vertical legs retain their height when grading a mixed route', () => {
  const pipe = makePipe([
    [0, 2, 0],
    [4, 2, 0],
    [4, 0, 0],
  ])
  const path = editedPath(pipe, { nodeId: pipe.id, action: 'grade', gradePercent: 2 })
  expect(path[1]![1]).toBeCloseTo(1.92)
  expect(path[2]![1]).toBeCloseTo(-0.08)
})
test('tilting a vertical stack is refused', () => {
  const pipe = makePipe([
    [0, 2, 0],
    [0, 0, 0],
  ])
  expect(() =>
    editedPath(pipe, { nodeId: pipe.id, action: 'endpoint', pointIndex: 1, point: [1, 0, 0] }),
  ).toThrow('vertical stack')
})
test('collapsed horizontal leg and invalid grade are refused without scene mutation', () => {
  const pipe = makePipe()
  const nodes = scene(pipe)
  const before = JSON.stringify(nodes)
  expect(() =>
    edit(nodes, { nodeId: pipe.id, action: 'endpoint', pointIndex: 1, point: [0, 2, 0] }, context),
  ).toThrow()
  expect(() =>
    edit(nodes, { nodeId: pipe.id, action: 'grade', gradePercent: NaN }, context),
  ).toThrow()
  expect(JSON.stringify(nodes)).toBe(before)
})
test('turning a connected collar is refused instead of silently breaking it', () => {
  const pipe = makePipe()
  const fitting = PipeFittingNode.parse({
    parentId: level.id,
    fittingType: 'elbow',
    position: [4.14, 1.92, 0],
    diameter: 2 * 0.0254,
  })
  const ports = pipeFittingDefinition.ports!(fitting)
  const inlet = ports[0]!
  pipe.path[1] = [...inlet.position]
  expect(() =>
    edit(scene(pipe, fitting), { nodeId: pipe.id, action: 'grade', gradePercent: 5 }, context),
  ).toThrow('collar')
})
test('a grade drafted on a detached scene lands over a wall drawn on another level meanwhile', () => {
  const pipe = makePipe()
  const upper = LevelNode.parse({ level: 1 })
  const base = {
    nodes: { [level.id]: { ...level, children: [pipe.id] }, [pipe.id]: pipe, [upper.id]: upper },
    rootNodeIds: [level.id, upper.id],
    collections: {},
    materials: {},
    installedPlugins: [],
  } as SceneSnapshot
  const draft = openDetachedScene(base, {
    base: { kind: 'authority', seq: 1 },
    context: {
      activeLevelId: level.id,
      selection: [],
      units: 'metric',
      catalogVersion: 'test',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds('grade'),
  })
  try {
    draft.execute(
      edit,
      { nodeId: pipe.id, action: 'grade', gradePercent: 3, anchor: 'start' },
      context,
    )
    const wall = WallNode.parse({ parentId: upper.id, start: [0, 0], end: [4, 0] })
    const current = {
      ...base,
      nodes: { ...base.nodes, [upper.id]: { ...upper, children: [wall.id] }, [wall.id]: wall },
    } as SceneSnapshot
    const applied = applyPatchWithDependencies(current, draft.patch(), draft.dependencies(), base)
    expect(applied).toMatchObject({ ok: true })
    const graded = applied.ok ? (applied.next.nodes[pipe.id] as PipeSegmentNode) : undefined
    expect(graded?.path[1]?.[1]).toBeCloseTo(1.88)
  } finally {
    draft.dispose()
  }
})
test('plan-view editing previews grade without writing the scene until commit', () => {
  const pipe = makePipe()
  const previous = useScene.getState().nodes
  const prevModes = useEditor.getState().snappingModeByContext
  useScene.setState({ nodes: scene(pipe) })
  useEditor.setState({
    snappingModeByContext: Object.fromEntries(Object.keys(prevModes).map((k) => [k, 'off'])),
  } as never)
  try {
    const handles = pipeSegmentDefinition.handles!(pipe, createSceneApi(useScene))
    const endHandle = handles.find(
      (h) => h.kind === 'point' && h.field === 'path.1',
    ) as PointHandle<PipeSegmentNode>
    const gesture = startPlanHandleDrag({
      descriptor: endHandle,
      nodeId: pipe.id,
      levelId: level.id,
      planPoint: [4, 0],
      modifiers: { altKey: false, shiftKey: false },
    })!
    gesture.preview({
      planPoint: [8, 0],
      modifiers: { altKey: false, shiftKey: false },
    })
    expect(useScene.getState().nodes[pipe.id]).toEqual(pipe)
    gesture.commit()
    const result = useScene.getState().nodes[pipe.id] as PipeSegmentNode
    expect(result.path[1]![1]).toBeCloseTo(1.84)
  } finally {
    useLiveNodeOverrides.getState().clear(pipe.id)
    useScene.setState({ nodes: previous })
    useEditor.setState({ snappingModeByContext: prevModes })
  }
})

describe('plan-view endpoint drag on a run whose far end sits on an elbow', () => {
  const run = () =>
    PipeSegmentNode.parse({
      ...pipeSegmentDefinition.defaults(),
      parentId: level.id,
      path: [
        [0.07, 1, 0],
        [3.93, 1, 0],
      ],
    })
  const elbow = () =>
    PipeFittingNode.parse({
      ...pipeFittingDefinition.defaults(),
      parentId: level.id,
      position: [4, 1, 0],
    })
  const modifiers = { altKey: false, shiftKey: false }
  let previous: ReturnType<typeof useScene.getState>['nodes']
  let prevModes: ReturnType<typeof useEditor.getState>['snappingModeByContext']
  beforeEach(() => {
    previous = useScene.getState().nodes
    prevModes = useEditor.getState().snappingModeByContext
    useEditor.setState({
      snappingModeByContext: Object.fromEntries(Object.keys(prevModes).map((k) => [k, 'off'])),
    } as never)
    usePlacementPreview.getState().clear()
  })
  afterEach(() => {
    useLiveNodeOverrides.getState().clearAll()
    useScene.setState({ nodes: previous })
    useEditor.setState({ snappingModeByContext: prevModes })
    usePlacementPreview.getState().clear()
  })
  function drag(pipe: PipeSegmentNode, fitting: PipeFittingNode) {
    useScene.setState({ nodes: scene(pipe, fitting) })
    const handles = pipeSegmentDefinition.handles!(pipe, createSceneApi(useScene))
    const startHandle = handles.find(
      (h) => h.kind === 'point' && h.field === 'path.0',
    ) as PointHandle<PipeSegmentNode>
    return startPlanHandleDrag({
      descriptor: startHandle,
      nodeId: pipe.id,
      levelId: level.id,
      planPoint: [0.07, 0],
      modifiers,
    })!
  }
  function inletOf(fitting: PipeFittingNode, data: Partial<AnyNode> | undefined) {
    const next = { ...fitting, ...data } as PipeFittingNode
    return pipeFittingDefinition.ports!(next).find((port) => port.id === 'inlet')!.position
  }

  test('re-aims the elbow and keeps the run level', () => {
    const pipe = run()
    const fitting = elbow()
    const gesture = drag(pipe, fitting)
    const initial = useScene.getState().nodes[pipe.id]
    gesture.preview({ planPoint: [0.07, -1], modifiers })
    expect(useScene.getState().nodes[pipe.id]).toEqual(initial)
    expect(usePlacementPreview.getState().valid).toBe(true)
    gesture.commit()

    const nodes = useScene.getState().nodes
    const path = (nodes[pipe.id] as PipeSegmentNode).path
    expect(path[0]).toEqual([0.07, 1, -1])
    expect(path[1]![1]).toBeCloseTo(1, 9)
    const turned = nodes[fitting.id] as PipeFittingNode
    expect(turned.rotation).not.toEqual(fitting.rotation)
    const inlet = inletOf(fitting, turned)
    for (const axis of [0, 1, 2] as const) expect(path[1]![axis]).toBeCloseTo(inlet[axis], 6)
    expect(usePlacementPreview.getState().reason).toBeNull()
  })

  test('a turn the elbow cannot make says why and keeps nothing, not even an earlier frame', () => {
    const pipe = run()
    const fitting = elbow()
    const gesture = drag(pipe, fitting)
    const before = useScene.getState().nodes[pipe.id]
    gesture.preview({ planPoint: [0.07, -1], modifiers })
    expect(usePlacementPreview.getState().valid).toBe(true)

    gesture.preview({ planPoint: [0.07, 1], modifiers })
    expect(useLiveNodeOverrides.getState().overrides.has(fitting.id)).toBe(false)
    expect(usePlacementPreview.getState().reason).toBe(pipeGradeBlockedNotice.message)
    expect(usePlacementPreview.getState().valid).toBe(false)
    gesture.commit()
    expect(useScene.getState().nodes[pipe.id]).toEqual(before)
    gesture.cancel()
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    expect(useScene.getState().nodes[pipe.id]).toEqual(before)
    expect(usePlacementPreview.getState().reason).toBeNull()
  })
})

test('grade edits carry end caps and keep both collars coincident', () => {
  const pipe = makePipe([
    [0, 2, 0],
    [4, 2, 0],
  ])
  const cap = PipeFittingNode.parse({
    parentId: level.id,
    fittingType: 'end-cap',
    position: [4.025, 2, 0],
    diameter: 2 * 0.0254,
  })
  cap.position[0] += 4 - pipeFittingDefinition.ports!(cap)[0]!.position[0]
  const result = edit(
    scene(pipe, cap),
    { nodeId: pipe.id, action: 'grade', gradePercent: 2 },
    context,
  )
  const path = (
    result.changes!.update!.find((entry) => entry.id === pipe.id)!.data as PipeSegmentNode
  ).path
  const capUpdate = result.changes!.update!.find((entry) => entry.id === cap.id)!
  const nextCap = { ...cap, ...capUpdate.data } as typeof cap
  const port = pipeFittingDefinition.ports!(nextCap)[0]!
  expect(port.position[0]).toBeCloseTo(path[1]![0])
  expect(port.position[1]).toBeCloseTo(path[1]![1])
})

/** A closed square loop; `drop` lowers the north-west corner so two legs fall toward it. */
function closedLoop(drop: number) {
  const low = 1 - drop
  const elbow = (position: number[], rotationY: number) =>
    PipeFittingNode.parse({
      ...pipeFittingDefinition.defaults(),
      parentId: level.id,
      position,
      rotation: [0, rotationY, 0],
    })
  const leg = (path: number[][]) =>
    PipeSegmentNode.parse({ ...pipeSegmentDefinition.defaults(), parentId: level.id, path })
  const south = leg([
    [0.07, 1, 0],
    [3.93, 1, 0],
  ])
  const nodes = scene(
    south,
    elbow([4, 1, 0], 0),
    leg([
      [4, 1, 0.07],
      [4, 1, 3.93],
    ]),
    elbow([4, 1, 4], -Math.PI / 2),
    leg([
      [0.07, low, 4],
      [3.93, 1, 4],
    ]),
    elbow([0, low, 4], Math.PI),
    leg([
      [0, 1, 0.07],
      [0, low, 3.93],
    ]),
    elbow([0, 1, 0], Math.PI / 2),
  )
  return { south, nodes }
}

test('raising one leg of a level closed loop lifts the whole loop', () => {
  const { south, nodes } = closedLoop(0)
  const updates = edit(nodes, { nodeId: south.id, action: 'elevation', elevation: 1.2 }, context)
    .changes!.update!
  expect(updates).toHaveLength(8)
  for (const { id, data } of updates) {
    const before = nodes[id] as PipeSegmentNode | PipeFittingNode
    const points =
      before.type === 'pipe-fitting'
        ? [[before.position, (data as PipeFittingNode).position] as const]
        : before.path.map(
            (point, index) => [point, (data as PipeSegmentNode).path[index]!] as const,
          )
    for (const [from, to] of points) {
      expect(to[0]).toBeCloseTo(from[0], 9)
      expect(to[1]).toBeCloseTo(from[1] + 0.2, 9)
      expect(to[2]).toBeCloseTo(from[2], 9)
    }
  }
})

test('raising one leg of a closed loop with sloped legs is refused rather than hanging', () => {
  const { south, nodes } = closedLoop(0.08)
  expect(() =>
    edit(nodes, { nodeId: south.id, action: 'elevation', elevation: 1.2 }, context),
  ).toThrow('would change a connected pipe')
})

test('stretching a run whose U loops back to its own start corner is refused, not split', () => {
  const run = PipeSegmentNode.parse({
    ...pipeSegmentDefinition.defaults(),
    parentId: level.id,
    path: [
      [0.07, 1, 0],
      [3.93, 1, 0],
    ],
  })
  const corner = (position: number[], rotationY: number) =>
    PipeFittingNode.parse({
      ...pipeFittingDefinition.defaults(),
      parentId: level.id,
      position,
      rotation: [0, rotationY, 0],
    })
  const u = PipeSegmentNode.parse({
    ...pipeSegmentDefinition.defaults(),
    parentId: level.id,
    path: [
      [4, 1, 0.07],
      [4, 1, 2],
      [0, 1, 2],
      [0, 1, 0.07],
    ],
  })
  const nodes = scene(run, corner([4, 1, 0], 0), u, corner([0, 1, 0], Math.PI / 2))
  // The U translates with the run's end and would drag the start corner off
  // the run's start, which this edit keeps fixed.
  expect(() =>
    edit(
      nodes,
      { nodeId: run.id, action: 'endpoint', pointIndex: 1, point: [4.43, 1, 0] },
      context,
    ),
  ).toThrow('pulling a joint apart')
})

test('grade tool works through MCP and undoes as one edit', async () => {
  const { Client } = await import('@modelcontextprotocol/client')
  const { InMemoryTransport, McpServer } = await import('@modelcontextprotocol/server')
  const { SceneBridge } = await import('@pascal-app/mcp/bridge')
  const { createSceneOperations } = await import('@pascal-app/mcp/operations')
  const { registerOperationTool } = await import('@pascal-app/mcp/tools/shared-tools')
  const { builtinAgentTools } = await import('@pascal-app/nodes/agent-tools')
  const pipe = makePipe()
  const bridge = new SceneBridge()
  bridge.setScene(scene({ ...level, children: [pipe.id] }, pipe), [level.id], familyVersionFields())
  bridge.clearHistory()
  const server = new McpServer({ name: 'pipe-grade-test', version: '0.0.0' })
  registerOperationTool(server, createSceneOperations({ bridge }), {
    contract: builtinAgentTools.tools.find((tool) => tool.name === 'pipe_grade')!,
    operation: edit,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  })
  const client = new Client({ name: 'pipe-grade-test', version: '0.0.0' })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const result = await client.callTool({
      name: 'pipe_grade',
      arguments: { nodeId: pipe.id, action: 'grade', gradePercent: 3 },
    })
    expect(result.isError).not.toBe(true)
    expect((bridge.getNodes()[pipe.id] as PipeSegmentNode).path[1]![1]).toBeCloseTo(1.88)
    bridge.undo()
    expect(bridge.getNodes()[pipe.id]?.path).toEqual(pipe.path)
  } finally {
    await client.close()
    await server.close()
  }
})
