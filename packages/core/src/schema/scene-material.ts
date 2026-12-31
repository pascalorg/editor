import { z } from 'zod'
import { generateId } from './base'
import { MaterialClass, MaterialSchema } from './material'

export type SceneMaterialId = `mat_${string}`
export const generateSceneMaterialId = (): SceneMaterialId => generateId('mat')

export const SceneMaterial = z.object({
  id: z.string(),
  name: z.string(),
  material: MaterialSchema,
  /** Said when the material was made; without it the class is read from the material itself. */
  class: MaterialClass.optional(),
})
export type SceneMaterial = z.infer<typeof SceneMaterial>
