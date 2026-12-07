import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainDuctSegmentGeometry } from './plain-geometry'

export const buildDuctSegmentGeometry = renderPlainGeometry(buildPlainDuctSegmentGeometry)
export { createOvalSectionGeometry } from './recipe'
