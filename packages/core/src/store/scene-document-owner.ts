import { SceneDocument } from '../document/scene-document'
import { liveSceneEnvironment, type SceneEnvironment } from './scene-environment'

const DOCUMENT = Symbol('scene-document')
export function documentForEnvironment(environment: SceneEnvironment): SceneDocument {
  return environment.slot(DOCUMENT, () => new SceneDocument())
}
export const liveSceneDocument = documentForEnvironment(liveSceneEnvironment)
