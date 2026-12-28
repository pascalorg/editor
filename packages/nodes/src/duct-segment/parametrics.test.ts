import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DuctFittingNode,
  DuctSegmentNode,
  derivePortLinks,
} from '@pascal-app/core'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import { ductSegmentParametrics } from './parametrics'

type Point = [number, number, number]

const along = (from: readonly number[], direction: readonly number[], length: number): Point => [
  from[0]! + direction[0]! * length,
  from[1]! + direction[1]! * length,
  from[2]! + direction[2]! * length,
]

test('flipping a riser to rect turns its profile through the elbow it rises from', () => {
  // An elbow turning a horizontal rect run (along -X) up into a riser (+Y).
  const elbow = DuctFittingNode.parse({
    fittingType: 'elbow',
    shape: 'rect',
    width: 14 * 0.0254,
    height: 8 * 0.0254,
    angle: 90,
    position: [0, 1, 0],
    rotation: [-Math.PI / 2, 0, 0],
  })
  const inlet = getDuctFittingPorts(elbow).find((p) => p.id === 'inlet')!
  const outlet = getDuctFittingPorts(elbow).find((p) => p.id === 'outlet')!
  const run = DuctSegmentNode.parse({
    shape: 'rect',
    width: 14 * 0.0254,
    height: 8 * 0.0254,
    path: [[...inlet.position] as Point, along(inlet.position, inlet.direction, 3)],
  })
  const riser = DuctSegmentNode.parse({
    shape: 'round',
    diameter: 10 * 0.0254,
    path: [[...outlet.position] as Point, along(outlet.position, outlet.direction, 3)],
  })
  const nodes = { [elbow.id]: elbow, [run.id]: run, [riser.id]: riser } as Record<
    AnyNodeId,
    AnyNode
  >
  for (const [id, links] of derivePortLinks(Object.values(nodes)))
    Object.assign(nodes[id]!, { links })
  const patch = { shape: 'rect' as const }

  expect(
    ductSegmentParametrics.derive?.({ ...riser, ...patch }, patch, riser, nodes).roll,
  ).toBeCloseTo(-Math.PI / 2)
})
