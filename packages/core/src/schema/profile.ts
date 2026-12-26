import { z } from 'zod'
import {
  ellipse,
  MAX_SECTION_POINTS,
  type Ring,
  sectionRings,
  structuralRings,
} from '../procedural-items/section'

const length = z.number().finite().positive()
const dimensions = { width: length, depth: length }
const material = z.string().min(1).optional()
const rolled = { ...dimensions, web: length, flange: length, material }

/** One constant section in metres. W and HEB use the same dimensions as an I. */
export const ProfileSet = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.enum(['I', 'W', 'HEB', 'C', 'T']), ...rolled }),
    z.strictObject({ kind: z.enum(['L', 'RHS']), ...dimensions, thickness: length, material }),
    z.strictObject({ kind: z.literal('CHS'), diameter: length, thickness: length, material }),
    z.strictObject({
      kind: z.literal('polygon'),
      points: z
        .array(z.tuple([z.number(), z.number()]))
        .min(3)
        .max(MAX_SECTION_POINTS),
      material,
    }),
  ])
  .refine((p) => {
    if ('web' in p) return p.web < p.width && p.flange * (p.kind === 'T' ? 1 : 2) < p.depth
    if (p.kind === 'CHS') return 2 * p.thickness < p.diameter
    if (p.kind === 'polygon') {
      if (p.points.length > MAX_SECTION_POINTS) return false
      try {
        sectionRings({ kind: 'polygon', outer: p.points })
        return true
      } catch {
        return false
      }
    }
    return p.thickness * (p.kind === 'L' ? 1 : 2) < Math.min(p.width, p.depth)
  }, 'Degenerate section or overlapping flanges')
export type ProfileSet = z.infer<typeof ProfileSet>

export function profileSize(profile: ProfileSet) {
  if (profile.kind === 'CHS') return { width: profile.diameter, depth: profile.diameter }
  if (profile.kind !== 'polygon') return { width: profile.width, depth: profile.depth }
  const span = (axis: 0 | 1) => {
    const values = profile.points.map((p) => p[axis])
    return Math.max(...values) - Math.min(...values)
  }
  return { width: span(0), depth: span(1) }
}

/** Section axes lie through the centre of the bounding rectangle. */
export function profileRings(p: ProfileSet, segments = 64): Ring[] {
  if (p.kind === 'polygon') {
    const centre = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2
    const x = centre(p.points.map((point) => point[0]))
    const y = centre(p.points.map((point) => point[1]))
    return [
      sectionRings({ kind: 'polygon', outer: p.points }).outer.map(([u, v]) => [u - x, v - y]),
    ]
  }
  if (p.kind === 'CHS') {
    const r = p.diameter / 2
    return [ellipse(r, r, segments), ellipse(r - p.thickness, r - p.thickness, segments)]
  }
  const { outer, holes } = structuralRings({
    kind: 'section',
    family: p.kind === 'HEB' || p.kind === 'W' ? 'I' : p.kind === 'RHS' ? 'rect-tube' : p.kind,
    width: p.width,
    depth: p.depth,
    web: 'web' in p ? p.web : p.thickness,
    flange: 'flange' in p ? p.flange : p.thickness,
  })
  return [outer, ...holes]
}
