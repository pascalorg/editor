import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainDuctTerminalGeometry } from './plain-geometry'

export const buildDuctTerminalGeometry = renderPlainGeometry(buildPlainDuctTerminalGeometry)
