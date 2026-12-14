import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainDuctFittingGeometry } from './plain-geometry'

export const buildDuctFittingGeometry = renderPlainGeometry(buildPlainDuctFittingGeometry)
