import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DuctFittingNode,
  DuctSegmentNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  useScene,
} from '@pascal-app/core'
import { useEditor, usePlacementPreview } from '@pascal-app/editor'
import { linkedPortFixture } from '../__tests__/linked-ports'
import { ductFittingDefinition } from '../duct-fitting/definition'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { linesetDefinition } from '../lineset/definition'

type Point = [number, number, number]

let restore: ReturnType<typeof nodeRegistry._snapshot>
let previous: ReturnType<typeof useScene.getState>['nodes']
let gridSnapStep: number
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  registerNode(linesetDefinition)
  registerNode(ductSegmentDefinition)
  registerNode(ductFittingDefinition)
  previous = useScene.getState().nodes
  gridSnapStep = useEditor.getState().gridSnapStep
  useEditor.setState({ gridSnapStep: 0.5 })
})
afterEach(() => {
  useScene.setState({ nodes: previous })
  useEditor.setState({ gridSnapStep })
  restore()
})

const level = LevelNode.parse({})
const held = (altKey: boolean) => ({ altKey, ctrlKey: false, metaKey: false, shiftKey: false })
const current = <N extends AnyNode>(node: N) => useScene.getState().nodes[node.id] as N

function scene(...nodes: AnyNode[]) {
  const all = Object.fromEntries([level, ...nodes].map((node) => [node.id, node])) as Record<
    AnyNodeId,
    AnyNode
  >
  const linked = linkedPortFixture(all)
  for (const node of nodes) Object.assign(node, linked[node.id])
  useScene.setState({ nodes: linked })
  return linked
}

test('a plan-view end drag puts a re-aimed elbow back when Alt detaches the run', () => {
  const elbow = DuctFittingNode.parse({
    ...ductFittingDefinition.defaults(),
    parentId: level.id,
    fittingType: 'elbow',
    position: [4, 1, 0],
  })
  const inlet = getDuctFittingPorts(elbow).find((port) => port.id === 'inlet')!
  const collar: Point = [...inlet.position]
  const far: Point = [
    collar[0] + inlet.direction[0] * 3,
    collar[1],
    collar[2] + inlet.direction[2] * 3,
  ]
  const run = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    parentId: level.id,
    path: [far, collar],
  })
  const session = ductSegmentDefinition.floorplanAffordances!['move-path-point']!.start({
    node: run,
    nodes: scene(run, elbow),
    payload: { pointIndex: 0 },
    initialPlanPoint: [far[0], far[2]],
    gridSnapStep: 0,
  })
  const aside: [number, number] = [
    far[0] - inlet.direction[2] * 0.5,
    far[2] + inlet.direction[0] * 0.5,
  ]

  session.apply({ planPoint: aside, modifiers: held(false) })
  expect(current(elbow)).not.toEqual(elbow)
  session.apply({ planPoint: aside, modifiers: held(true) })
  expect(current(elbow)).toEqual(elbow)
  expect(current(run).path[1]).toEqual(collar)
})

test('where the elbow cannot turn, a plan-view end drag says so and keeps no earlier frame', () => {
  const elbow = DuctFittingNode.parse({
    ...ductFittingDefinition.defaults(),
    parentId: level.id,
    fittingType: 'elbow',
    position: [4, 1, 0],
  })
  const inlet = getDuctFittingPorts(elbow).find((port) => port.id === 'inlet')!
  const collar: Point = [...inlet.position]
  const along = (distance: number, side = 0): [number, number] => [
    collar[0] + inlet.direction[0] * distance - inlet.direction[2] * side,
    collar[2] + inlet.direction[2] * distance + inlet.direction[0] * side,
  ]
  const far = along(3)
  const run = DuctSegmentNode.parse({
    ...ductSegmentDefinition.defaults(),
    parentId: level.id,
    path: [[far[0], collar[1], far[1]], collar],
  })
  const session = ductSegmentDefinition.floorplanAffordances!['move-path-point']!.start({
    node: run,
    nodes: scene(run, elbow),
    payload: { pointIndex: 0 },
    initialPlanPoint: far,
    gridSnapStep: 0,
  })
  session.apply({ planPoint: along(3, 0.5), modifiers: held(false) })
  expect(session.canCommit()).toBe(true)
  // Alt takes it off the elbow; let go of Alt there, the elbow would have to fold back on itself.
  const outlet = getDuctFittingPorts(elbow).find((port) => port.id === 'outlet')!
  const folded: [number, number] = [4 + outlet.direction[0] * 3, outlet.direction[2] * 3]
  session.apply({ planPoint: folded, modifiers: held(true) })
  expect(session.canCommit()).toBe(true)
  session.apply({ planPoint: folded, modifiers: held(false) })
  expect(session.canCommit()).toBe(false)
  expect(current(elbow)).toEqual(elbow)
  expect(usePlacementPreview.getState()).toMatchObject({ valid: false })
  expect(usePlacementPreview.getState().reason).toBeTruthy()
  session.cancel!()
  expect(usePlacementPreview.getState().valid).toBe(true)
})
