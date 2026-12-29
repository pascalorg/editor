import { z } from 'zod'
import type { AgentToolContract } from './contract'

export const reorderLevelTool = {
  name: 'reorder_level',
  title: 'Reorder level',
  description:
    "Change a level's floor index to reorder it within the building. Shifts other levels to make room.",
  input: {
    levelId: z.string().describe('ID of the level to move'),
    newFloorIndex: z.number().int().describe('New floor index (0 = ground, negative = basement)'),
  },
} as const satisfies AgentToolContract
