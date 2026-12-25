import { z } from 'zod'

export const CommonProperties = z.object({
  isExternal: z.boolean().optional(),
  loadBearing: z.boolean().optional(),
  fireRating: z.string().optional(),
  acousticRating: z.string().optional(),
  thermalTransmittance: z.number().nonnegative().optional(),
  mark: z.string().optional(),
  classification: z
    .object({
      system: z.string().min(1),
      code: z.string().min(1),
      edition: z.string().optional(),
      reference: z.string().optional(),
    })
    .optional(),
})
export type CommonProperties = z.infer<typeof CommonProperties>
export const NativeShapeSource = z.strictObject({
  kind: z.literal('native'),
  recipeId: z.string().min(1),
})
export type NativeShapeSource = z.infer<typeof NativeShapeSource>
