import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainRampGeometry } from './plain-geometry'

export const buildRampGeometry = renderPlainGeometry(buildPlainRampGeometry)
