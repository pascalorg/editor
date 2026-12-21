import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainPipeSegmentGeometry } from './plain-geometry'

export const buildPipeSegmentGeometry = renderPlainGeometry(buildPlainPipeSegmentGeometry)
