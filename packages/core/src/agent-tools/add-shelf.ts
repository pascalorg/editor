import { z } from 'zod'
import type { AgentToolContract } from './contract'
import { measurement } from './measurement'

const LEVEL_PARAM_DESCRIPTION =
  'Level ID — the prefix "level_" plus 16 random characters. Pass it explicitly on multi-level builds, copied verbatim from add_level, list_levels or the scene snapshot; an id you constructed or remembered from elsewhere ("level_ground", "level_1") does not exist in this scene and fails the whole call. Omit it to target the level the user is currently viewing.'

export const addShelfTool = {
  name: 'add_shelf',
  title: 'Add shelf',
  description:
    'Add a parametric shelf node (NOT the catalog shelf item). Standard per-room furnishing piece: bookshelf for bedrooms / living, wall-shelf for kitchens / bathrooms, cubby for nurseries / playrooms / entries.',
  input: {
    x: z.number().describe('X position of the shelf center (meters)'),
    z: z.number().describe('Z position of the shelf center (meters)'),
    rotation: measurement('angle', 'deg', {
      description:
        'Y-axis rotation (default: 0). Face the OPEN side into the room — same rule as floor items: 0° opens +Z, 90° +X, 180° -Z, 270° -X.',
    }).optional(),
    width: measurement('length', 'm', {
      positive: true,
      description: 'Width (default: 1.0).',
    }).optional(),
    depth: measurement('length', 'm', {
      positive: true,
      description: 'Depth (default: 0.5).',
    }).optional(),
    height: measurement('length', 'm', {
      positive: true,
      description: 'Height from floor to top board (default: 1.8).',
    }).optional(),
    style: z
      .enum(['wall-shelf', 'bookshelf', 'open-rack', 'cubby'])
      .optional()
      .describe(
        "Shape preset: 'wall-shelf' (open boards on brackets — kitchens / bathrooms), 'bookshelf' (full-height cabinet — default for living / bedrooms), 'open-rack' (industrial corner-post rack), 'cubby' (pigeonhole grid — nursery / entry / playroom).",
      ),
    rows: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe(
        'Number of horizontal board rows (default: 1 for wall-shelf, 4 for bookshelf, 3 for cubby)',
      ),
    columns: z
      .number()
      .int()
      .min(1)
      .max(6)
      .optional()
      .describe('Number of vertical columns / dividers (default: 1; cubby commonly uses 2-3)'),
    level: z.string().optional().describe(LEVEL_PARAM_DESCRIPTION),
  },
} as const satisfies AgentToolContract
