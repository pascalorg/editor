import { z } from 'zod'
import { acknowledgeInput, EDIT_GUARDS } from './acknowledge'
import type { AgentToolContract } from './contract'

export const updateNodeTool = {
  name: 'update_node',
  title: 'Update node',
  description:
    'Partial-update an existing node (only provided fields change): name, material (paint: { properties: { color } } or { preset }), dimensions, rotation, scale, wall properties (thickness, height). Only fields the node has are accepted; get_node shows them. id and type (identity_change), object and children (immutable_field) cannot change; a new parentId must name a node that holds children, not the node or one under it (invalid_parent). Move/rotate the whole building via position ([x, 0, z]) and rotation ([0, angleRadians, 0]) on the building node. Do NOT set position on wall/ceiling-attached items — derived from the parent. Use add_door / add_window for openings; style on a door or a window (the values add_door and add_window take, the Style row of its panel) re-applies that whole look.',
  input: {
    id: z.string().describe('The node ID to update'),
    data: z.record(z.string(), z.unknown()).describe('Fields to update'),
    acknowledge: acknowledgeInput(EDIT_GUARDS),
  },
} as const satisfies AgentToolContract
