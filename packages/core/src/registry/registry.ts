import { z } from 'zod'
import type { AnyNode } from '../schema'
import type { NodeSchema } from '../schema/construction'
import {
  ELEMENT_BASE_KINDS,
  elementBaseKind,
  isNativeConstruction,
} from '../schema/element-base-kinds'
import { type BimClass, FREE_ELEMENT_CLASSES, isGeneralElement } from '../schema/element-classes'
import { coreDefinition, coreDefinitions } from './core-definitions'
import { registerEditRule } from './edit-rules'
import { normalizeHandleList } from './normalize-handles'
import type {
  AnyNodeDefinition,
  BakePolicy,
  Capabilities,
  FloorPlacedConfig,
  FloorplanScope,
  InspectorExtension,
  NodeRegistry,
  Plugin,
  RegisteredNodeDefinition,
} from './types'

const HOST_API_VERSION = 1 as const
const BUILTIN_PLUGIN_ID = 'pascal:core'

const pluginIdsByKind = new Map<string, string>()

/** What plugin kinds can do (`Plugin.kinds`), known also where their definitions are not loaded. */
const pluginKinds = new Map<string, Capabilities>()

// Inspector-card sections contributed by plugins, fanned out per node kind
// (`Plugin.inspectorExtensions`). Filled by `loadPlugin`, cleared by the
// test reset alongside `pluginIdsByKind`. Consumers re-derive on the
// registry-version bump — plugins load asynchronously, after first mount.
const inspectorExtensionsByKind = new Map<string, InspectorExtension[]>()

// ---------------------------------------------------------------------------
// Registry change notification. Plugin kinds register ASYNCHRONOUSLY (app
// bootstraps discover them via dynamic imports — see `discoverPlugins`), so
// any consumer that snapshots the registry at mount (the selection managers'
// `getSelectableKinds()` subscription lists) goes stale the moment a plugin
// loads after it. `_register` / `_reset` bump a monotonic version and notify
// listeners; `useRegistryVersion()` (registry/use-registry-version.ts) turns
// that into a React re-render so effects can re-derive their kind lists.
// ---------------------------------------------------------------------------

let registryVersion = 0
const registryListeners = new Set<() => void>()

function notifyRegistryChanged(): void {
  registryVersion += 1
  // Copy before iterating — a listener may unsubscribe (or subscribe) as a
  // consequence of the notification.
  for (const listener of [...registryListeners]) listener()
}

/** Monotonic counter, bumped on every kind registration (and test reset). */
export function getRegistryVersion(): number {
  return registryVersion
}

/** What is read of the registered kinds, worked out again only when they change. */
export function perRegistry<T>(read: () => T): () => T {
  let known: { version: number; value: T } | undefined
  return () => {
    if (known?.version !== registryVersion) known = { version: registryVersion, value: read() }
    return known.value
  }
}

/**
 * Subscribe to registry changes (a kind registered via {@link registerNode}
 * / {@link loadPlugin}, or a test reset). Returns the unsubscribe function.
 * `useSyncExternalStore`-compatible.
 */
export function onRegistryChange(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => {
    registryListeners.delete(listener)
  }
}

// True in dev / test builds, false in production. Tries Vite's
// `import.meta.env.DEV` first (the editor app's bundler) and falls back
// to `process.env.NODE_ENV !== 'production'` for Node test runners.
function isDevMode(): boolean {
  try {
    const meta = import.meta as { env?: { DEV?: boolean } }
    if (typeof meta?.env?.DEV === 'boolean') return meta.env.DEV
  } catch {
    // import.meta unavailable in some CJS contexts — fall through.
  }
  if (typeof process !== 'undefined' && process.env?.NODE_ENV) {
    return process.env.NODE_ENV !== 'production'
  }
  // No environment signal — be safe and treat as production.
  return false
}

const freeClasses: ReadonlySet<string> = new Set(FREE_ELEMENT_CLASSES)

export function assertValidDefinition(def: AnyNodeDefinition, kinds = ELEMENT_BASE_KINDS): void {
  const entry = elementBaseKind(def.kind, kinds)
  if (Boolean(entry) !== (def.elementBase === true) || (entry && def.schemaVersion < entry.version))
    throw new Error(`[registry] elementBase mismatch: ${def.kind}`)
  if (freeClasses.has(def.kind)) {
    throw new Error(`[registry] reserved element class: "${def.kind}"`)
  }
  if (typeof def.kind !== 'string' || def.kind.length === 0) {
    throw new Error('[registry] NodeDefinition.kind must be a non-empty string')
  }
  if (typeof def.schemaVersion !== 'number' || def.schemaVersion < 1) {
    throw new Error(
      `[registry] NodeDefinition.schemaVersion must be a positive integer (kind: "${def.kind}")`,
    )
  }
}

function duplicateKindError(kind: string): Error {
  return new Error(`[registry] duplicate node kind: "${kind}" already registered`)
}

/**
 * A kind as it is read: one that says where it goes, and stores it, can be moved unless it says
 * otherwise (`movable: false`, which every reader sees as no way to move).
 */
function registered(def: AnyNodeDefinition): RegisteredNodeDefinition {
  const { handles, placement, schema } = def
  // A plugin's definition is not checked by our compiler, and may leave its capabilities out.
  const { movable, ...capabilities } = def.capabilities ?? {}
  const moves =
    placement &&
    movable === undefined &&
    (!!placement.family || 'position' in schema.shape || 'polygon' in schema.shape)
  if (!handles && !moves && movable !== false) return def as RegisteredNodeDefinition
  return {
    ...def,
    ...((moves || movable === false) && {
      capabilities: {
        ...capabilities,
        ...(moves && { movable: { axes: ['x', 'z'], gridSnap: true, byBody: true } }),
      },
    }),
    ...(handles && { handles: normalizeHandleList(handles) }),
  } as RegisteredNodeDefinition
}

class NodeRegistryImpl implements NodeRegistry {
  private readonly defs = new Map<string, RegisteredNodeDefinition>()

  private readonly recipeViews = new WeakMap<AnyNodeDefinition, RegisteredNodeDefinition>()
  private readonly classViews = new Map<string, RegisteredNodeDefinition>()

  private classKinds: ReadonlySet<string> = new Set()

  has(kind: string): boolean {
    return this.get(kind) !== undefined
  }

  /** Kind lookups describe creation. An existing occurrence selects its construction first. */
  forNode(node: { type: string }): RegisteredNodeDefinition | undefined {
    const definition = this.get(
      elementBaseKind(node.type) && isGeneralElement(node) ? 'element' : node.type,
    )
    if (!definition?.nativeRecipes || !isNativeConstruction(node)) return definition
    const recipe = definition.nativeRecipes[node.shapeSource.recipeId]
    if (!recipe || !Object.hasOwn(definition.nativeRecipes, node.shapeSource.recipeId))
      return definition
    let view = this.recipeViews.get(recipe)
    if (!view) {
      view = registered(recipe)
      this.recipeViews.set(recipe, view)
    }
    return view
  }

  get(kind: string): RegisteredNodeDefinition | undefined {
    const registered = this.defs.get(kind)
    if (registered) return registered
    const cached = this.classViews.get(kind)
    if (cached) return cached
    const element = this.defs.get('element')
    if (!this.classKinds.has(kind) || !element?.classKinds) return undefined
    const view = {
      ...element,
      kind,
      schema: element.classKinds.schema.safeExtend({ type: z.literal(kind) }),
      defaults: () => {
        const { bimClass: _bimClass, ...defaults } = element.defaults()
        return defaults
      },
    }
    this.classViews.set(kind, view)
    return view
  }

  entries(): IterableIterator<[string, RegisteredNodeDefinition]> {
    return this.defs.entries()
  }

  *kindEntries(): IterableIterator<[string, RegisteredNodeDefinition]> {
    yield* this.entries()
    for (const def of this.defs.values()) {
      for (const kind of def.classKinds?.kinds ?? []) yield [kind, this.get(kind)!]
    }
  }

  schemas(): NodeSchema[] {
    return Array.from(this.defs.values()).flatMap((d) =>
      d.classKinds ? [d.schema, d.classKinds.schema] : [d.schema],
    )
  }

  get size(): number {
    return this.defs.size
  }

  // Internal — exposed via registerNode below.
  _register(def: AnyNodeDefinition): void {
    assertValidDefinition(def)
    // Duplicate-kind handling depends on environment:
    //   - **Production**: throw. The plugin-authoring contract
    //     (`wiki/architecture/plugin-authoring.md`) guarantees that two
    //     plugins shipping `kind: 'couch'` is a startup-time error, not
    //     a silent overwrite — collisions need to be visible.
    //   - **Dev (HMR)**: replace with a warning. Saving `def.ts` would
    //     otherwise either crash on re-execute or skip it entirely,
    //     leaving stale descriptors pinned in memory.
    if (this.defs.has(def.kind)) {
      if (isDevMode()) {
        console.warn(`[registry] re-registering node kind "${def.kind}" (HMR)`)
      } else {
        throw duplicateKindError(def.kind)
      }
    }
    this.invalidateClassViews(def)
    this.defs.set(def.kind, registered(def))
    notifyRegistryChanged()
  }

  // Internal to `loadPlugin`: stores already-validated definitions without
  // notifying, so a plugin commits all of its state before listeners run.
  _commit(defs: readonly AnyNodeDefinition[]): void {
    for (const def of defs) {
      if (this.defs.has(def.kind)) {
        console.warn(`[registry] re-registering node kind "${def.kind}" (HMR)`)
      }
      this.invalidateClassViews(def)
      this.defs.set(def.kind, registered(def))
    }
  }

  private invalidateClassViews(def: AnyNodeDefinition): void {
    if (def.kind !== 'element') return
    this.classViews.clear()
    this.classKinds = new Set(def.classKinds?.kinds)
  }

  // Test-only — clears the registry. Not exported from the package barrel.
  _reset(): void {
    this.classViews.clear()
    this.classKinds = new Set()
    this.defs.clear()
    pluginIdsByKind.clear()
    pluginKinds.clear()
    inspectorExtensionsByKind.clear()
    notifyRegistryChanged()
  }

  // Test-only — captures the registry (definitions + plugin bookkeeping) and
  // returns a restore function. The registry is a module singleton and bun
  // runs a package's test files sequentially in ONE process, so a test that
  // registers a throwaway kind (or `_reset()`s) without restoring leaks that
  // state into every later test FILE — and file order varies by platform
  // (macOS vs CI Linux), which turns the leak into an order-dependent flake.
  // Wrap registry mutations in `const restore = nodeRegistry._snapshot()`
  // + `restore()` in `afterEach`/`finally`.
  _snapshot(): () => void {
    const defs = new Map(this.defs)
    const pluginIds = new Map(pluginIdsByKind)
    const declared = new Map(pluginKinds)
    const extensions = new Map(
      Array.from(inspectorExtensionsByKind, ([kind, list]) => [kind, [...list]] as const),
    )
    return () => {
      this.classViews.clear()
      this.defs.clear()
      for (const [kind, def] of defs) this.defs.set(kind, def)
      this.classKinds = new Set(this.defs.get('element')?.classKinds?.kinds)
      pluginIdsByKind.clear()
      for (const [kind, id] of pluginIds) pluginIdsByKind.set(kind, id)
      pluginKinds.clear()
      for (const [kind, can] of declared) pluginKinds.set(kind, can)
      inspectorExtensionsByKind.clear()
      for (const [kind, list] of extensions) inspectorExtensionsByKind.set(kind, [...list])
      notifyRegistryChanged()
    }
  }
}

const registryImpl = new NodeRegistryImpl()

export const nodeRegistry: NodeRegistry & {
  forNode: NodeRegistryImpl['forNode']
  _register: (def: AnyNodeDefinition) => void
  _reset: () => void
  _snapshot: () => () => void
} = registryImpl

export function registerNode(def: AnyNodeDefinition): void {
  nodeRegistry._register(def)
}

/** The plugin that registered a node kind, when it came through {@link loadPlugin}. */
export function getNodePluginId(kind: string): string | undefined {
  return pluginIdsByKind.get(freeClasses.has(kind) ? 'element' : kind)
}

/**
 * Inspector-card sections registered for a node kind
 * ({@link InspectorExtension}), in plugin load order. Callers must still
 * apply the project's install gate (`installedPlugins` — same rule as
 * {@link isNodeKindEnabled}) before rendering. Re-derive on the
 * registry-version bump: plugins register asynchronously after mount.
 */
export function getInspectorExtensions(kind: string): InspectorExtension[] {
  const own = inspectorExtensionsByKind.get(kind) ?? []
  if (!freeClasses.has(kind)) return own
  const inherited = inspectorExtensionsByKind.get('element') ?? []
  return [
    ...inherited.filter((extension) => !own.some((entry) => entry.id === extension.id)),
    ...own,
  ]
}

/**
 * Whether a registered kind should participate in a project. Kinds registered
 * directly by the host and the built-in plugin are always enabled. An omitted
 * install list means a legacy scene whose plugin state predates persistence, so
 * loaded plugins remain visible for backward compatibility.
 */
export function isNodeKindEnabled(kind: string, installedPlugins?: readonly string[]): boolean {
  const pluginId = getNodePluginId(kind)
  if (!pluginId || pluginId === BUILTIN_PLUGIN_ID || installedPlugins === undefined) return true
  return installedPlugins.includes(pluginId)
}

/**
 * Returns the set of registered kinds whose definition declares the
 * `selectable` capability. Callers that maintain hardcoded "selectable kinds"
 * lists (SelectionManager, FloatingActionMenu) should concat this with their
 * legacy entries instead of editing the hardcoded list per migration.
 *
 * Phase 6 deletes the hardcoded lists entirely and uses this function as the
 * single source of truth. For now it's additive over the legacy lists so the
 * existing kinds keep working unchanged.
 */
export function getSelectableKinds(): string[] {
  const result: string[] = []
  for (const [kind, def] of nodeRegistry.kindEntries()) {
    if (def.capabilities.selectable) {
      result.push(kind)
    }
  }
  return result
}

/** A kind string describes creation; a node resolves the definition its own recipe selects. */
function definitionOf(kindOrNode: string | { type: string }): RegisteredNodeDefinition | undefined {
  return typeof kindOrNode === 'string'
    ? nodeRegistry.get(kindOrNode)
    : nodeRegistry.forNode(kindOrNode)
}

/**
 * Returns true when the kind is declared selectable in the registry. Use
 * in expression chains like `if (node.type === 'wall' || isRegistrySelectable(node))`.
 */
export function isRegistrySelectable(kind: string | { type: string }): boolean {
  return Boolean(definitionOf(kind)?.capabilities.selectable)
}

/** Whether `node` takes part in floor-placement collision (`FloorPlacedConfig.collides`). */
export function floorPlacedCollides(
  floorPlaced: FloorPlacedConfig | undefined,
  node: AnyNode,
): boolean {
  const collides = floorPlaced?.collides
  return typeof collides === 'function' ? collides(node) : collides === true
}

/**
 * Whether the editor should apply its material-based selection highlight to a
 * kind. Selection highlighting is enabled by default, including for legacy or
 * unregistered kinds; definitions may explicitly opt out.
 */
export function isSelectionHighlightEnabled(kind: string | { type: string }): boolean {
  return definitionOf(kind)?.capabilities.selectionHighlight !== false
}

/**
 * Kinds whose `def.floorplanScope` matches the requested scope. Used by
 * `FloorplanRegistryLayer` to discover building- and site-scoped kinds
 * without hardcoding kind names in the editor layer. `'level'` is the
 * default, so `kindsWithFloorplanScope('level')` includes kinds that
 * didn't set the field at all.
 */
export function kindsWithFloorplanScope(scope: FloorplanScope): string[] {
  const result: string[] = []
  for (const [kind, def] of nodeRegistry.kindEntries()) {
    const declared = def.floorplanScope ?? 'level'
    if (declared === scope) result.push(kind)
  }
  return result
}

/**
 * A kind's {@link BakePolicy} from the registry, defaulting to `'static'` for
 * kinds that don't declare one (or aren't registered). The bake and the baked
 * `/viewer` consult this instead of hardcoding kind names — see "Bake policy" in
 * wiki/architecture/node-definitions.md.
 */
export function bakePolicyOf(kind: string | { type: string }): BakePolicy {
  return definitionOf(kind)?.bake ?? 'static'
}

/** Registered kinds whose {@link BakePolicy} matches `policy`. `'static'` is the
 *  default, so `kindsWithBakePolicy('static')` includes kinds that didn't set it. */
export function kindsWithBakePolicy(policy: BakePolicy): string[] {
  const result: string[] = []
  for (const [kind, def] of nodeRegistry.kindEntries()) {
    if ((def.bake ?? 'static') === policy) result.push(kind)
  }
  return result
}

/**
 * Returns true when the kind is movable from a 2D floor-plan handle —
 * either via `capabilities.movable`, an explicit
 * `def.floorplanMoveTarget`, or an `affordanceTools.move` 3D mover that
 * the floating action menu can engage. Replaces the kind-name ternary
 * chain in `floating-action-menu.tsx`.
 */
export function isRegistryMovable(kind: string | { type: string }): boolean {
  const def = definitionOf(kind)
  if (!def) return false
  if (def.capabilities.movable?.axes.length) return true
  if (def.floorplanMoveTarget !== undefined) return true
  if (def.affordanceTools?.move !== undefined) return true
  return false
}

/** A partial host contributes only the capabilities it implements. */
export function capabilityOf<K extends keyof Capabilities>(
  node: { type: string },
  key: K,
): Capabilities[K] {
  const registered = nodeRegistry.forNode(node)?.capabilities
  // Floor placement is opt-in. Restoring a missing placement on a registered
  // kind would move it vertically when terrain or a support changes.
  if (registered && key === 'floorPlaced') return registered[key]
  return registered?.[key] ?? coreDefinition(node)[key] ?? pluginKinds.get(node.type)?.[key]
}

/**
 * What decides how a node is stored, moved, copied and classed. A built-in says these in
 * `coreDefinitions` and a plugin in `Plugin.kinds`, never beside its renderer, where a server would
 * not see them. What only measures or draws a node (`slots`, `floorPlaced`) may stand in either.
 */
export const PURE_CAPABILITIES = [
  'bimClass',
  'boundsRooms',
  'duplicable',
  'duplicateWith',
  'hostRefFields',
  'levelCopy',
  'moveWith',
  'place',
  'refs',
  'surfaceHost',
] as const satisfies readonly (keyof Capabilities)[]

/**
 * Whether what this kind can do is known here: all of it, or nothing. What is stored on an unknown
 * host stays as it is; nothing new goes on it.
 */
export function isKindKnown(node: { type: string }): boolean {
  return !!(coreDefinition(node).refs || pluginKinds.has(node.type) || nodeRegistry.forNode(node))
}

/** The class a node has in a building model, as its kind says. */
export function declaredClass(node: AnyNode): BimClass | undefined {
  const declared = capabilityOf(node, 'bimClass')
  return typeof declared === 'function' ? declared(node) : declared
}

/** The kinds whose definition answers a question so, core's before a plugin's. */
export function kindsWith<K extends keyof Capabilities>(
  key: K,
  test: (value: NonNullable<Capabilities[K]>) => boolean,
): string[] {
  const kinds = new Set<string>()
  const add = (kind: string, value: Capabilities[K]) => value && test(value) && kinds.add(kind)
  for (const [kind, core] of Object.entries(coreDefinitions)) add(kind, core[key])
  for (const [kind, plugin] of pluginKinds) add(kind, plugin[key])
  for (const [kind, def] of nodeRegistry.entries()) add(kind, def.capabilities?.[key])
  return [...kinds]
}

/**
 * Whether Duplicate, copy and paste may clone this node: its kind is not
 * `duplicable: false` and its `duplicable.allow` (if any) accepts it.
 */
export function isNodeDuplicable(node: AnyNode): boolean {
  const duplicable = capabilityOf(node, 'duplicable')
  if (duplicable === false) return false
  return typeof duplicable === 'object' && duplicable.allow ? duplicable.allow({ node }) : true
}

/**
 * Whether the kind has a move tool that MOUNTS in the 3D viewport — the
 * generic `capabilities.movable` mover or a bespoke `affordanceTools.move`.
 * Narrower than {@link isRegistryMovable}, which also accepts floorplan-only
 * movers (e.g. zone) that have no 3D tool. Gates 3D direct move: Ctrl/Meta-drag
 * and the move-cross grip. Kept beside `isRegistryMovable` so the 2D and 3D
 * movability predicates can't drift apart.
 */
export function hasRegistry3DMoveTool(kind: string | { type: string }): boolean {
  const def = definitionOf(kind)
  if (!def) return false
  return def.capabilities.movable !== undefined || def.affordanceTools?.move !== undefined
}

/**
 * Whether the kind can be saved as a reusable preset. Default: an
 * explicit `capabilities.presettable` boolean wins; otherwise the kind
 * is presettable iff it declares `def.parametrics`. Read by host apps
 * (community shell) to gate "save as preset" UI on a selection.
 */
export function isPresettable(def: AnyNodeDefinition): boolean {
  if (typeof def.capabilities.presettable === 'boolean') {
    return def.capabilities.presettable
  }
  return def.parametrics !== undefined
}

export function isPresettableKind(kind: string): boolean {
  const def = nodeRegistry.get(kind)
  return def ? isPresettable(def) : false
}

/**
 * Resolve a kind's facing-triangle config, or `null` when it has none.
 * `{ reversed }` says whether the triangle points along the node's local -Z
 * (its front) instead of +Z. One reader (the editor-side `<FacingPoseIndicator>`
 * publishers) so placement and move stay consistent.
 */
export function resolveFacingIndicator(
  kind: string | { type: string },
): { reversed: boolean } | null {
  const facing = definitionOf(kind)?.facingIndicator
  if (!facing) return null
  return { reversed: facing === true ? false : (facing.reversed ?? false) }
}

/**
 * Names of schema fields on `def` that are host references (`wallId`,
 * `wallT`, etc.). Read by host apps at preset-save time to strip these
 * from the stored payload — see `def.capabilities.hostRefFields` docs.
 * Returns an empty array for kinds that don't declare any.
 */
export function getHostRefFields(def: AnyNodeDefinition): ReadonlyArray<string> {
  return def.capabilities.hostRefFields ?? []
}

/**
 * Whether instances of this kind are created by drawing with a build tool
 * (tool id === node `type`) rather than dropping a finished instance. Read
 * by host apps to route preset placement of such kinds through
 * `setToolDefaults(type, params)` + `setTool(type)` — see
 * `def.capabilities.drawTool` docs.
 */
export function isDrawnViaTool(def: AnyNodeDefinition): boolean {
  return def.capabilities.drawTool === true
}

export function isDrawnViaToolKind(kind: string): boolean {
  const def = nodeRegistry.get(kind)
  return def ? isDrawnViaTool(def) : false
}

export async function loadPlugin(plugin: Plugin): Promise<void> {
  if (plugin.apiVersion !== HOST_API_VERSION) {
    throw new Error(
      `[registry] plugin "${plugin.id}" requires apiVersion ${plugin.apiVersion}; host supports ${HOST_API_VERSION}`,
    )
  }
  // Validate every definition and extension first, then commit all state,
  // then notify once: a rejected plugin leaves nothing behind, and a listener
  // (which may throw) only ever sees the whole plugin.
  const declared = Object.entries(plugin.kinds ?? {})
  for (const [kind] of declared)
    if (Object.hasOwn(coreDefinitions, kind)) throw duplicateKindError(kind)
  const nodes = (plugin.nodes ?? []).map((def) => {
    if (!plugin.kinds) return def
    const capabilities = plugin.kinds[def.kind]
    const own = PURE_CAPABILITIES.find((key) => def.capabilities[key] !== undefined)
    if (!capabilities || own)
      throw new Error(
        `Plugin "${plugin.id}" leaves ${own ? `${own} of ` : ''}"${def.kind}" out of its kinds`,
      )
    return { ...def, capabilities: { ...capabilities, ...def.capabilities } }
  })
  const kinds = new Set<string>()
  for (const def of nodes) {
    assertValidDefinition(def)
    if (!isDevMode() && (kinds.has(def.kind) || nodeRegistry.has(def.kind))) {
      throw duplicateKindError(def.kind)
    }
    kinds.add(def.kind)
  }
  const extensions = plugin.inspectorExtensions ?? []
  for (const extension of extensions) {
    if (
      typeof extension?.id !== 'string' ||
      !Array.isArray(extension.kinds) ||
      !extension.kinds.every((kind) => typeof kind === 'string' && kind.length > 0)
    ) {
      throw new Error(
        `[registry] plugin "${plugin.id}" has an invalid inspector extension "${String(extension?.id)}": kinds must be an array of node kinds`,
      )
    }
  }

  for (const rule of plugin.editRules ?? []) registerEditRule(rule)
  for (const [kind, capabilities] of declared) pluginKinds.set(kind, capabilities)
  registryImpl._commit(nodes)
  for (const def of nodes) pluginIdsByKind.set(def.kind, plugin.id)
  for (const extension of extensions) {
    for (const kind of extension.kinds) {
      const list = inspectorExtensionsByKind.get(kind)
      if (!list) {
        inspectorExtensionsByKind.set(kind, [extension])
        continue
      }
      // Same-id re-registration replaces in place (dev HMR re-runs
      // `loadPlugin`); a fresh id appends in load order.
      const existing = list.findIndex((e) => e.id === extension.id)
      if (existing >= 0) list[existing] = extension
      else list.push(extension)
    }
  }
  if (
    declared.length ||
    nodes.length > 0 ||
    extensions.some((extension) => extension.kinds.length > 0)
  ) {
    notifyRegistryChanged()
  }
}

/**
 * App-level plugin discovery hook. The bootstrap loads `builtinPlugin`
 * unconditionally and then awaits this to pick up any extra plugins
 * (third-party node packs, AI-authored bundles, user-installed kinds).
 * Defaults to returning `[]` — apps that want external plugins call
 * {@link setPluginDiscovery} before the bootstrap module runs.
 *
 * Kept async so a future loader can fetch over the network without
 * changing the contract. See `wiki/architecture/plugin-authoring.md` for
 * the plugin author surface this enables.
 */
export type PluginDiscovery = () => Promise<Plugin[]>

const defaultPluginDiscovery: PluginDiscovery = async () => []

let pluginDiscovery: PluginDiscovery = defaultPluginDiscovery

/**
 * Replace the plugin discovery implementation. Call once at app startup
 * before {@link discoverPlugins} is invoked (bootstrap order matters).
 *
 * The contract is intentionally minimal — just "return a list of
 * plugins to load." The loader can be a static `import.meta.glob`, a
 * `fetch` against a registry endpoint, a worker IPC, etc. Each returned
 * plugin still goes through {@link loadPlugin} so the same API-version
 * gate + duplicate-kind protection applies.
 */
export function setPluginDiscovery(fn: PluginDiscovery): void {
  if (isDevMode() && pluginDiscovery !== defaultPluginDiscovery) {
    console.warn(
      '[registry] setPluginDiscovery replaced an existing discovery chain — plugins registered earlier (e.g. via extendPluginDiscovery) are dropped. Use extendPluginDiscovery to compose instead.',
    )
  }
  pluginDiscovery = fn
}

/**
 * Extend the current plugin discovery instead of replacing it. Useful for app-
 * bundled example or first-party plugins that should load alongside any host-
 * provided discovery source, not clobber it.
 */
export function extendPluginDiscovery(fn: PluginDiscovery): void {
  const previous = pluginDiscovery
  pluginDiscovery = async () => {
    const [base, extra] = await Promise.all([previous(), fn()])
    return [...base, ...extra]
  }
}

/**
 * Run the active plugin discovery and return the discovered plugins.
 * Bootstrap code is expected to call this after `loadPlugin(builtinPlugin)`
 * and then `await loadPlugin(...)` each result in order.
 */
export async function discoverPlugins(): Promise<Plugin[]> {
  const discovered = await pluginDiscovery()
  const seen = new Map<string, number>()
  const unique: Plugin[] = []
  for (const plugin of discovered) {
    const id = plugin?.id
    if (typeof id === 'string' && id.length > 0) {
      const existing = seen.get(id)
      if (existing !== undefined) {
        unique[existing] = plugin
        continue
      }
      seen.set(id, unique.length)
    }
    unique.push(plugin)
  }
  return unique
}
