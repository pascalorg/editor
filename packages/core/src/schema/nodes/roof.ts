import dedent from 'dedent'
import { z } from 'zod'
import { Assembly } from '../assembly'
import { BaseNode, nodeType, objectId } from '../base'
import {
  projectStructuralParent,
  structuralConstruction,
  structuralFields,
} from '../element-construction'
import type { MaterialSchema as MaterialSchemaType } from '../material'
import { MaterialSchema } from '../material'
import { RoofCovering } from './roof-covering'
import { RoofSegmentNode } from './roof-segment'

export type RoofSurfaceMaterialRole = 'top' | 'edge' | 'wall'
export type RoofSurfaceMaterialSpec = {
  material?: MaterialSchemaType
  materialPreset?: string
}

export const RoofSupport = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('level') }),
    z.object({ kind: z.literal('walls') }),
    z.object({
      kind: z.literal('roof'),
      roofSegmentId: RoofSegmentNode.shape.id,
      localPosition: z.tuple([z.number(), z.number()]),
      curbHeight: z.number().min(0).default(0.5),
    }),
  ])
  .default({ kind: 'level' })

export type RoofSupport = z.infer<typeof RoofSupport>

export const LegacyRoofNode = BaseNode.extend({
  id: objectId('roof'),
  type: nodeType('roof'),
  material: MaterialSchema.optional(),
  materialPreset: z.string().optional(),
  topMaterial: MaterialSchema.optional(),
  topMaterialPreset: z.string().optional(),
  covering: RoofCovering.optional(),
  edgeMaterial: MaterialSchema.optional(),
  edgeMaterialPreset: z.string().optional(),
  wallMaterial: MaterialSchema.optional(),
  wallMaterialPreset: z.string().optional(),
  // The wall band between the top plate and the eaves (a raised heel): its own finish, under every
  // segment that has none; absent, the walls' below it.
  heelMaterial: MaterialSchema.optional(),
  heelMaterialPreset: z.string().optional(),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  // Rotation around Y axis in radians
  rotation: z.number().default(0),
  support: RoofSupport,
  // Layer build-up inward from the covering-top plane of every segment (F2).
  assembly: Assembly.optional(),
  // Per-slot material overrides, as on walls and slabs: `layer:<id>` keys
  // (or a layer's own `slot`) paint an assembly layer.
  slots: z.record(z.string(), z.string()).optional(),
  // Its segments, and its faces of other kinds (`capabilities.roofs`: a plugin's roof planes),
  // whose ids core cannot enumerate. The registry says which kinds a roof holds, checked against
  // the scene (`validateRoofRelations`).
  children: z.array(z.string()).default([]),
}).describe(
  dedent`
  Roof node - a container for roof segments and roof faces.
  Acts as a group that holds one or more RoofSegmentNodes, and faces of plugin kinds that roof (capabilities.roofs).
  When not being edited, segments are visually combined into a single solid; faces render as their own kind, in the roof's frame.
  - position: center position of the roof group
  - rotation: rotation around Y axis
  - support: custom level placement, spatial wall-top following, or a roof-surface attachment
  - children: array of RoofSegmentNode IDs and roof face IDs
  `,
)

export const RoofNode = BaseNode.extend({
  ...structuralFields('roof'),
  ...LegacyRoofNode.shape,
})
  .overwrite(projectStructuralParent)
  .describe(LegacyRoofNode.description!)
export const RoofConstruction = structuralConstruction('roof', RoofNode)
export type RoofNode = z.infer<typeof RoofNode>

function getLegacyRoofSurfaceMaterial(node: RoofNode): RoofSurfaceMaterialSpec {
  return {
    material: node.material,
    materialPreset: node.materialPreset,
  }
}

export function getEffectiveRoofSurfaceMaterial(
  node: RoofNode,
  role: RoofSurfaceMaterialRole,
): RoofSurfaceMaterialSpec {
  if (role === 'top') {
    if (node.topMaterial !== undefined || typeof node.topMaterialPreset === 'string') {
      return {
        material: node.topMaterial,
        materialPreset:
          typeof node.topMaterialPreset === 'string' ? node.topMaterialPreset : undefined,
      }
    }
  }

  if (role === 'edge') {
    if (node.edgeMaterial !== undefined || typeof node.edgeMaterialPreset === 'string') {
      return {
        material: node.edgeMaterial,
        materialPreset:
          typeof node.edgeMaterialPreset === 'string' ? node.edgeMaterialPreset : undefined,
      }
    }
  }

  if (role === 'wall') {
    if (node.wallMaterial !== undefined || typeof node.wallMaterialPreset === 'string') {
      return {
        material: node.wallMaterial,
        materialPreset:
          typeof node.wallMaterialPreset === 'string' ? node.wallMaterialPreset : undefined,
      }
    }
  }

  // No cross-role fallback: an unset role resolves only to the legacy
  // catch-all (which covers all three roles for back-compat) and otherwise
  // to the caller's theme default. Painting one surface must never bleed
  // onto the others.
  return getLegacyRoofSurfaceMaterial(node)
}
