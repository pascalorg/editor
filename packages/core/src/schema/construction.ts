import { z } from 'zod'
import { isNativeConstruction } from './element-base-kinds'

type Branches = { native: z.ZodObject; general: z.ZodObject }
export type ConstructionPipe = z.ZodPipe<any, any> & {
  branches: Branches | Record<string, z.ZodObject>
  byRecipe?: boolean
  slug: string
  shape: { id: z.ZodType; type: z.ZodLiteral<string> }
}
export type NodeSchema = z.ZodObject<any> | ConstructionPipe
export function isConstructionPipe(schema: z.ZodType): schema is ConstructionPipe {
  return 'branches' in schema
}
export function constructionBranch(schema: NodeSchema, candidate: unknown): z.ZodObject<any> {
  if (!isConstructionPipe(schema)) return schema
  if (schema.byRecipe) {
    const recipes = schema.branches as Record<string, z.ZodObject>
    const key = isNativeConstruction(candidate) ? candidate.shapeSource.recipeId : ''
    return Object.hasOwn(recipes, key) ? recipes[key]! : Object.values(recipes)[0]!
  }
  return (isNativeConstruction(candidate) ? schema.branches.native : schema.branches.general)!
}

/** A bare literal lets Zod dispatch once by slug. Only the selected object may strip keys. */
export function constructionPipe<
  const K extends string,
  N extends z.ZodObject,
  G extends z.ZodObject,
>(slug: K, native: N, general: G) {
  const type = z.literal(slug)
  const branches = { native, general }
  const nativeOnly = Object.keys(native.shape).filter((key) => !Object.hasOwn(general.shape, key))
  const pipe = z.looseObject({ type }).transform<z.output<N> | z.output<G>>((input, ctx) => {
    const selected = isNativeConstruction(input) ? native : general
    if (selected === general) {
      const field = nativeOnly.find((key) => Object.hasOwn(input, key))
      if (field) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: 'Native field requires an explicit native construction',
        })
        return z.NEVER
      }
    }
    const result = selected.safeParse(input)
    if (result.success) return result.data as z.output<N> | z.output<G>
    for (const issue of result.error.issues) ctx.addIssue({ ...issue })
    return z.NEVER
  })
  // These are the only fields shared by both branches that a definition may read without a candidate.
  return Object.assign(pipe, { branches, slug, shape: { type, id: native.shape.id! } })
}

/** Native recipes share a discriminator but keep their own fields, defaults and bounds. */
export function recipeConstruction<const K extends string, B extends Record<string, z.ZodObject>>(
  slug: K,
  branches: B,
) {
  const type = z.literal(slug)
  const pipe = z.looseObject({ type }).transform<z.output<B[keyof B]>>((input, ctx) => {
    const key = isNativeConstruction(input) ? input.shapeSource.recipeId : ''
    if (!Object.hasOwn(branches, key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['shapeSource'],
        message: 'Expected a declared native recipe',
      })
      return z.NEVER
    }
    const result = branches[key]!.safeParse(input)
    if (result.success) return result.data as z.output<B[keyof B]>
    for (const issue of result.error.issues) ctx.addIssue({ ...issue })
    return z.NEVER
  })
  const first = Object.values(branches)[0]!
  const meta = z.globalRegistry.get(first)
  if (meta) z.globalRegistry.add(pipe, meta)
  return Object.assign(pipe, {
    slug,
    byRecipe: true,
    branches,
    shape: { type, id: first.shape.id! },
  })
}
