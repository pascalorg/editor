import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainPipeTrapGeometry } from './plain-geometry'

export const buildPipeTrapGeometry = renderPlainGeometry(buildPlainPipeTrapGeometry)
export { localTrapPorts } from './recipe'
