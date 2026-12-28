import type { NodePredicate } from '../runtime/dependencies'
import type { Collection, CollectionId } from '../schema/collections'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneCommitAuthor, SceneCommitOrigin } from '../store/history-control'
import type { LiveTerrainStroke, RemoteLiveTerrainStroke } from '../store/use-live-terrain'
import type { LiveTransform } from '../store/use-live-transforms'
import type { SceneOperationPatch } from '../store/use-scene'
import type { OrderPosition } from './order'

export type Revision = Readonly<{ epoch: string; sequence: number }>
export type CommitMeta = {
  origin: SceneCommitOrigin
  author?: SceneCommitAuthor
  history: 'record' | 'ignore'
  label?: string
  /** An undo or a redo written on the scene as it is now, which somebody else may have changed. */
  restores?: boolean
}

/**
 * Exact document writes. Unlike the legacy store's operation interpreter, creates/deletes do
 * not implicitly rewrite relatives. Anchored order deltas describe each structural change.
 * Fields in removeFields are removed; a value of null remains a value.
 */
export type DocumentPatch = SceneOperationPatch & {
  /** A follow-up to the last edit, with no new history step. */
  automatic?: boolean
  /** Direct writes, before any settlement. $node denotes creation or deletion. */
  authored?: ReadonlyMap<string, ReadonlySet<string>>
  versions?: import('../ingress/normalize-scene').SceneVersionFields
  orderChanges?: readonly {
    parentId: AnyNodeId | null
    id: AnyNodeId
    position: OrderPosition | null
  }[]
  rootNodeIds?: readonly AnyNodeId[]
  childOrders?: readonly { id: AnyNodeId; children: readonly AnyNodeId[] }[]
}
export type CommitKind = 'edit' | 'undo' | 'redo' | 'load'
export type DocumentCommit = CommitMeta & {
  kind: CommitKind
  id: string
  base: Revision
  revision: Revision
  patch: DocumentPatch
  inverse: DocumentPatch
  changedIds: ReadonlySet<AnyNodeId>
}
export type Preview = {
  /** Read dependencies beyond the nodes drawn by this gesture. */
  inputIds?: readonly string[]
  /** Of these nodes only the fields named are read: another edit of them leaves the preview up. */
  inputFields?: Readonly<Record<string, readonly string[]>>
  terrain?: Readonly<Record<string, LiveTerrainStroke>>
  remoteTerrain?: Readonly<Record<string, RemoteLiveTerrainStroke>>
  transforms?: Readonly<Record<string, LiveTransform>>
  overrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  draftNodes?: readonly AnyNode[]
  /** Nodes that would be there too, by id: drawn as those that are. */
  added?: Readonly<Record<string, AnyNode>>
}
export interface DocumentReader {
  get(id: AnyNodeId): AnyNode | undefined
  query(predicate: NodePredicate): readonly AnyNode[]
  byKind(type: string): readonly AnyNode[]
  byParent(id: AnyNodeId | null): readonly AnyNode[]
  byLevel(id: AnyNodeId | null): readonly AnyNode[]
  byHost(id: AnyNodeId): readonly AnyNode[]
  byType(id: AnyNodeId): readonly AnyNode[]
  byAssembly(id: AnyNodeId): readonly AnyNode[]
  byCollection(id: CollectionId): readonly AnyNode[]
  children(id: AnyNodeId): readonly AnyNodeId[]
  roots(): readonly AnyNodeId[]
  getCollection(id: CollectionId): Collection | undefined
  getMaterial(id: SceneMaterialId): SceneMaterial | undefined
  installedPlugins(): readonly string[]
}
export interface DocumentTx extends DocumentReader {
  readonly elementBaseActive: boolean
  createNode(node: AnyNode, parentId?: AnyNodeId, position?: number): void
  createNodes(ops: { node: AnyNode; parentId?: AnyNodeId; collectionIds?: CollectionId[] }[]): void
  updateNode(id: AnyNodeId, data: Partial<AnyNode>, removeFields?: readonly string[]): void
  updateNodes(updates: { id: AnyNodeId; data: Partial<AnyNode> }[]): void
  deleteNode(id: AnyNodeId): void
  deleteNodes(ids: readonly AnyNodeId[]): void
  applyNodeChanges(changes: {
    create?: { node: AnyNode; parentId?: AnyNodeId; collectionIds?: CollectionId[] }[]
    update?: { id: AnyNodeId; data: Partial<AnyNode> }[]
    delete?: AnyNodeId[]
  }): void
  reparentNode(id: AnyNodeId, parentId: AnyNodeId | null, position?: number): void
  reorderChildren(id: AnyNodeId, children: readonly AnyNodeId[]): void
  reorderRoots(ids: readonly AnyNodeId[]): void
  createCollection(name: string, nodeIds?: AnyNodeId[]): CollectionId
  setCollection(collection: Collection): void
  updateCollection(id: CollectionId, data: Partial<Omit<Collection, 'id'>>): void
  deleteCollection(id: CollectionId): void
  addToCollection(id: CollectionId, nodeIds: AnyNodeId[]): void
  removeFromCollection(id: CollectionId, nodeIds: AnyNodeId[]): void
  addSceneMaterial(material: SceneMaterial): void
  updateSceneMaterial(id: SceneMaterialId, data: Partial<Omit<SceneMaterial, 'id'>>): void
  removeSceneMaterial(id: SceneMaterialId): void
  setVersionFields(fields: import('../ingress/normalize-scene').SceneVersionFields): void
  setInstalledPlugins(ids: string[], options?: { explicit?: boolean }): void
}
