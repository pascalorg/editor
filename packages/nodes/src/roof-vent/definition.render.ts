import { type AnyNodeDefinition, RoofVentNode } from '@pascal-app/core'
import { boxVentRenderDefinition } from '../box-vent/definition.render'
import type { NodeRenderDefinition } from '../definition-contributions'
import { eyebrowVentRenderDefinition } from '../eyebrow-vent/definition.render'
import { ridgeVentRenderDefinition } from '../ridge-vent/definition.render'
import { turbineVentBatchable } from '../shared/node-batch/batchable'
import { turbineVentRenderDefinition } from '../turbine-vent/definition.render'

const nativeRecipes = {
  'box-vent': boxVentRenderDefinition,
  'eyebrow-vent': eyebrowVentRenderDefinition,
  'ridge-vent': ridgeVentRenderDefinition,
  'turbine-vent': turbineVentRenderDefinition,
}

export const roofVentRenderDefinition: NodeRenderDefinition<typeof RoofVentNode> & {
  kind: 'roof-vent'
} = {
  ...boxVentRenderDefinition,
  schema: RoofVentNode,
  nativeRecipes: nativeRecipes as unknown as Record<string, AnyNodeDefinition>,
  capabilities: { ...boxVentRenderDefinition.capabilities, batchable: turbineVentBatchable },
  presentation: {
    ...boxVentRenderDefinition.presentation,
    label: 'Roof vent',
    description: 'Place a box, eyebrow, ridge or turbine vent on a roof.',
  },
  mcp: {
    description:
      'Roof vent. Set shapeSource.kind to native and recipeId to box-vent, eyebrow-vent, ridge-vent or turbine-vent. Ridge vents follow a ridge. Turbine spinSpeed is in radians per second.',
  },
} as NodeRenderDefinition<typeof RoofVentNode> & { kind: 'roof-vent' }
