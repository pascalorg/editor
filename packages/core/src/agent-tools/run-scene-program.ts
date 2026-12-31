import { z } from 'zod'
import type { AgentToolContract } from './contract'

export const runSceneProgramTool = {
  name: 'run_scene_program',
  title: 'Run scene program',
  description:
    'Run a short JavaScript program against the scene. The program calls the `scene`/`layout` library (see the scene-program playbook); every call is validated and applied immediately, and the result lists what was created, what was refused and why. A node that stood in the scene before the program ran is not its to remove: scene.deleteNode refuses it (deleted_user_node) unless the phase is edit and the call passes { force: true }, which the user\'s request must warrant. Ordinary scene tools remain available; use a JavaScript program when custom logic is useful. Required fields: { "program": "...", "phase": "edit", "intent": "..." } (use "program", never "code").',
  input: {
    program: z
      .string()
      .min(1)
      .max(
        6000,
        'A program is at most 6,000 characters: shorten it or split the remaining work into bounded calls.',
      )
      .describe(
        'Plain JavaScript (ES2020, top-level await allowed). Runs once in a sandbox with the `scene`, `layout`, `log` globals documented in the scene-program playbook. No imports, no network, no DOM.',
      ),
    phase: z
      .enum(['structure', 'furnish', 'finish', 'edit'])
      .describe(
        'What this program does; structure = rooms/levels/stairs, furnish = items, finish = roof/fence/lights/verification, edit = modify existing nodes',
      ),
    intent: z
      .string()
      .max(200)
      .describe('One line: what the program is meant to achieve (shown in the activity list).'),
  },
} as const satisfies AgentToolContract
