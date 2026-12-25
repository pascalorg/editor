import {
  type AnyNode,
  type AnyNodeId,
  type ColumnNode,
  createSceneApi,
  isNativeColumn,
  type SceneApi,
  useScene,
} from '@pascal-app/core'
import { planHostedEdit } from '../shared/hosted-resize'
import { columnEditPatch } from './edit-policy'

export const columnHostedPolicy = {
  localSurfaces: true,
  host: (node: AnyNode) => isNativeColumn(node),
  child: (_node: AnyNode) => true,
}

export function planColumnEdit(
  id: AnyNodeId,
  patch: Partial<ColumnNode>,
  sceneApi: SceneApi = createSceneApi(useScene),
) {
  const node = sceneApi.get(id)
  if (!isNativeColumn(node)) return null
  patch = columnEditPatch(node, patch)
  return planHostedEdit(sceneApi, (scene) => scene.update(id, patch), columnHostedPolicy)
}
