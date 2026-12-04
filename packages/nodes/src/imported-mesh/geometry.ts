import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainImportedMeshGeometry } from './plain-geometry'
export const buildImportedMeshGeometry = renderPlainGeometry(buildPlainImportedMeshGeometry)
