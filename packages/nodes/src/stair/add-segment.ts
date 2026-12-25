import {
  type AnyNode,
  type AnyNodeId,
  createSizedStairFlight,
  resolveStairTotalRise,
  type StairNode,
  StairSegmentNode,
} from '@pascal-app/core'

type Changes = {
  create: { node: AnyNode; parentId: AnyNodeId }[]
  update: { id: AnyNodeId; data: Partial<AnyNode> }[]
}

export const stairSegments = (
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): StairSegmentNode[] =>
  (stair.children ?? [])
    .map((id) => nodes[id])
    .filter((child): child is StairSegmentNode => child?.type === 'stair-segment')

/** The fields a new part takes from the one before it, so the stair goes on as it was. */
const carriedOn = ({ width, fillToFloor, construction, thickness }: StairSegmentNode) => ({
  width,
  fillToFloor,
  construction,
  thickness,
})

/**
 * Another flight at the end. The stair arrives where it did: the last flight with risers to spare
 * hands over half of them, so the new one has its width, riser and going.
 */
export function planAddedFlight(
  stair: StairNode,
  nodes: Record<string, AnyNode>,
): { segment: StairSegmentNode; changes: Changes } {
  const segments = stairSegments(stair, nodes)
  const last = segments.at(-1)
  const parentId = stair.id as AnyNodeId
  const flights = segments.filter((segment) => segment.segmentType === 'stair')
  const split = flights.filter((flight) => !flight.winder && flight.stepCount >= 4).at(-1)
  if (!split) {
    // Nothing to share out: a landing alone, or a flight of two or three risers.
    const climbed = segments.reduce((sum, segment) => sum + segment.height, 0)
    const left = resolveStairTotalRise(stair, nodes) - climbed
    const flight = flights.at(-1)
    const riser = flight ? flight.height / flight.stepCount : 0
    const segment = createSizedStairFlight(
      left > 0.01 ? left : riser > 0 ? riser * 2 : 0.35,
      { width: stair.width, ...(last && carriedOn(last)), attachmentSide: 'front' },
      stair.designTargets,
    )
    return { segment, changes: { create: [{ node: segment, parentId }], update: [] } }
  }
  const stepCount = Math.floor(split.stepCount / 2)
  const share = stepCount / split.stepCount
  const segment = StairSegmentNode.parse({
    ...carriedOn(split),
    segmentType: 'stair',
    attachmentSide: 'front',
    stepCount,
    height: split.height * share,
    length: split.length * share,
  })
  return {
    segment,
    changes: {
      create: [{ node: segment, parentId }],
      update: [
        {
          id: split.id as AnyNodeId,
          data: {
            stepCount: split.stepCount - stepCount,
            height: split.height * (1 - share),
            length: split.length * (1 - share),
          },
        },
      ],
    },
  }
}

/** A landing at the end, as wide and as deep as the stair is there. */
export function planAddedLanding(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): { segment: StairSegmentNode; changes: Changes } {
  const last = stairSegments(stair, nodes).at(-1)
  const width = last?.width ?? stair.width
  const segment = StairSegmentNode.parse({
    ...(last && carriedOn(last)),
    segmentType: 'landing',
    attachmentSide: 'front',
    width,
    length: width,
    height: 0,
    stepCount: 0,
    thickness: 0.32,
  })
  return {
    segment,
    changes: { create: [{ node: segment, parentId: stair.id as AnyNodeId }], update: [] },
  }
}
