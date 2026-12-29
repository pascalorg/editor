import { z } from 'zod'
import { createRoomItemFields, createRoomOutput } from './create-room'
import { levelTarget } from './levels'

export const createRoomsTool = {
  name: 'create_rooms',
  title: 'Create rooms',
  description:
    "Create 1–24 rooms on one storey in order, as one undo step. Each room uses create_room fields. Adjacent polygons reuse shared walls. Declare a shared door once, by polygon edge, and put windows on exterior edges. Use outdoor for a terrace. A room with a name of its own needs rename only if the person requested a rename. Returns each accepted room's zoneId, wallIds in edge order, doorIds, windowIds, derived slabId and ceilingId, and any skippedOpenings. Call directly, outside run_batch.",
  input: {
    ...levelTarget,
    rooms: z.array(z.object(createRoomItemFields)).min(1).max(24),
    onRefusal: z
      .enum(['stop', 'skip'])
      .optional()
      .describe(
        'stop (default): fail the whole batch on first refusal; skip: apply valid rooms and list refused ones in skipped.',
      ),
  },
}

export const createRoomsOutput = {
  ok: z.literal(true),
  levelId: z.string(),
  count: z.number().int().nonnegative(),
  rooms: z.array(z.looseObject(createRoomOutput)),
  skipped: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        name: z.string(),
        code: z.string(),
        message: z.string(),
      }),
    )
    .optional(),
  message: z.string(),
}
