import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainPipeFittingGeometry } from './plain-geometry'

export const buildPipeFittingGeometry = renderPlainGeometry(buildPlainPipeFittingGeometry)
