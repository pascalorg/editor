import { z } from 'zod'
import { acknowledgeInput, LOSS_GUARDS } from './acknowledge'
import type { AgentToolContract } from './contract'

export const removeLevelTool = {
  name: 'remove_level',
  title: 'Remove level',
  description:
    "Remove a level and all its children. Cannot remove the last remaining level. Switches to an adjacent level. A level a linked level shows is refused (level_has_linked_instances), and so is one whose removal takes more than 30% of the scene's lights, until acknowledged.",
  input: {
    levelId: z.string().describe('ID of the level to remove'),
    acknowledge: acknowledgeInput(LOSS_GUARDS),
  },
} as const satisfies AgentToolContract
