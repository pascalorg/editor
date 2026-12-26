import { type AnyNode, CeilingNode, ZoneNode } from '@pascal-app/core'
import { text } from './export/ifc-model'
import type { StepValue } from './export/step'

// A tessellated body alone cannot recover the authored profile or its editable datums.
const profile = ZoneNode.pick({
  polygon: true,
  holes: true,
  top: true,
  hasCeiling: true,
}).extend({
  ceilingHeight: ZoneNode.shape.ceilingHeight.optional(),
  suppressed: CeilingNode.omit({
    children: true,
    parentId: true,
    zoneId: true,
    openingIds: true,
  })
    .array()
    .optional(),
  floor: ZoneNode.shape.floor.unwrap().pick({ elevation: true }).optional(),
})
export function spaceProperties(
  node: AnyNode,
  suppressed?: CeilingNode[],
): Array<[string, StepValue]> {
  return node.type === 'zone'
    ? [['SpaceProfile', text(JSON.stringify(profile.parse({ ...node, suppressed })))]]
    : []
}
export function spaceProfile(value: unknown, place: (p: [number, number]) => [number, number]) {
  if (typeof value !== 'string') return
  try {
    const parsed = profile.safeParse(JSON.parse(value))
    if (!parsed.success || parsed.data.polygon.length < 3) return
    const room = parsed.data
    for (const face of [room, ...(room.suppressed ?? [])]) {
      face.polygon = face.polygon.map(place)
      face.holes = face.holes?.map((ring) => ring.map(place)) ?? []
    }
    return room
  } catch {
    // Malformed or foreign property. Fall back to the IFC body.
  }
}
