import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainLiquidLineGeometry } from './plain-geometry'

export const buildLiquidLineGeometry = renderPlainGeometry(buildPlainLiquidLineGeometry)
