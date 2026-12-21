import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainCabinetGeometry } from './plain-geometry'
export const buildCabinetGeometry = renderPlainGeometry(buildPlainCabinetGeometry)
