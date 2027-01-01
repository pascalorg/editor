import type { NodeDeletionPlan, NodeDeletionScene } from '@pascal-app/core'
import type { AgentContext } from '@pascal-app/core/agent-operations'
import type { SceneGraph } from '@pascal-app/core/clone-scene-graph'
import type {
  AnyNode,
  AnyNodeId,
  AnyNodeType,
  Collection,
  CollectionId,
  SceneMaterial,
  SceneMaterialId,
} from '@pascal-app/core/schema'
import type { ZodType } from 'zod'
import type { AgentSession } from '../bridge/agent-session'
import type { PatchOrigin } from '../bridge/patch-fold'
import type { ActiveSceneMeta, Patch, SceneBridge, ValidationResult } from '../bridge/scene-bridge'
import type {
  ProjectCreateOptions,
  ProjectStatus,
  SceneDeleteResult,
  SceneEvent,
  SceneEventAppendOptions,
  SceneEventListOptions,
  SceneListOptions,
  SceneMeta,
  SceneMutateOptions,
  SceneSaveOptions,
  SceneStore,
  SceneWithGraph,
} from '../storage/types'

export type CreateSceneOperationsOptions = {
  bridge?: SceneBridge
  store?: SceneStore
  /**
   * The floor the host's person is viewing, which an operation that names no level defaults to,
   * as the chat's does. A host with no view (the remote MCP) leaves it out: the lowest storey.
   */
  activeLevelId?: () => string | null
}

export interface SceneOperations {
  /** A host with an evidence-led design workflow owns its brief policy. */
  designBriefRequired?: boolean
  readonly hasBridge: boolean
  readonly hasStore: boolean
  readonly hasSceneEvents: boolean
  readonly canAppendSceneEvents: boolean
  readonly canListSceneEvents: boolean
  readonly canCreateProject: boolean
  readonly canGetProjectStatus: boolean
  readonly storeBackend: SceneStore['backend'] | null
  /** What the agent's session has kept (named moments, what it made); absent on a host with none. */
  readonly agentSession?: AgentSession
  /**
   * Whether `applyPatch` takes `upsert_material` patches with the nodes that use them, in one
   * history step. A host that does lends `getMaterials`, and paint keeps native materials there.
   */
  readonly supportsMaterialUpserts?: boolean
  /** The floor the host's person is viewing, when the host has a view. */
  readonly activeLevelId?: () => string | null
  /** The transversal kinds the host permits this session to place, when it limits them. */
  readonly allowedTransversals?: () => AgentContext['allowedTransversals']

  setActiveScene(meta: ActiveSceneMeta): void
  getActiveScene(): ActiveSceneMeta | null
  clearActiveScene(): void
  loadDefault(): void
  setScene(nodes: Record<AnyNodeId, AnyNode>, rootNodeIds: AnyNodeId[]): void
  exportJSON(): SceneGraph & { collections: Record<string, unknown> }
  exportSceneGraph(): SceneGraph
  loadJSON(json: string | SceneGraph): void
  getNode(id: AnyNodeId): AnyNode | null
  getNodes(): Record<AnyNodeId, AnyNode>
  getCollections(): Record<CollectionId, Collection>
  getMaterials?(): Readonly<Record<SceneMaterialId, SceneMaterial>>
  /** Replace the scene's collections (one undo step, like any edit). */
  setCollections(collections: Record<CollectionId, Collection>): void
  getRootNodeIds(): AnyNodeId[]
  getChildren(parentId: AnyNodeId): AnyNode[]
  getAncestry(id: AnyNodeId): AnyNode[]
  findNodes(filter: {
    type?: AnyNodeType
    parentId?: AnyNodeId | null
    levelId?: AnyNodeId
  }): AnyNode[]
  resolveLevelId(id: AnyNodeId): AnyNodeId | null
  createNode(node: AnyNode, parentId?: AnyNodeId): AnyNodeId
  updateNode(id: AnyNodeId, data: Partial<AnyNode>): void
  deleteNode(id: AnyNodeId, cascade?: boolean): string[]
  applyPatch(
    patches: Patch[],
    origin?: PatchOrigin,
  ): {
    appliedOps: number
    deletedIds: AnyNodeId[]
    createdIds: AnyNodeId[]
  }
  /**
   * The active bridge's deletion preview, when it has one. Absent for bridges
   * that cannot preview their own deletes; the apply_patch guard is then stricter.
   */
  readonly planDeletion?: (scene: NodeDeletionScene, ids: AnyNodeId[]) => NodeDeletionPlan
  /**
   * The schema the active bridge checks a stored node of a kind by, for each kind it checks: a host
   * that validates its plugins' nodes at its own write boundary lends it (verify_scene reads it).
   */
  readonly nodeSchema?: (kind: string) => ZodType | undefined
  deriveStructure(levelIds?: AnyNodeId[]): { createdIds: AnyNodeId[]; deletedIds: AnyNodeId[] }
  undo(steps?: number): number
  redo(steps?: number): number
  validateScene(): ValidationResult
  flushDirty(): string[]
  getHistory(): { pastCount: number; futureCount: number }
  clearHistory(): void
  runAsSingleHistoryStep<T>(run: () => T): T
  /**
   * Runs `run` synchronously in the scene's scope: its ids, history environment and disposal guard
   * (`SceneBridge` over a runtime). Optional: an implementation without it runs `run` as is, which
   * is right for a scene with random ids. One that computes on a detached scene must provide it,
   * or the ids its tools mint are not the scene's.
   */
  runInScene?<T>(run: () => T): T

  createProject(options: ProjectCreateOptions): Promise<ProjectStatus>
  getProjectStatus(id: string): Promise<ProjectStatus | null>
  saveScene(options: SceneSaveOptions): Promise<SceneMeta>
  loadStoredScene(id: string): Promise<SceneWithGraph | null>
  listScenes(options?: SceneListOptions): Promise<SceneMeta[]>
  deleteStoredScene(id: string, options?: SceneMutateOptions): Promise<SceneDeleteResult>
  renameStoredScene(id: string, newName: string, options?: SceneMutateOptions): Promise<SceneMeta>
  appendSceneEvent(options: SceneEventAppendOptions): Promise<SceneEvent | null>
  listSceneEvents(id: string, options?: SceneEventListOptions): Promise<SceneEvent[]>
}

export function createSceneOperations(options: CreateSceneOperationsOptions): SceneOperations {
  return new SceneOperationsFacade(options)
}

class SceneOperationsFacade implements SceneOperations {
  readonly #bridge?: SceneBridge
  readonly #store?: SceneStore

  readonly planDeletion?: (scene: NodeDeletionScene, ids: AnyNodeId[]) => NodeDeletionPlan
  readonly nodeSchema?: (kind: string) => ZodType | undefined
  readonly activeLevelId?: () => string | null

  constructor(options: CreateSceneOperationsOptions) {
    this.#bridge = options.bridge
    this.#store = options.store
    if (options.activeLevelId) this.activeLevelId = options.activeLevelId
    const bridge = options.bridge as
      | {
          planDeletion?: (scene: NodeDeletionScene, ids: AnyNodeId[]) => NodeDeletionPlan
          nodeSchema?: (kind: string) => ZodType | undefined
        }
      | undefined
    if (typeof bridge?.planDeletion === 'function') {
      this.planDeletion = (scene, ids) => bridge.planDeletion!(scene, ids)
    }
    if (typeof bridge?.nodeSchema === 'function')
      this.nodeSchema = (kind) => bridge.nodeSchema!(kind)
  }

  get hasBridge(): boolean {
    return this.#bridge !== undefined
  }

  get supportsMaterialUpserts(): boolean {
    return this.#bridge?.supportsMaterialUpserts === true
  }

  get agentSession(): AgentSession | undefined {
    return (this.#bridge as { agentSession?: AgentSession } | undefined)?.agentSession
  }

  get allowedTransversals(): (() => AgentContext['allowedTransversals']) | undefined {
    const bridge = this.#bridge as
      | { allowedTransversals?: () => AgentContext['allowedTransversals'] }
      | undefined
    return typeof bridge?.allowedTransversals === 'function'
      ? () => bridge.allowedTransversals!()
      : undefined
  }

  get hasStore(): boolean {
    return this.#store !== undefined
  }

  get hasSceneEvents(): boolean {
    return this.canAppendSceneEvents && this.canListSceneEvents
  }

  get canAppendSceneEvents(): boolean {
    return typeof this.#store?.appendSceneEvent === 'function'
  }

  get canListSceneEvents(): boolean {
    return typeof this.#store?.listSceneEvents === 'function'
  }

  get canCreateProject(): boolean {
    return typeof this.#store?.createProject === 'function'
  }

  get canGetProjectStatus(): boolean {
    return typeof this.#store?.getProjectStatus === 'function'
  }

  get storeBackend(): SceneStore['backend'] | null {
    return this.#store?.backend ?? null
  }

  setActiveScene(meta: ActiveSceneMeta): void {
    this.requireBridge().setActiveScene(meta)
  }

  getActiveScene(): ActiveSceneMeta | null {
    return this.requireBridge().getActiveScene()
  }

  clearActiveScene(): void {
    this.requireBridge().clearActiveScene()
  }

  loadDefault(): void {
    this.requireBridge().loadDefault()
  }

  setScene(nodes: Record<AnyNodeId, AnyNode>, rootNodeIds: AnyNodeId[]): void {
    this.requireBridge().setScene(nodes, rootNodeIds)
  }

  exportJSON(): SceneGraph & { collections: Record<string, unknown> } {
    return this.requireBridge().exportJSON()
  }

  exportSceneGraph(): SceneGraph {
    const exported = this.exportJSON()
    return {
      nodes: exported.nodes,
      rootNodeIds: exported.rootNodeIds,
      collections: exported.collections as SceneGraph['collections'],
      materials: exported.materials,
      installedPlugins: exported.installedPlugins,
    }
  }

  loadJSON(json: string | SceneGraph): void {
    const bridge = this.requireBridge()
    bridge.loadJSON(json)
    bridge.clearHistory()
  }

  getNode(id: AnyNodeId): AnyNode | null {
    return this.requireBridge().getNode(id)
  }

  getNodes(): Record<AnyNodeId, AnyNode> {
    return this.requireBridge().getNodes()
  }

  getCollections(): Record<CollectionId, Collection> {
    return this.requireBridge().getCollections()
  }

  getMaterials(): Readonly<Record<SceneMaterialId, SceneMaterial>> {
    return this.requireBridge().getMaterials()
  }

  setCollections(collections: Record<CollectionId, Collection>): void {
    this.requireBridge().setCollections(collections)
  }

  getRootNodeIds(): AnyNodeId[] {
    return this.requireBridge().getRootNodeIds()
  }

  getChildren(parentId: AnyNodeId): AnyNode[] {
    return this.requireBridge().getChildren(parentId)
  }

  getAncestry(id: AnyNodeId): AnyNode[] {
    return this.requireBridge().getAncestry(id)
  }

  findNodes(filter: {
    type?: AnyNodeType
    parentId?: AnyNodeId | null
    levelId?: AnyNodeId
  }): AnyNode[] {
    return this.requireBridge().findNodes(filter)
  }

  resolveLevelId(id: AnyNodeId): AnyNodeId | null {
    return this.requireBridge().resolveLevelId(id)
  }

  createNode(node: AnyNode, parentId?: AnyNodeId): AnyNodeId {
    return this.requireBridge().createNode(node, parentId)
  }

  updateNode(id: AnyNodeId, data: Partial<AnyNode>): void {
    this.requireBridge().updateNode(id, data)
  }

  deleteNode(id: AnyNodeId, cascade?: boolean): string[] {
    return this.requireBridge().deleteNode(id, cascade)
  }

  applyPatch(
    patches: Patch[],
    origin?: PatchOrigin,
  ): {
    appliedOps: number
    deletedIds: AnyNodeId[]
    createdIds: AnyNodeId[]
  } {
    if (patches.some((patch) => patch.op === 'upsert_material') && !this.supportsMaterialUpserts)
      throw new Error('materials_unavailable')
    return this.requireBridge().applyPatch(patches, origin)
  }

  /**
   * Derive construction from the intent the tools just wrote. The hosted
   * bridge reconciles inside every mutation and exposes no hook, so the call
   * is optional: there it is already done by the time a tool builds its result.
   */
  deriveStructure(levelIds?: AnyNodeId[]): { createdIds: AnyNodeId[]; deletedIds: AnyNodeId[] } {
    return this.requireBridge().deriveStructure?.(levelIds) ?? { createdIds: [], deletedIds: [] }
  }

  undo(steps?: number): number {
    return this.requireBridge().undo(steps)
  }

  redo(steps?: number): number {
    return this.requireBridge().redo(steps)
  }

  validateScene(): ValidationResult {
    return this.requireBridge().validateScene()
  }

  flushDirty(): string[] {
    return this.requireBridge().flushDirty()
  }

  getHistory(): { pastCount: number; futureCount: number } {
    return this.requireBridge().getHistory()
  }

  clearHistory(): void {
    this.requireBridge().clearHistory()
  }

  runAsSingleHistoryStep<T>(run: () => T): T {
    return this.requireBridge().runAsSingleHistoryStep(run)
  }

  runInScene<T>(run: () => T): T {
    // Store-only operations have no scene to scope: their tools (list_scenes) run as they are.
    return this.#bridge ? this.#bridge.runInScene(run) : run()
  }

  async createProject(options: ProjectCreateOptions): Promise<ProjectStatus> {
    const store = this.requireStore()
    if (!store.createProject) {
      throw new Error('create_project_unavailable')
    }
    return store.createProject(options)
  }

  async getProjectStatus(id: string): Promise<ProjectStatus | null> {
    const store = this.requireStore()
    if (store.getProjectStatus) {
      return store.getProjectStatus(id)
    }
    const scene = await store.load(id)
    if (!scene) return null
    const editorUrl = scene.editorUrl ?? `/editor/${scene.id}`
    return {
      id: scene.id,
      projectId: scene.projectId ?? scene.id,
      name: scene.name,
      editorUrl,
      url: editorUrl,
      ownerId: scene.ownerId,
      thumbnailUrl: scene.thumbnailUrl,
      publishedVersion: scene.published === false ? null : scene.version,
      latestVersion: scene.version,
      draftVersion: null,
      browserVisibleVersion: scene.version,
      version: scene.version,
      isEmpty: scene.nodeCount === 0,
      sizeBytes: scene.sizeBytes,
      nodeCount: scene.nodeCount,
      graphHash: scene.graphHash ?? null,
      createdAt: scene.createdAt,
      updatedAt: scene.updatedAt,
    }
  }

  async saveScene(options: SceneSaveOptions): Promise<SceneMeta> {
    return this.requireStore().save(options)
  }

  async loadStoredScene(id: string): Promise<SceneWithGraph | null> {
    return this.requireStore().load(id)
  }

  async listScenes(options?: SceneListOptions): Promise<SceneMeta[]> {
    return this.requireStore().list(options)
  }

  async deleteStoredScene(id: string, options?: SceneMutateOptions): Promise<SceneDeleteResult> {
    return this.requireStore().delete(id, options)
  }

  async renameStoredScene(
    id: string,
    newName: string,
    options?: SceneMutateOptions,
  ): Promise<SceneMeta> {
    return this.requireStore().rename(id, newName, options)
  }

  async appendSceneEvent(options: SceneEventAppendOptions): Promise<SceneEvent | null> {
    const store = this.requireStore()
    if (!store.appendSceneEvent) return null
    return store.appendSceneEvent(options)
  }

  async listSceneEvents(id: string, options?: SceneEventListOptions): Promise<SceneEvent[]> {
    const store = this.requireStore()
    if (!store.listSceneEvents) {
      throw new Error('scene_events_unavailable')
    }
    return store.listSceneEvents(id, options)
  }

  private requireBridge(): SceneBridge {
    if (!this.#bridge) {
      throw new Error('scene_bridge_unavailable')
    }
    return this.#bridge
  }

  private requireStore(): SceneStore {
    if (!this.#store) {
      throw new Error('scene_store_unavailable')
    }
    return this.#store
  }
}
