import dedent from 'dedent'
import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import {
  projectStructuralParent,
  structuralConstruction,
  structuralFields,
} from '../element-construction'
import { MaterialSchema } from '../material'
import { type PortLink, PortLinks } from '../port-link'

const DEFAULT_DOWNSPOUT_GENERATOR = 'default-downspout'

export const LegacyDownspoutNode = BaseNode.extend({
  id: objectId('downspout'),
  type: nodeType('downspout'),

  material: MaterialSchema.optional(),
  slots: z.record(z.string(), z.string()).optional(),
  // Match the gutter family default — paint inspector reads "White"
  // instead of "no material" on a freshly placed downspout.
  materialPreset: z.string().default('preset-white'),

  // Length the pipe extends DOWN from the gutter outlet, in metres.
  // Default 2.5 m covers a typical residential storey; the placement
  // tool can default to the gutter's eave-Y minus building floor on
  // commit so the user doesn't have to set it on every drop.
  length: z.number().default(2.5),
  lengthMode: z.enum(['to-ground', 'manual']).optional(),
  // Bore diameter, default 0.07 m ≈ 3″ to match the gutter outlet
  // default. Larger downspouts are common on commercial gutters.
  diameter: z.number().default(0.07),
  // Gap between the pipe's wall-facing surface and the wall face, in
  // metres. The downspout's offset elbows step it back from the eave
  // overhang to the wall; this controls how far proud of the wall it
  // sits (real downspouts mount on standoff brackets ~1–2 cm off the
  // wall). Larger values pull the run back OUT toward the eave — the
  // escape hatch when the auto-routed wall position doesn't match the
  // actual wall (overshoots into it). Default 0.02 m.
  standoff: z.number().default(0.02),

  // Cross-section shape. 'auto' follows the host gutter's profile (round
  // on half-round, rectangular on k-style / box); 'round' / 'rect'
  // override it for a mixed look.
  shape: z.enum(['auto', 'round', 'rect']).default('auto'),

  // Wall straps clamping the run to the wall. 'band' renders periodic
  // bands; 'none' hides them. Spacing is metres between bands.
  strapStyle: z.enum(['band', 'none']).default('band'),
  strapSpacing: z.number().default(1.8),

  // What happens at the bottom of the run:
  //  - 'splash':   kickout elbow + a splash block on the ground (default)
  //  - 'kickout':  kickout elbow only (e.g. into a drain pipe)
  //  - 'straight': no kick — runs straight down (into a grade drain)
  terminal: z.enum(['splash', 'kickout', 'straight']).default('splash'),
}).describe(
  dedent`
  Downspout — a vertical pipe that takes water from a gutter outlet
  down to ground level. Parented to a roof-segment (scene-graph),
  its top linked to an outlet port on the gutter.
  - length:   vertical pipe length below the gutter outlet
  - diameter: bore diameter; should match the host gutter's outletDiameter
  - standoff: gap the pipe sits proud of the wall (pulls the run out toward the eave)
  - shape:    cross-section (auto follows the gutter profile, or force round / rect)
  - strapStyle / strapSpacing: wall straps clamping the run
  - terminal: bottom treatment (splash block, kickout only, or straight down)
  `,
)

export const DownspoutNode = BaseNode.extend({
  ...structuralFields('downspout'),
  ...LegacyDownspoutNode.shape,
  gutterId: z.never().optional(),
  outletId: z.never().optional(),
  links: PortLinks,
})
  .overwrite(projectStructuralParent)
  .describe(LegacyDownspoutNode.description!)
export const DownspoutConstruction = structuralConstruction('downspout', DownspoutNode).branches
  .native
export type DownspoutNode = z.infer<typeof DownspoutNode>

export function downspoutLink(gutterId: string, outletId: string): PortLink {
  return { port: 'top', target: gutterId, targetPort: `outlet:${outletId}`, mode: 'linked' }
}

export function outletLink(downspoutId: string, outletId: string): PortLink {
  return { port: `outlet:${outletId}`, target: downspoutId, targetPort: 'top', mode: 'linked' }
}

/** The attachment is the top port. Outlet keys are local to the run. */
export function downspoutMount(node: { links?: readonly PortLink[] }) {
  const link = node.links?.find(
    (l) => l.port === 'top' && l.mode === 'linked' && l.targetPort.startsWith('outlet:'),
  )
  return { gutterId: link?.target, outletId: link?.targetPort.slice('outlet:'.length) }
}

function metadataRecord(metadata: unknown): Record<string, unknown> {
  if (typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
    return metadata as Record<string, unknown>
  }
  return {}
}

export function defaultDownspoutMetadata() {
  return { generatedBy: DEFAULT_DOWNSPOUT_GENERATOR }
}

export function isDefaultDownspoutNode(node: unknown, gutterId?: string): node is DownspoutNode {
  const parsed = DownspoutNode.safeParse(node)
  if (!parsed.success) return false
  if (gutterId && downspoutMount(parsed.data).gutterId !== gutterId) return false
  return metadataRecord(parsed.data.metadata).generatedBy === DEFAULT_DOWNSPOUT_GENERATOR
}

export function usesAutomaticDownspoutLength(node: DownspoutNode): boolean {
  return (
    node.lengthMode === 'to-ground' ||
    (node.lengthMode === undefined && isDefaultDownspoutNode(node))
  )
}
