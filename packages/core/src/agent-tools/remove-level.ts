import { z } from 'zod'
import type { AgentToolContract } from './contract'

export const removeLevelTool = {
  name: 'remove_level',
  title: 'Remove level',
  description:
    'Remove a level and all its children. Cannot remove the last remaining level. Switches to an adjacent level.',
  input: {
    levelId: z.string().describe('ID of the level to remove'),
  },
} as const satisfies AgentToolContract
