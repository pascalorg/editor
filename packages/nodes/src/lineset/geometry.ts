import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainLinesetGeometry } from './plain-geometry'

export const buildLinesetGeometry = renderPlainGeometry(buildPlainLinesetGeometry)
