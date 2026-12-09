import { z } from 'zod'

export const ShowOnLevels = z.array(z.templateLiteral(['level_', z.string()]))
export type ShowOnLevels = z.infer<typeof ShowOnLevels>

export const Reference = z.object({
  target: z.string().min(1),
  placementId: z.string().optional(),
  partId: z.string().optional(),
  feature: z.string().optional(),
})
export type Reference = z.infer<typeof Reference>

export const Binding = z.object({
  target: z.string().min(1),
  feature: z.string().optional(),
  offset: z.number().finite().default(0),
  value: z.number().finite().optional(),
})
export type Binding = z.infer<typeof Binding>

export const PlanBinding = z
  .object({
    primary: Binding,
    along: z.number().finite().optional(),
    secondary: Binding.optional(),
  })
  .refine((binding) => (binding.secondary === undefined) === (binding.along !== undefined), {
    message: 'along is required exactly when secondary is absent',
  })
export type PlanBinding = z.infer<typeof PlanBinding>
