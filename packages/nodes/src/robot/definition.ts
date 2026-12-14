import { composeNodeDefinition } from '../definition-contributions'
import { robotEditContribution } from './definition.edit'
import { robotRenderDefinition } from './definition.render'

export const robotDefinition = composeNodeDefinition(robotRenderDefinition, robotEditContribution)
