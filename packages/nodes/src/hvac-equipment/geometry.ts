import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainHvacEquipmentGeometry } from './plain-geometry'

export const buildHvacEquipmentGeometry = renderPlainGeometry(buildPlainHvacEquipmentGeometry)
