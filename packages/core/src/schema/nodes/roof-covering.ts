import { z } from 'zod'

const caps = z.boolean().optional()

const CourseCovering = z.object({
  profile: z.enum(['tile', 'clay', 'slate']),
  width: z.number().finite().min(0.05).max(2).default(0.3),
  course: z.number().finite().min(0.05).max(2).default(0.32),
  relief: z.number().finite().min(0).max(0.05).default(0.008),
  distance: z.number().finite().min(1).max(100).default(20),
  caps,
})

const StandingSeamCovering = z.object({
  profile: z.literal('standing-seam'),
  width: z.number().finite().min(0.2).max(2).default(0.55),
  relief: z.number().finite().min(0.015).max(0.05).default(0.025),
  distance: z.number().finite().min(1).max(100).default(60),
  caps,
})

/** Visual covering detail only: does not change the roof's structural or hosting surface. */
export const RoofCovering = z
  .discriminatedUnion('profile', [CourseCovering, StandingSeamCovering])
  .describe(
    'Opt-in near-camera roof covering, in roof-plane metres. profile tile, clay or slate: staggered courses with lap shading and normal detail (width, course spacing, relief 0-0.05); these need a plain top colour (for example topMaterialPreset "#ad5936"), textured finishes keep their own maps instead. profile standing-seam: real raised seams for lead, zinc, copper or steel sheet, running down every slope (width = seam spacing 0.2-2, default 0.55; relief = seam height 0.015-0.05, about 0.02 for a crisp steel seam and 0.045 for a lead roll or zinc batten; no course); they wear the top finish itself, plain or textured library:* PBR, unchanged. Planar gable, hip, shed, gambrel, dutch and mansard; standing-seam also conical. Not glazed, swept or barrel roofs. Absent: the existing finish unchanged. caps:true adds ridge and hip caps in the same finish, on multi-wing, trimmed, dormered and textured roofs alike, only where the finished roof has a real ridge or hip and never in valleys: lapped cap courses for tile, clay and slate, a continuous metal roll for standing-seam (also along mansard and gambrel breaks). Seams and caps show within `distance` metres of the camera, and in exports at any distance. Fascia and gutters are separate.',
  )

export type RoofCovering = z.infer<typeof RoofCovering>
