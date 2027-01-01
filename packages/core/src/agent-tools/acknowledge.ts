import { z } from 'zod'

/**
 * A guarded edit refuses with one of these codes when it is likely a slip. A caller that means it
 * repeats the call naming the code in `acknowledge`: the edit then goes through as asked.
 */
export const acknowledgeInput = <const Codes extends readonly [string, ...string[]]>(
  codes: Codes,
) =>
  z
    .array(z.enum(codes))
    .optional()
    .describe(
      `Only after a refusal with one of these codes, when the edit is meant: ${codes.join(', ')}. Goes through as asked.`,
    )

export const PAINT_GUARDS = ['material_class_mismatch', 'material_scalar_over_map'] as const
export type PaintGuard = (typeof PAINT_GUARDS)[number]

/** What a bulk edit can lose without its answer saying so. */
export const LOSS_GUARDS = [
  'light_sources_cut',
  'lights_switched_off',
  'terrain_tiles_deleted',
] as const
export type LossGuard = (typeof LOSS_GUARDS)[number]

/** The guards of an edit that can both paint and delete: a patch, a node update, a batch. */
export const EDIT_GUARDS = ['material_class_mismatch', ...LOSS_GUARDS] as const
export type EditGuard = (typeof EDIT_GUARDS)[number]
/** Every guard: what a caller of any of these tools can acknowledge. */
export type Guard = PaintGuard | LossGuard
