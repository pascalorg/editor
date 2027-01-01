import { z } from 'zod'
import { validateTerrainBreak } from '../../lib/terrain-break-checks'
import { BaseNode, nodeType, objectId } from '../base'

const SideHeight = z.union([
  z.number().finite(),
  z.literal('ground'),
  z.array(z.number().finite()).min(2).max(513),
])

export const TerrainBreakNode = BaseNode.extend({
  id: objectId('terrain-break'),
  type: nodeType('terrain-break'),
  line: z
    .array(z.tuple([z.number().finite(), z.number().finite()]))
    .min(2)
    .max(513),
  kind: z.enum(['cliff', 'retaining', 'soil']),
  left: SideHeight,
  right: SideHeight,
  /** Optional batter angle from vertical in degrees (0 = pure vertical, 10–30 = sloped wall/cliff face). */
  batterDeg: z.number().finite().min(0).max(60).optional(),
  /** Optional surface finish override (`face` slot). */
  slots: z.record(z.string(), z.string()).optional(),
})
  .refine((node) => node.left !== 'ground' || node.right !== 'ground', {
    message: 'At least one terrain-break side must have a numeric height.',
    path: ['left'],
  })
  .refine((node) => node.left !== 'ground' || node.right !== 'ground', {
    message: 'At least one terrain-break side must have a numeric height.',
    path: ['right'],
  })
  .refine(
    (node) => {
      if (node.left === 'ground' && node.right === 'ground') return true
      try {
        validateTerrainBreak(node)
        return true
      } catch {
        return false
      }
    },
    {
      message:
        'Terrain-break geometry must be a simple non-self-intersecting open polyline or CCW closed ring.',
      path: ['line'],
    },
  )
  .describe(
    'Cliff, retaining or soil terrain boundary in site XZ metres; directed left is the positive cross side',
  )
  .meta({ strictMutations: true })

export type TerrainBreakNode = z.infer<typeof TerrainBreakNode>
export type TerrainBreakNodeId = TerrainBreakNode['id']
