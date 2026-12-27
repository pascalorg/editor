import dedent from 'dedent'
import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import {
  projectStructuralParent,
  structuralConstruction,
  structuralFields,
} from '../element-construction'
import { SurfaceBinding } from '../intent'
import { PortLinks } from '../port-link'

/**
 * DWV trap — the P-trap between a fixture and the waste system. Holds a
 * water seal that blocks sewer gas; every drained fixture has exactly
 * one. Modeled as an explicit fitting (not folded into the fixture) so
 * the trap-arm rule (IPC 909.1 max developed length to the vent) has a
 * node to attach to and the inspector can edit size + arm length.
 *
 * Local-frame convention (before `rotation`): inlet faces +Y (up, to
 * the fixture tailpiece), outlet faces +X (the horizontal trap arm
 * toward the vented waste line).
 */
export const PipeTrapNode = BaseNode.extend({
  ...structuralFields('pipe-trap'),
  links: PortLinks,
  id: objectId('pipe-trap'),
  surfaceBinding: SurfaceBinding.optional(),
  surfaceRotation: z.number().finite().optional(),
  type: nodeType('pipe-trap'),
  // Level-local meters.
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  // Yaw in radians (the arm direction in plan).
  rotation: z.number().default(0),
  // Trap size in metres — matches the fixture drain it serves.
  diameter: z
    .number()
    .min(1.25 * 0.0254)
    .max(4 * 0.0254)
    .default(2 * 0.0254),
  pipeMaterial: z.enum(['pvc', 'abs', 'cast-iron']).default('pvc'),
  // Developed length of the trap arm (trap weir → vent) in meters. The
  // draw tool measures it when the arm is drawn; editable in the
  // inspector. Drives the IPC 909.1 max-trap-arm check.
  armLengthM: z.number().min(0).default(0),
})
  .overwrite(projectStructuralParent)
  .describe(
    dedent`
  DWV trap (P-trap) - the water-seal fitting between a fixture and the waste line.
  - position: [x, y, z] level-local meters
  - rotation: yaw radians (trap-arm direction in plan)
  - diameter: trap size in metres (matches the fixture drain)
  - pipeMaterial: pvc | abs | cast-iron
  - armLengthM: developed length from trap to vent in meters (IPC 909.1 limited by size)
  `,
  )
export const PipeTrapConstruction = structuralConstruction('pipe-trap', PipeTrapNode).branches
  .native
export type PipeTrapNode = z.infer<typeof PipeTrapNode>
export type PipeTrapNodeId = PipeTrapNode['id']
