import { z } from 'zod'
import { NodeId } from './node-id'

export const queryBimTool = {
  name: 'query_bim',
  title: 'Query building components',
  description:
    'Find selectable node IDs, MEP systems, specifications, material, review comments and modeled route lengths in metres across the entire project. Filter by run for pipes, ducts, cables or carriers. Carriers are not cables. Totals cover all matches before pagination. Port spans are source estimates. Report missing lengths, unverified routes and missing specifications. Use the exact IDs in the reply. An authorized update_node or apply_patch can set distribution.comment on any occurrence without changing imported evidence.',
  input: {
    ids: z.array(NodeId).min(1).max(100).optional(),
    levelId: NodeId.optional(),
    run: z.enum(['pipe', 'duct', 'cable', 'carrier']).optional(),
    discipline: z.string().min(1).optional(),
    system: z.string().min(1).optional().describe('Recorded system or individual IFC system name.'),
    systemGroup: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Exact group label in the Systems tree, including linked devices and accessories. Check groupBasis before claiming connectivity.',
      ),
    kind: z.string().min(1).optional().describe('Exact node type or IFC class.'),
    search: z.string().trim().min(1).max(200).optional(),
    visibleOnly: z
      .boolean()
      .optional()
      .describe(
        'Require the node visibility flag. Does not depend on camera or temporary layer isolation.',
      ),
    offset: z.number().int().nonnegative().optional(),
    limit: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Default 20. Use 0 to get totals only.'),
  },
}
