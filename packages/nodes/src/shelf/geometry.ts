import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainShelfGeometry } from './plain-geometry'
export const buildShelfGeometry = renderPlainGeometry(buildPlainShelfGeometry)
export { shelfRowSurfaceYs } from './recipe'
