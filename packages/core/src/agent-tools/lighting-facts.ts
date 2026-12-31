import { z } from 'zod'
import { NodeId } from './node-id'

/** Rooms a call lists when it names none; past it they are counted, the worst lit first. */
export const LIGHTING_ROOMS_SHOWN = 40

export const lightingFactsTool = {
  name: 'lighting_facts',
  title: 'Lighting facts',
  description: `Read how the scene's lamps light each indoor room and return, per room, its lamps, their beams, the share of floor, walls and ceiling they send light to, and what is wrong. lamps counts the lamps as authored, which are the ones the view draws. A linked storey (duplicate_level mode linked) is not drawn yet, so its share is given apart, as projected (lampsProjected per room): what the scene would hold once detach_level_instance has made each one a storey of its own. concerns: unlit (no lamp, halls and atriums included), narrow_beams (only narrow beams, with most of the walls and ceiling out of their reach), dark_ceiling, dark_walls. Shares are geometry only: no bounce, daylight or furniture in the way, and each room is read with its own lamps, not a neighbour's across an open side. With room, its fixtures one by one, with their ids. Without it, every room, those with concerns first (${LIGHTING_ROOMS_SHOWN} listed), street lights on and off, and the lamps that stand in no room. Look at the room with view_scene at night after changing it: an interior view leaves the ceiling out, so to see it take presentation solo with a camera standing in the room.`,
  input: {
    room: z
      .string()
      .min(1)
      .optional()
      .describe('One room, by its id or its name: its fixtures are listed. Default: every room.'),
    levelId: NodeId.optional().describe('Only the rooms of this level. Default: every level.'),
  },
}
