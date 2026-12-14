import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainBlockGeometry } from './plain-geometry'
export const buildBlockGeometry = renderPlainGeometry(buildPlainBlockGeometry)
export { triangulateBlockFace } from './recipe'
