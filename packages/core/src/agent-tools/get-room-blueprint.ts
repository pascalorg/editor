import { z } from 'zod'
import type { AgentToolContract } from './contract'

export const getRoomBlueprintTool = {
  name: 'get_room_blueprint',
  title: 'Get room blueprint',
  description:
    'Read one room as a top-down blueprint: a text summary of its dimensions, walls, openings and items, and a floor-plan image you can look at. The text gives exact coordinates and detects conflicts; the image shows layout and rotations: walls, doors with swing arcs, windows, furniture with facing arrows, stairs. Available when room geometry or placement needs inspection. Example: { "roomId": "zone_abc123" } (use roomId, never zoneId).',
  input: {
    roomId: z
      .string()
      .describe(
        'Zone ID of the room: `zoneId` from create_room, or an id from get_zones. Level, slab and wall ids are rejected.',
      ),
  },
} as const satisfies AgentToolContract
