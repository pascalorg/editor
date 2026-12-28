import { composeNodeDefinition } from '../definition-contributions'
import { roofVentEditContribution } from './definition.edit'
import { roofVentRenderDefinition } from './definition.render'
export const roofVentDefinition = composeNodeDefinition(
  roofVentRenderDefinition,
  roofVentEditContribution,
)
