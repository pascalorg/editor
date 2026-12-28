export {
  type BuildUpPatch,
  type CutOpeningInput,
  canDetachPart,
  cutOpening,
  type DefineElementTypeInput,
  type DetachEligibility,
  type DetachPartOptions,
  type DetachPartResult,
  defineElementType,
  detachPart,
  duplicateElementType,
  type ElementOpResult,
  type ExplicitPlacementInput,
  elementBuildUp,
  type HostedPolicy,
  linkElementType,
  type OverridePlacementResult,
  overrideElementBuildUp,
  overridePlacement,
  type PlaceElementInput,
  type PlaceElementSetInput,
  type PlacementOverride,
  placeElement,
  placeElementSet,
  type SetRepetitionOptions,
  type SetRepetitionResult,
  setRepetition,
  type UpdateElementTypePatch,
  unlinkElementType,
  updateElementType,
} from './element-ops'
export {
  type GeometryWorkerOutput,
  type GeometryWorkerRequest,
  geometryTransfers,
  ownedGeometryOutput,
} from './geometry-worker'
export type { HistoryToken } from './history'
export { type LoadBatch, loadPackets, sceneLoadStages } from './load-stages'
export { loadSceneProgressively } from './progressive-load'
export { RevisionConflictError, SceneDocument } from './scene-document'
export {
  type SaveReplicaMessage,
  SceneSaveReplica,
  sameRevision,
  saveReplicaPatch,
  serializeSceneSnapshot,
} from './serialization'
export { SceneSerializer, type SerializedScene } from './serializer'
export type {
  CommitKind,
  CommitMeta,
  DocumentCommit,
  DocumentPatch,
  DocumentReader,
  DocumentTx,
  Preview,
  Revision,
} from './types'
export {
  createDocumentWorkerHandler,
  type DocumentWorkerMessage,
  DocumentWorkerPool,
  type DocumentWorkerPort,
  type DocumentWorkerResult,
  documentWorkerCount,
  StaleWorkerResultError,
} from './worker'
