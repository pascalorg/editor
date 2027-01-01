import {
  type AnyNode,
  type AnyNodeId,
  bakePolicyOf,
  type DoorNode,
  findLevelAncestorId,
  type GeometryContext,
  getLevelDisplayName,
  hasNativeTrait,
  hidesDescendants,
  isNativeDoor,
  isNativeWindow,
  isNodeKindEnabled,
  isOpenAirRoom,
  isOperationDoorType,
  itemClipRegistry,
  type LevelNode,
  levelBaseElevationAt,
  nodeRegistry,
  openPlanRoomGroups,
  sceneRegistry,
  useScene,
  type WindowNode,
  type ZoneNode,
} from '@pascal-app/core'
import { evaluateRecipe } from '@pascal-app/core/procedural-items'
import {
  decorateProceduralEmission,
  getPascalTextureRef,
  isViewerPresentationTextureBorrowed,
  pendingCompiledFrameCount,
  poseDoorMovingParts,
  poseWindowMovingParts,
  publishedKind,
  repairDeferredWallTJunctions,
  restoreWindowRollerShutter,
  SCENE_LAYER,
  settleCompiledFrames,
  type ViewerPresentationContribution,
  viewerPresentationRegistry,
} from '@pascal-app/viewer'
import { compiledSceneGeometry } from '@pascal-app/viewer/engine'
import { nodeDisplayLabel } from '@pascal-app/viewer/ui'
import type { Object3D } from 'three'
import * as THREE from 'three'
import {
  GLTFExporter,
  type GLTFExporterPlugin,
  type GLTFWriter,
} from 'three/examples/jsm/exporters/GLTFExporter.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { atFullDetail, captureBuilding } from './export-capture'
import { referenceMetalRoughness } from './export-metal-roughness'
import { createExportTextureUtils, type ExportTextureUtils } from './export-texture-utils'
import { cloneExportUserData } from './export-user-data'
import { isIfcRolePart } from './ifc-parts'
import {
  type CompressedTextureDecompressor,
  decompressCanonicalNormalMaps,
  disposeExportResources,
  GLASS_OPACITY_USERDATA,
  normalizePortableScene,
  normalizeViewerArtifactMaterials,
} from './portable-export'

/**
 * Two TRS samples (closed vs open) differing by less than this are treated as
 * stationary, so only genuinely moving parts get an animation track.
 */
const POSE_EPSILON = 1e-5

/**
 * Marker stamped on a door's swing-leaf group by the door system. `axis` is the
 * hinge axis and `openRotationY` is the fully-open angle (radians). The export
 * reads it to bake an open clip from a single closed pose; see `door-system`.
 */
type SwingLeafMarker = { axis: 'y'; openRotationY: number }

export type GlbExport = {
  scene: THREE.Object3D
  animations: THREE.AnimationClip[]
  warnings: string[]
  dispose: () => void
}

export type GlbExportOptions = {
  textures?: 'embed' | 'reference'
  onlyVisible?: boolean
  /** Include authored node metadata in node extras. Off by default. */
  includeNodeMetadata?: boolean
  /** Omit these node kinds and their rendered subtrees before baking. */
  excludedNodeTypes?: readonly string[]
  /** Selected static viewer-presentation contributions; omitted means none. */
  includedPresentationIds?: readonly string[]
  /** Portable materials/geometry normalisation vs the baked viewer artifact. */
  purpose?: 'portable' | 'viewer'
  /**
   * Door/window open clips. Defaults to `keep` for the viewer bake and for GLB
   * downloads (Blender turns them into actions); USDZ and print pass `none`
   * because those formats freeze geometry and cannot play them.
   */
  animations?: 'keep' | 'none'
  /** Called for actual lossy portable conversions discovered during preparation. */
  onWarning?: (warning: string) => void
  /** Called once the live scene is copied: from then on nothing reads it. */
  onCopied?: () => void
  /** Reject retained node kinds whose export geometry can only be baked asynchronously. */
  requireSynchronousBake?: boolean
  /** GPU decompressor for compressed normal maps that must be baked; defaults to `textureUtils`. */
  decompressTexture?: CompressedTextureDecompressor
  /**
   * Shared GPU decompressor for every compressed texture in the export. The
   * export entry points create one per export and dispose it; supplying your
   * own keeps ownership with you.
   */
  textureUtils?: ExportTextureUtils
  /** Ends the export: nothing is captured or written after it. Without one it has no deadline. */
  signal?: AbortSignal
}

const DEFAULT_MODEL_EXPORT_TIMEOUT_MS = 180_000

/** The one deadline of an export, over the wait for the scene and the file. */
export function exportDeadline(format: string, timeoutMs = DEFAULT_MODEL_EXPORT_TIMEOUT_MS) {
  const deadline = new AbortController()
  const timer = setTimeout(
    () =>
      deadline.abort(
        new Error(
          `${format} export timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} s. Try again with “Visible nodes only” to shrink the scene, or reload the page if it keeps failing.`,
        ),
      ),
    timeoutMs,
  )
  return { signal: deadline.signal, clear: () => clearTimeout(timer) }
}

/**
 * three's exporters finish inside `FileReader.onloadend` and `canvas.toBlob`
 * callbacks that carry no error path: a failed read or a callback the browser
 * never invokes calls neither `onDone` nor `onError`, so without a signal the
 * returned promise stays pending forever and the export UI is stuck.
 */
export function untilAborted<Result>(
  promise: Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  if (!signal) return promise
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  return Promise.race([promise, aborted])
}

/** Resolve after the next couple of animation frames, giving React/R3F time to
 * commit and mount export-only geometry (e.g. instanced kinds' real meshes)
 * before the exporter clones the scene graph. Callers must set
 * `useViewer.setExporting(true)` first and reset it after the export. */
export function nextFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

/**
 * Export visibility, shared with the clone pruning: a hidden node hides its
 * subtree, except a Site, which hides only its own ground (`hidesDescendants`).
 */
export function createExportVisibility(nodes: Record<string, AnyNode>) {
  const visibility = new Map<string, boolean>()
  const isVisible = (id: string, path: Set<string> = new Set()): boolean => {
    const cached = visibility.get(id)
    if (cached !== undefined) return cached
    const node = nodes[id]
    if (!node) return true
    if (node.visible === false) {
      visibility.set(id, false)
      return false
    }
    const parentId = node.parentId
    const parent = parentId ? nodes[parentId] : undefined
    if (!parentId || path.has(id) || (parent && !hidesDescendants(parent))) {
      visibility.set(id, true)
      return true
    }
    path.add(id)
    const visible = isVisible(parentId, path)
    path.delete(id)
    visibility.set(id, visible)
    return visible
  }
  return isVisible
}

export type ExportGeometryScope = Pick<
  GlbExportOptions,
  'onlyVisible' | 'excludedNodeTypes' | 'signal'
>

/**
 * Included `bake: 'replace'` nodes whose live object holds no mesh yet. These
 * kinds render collectively in the editor and mount their own geometry only
 * while `isExporting` is set; kinds with bake hooks are rebuilt after the
 * clone instead, and excluded or hidden nodes never reach the clone.
 */
export function nodesAwaitingExportGeometry(
  nodes: Record<string, AnyNode>,
  scope: ExportGeometryScope = {},
): string[] {
  const sceneState = useScene.getState()
  const installedPlugins = sceneState.hasExplicitPluginInstallState
    ? sceneState.installedPlugins
    : undefined
  const excluded = new Set(scope.excludedNodeTypes)
  const isVisible = createExportVisibility(nodes)
  const typeExcluded = (node: AnyNode): boolean => {
    for (let current: AnyNode | undefined = node, guard = 0; current && guard < 64; guard++) {
      if (excluded.has(current.type)) return true
      current = current.parentId ? nodes[current.parentId] : undefined
    }
    return false
  }
  const pending: string[] = []
  for (const [id, object] of sceneRegistry.nodes) {
    const node = nodes[id]
    if (!node) continue
    const definition = nodeRegistry.forNode(node)
    if (definition?.bake !== 'replace' || definition.bakeGeometry || definition.bakeGeometryAsync) {
      continue
    }
    if (!isNodeKindEnabled(node.type, installedPlugins) || typeExcluded(node)) continue
    if ((scope.onlyVisible ?? true) && !isVisible(id)) continue
    let hasMesh = false
    object.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) hasMesh = true
    })
    if (!hasMesh) pending.push(id)
  }
  return pending
}

/** Two animation frames, or `ms` if frames have stopped (hidden tab, test runner). */
function nextFramesOrTimeout(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof requestAnimationFrame !== 'function') return
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer)
        resolve()
      }),
    )
  })
}

/**
 * After `setExporting(true)`, let one commit land, then wait until every
 * included replace-kind node has mounted its export geometry. Two frames are
 * not enough: on a large scene with a busy main thread the proxies' re-render
 * lands several frames later, and the clone would silently miss every plant.
 * The deadline runs on its own timer, so stalled frames cannot hang an export.
 */
export async function waitForExportGeometry(
  nodes: Record<string, AnyNode>,
  scope: ExportGeometryScope = {},
  timeoutMs = 10_000,
): Promise<void> {
  await settleCompiledFrames(scope.signal)
  const deadline = Date.now() + timeoutMs
  await nextFramesOrTimeout(Math.min(500, timeoutMs))
  scope.signal?.throwIfAborted()
  while (nodesAwaitingExportGeometry(nodes, scope).length > 0) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    await nextFramesOrTimeout(Math.min(50, remaining))
    scope.signal?.throwIfAborted()
  }
}

type GltfExtrasDef = {
  extras?: Record<string, unknown>
}

type TextureReferenceWriter = GLTFWriter & {
  json: {
    images?: GltfExtrasDef[]
  }
}

function getExportedImageIndex(textureDef: Record<string, unknown>): number | null {
  if (Number.isInteger(textureDef.source)) return textureDef.source as number
  const extensions = textureDef.extensions as Record<string, { source?: unknown }> | undefined
  const source = extensions?.EXT_texture_webp?.source ?? extensions?.EXT_texture_avif?.source
  return Number.isInteger(source) ? (source as number) : null
}

export function writeTextureReferenceExtras(
  writer: GLTFWriter,
  texture: THREE.Texture,
  textureDef: Record<string, unknown>,
) {
  const ref = getPascalTextureRef(texture)
  if (!ref) return

  const imageIndex = getExportedImageIndex(textureDef)
  const imageDef =
    imageIndex === null ? undefined : (writer as TextureReferenceWriter).json.images?.[imageIndex]
  if (!imageDef) {
    throw new Error('GLTFExporter did not expose an image for a referenced Pascal texture')
  }

  const textureWithExtras = textureDef as GltfExtrasDef
  textureWithExtras.extras = {
    ...textureWithExtras.extras,
    pascalTextureRef: ref,
  }
  imageDef.extras = {
    ...imageDef.extras,
    pascalTextureRef: ref,
  }
}

function textureReferencePlugin(writer: GLTFWriter): GLTFExporterPlugin {
  return {
    writeTexture: (texture, textureDef) => {
      writeTextureReferenceExtras(writer, texture, textureDef)
    },
  }
}

export async function exportSceneToGlb(
  sceneGroup: Object3D,
  nodes: Record<string, AnyNode>,
  options: GlbExportOptions = {},
): Promise<ArrayBuffer> {
  const textureMode = options.textures ?? 'embed'
  const textureUtils = options.textureUtils ?? createExportTextureUtils()
  // Preparation awaits plugin bake hooks and presentation builders, so the
  // signal has to cover it as well as the serialisation.
  const preparation = preparePortableSceneFromViewer(sceneGroup, nodes, {
    ...options,
    textureUtils,
    animations: options.animations ?? 'keep',
  })
  // Assigned inside the raced closure, so a plain `let` narrows to `never` in
  // the `finally`.
  const run: { prepared: GlbExport | null } = { prepared: null }
  try {
    return await untilAborted(
      (async () => {
        run.prepared = await preparation
        // The race has already rejected; don't serialise a file nobody will get.
        options.signal?.throwIfAborted()
        for (const warning of run.prepared.warnings) options.onWarning?.(warning)
        return serializePreparedSceneToGlb(run.prepared, {
          textures: textureMode,
          onlyVisible: options.onlyVisible,
          textureUtils,
        })
      })(),
      options.signal,
    )
  } finally {
    if (run.prepared) run.prepared.dispose()
    else preparation.then((late) => late.dispose()).catch(() => {})
    if (!options.textureUtils) await textureUtils.dispose()
  }
}

/**
 * Capture the live renderer synchronously, restore editor presentation, then do
 * async offscreen material/presentation work against only the owned clone.
 */
export async function preparePortableSceneFromViewer(
  sceneGroup: Object3D,
  nodes: Record<string, AnyNode>,
  options: GlbExportOptions = {},
  format: 'glb' | 'usdz' = 'glb',
): Promise<GlbExport> {
  const preparation = await captureBuilding(
    () =>
      startSceneExportPreparation(sceneGroup, nodes, {
        ...options,
        purpose: options.purpose ?? 'portable',
      }),
    options.signal,
  )
  options.onCopied?.()
  return completeSceneExportPreparation(preparation, format)
}

/** Serialise a prepared scene; callers own the signal (see `exportSceneToGlb`). */
export function serializePreparedSceneToGlb(
  prepared: GlbExport,
  options: Pick<GlbExportOptions, 'textures' | 'onlyVisible'> & {
    textureUtils: ExportTextureUtils
  },
): Promise<ArrayBuffer> {
  const exporter = new GLTFExporter()
  if ((options.textures ?? 'embed') === 'reference') {
    exporter.register(textureReferencePlugin)
  }
  exporter.setTextureUtils(options.textureUtils)

  return new Promise<ArrayBuffer>((resolve, reject) => {
    exporter.parse(
      prepared.scene,
      (gltf) => {
        // A failed final FileReader hands GLTFExporter's onDone `null`, which
        // `new Blob([null])` would happily turn into a four-byte download.
        if (gltf instanceof ArrayBuffer) resolve(gltf)
        else reject(new Error('GLB export produced no data'))
      },
      (error) => {
        reject(error instanceof Error ? error : new Error(String(error)))
      },
      {
        binary: true,
        animations: prepared.animations,
        onlyVisible: options.onlyVisible ?? true,
      },
    )
  })
}

type RegistryEntry = readonly [id: string, original: THREE.Object3D]

type SelectedPresentation = {
  contribution: ViewerPresentationContribution
  configuration: unknown
}

type SceneExportPreparation = {
  scene: THREE.Object3D
  nodes: Record<string, AnyNode>
  options: GlbExportOptions
  registryEntries: RegistryEntry[]
  cloneByOriginal: Map<THREE.Object3D, THREE.Object3D>
  builders: Map<
    string,
    {
      sync: ((node: AnyNode, ctx: GeometryContext) => THREE.Object3D) | undefined
      async: ((node: AnyNode, ctx: GeometryContext) => Promise<THREE.Object3D>) | undefined
    }
  >
  geometryContext: Pick<GeometryContext, 'materials' | 'levelData'>
  presentations: SelectedPresentation[]
}

/**
 * Build the legacy synchronous artifact used by geometry-only/print exports.
 * The default remains viewer-purpose so existing internal baked-viewer clips
 * are unchanged; portable downloads use the async entry point below.
 */
export function prepareSceneForExport(
  source: THREE.Object3D,
  nodes: Record<string, AnyNode>,
  options: GlbExportOptions = {},
): GlbExport {
  const preparation = startSceneExportPreparation(source, nodes, {
    ...options,
    purpose: options.purpose ?? 'viewer',
  })
  try {
    replaceBakeGeometrySync(preparation)
    return finishSceneExportPreparation(preparation)
  } catch (error) {
    disposeExportResources(preparation.scene)
    throw error
  }
}

/** Capture once, await async bake hooks, then normalize a static portable tree. */
export async function prepareSceneForExportAsync(
  source: THREE.Object3D,
  nodes: Record<string, AnyNode>,
  options: GlbExportOptions = {},
): Promise<GlbExport> {
  const preparation = await atFullDetail(
    () =>
      startSceneExportPreparation(source, nodes, {
        ...options,
        purpose: options.purpose ?? 'portable',
      }),
    options.signal,
  )
  return completeSceneExportPreparation(preparation)
}

function startSceneExportPreparation(
  source: THREE.Object3D,
  inputNodes: Record<string, AnyNode>,
  options: GlbExportOptions,
): SceneExportPreparation {
  if (pendingCompiledFrameCount() > 0)
    throw new Error('Scene compilation must finish before exporting.')
  const nodes = structuredClone(inputNodes)
  const registryEntries = Array.from(sceneRegistry.nodes.entries())
  const excludedNodeTypes = new Set(options.excludedNodeTypes)
  const excludedObjects = new Set<THREE.Object3D>()
  const builders: SceneExportPreparation['builders'] = new Map()
  const sceneState = useScene.getState()

  for (const [id, original] of registryEntries) {
    const node = nodes[id]
    if (!node) {
      excludedObjects.add(original)
      continue
    }
    const installedPlugins = sceneState.hasExplicitPluginInstallState
      ? sceneState.installedPlugins
      : undefined
    if (!isNodeKindEnabled(node.type, installedPlugins)) {
      excludedObjects.add(original)
      continue
    }
    const definition = nodeRegistry.forNode(node)
    builders.set(id, {
      sync: definition?.bakeGeometry as
        | ((node: AnyNode, ctx: GeometryContext) => THREE.Object3D)
        | undefined,
      async: definition?.bakeGeometryAsync as
        | ((node: AnyNode, ctx: GeometryContext) => Promise<THREE.Object3D>)
        | undefined,
    })
    if (bakePolicyOf(node) === 'strip' || excludedNodeTypes.has(node.type)) {
      excludedObjects.add(original)
    }
  }

  const selectedIds = new Set(options.includedPresentationIds ?? [])
  const registeredPresentations = viewerPresentationRegistry.getSnapshot()
  const presentations: SelectedPresentation[] = []
  for (const id of selectedIds) {
    const contribution = registeredPresentations.find((entry) => entry.id === id)
    if (!contribution?.staticExport) {
      throw new Error(`Static viewer presentation "${id}" is not registered`)
    }
    if (contribution.pluginId && !sceneState.installedPlugins.includes(contribution.pluginId)) {
      throw new Error(`Static viewer presentation "${id}" belongs to an uninstalled plugin`)
    }
    presentations.push({
      contribution,
      configuration: contribution.configuration?.getSnapshot(),
    })
  }

  const cloneByOriginal = new Map<THREE.Object3D, THREE.Object3D>()
  const scene = cloneSceneForExport(source, excludedObjects, cloneByOriginal)
  source.updateWorldMatrix(true, false)
  for (const original of compiledSceneGeometry(source)) {
    if (cloneByOriginal.has(original) || excludedObjects.has(original)) continue
    const id = original.userData.nodeId
    if (!nodes[id]) continue
    const clone = cloneSceneForExport(original, excludedObjects, cloneByOriginal)
    clone.matrix.copy(source.matrixWorld).invert().multiply(original.matrixWorld)
    clone.matrix.decompose(clone.position, clone.quaternion, clone.scale)
    scene.add(clone)
  }
  cloneSkinnedSkeletons(cloneByOriginal)
  if (options.onlyVisible ?? true) {
    pruneHiddenSceneNodes(cloneByOriginal, nodes, registryEntries)
  }

  return {
    scene,
    nodes,
    options,
    registryEntries,
    cloneByOriginal,
    builders,
    geometryContext: {
      levelData: undefined,
      materials: structuredClone(sceneState.materials),
    },
    presentations,
  }
}

/** Own a throwaway decompressor only when the caller supplied neither form. */
function resolveNormalMapDecompressor(options: GlbExportOptions): {
  decompress: CompressedTextureDecompressor
  dispose: () => Promise<void>
} {
  if (options.decompressTexture) {
    return { decompress: options.decompressTexture, dispose: async () => {} }
  }
  const utils = options.textureUtils ?? createExportTextureUtils()
  return {
    decompress: (texture) => utils.decompress(texture),
    dispose: options.textureUtils ? async () => {} : () => utils.dispose(),
  }
}

async function completeSceneExportPreparation(
  preparation: SceneExportPreparation,
  format: 'glb' | 'usdz' = 'glb',
): Promise<GlbExport> {
  const decompressor = resolveNormalMapDecompressor(preparation.options)
  try {
    await replaceBakeGeometryAsync(preparation)
    await appendSelectedPresentations(preparation)
    const prepared = finishSceneExportPreparation(preparation)
    const { options } = preparation
    const byReference = (options.textures ?? 'embed') === 'reference'
    const normalizeOptions = {
      format,
      preserveNormalMap: (texture: THREE.Texture) =>
        byReference && getPascalTextureRef(texture) !== null,
    }
    await decompressCanonicalNormalMaps(prepared.scene, decompressor.decompress, normalizeOptions)
    if (options.purpose === 'viewer') {
      prepared.warnings.push(...normalizeViewerArtifactMaterials(prepared.scene, normalizeOptions))
    } else {
      prepared.warnings.push(...normalizePortableScene(prepared.scene, normalizeOptions))
      prepared.warnings.push(...dropFrozenMorphTracks(prepared))
    }
    return prepared
  } catch (error) {
    disposeExportResources(preparation.scene)
    throw error
  } finally {
    await decompressor.dispose()
  }
}

/** Finish seams and jambs can meet across compiler slots. Repair the cloned body as one
 * grouped mesh, keeping trim and scripted surfaces separate and preserving the wall UV frame. */
function joinCompiledWallBody(wall: THREE.Object3D) {
  const parts = wall.children.filter(
    (child): child is THREE.Mesh<THREE.BufferGeometry, THREE.Material> =>
      child instanceof THREE.Mesh && child.geometry.userData.wallTJunctions === 'deferred',
  )
  if (!parts.length) return
  const geometry = mergeGeometries(
    parts.map((part) => part.geometry),
    true,
  )
  if (!geometry) throw new Error('Cannot join wall finishes for export')
  geometry.userData.wallTJunctions = 'deferred'
  const mesh = new THREE.Mesh(
    geometry,
    parts.map((part) => part.material),
  )
  mesh.position.copy(wall.position)
  mesh.quaternion.copy(wall.quaternion)
  mesh.scale.copy(wall.scale)
  repairDeferredWallTJunctions(mesh)
  const [body, ...rest]: THREE.Mesh[] = parts
  body!.geometry = mesh.geometry
  body!.material = mesh.material
  wall.remove(...rest)
}

function repairDeferredWallMeshesInScene(scene: THREE.Object3D): void {
  const deferredWallMeshes: THREE.Mesh[] = []
  const geometryRefCounts = new Map<THREE.BufferGeometry, number>()
  scene.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh !== true || !mesh.geometry) return
    geometryRefCounts.set(mesh.geometry, (geometryRefCounts.get(mesh.geometry) ?? 0) + 1)
    if (mesh.geometry.userData.wallTJunctions === 'deferred') {
      deferredWallMeshes.push(mesh)
    }
  })
  const compiled = new Set(
    deferredWallMeshes.flatMap((mesh) =>
      mesh.parent?.userData.compilerStandIn ? [mesh.parent] : [],
    ),
  )
  for (const wall of compiled) joinCompiledWallBody(wall)
  for (const mesh of deferredWallMeshes) {
    if (!mesh.parent || compiled.has(mesh.parent)) continue
    const sharedCount = geometryRefCounts.get(mesh.geometry) ?? 1
    if (sharedCount > 1) {
      geometryRefCounts.set(mesh.geometry, sharedCount - 1)
      mesh.geometry = mesh.geometry.clone()
    }
    repairDeferredWallTJunctions(mesh)
  }
}

function finishSceneExportPreparation(preparation: SceneExportPreparation): GlbExport {
  const { scene, cloneByOriginal, nodes, options, registryEntries } = preparation
  const identityNodes = new Set<THREE.Object3D>()
  for (const [, original] of registryEntries) {
    const clone = cloneByOriginal.get(original)
    if (clone) identityNodes.add(clone)
  }

  const warnings = pruneNonRenderableMeshes(scene, identityNodes)
  repairDeferredWallMeshesInScene(scene)
  sanitizeMaterialGroups(scene, identityNodes)
  convertMaterials(scene, options.textures ?? 'embed', options.purpose ?? 'viewer')

  for (const [id, original] of registryEntries) {
    const node = nodes[id]
    const clone = cloneByOriginal.get(original)
    if (node?.type !== 'procedural-item' || !clone) continue
    const lights = evaluateRecipe(node.recipe, node.parameters).lights
    decorateProceduralEmission(clone, lights, true)
  }

  const retainedCloneByOriginal = retainedClones(scene, cloneByOriginal)
  const keepClips = options.animations
    ? options.animations === 'keep'
    : options.purpose === 'viewer'
  const animation = keepClips
    ? bakeAnimationClips(retainedCloneByOriginal, nodes, registryEntries)
    : { clips: [], clipNamesByNode: new Map<string, string[]>() }
  if (!keepClips) {
    for (const [id, original] of registryEntries) {
      const node = nodes[id]
      const clone = retainedCloneByOriginal.get(original)
      if (node?.type === 'procedural-item' && clone) bakeRegistryAnimationClips(node, clone)
    }
  }
  stampIdentity(
    scene,
    retainedCloneByOriginal,
    nodes,
    animation.clipNamesByNode,
    registryEntries,
    options.includeNodeMetadata === true,
  )

  let disposed = false
  return {
    scene,
    animations: animation.clips,
    warnings,
    dispose: () => {
      if (disposed) return
      disposed = true
      disposeExportResources(scene)
    },
  }
}

function replaceBakeGeometrySync(preparation: SceneExportPreparation): void {
  for (const [id, original] of preparation.registryEntries) {
    const node = preparation.nodes[id]
    const builders = preparation.builders.get(id)
    if (!node || !builders) continue
    const cloned = preparation.cloneByOriginal.get(original)
    if (!cloned || !isDescendantOf(cloned, preparation.scene)) continue
    if (preparation.options.requireSynchronousBake && builders.async && !builders.sync) {
      throw new Error(
        `Node kind "${node.type}" can only bake geometry asynchronously. Choose GLB/USDZ or exclude it from the export.`,
      )
    }
    if (!builders.sync) continue
    replaceBakedNode(
      preparation,
      id,
      original,
      builders.sync(
        node,
        buildBakeGeometryContext(node, preparation.nodes, preparation.geometryContext),
      ),
      'bakeGeometry',
    )
  }
}

async function replaceBakeGeometryAsync(preparation: SceneExportPreparation): Promise<void> {
  for (const [id, original] of preparation.registryEntries) {
    const node = preparation.nodes[id]
    const builders = preparation.builders.get(id)
    if (!node || (!builders?.async && !builders?.sync)) continue
    const cloned = preparation.cloneByOriginal.get(original)
    if (!cloned || !isDescendantOf(cloned, preparation.scene)) continue
    const context = buildBakeGeometryContext(node, preparation.nodes, preparation.geometryContext)
    const replacement = builders.async
      ? await builders.async(node, context)
      : builders.sync!(node, context)
    replaceBakedNode(
      preparation,
      id,
      original,
      replacement,
      builders.async ? 'bakeGeometryAsync' : 'bakeGeometry',
    )
  }
}

function replaceBakedNode(
  preparation: SceneExportPreparation,
  id: string,
  original: THREE.Object3D,
  replacement: THREE.Object3D,
  hook: 'bakeGeometry' | 'bakeGeometryAsync',
): void {
  const cloned = preparation.cloneByOriginal.get(original)
  if (!cloned || !isDescendantOf(cloned, preparation.scene)) return
  const parent = cloned.parent
  if (!parent) throw new Error(`Cannot replace root export geometry for node ${id}`)
  if (replacement === cloned || replacement.parent) {
    throw new Error(
      `${hook} for ${preparation.nodes[id]?.type} must return a new detached Object3D`,
    )
  }

  const siblingIndex = parent.children.indexOf(cloned)
  replacement.position.copy(cloned.position)
  replacement.quaternion.copy(cloned.quaternion)
  replacement.scale.copy(cloned.scale)
  replacement.matrix.copy(cloned.matrix)
  replacement.matrixAutoUpdate = cloned.matrixAutoUpdate
  replacement.visible = cloned.visible
  replacement.layers.mask = cloned.layers.mask
  replacement.renderOrder = cloned.renderOrder
  parent.remove(cloned)
  parent.add(replacement)
  const appendedIndex = parent.children.indexOf(replacement)

  parent.children.splice(appendedIndex, 1)
  parent.children.splice(siblingIndex, 0, replacement)
  preparation.cloneByOriginal.set(original, replacement)
}
function ownBorrowedPresentationTextures(root: THREE.Object3D): void {
  const ownedTextures = new Map<THREE.Texture, THREE.Texture>()
  root.traverse((object) => {
    const renderable = object as THREE.Mesh
    if (!renderable.material) return
    const materials = Array.isArray(renderable.material)
      ? renderable.material
      : [renderable.material]
    for (const material of materials) {
      const textured = material as THREE.Material & Record<string, unknown>
      for (const slot of REFERENCE_MAP_SLOTS) {
        const sourceTexture = textured[slot]
        if (
          !(sourceTexture instanceof THREE.Texture) ||
          !isViewerPresentationTextureBorrowed(sourceTexture)
        ) {
          continue
        }
        let ownedTexture = ownedTextures.get(sourceTexture)
        if (!ownedTexture) {
          ownedTexture = sourceTexture.clone()
          ownedTexture.userData = cloneExportUserData(sourceTexture.userData)
          ownedTexture.needsUpdate = true
          ownedTextures.set(sourceTexture, ownedTexture)
        }
        textured[slot] = ownedTexture
      }
    }
  })
}

async function appendSelectedPresentations(preparation: SceneExportPreparation): Promise<void> {
  for (const { contribution, configuration } of preparation.presentations) {
    const staticExport = contribution.staticExport!
    const built = await staticExport.build({
      nodes: preparation.nodes,
      configuration,
      onlyVisible: preparation.options.onlyVisible ?? true,
      excludedNodeTypes: preparation.options.excludedNodeTypes ?? [],
    })
    if (!built) continue
    if (built.parent) {
      throw new Error(`Static viewer presentation "${contribution.id}" returned an attached root`)
    }
    ownBorrowedPresentationTextures(built)
    const wrapper = new THREE.Group()
    wrapper.name = contribution.id
    wrapper.userData = {
      pascalPresentationId: contribution.id,
      label: staticExport.label,
    }
    wrapper.add(built)
    preparation.scene.add(wrapper)
  }
}

function buildBakeGeometryContext(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  base: Pick<GeometryContext, 'materials' | 'levelData'>,
): GeometryContext {
  const resolve = <N = AnyNode>(id: AnyNodeId): N | undefined => nodes[id] as N | undefined
  const childIds = Array.isArray((node as { children?: AnyNodeId[] }).children)
    ? (node as { children: AnyNodeId[] }).children
    : []
  const children = childIds
    .map((id) => nodes[id])
    .filter((child): child is AnyNode => child !== undefined)
  const allNodes = node.parentId ? undefined : Object.values(nodes)
  const parent = node.parentId
    ? (nodes[node.parentId] ?? null)
    : (allNodes?.find(
        (candidate) =>
          candidate.type === 'site' &&
          'children' in candidate &&
          Array.isArray(candidate.children) &&
          candidate.children.includes(node.id),
      ) ?? null)
  const siblingIds =
    parent && Array.isArray((parent as { children?: AnyNodeId[] }).children)
      ? (parent as { children: AnyNodeId[] }).children
      : []
  let siblings: AnyNode[]
  if (parent?.type === 'site') {
    const declaredChildren = new Set(siblingIds)
    siblings = (allNodes ?? Object.values(nodes)).filter(
      (candidate) =>
        candidate.id !== node.id &&
        candidate.type === node.type &&
        (candidate.parentId === parent.id || declaredChildren.has(candidate.id)),
    )
  } else {
    siblings = siblingIds
      .filter((id) => id !== node.id)
      .map((id) => nodes[id])
      .filter((sibling): sibling is AnyNode => sibling?.type === node.type)
  }
  const levelId = findLevelAncestorId(node.id, nodes)
  const levelBaseAt = (x: number, z: number) =>
    levelId ? levelBaseElevationAt(nodes, levelId, x, z) : 0

  return {
    resolve,
    sceneNodes: nodes,
    children,
    siblings,
    parent,
    levelBaseAt,
    levelData: base.levelData,
    materials: base.materials,
  }
}

function isDescendantOf(object: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  let current: THREE.Object3D | null = object
  while (current) {
    if (current === ancestor) return true
    current = current.parent
  }
  return false
}

function pruneHiddenSceneNodes(
  cloneByOriginal: Map<THREE.Object3D, THREE.Object3D>,
  nodes: Record<string, AnyNode>,
  registryEntries: readonly RegistryEntry[],
) {
  const isVisible = createExportVisibility(nodes)

  const nodeClones = new Set<THREE.Object3D>()
  for (const [, original] of registryEntries) {
    const clone = cloneByOriginal.get(original)
    if (clone) nodeClones.add(clone)
  }

  for (const [id, original] of registryEntries) {
    if (isVisible(id)) continue
    const clone = cloneByOriginal.get(original)
    if (!clone) continue
    const node = nodes[id]
    if (!node || hidesDescendants(node)) {
      clone.removeFromParent()
      continue
    }
    // Drop the hidden Site's own ground fill and boundary; keep what it hosts.
    for (const child of [...clone.children]) {
      if (!hostsSceneNode(child, nodeClones)) child.removeFromParent()
    }
  }
}

function hostsSceneNode(object: THREE.Object3D, nodeClones: Set<THREE.Object3D>): boolean {
  if (nodeClones.has(object)) return true
  return object.children.some((child) => hostsSceneNode(child, nodeClones))
}

function retainedClones(
  root: THREE.Object3D,
  cloneByOriginal: Map<THREE.Object3D, THREE.Object3D>,
): Map<THREE.Object3D, THREE.Object3D> {
  const retained = new Set<THREE.Object3D>()
  root.traverse((object) => retained.add(object))
  return new Map(Array.from(cloneByOriginal.entries()).filter(([, clone]) => retained.has(clone)))
}

type ResourceCloneCache = {
  geometries: Map<THREE.BufferGeometry, THREE.BufferGeometry>
  materials: Map<THREE.Material, THREE.Material>
  textures: Map<THREE.Texture, THREE.Texture>
}

/** Skip excluded subtrees before cloning large procedural instance buffers. */
function cloneSceneForExport(
  source: THREE.Object3D,
  excludedObjects: Set<THREE.Object3D>,
  cloneByOriginal: Map<THREE.Object3D, THREE.Object3D>,
  cache: ResourceCloneCache = {
    geometries: new Map(),
    materials: new Map(),
    textures: new Map(),
  },
): THREE.Object3D {
  if (excludedObjects.has(source)) return new THREE.Group()

  // LOD.copy clones every level even when called through clone(false). Export
  // walks the children itself, and plugin LOD constructors may require inputs.
  const clone =
    source instanceof THREE.LOD || source.userData.compilerStandIn || source.userData.linkedVisual
      ? new THREE.Group().copy(source, false)
      : source.clone(false)
  clone.userData = cloneExportUserData(source.userData)
  if (source.userData.compilerProxy) clone.layers.set(SCENE_LAYER)
  const renderable = source as THREE.Mesh
  const renderableClone = clone as THREE.Mesh
  if (renderable.geometry) {
    let geometry = cache.geometries.get(renderable.geometry)
    if (!geometry) {
      geometry = renderable.geometry.clone()
      geometry.userData = { ...renderable.geometry.userData }
      // Export owns its clones even when the live geometry belongs to a shared cache.
      delete geometry.userData.shared
      cache.geometries.set(renderable.geometry, geometry)
    }
    renderableClone.geometry = geometry
  }
  if (renderable.material) {
    const cloneMaterial = (material: THREE.Material): THREE.Material => {
      let result = cache.materials.get(material)
      if (result) return result
      result = material.clone()
      const textured = result as THREE.Material & Record<string, unknown>
      for (const slot of REFERENCE_MAP_SLOTS) {
        const texture = textured[slot]
        if (!(texture instanceof THREE.Texture)) continue
        let textureClone = cache.textures.get(texture)
        if (!textureClone) {
          textureClone = texture.clone()
          textureClone.userData = cloneExportUserData(texture.userData)
          textureClone.needsUpdate = true
          cache.textures.set(texture, textureClone)
        }
        textured[slot] = textureClone
      }
      cache.materials.set(material, result)
      return result
    }
    if (Array.isArray(renderable.material)) {
      const materialSlots = renderable.material as Array<THREE.Material | null | undefined>
      renderableClone.material = materialSlots.map((material) =>
        material ? cloneMaterial(material) : material,
      ) as THREE.Material[]
    } else {
      renderableClone.material = cloneMaterial(renderable.material)
    }
  }

  cloneByOriginal.set(source, clone)
  for (const child of source.children) {
    if (!excludedObjects.has(child)) {
      clone.add(cloneSceneForExport(child, excludedObjects, cloneByOriginal, cache))
    }
  }
  return clone
}

function cloneSkinnedSkeletons(cloneByOriginal: Map<THREE.Object3D, THREE.Object3D>): void {
  for (const [original, cloned] of cloneByOriginal) {
    const source = original as THREE.SkinnedMesh
    const target = cloned as THREE.SkinnedMesh
    if (!source.isSkinnedMesh) continue
    const bones = source.skeleton.bones.map((bone) => {
      const clonedBone = cloneByOriginal.get(bone)
      if (!(clonedBone as THREE.Bone | undefined)?.isBone) {
        throw new Error(
          `Skinned mesh "${source.name}" references a bone outside its export subtree`,
        )
      }
      return clonedBone as THREE.Bone
    })
    target.bindMode = source.bindMode
    target.bind(
      new THREE.Skeleton(
        bones,
        source.skeleton.boneInverses.map((inverse) => inverse.clone()),
      ),
      source.bindMatrix.clone(),
    )
  }
}

// A single empty geometry shared by every container mesh we neutralise below —
// it has no attributes, so GLTFExporter's processMesh returns null and emits a
// plain transform node instead of a primitive.
const EMPTY_GEOMETRY = new THREE.BufferGeometry()

// Hidden placeholder for a neutralised renderable that has no material: a valid
// material keeps GLTFExporter from crashing on `material.isShaderMaterial`, while
// EMPTY_GEOMETRY makes it emit a transform node instead of a primitive.
const PLACEHOLDER_MATERIAL = new THREE.MeshBasicMaterial({ visible: false })

/**
 * Strip everything that must not bake into the model:
 *  - Renderer-owned presentation geometry explicitly marked
 *    `userData.pascalExport = 'strip'` (for example the site's 800 m horizon
 *    disc). These meshes make the authoring viewport look grounded but aren't
 *    part of the portable scene artifact.
 *  - Editor overlays on non-scene layers (gizmos, selection handles, ground
 *    grid, zone fills). The editor camera shows them via extra layers; a
 *    thumbnail/bake is layer 0 only. Scene-layer affordances that can't be
 *    layer-filtered (ceiling/site brackets) are hidden by the caller's
 *    `thumbnail:before-capture` emit before the clone instead.
 *  - Selection hitboxes, whose invisibility lives on `material.visible = false`
 *    (which GLTFExporter's `onlyVisible` does not catch). A door/window's hitbox
 *    root is a box spanning the wall opening — left in, it plugs the cutout.
 *    With children (it parents the visible frame + leaf) it keeps its node but
 *    loses its geometry; childless ones are removed outright.
 */
function pruneNonRenderableMeshes(root: THREE.Object3D, identityNodes: Set<THREE.Object3D>) {
  const toRemove: THREE.Object3D[] = []
  const warnings: string[] = []
  root.traverse((object) => {
    if (toRemove.some((ancestor) => isDescendantOf(object, ancestor))) return
    if (typeof object.userData.pascalExportRefusal === 'string') {
      warnings.push(
        `Skipped ${object.name || object.userData.pascalId || 'object'}: ${object.userData.pascalExportRefusal}`,
      )
      toRemove.push(object)
      return
    }
    if (object.userData.pascalExport === 'strip') {
      toRemove.push(object)
      return
    }
    // Editor-only overlays (gizmos, selection handles, ground grid, zone fills)
    // live off the scene layer; the editor camera shows them via extra layers
    // but a thumbnail/bake only wants layer 0. Drop the whole overlay subtree —
    // except identity nodes, which we keep (their off-layer mesh children are
    // still pruned as the traversal continues).
    if (!object.layers.isEnabled(SCENE_LAYER)) {
      if (identityNodes.has(object)) return
      toRemove.push(object)
      return
    }
    // A renderable (Mesh / Line / Points) with no material can't produce valid
    // glTF and crashes GLTFExporter, which reads `material.isShaderMaterial`
    // unconditionally — e.g. an imported sub-model that left a mesh material-less.
    // Non-Mesh renderables also slip past the `isMesh` checks below and the
    // material conversion. Neutralise it: keep the node (so children survive) but
    // strip its geometry + give it the hidden placeholder, or drop it if a leaf.
    const renderable = object as THREE.Mesh & { isLine?: boolean; isPoints?: boolean }
    if (
      (renderable.isMesh === true || renderable.isLine === true || renderable.isPoints === true) &&
      renderable.material == null
    ) {
      if (object.children.length > 0) {
        renderable.geometry = EMPTY_GEOMETRY.clone()
        renderable.material = PLACEHOLDER_MATERIAL.clone()
      } else {
        toRemove.push(object)
      }
      return
    }
    // The scalar branch above only catches `material == null`; an ARRAY material
    // (multi-material / group geometry) is never `== null`, so a slot that was
    // never assigned — e.g. `[validMat, undefined]` — slips through and reaches
    // GLTFExporter, which reads `material.isShaderMaterial` on every group's
    // material and crashes on the undefined slot. Don't drop the mesh (the other
    // slots may be real geometry): fill any null/undefined holes with the hidden
    // placeholder so the exporter never sees an undefined material.
    if (
      (renderable.isMesh === true || renderable.isLine === true || renderable.isPoints === true) &&
      Array.isArray(renderable.material) &&
      renderable.material.some((m) => m == null)
    ) {
      renderable.material = renderable.material.map((m) => m ?? PLACEHOLDER_MATERIAL.clone())
    }
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || isRenderableMesh(mesh)) return
    if (mesh.children.length > 0) {
      mesh.geometry = EMPTY_GEOMETRY.clone()
    } else {
      toRemove.push(mesh)
    }
  })
  for (const object of toRemove) {
    object.removeFromParent()
  }
  return warnings
}

/**
 * Repair meshes whose geometry groups don't line up with their material array —
 * GLTFExporter reads `materials[group.materialIndex]` per group and crashes on
 * undefined (`reading 'isShaderMaterial'`). The known producer is a roof
 * placeholder (BoxGeometry's 6 groups vs the 4 roof materials), but any
 * system/CSG output can end up here, so repair generically:
 *  - groups indexing past the array (or drawing zero triangles) are dropped;
 *  - null slots referenced by surviving groups get the hidden placeholder;
 *  - a mesh left with no drawable group — including an array-material mesh
 *    with no groups at all (three draws nothing for those, e.g. the roof
 *    system's degenerate placeholder) — is neutralised like other
 *    non-renderables (kept as a bare transform node, or removed if a leaf
 *    that carries no node identity).
 * The export tree owns its resources; repairs still avoid copying vertex
 * buffers when replacing only group metadata.
 */
function sanitizeMaterialGroups(root: THREE.Object3D, identityNodes: Set<THREE.Object3D>) {
  const toRemove: THREE.Object3D[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || !Array.isArray(mesh.material)) return
    const materials = mesh.material
    const groups = mesh.geometry.groups
    const broken =
      groups.length === 0 ||
      groups.some((g) => (g.materialIndex ?? 0) >= materials.length || g.count === 0) ||
      materials.some((m) => m == null)
    if (!broken) return

    const validGroups = groups.filter(
      (g) => (g.materialIndex ?? 0) < materials.length && g.count !== 0,
    )
    if (validGroups.length === 0) {
      if (mesh.children.length > 0 || identityNodes.has(mesh)) {
        mesh.geometry = EMPTY_GEOMETRY.clone()
        mesh.material = PLACEHOLDER_MATERIAL.clone()
      } else {
        toRemove.push(mesh)
      }
      return
    }
    // Only the group list needs repair; reuse export-owned attributes rather
    // than duplicating every vertex buffer.
    if (validGroups.length !== groups.length) {
      const geometry = new THREE.BufferGeometry()
      geometry.index = mesh.geometry.index
      for (const [name, attribute] of Object.entries(mesh.geometry.attributes)) {
        geometry.setAttribute(name, attribute)
      }
      geometry.morphAttributes = mesh.geometry.morphAttributes
      geometry.morphTargetsRelative = mesh.geometry.morphTargetsRelative
      geometry.setDrawRange(mesh.geometry.drawRange.start, mesh.geometry.drawRange.count)
      geometry.groups = validGroups.map((g) => ({ ...g }))
      mesh.geometry = geometry
    }
    mesh.material = materials.map((m) => m ?? PLACEHOLDER_MATERIAL.clone())
  })
  for (const object of toRemove) {
    object.removeFromParent()
  }
}

function isRenderableMesh(mesh: THREE.Mesh): boolean {
  const position = mesh.geometry?.getAttribute('position')
  if (!position || position.count === 0) return false
  const material = mesh.material
  // `colorWrite: false` is how raycast-only colliders (e.g. instanced plants'
  // proxy boxes) hide on the GPU — glTF has no equivalent, so exporting one
  // yields an opaque white box. Treat it as non-renderable.
  const renders = (m: THREE.Material | null | undefined) =>
    m?.visible !== false && m?.colorWrite !== false
  return Array.isArray(material) ? material.some(renders) : renders(material)
}

// --- Material conversion -------------------------------------------------

const STANDARD_MAP_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'alphaMap',
  'lightMap',
  'displacementMap',
  'bumpMap',
] as const

const REFERENCE_MAP_SLOTS = [
  ...STANDARD_MAP_SLOTS,
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'transmissionMap',
  'thicknessMap',
  'specularIntensityMap',
  'specularColorMap',
  'sheenRoughnessMap',
  'sheenColorMap',
  'anisotropyMap',
] as const

function convertMaterials(
  root: THREE.Object3D,
  textureMode: 'embed' | 'reference',
  purpose: 'portable' | 'viewer',
) {
  const cache = new Map<THREE.Material, THREE.Material>()
  const placeholderCache = new Map<THREE.Texture, THREE.Texture>()
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh) return
    const material = mesh.material
    const materialArray = Array.isArray(material) ? material : [material]
    if (
      purpose === 'viewer' &&
      materialArray.length === 1 &&
      (materialArray[0] as { isNodeMaterial?: boolean }).isNodeMaterial &&
      materialArray[0]!.side === THREE.BackSide
    ) {
      mesh.geometry = flipGeometryWinding(mesh.geometry)
    }
    const converted = materialArray.map((entry) =>
      convertMaterial(entry, cache, textureMode, placeholderCache, purpose),
    )
    const color = mesh.geometry.getAttribute('color')
    let hasVertexAlpha = false
    if (color?.itemSize === 4) {
      for (let index = 0; index < color.count; index++) {
        if (color.getW(index) < 1) {
          hasVertexAlpha = true
          break
        }
      }
    }
    for (const entry of converted) {
      const textured = entry as THREE.Material & { alphaMap?: THREE.Texture | null }
      if (hasVertexAlpha || textured.alphaMap) entry.transparent = true
    }
    mesh.material = Array.isArray(material) ? converted : converted[0]!
  })
}

/**
 * Reverse triangle winding and negate normals so a surface authored for
 * `BackSide` reads correctly once exported as `FrontSide` (glTF can't express
 * back-face-only rendering).
 */
function flipGeometryWinding(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const flipped = geometry.clone()
  const index = flipped.getIndex()
  if (index) {
    const a = index.array
    for (let i = 0; i < a.length; i += 3) {
      const tmp = a[i]!
      a[i] = a[i + 2]!
      a[i + 2] = tmp
    }
    index.needsUpdate = true
  } else {
    for (const attribute of Object.values(flipped.attributes)) {
      const { array, itemSize } = attribute
      for (let i = 0; i < array.length; i += itemSize * 3) {
        for (let k = 0; k < itemSize; k++) {
          const tmp = array[i + k]!
          array[i + k] = array[i + 2 * itemSize + k]!
          array[i + 2 * itemSize + k] = tmp
        }
      }
      attribute.needsUpdate = true
    }
  }
  const normal = flipped.getAttribute('normal')
  if (normal) {
    for (let i = 0; i < normal.array.length; i++) normal.array[i] = -normal.array[i]!
    normal.needsUpdate = true
  }
  return flipped
}

/**
 * Convert a viewer NodeMaterial into the classic `MeshStandardMaterial` the
 * glTF exporter understands. Classic materials pass through untouched, and the
 * cache preserves material sharing (one source instance -> one target), so the
 * exporter still dedups shared surfaces.
 */
function convertMaterial(
  material: THREE.Material,
  cache: Map<THREE.Material, THREE.Material>,
  textureMode: 'embed' | 'reference',
  placeholderCache: Map<THREE.Texture, THREE.Texture>,
  purpose: 'portable' | 'viewer',
): THREE.Material {
  const isNodeMaterial = (material as { isNodeMaterial?: boolean }).isNodeMaterial === true
  if (!isNodeMaterial) {
    if (textureMode === 'embed') return material
    const cached = cache.get(material)
    if (cached) return cached
    const target = material.clone()
    replaceReferencedTextures(target, placeholderCache)
    cache.set(material, target)
    return target
  }

  const cached = cache.get(material)
  if (cached) return cached

  const src = material as THREE.Material & Record<string, unknown>
  const glass = purpose === 'portable' && isPortableGlass(material)
  const target = glass ? new THREE.MeshPhysicalMaterial() : new THREE.MeshStandardMaterial()

  target.name = material.name
  if (src.color instanceof THREE.Color) target.color.copy(src.color)
  if (src.emissive instanceof THREE.Color) target.emissive.copy(src.emissive)
  if (typeof src.emissiveIntensity === 'number') target.emissiveIntensity = src.emissiveIntensity
  // Lambert (solid-shading / glass) node materials carry no PBR scalars; a fully
  // rough, non-metallic surface is the faithful lit fallback.
  target.roughness = typeof src.roughness === 'number' ? src.roughness : 1
  target.metalness = typeof src.metalness === 'number' ? src.metalness : 0
  // Only genuinely see-through surfaces stay transparent. Several viewer
  // materials set `transparent: true` while fully opaque (opacity 1); exporting
  // those as alphaMode=BLEND makes them render see-through with no depth write
  // (e.g. the ceiling looked semi-transparent). Glass (opacity < 1) is kept.
  target.transparent = material.transparent && material.opacity < 1
  target.opacity = material.opacity
  // BackSide is flipped to FrontSide (with the mesh winding reversed in
  // convertMaterials) because glTF has no back-face-only mode.
  target.side =
    purpose === 'viewer' && material.side === THREE.BackSide ? THREE.FrontSide : material.side
  target.alphaTest = material.alphaTest
  target.depthWrite = material.depthWrite
  target.depthTest = material.depthTest
  target.vertexColors = material.vertexColors
  target.toneMapped = material.toneMapped
  if (src.normalScale instanceof THREE.Vector2) target.normalScale.copy(src.normalScale)
  if (typeof src.aoMapIntensity === 'number') target.aoMapIntensity = src.aoMapIntensity
  if (typeof src.displacementScale === 'number') target.displacementScale = src.displacementScale

  for (const slot of STANDARD_MAP_SLOTS) {
    const texture = src[slot]
    if (texture instanceof THREE.Texture) {
      ;(target as unknown as Record<string, THREE.Texture>)[slot] = texture
    }
  }

  if (glass) applyPortableGlass(target as THREE.MeshPhysicalMaterial, material)
  if (textureMode === 'reference') replaceReferencedTextures(target, placeholderCache)

  cache.set(material, target)
  return target
}

/** Mirrors the viewer's own rule (`maybeApplyGlassFresnel`): an untextured
 * see-through surface below this opacity is glass, not tinted plastic. */
const GLASS_OPACITY_THRESHOLD = 0.6

function isPortableGlass(material: THREE.Material): boolean {
  const src = material as THREE.Material & Record<string, unknown>
  return (
    material.transparent &&
    material.opacity < GLASS_OPACITY_THRESHOLD &&
    !(src.map instanceof THREE.Texture)
  )
}

/**
 * The viewer sells glass with a fresnel-driven opacity node, which glTF cannot
 * carry; a plain alpha blend lands in every other tool as a blue film. Real
 * transmission (KHR_materials_transmission + ior) is what Blender, Unity and
 * Unreal all render as glass. The authored opacity becomes the tint strength.
 */
function applyPortableGlass(target: THREE.MeshPhysicalMaterial, source: THREE.Material) {
  target.color.lerp(new THREE.Color(0xffffff), 1 - source.opacity)
  target.transmission = 1
  target.ior = 1.5
  target.roughness = Math.min(target.roughness, 0.15)
  target.metalness = 0
  target.transparent = false
  target.opacity = 1
  target.depthWrite = true
  target.userData[GLASS_OPACITY_USERDATA] = source.opacity
}

function replaceReferencedTextures(
  material: THREE.Material,
  placeholderCache: Map<THREE.Texture, THREE.Texture>,
) {
  const textureMaterial = material as THREE.Material & Record<string, unknown>

  const metalRoughnessDone = referenceMetalRoughness(material, createReferencePlaceholder)
  for (const slot of REFERENCE_MAP_SLOTS) {
    if (metalRoughnessDone && (slot === 'roughnessMap' || slot === 'metalnessMap')) continue
    const texture = textureMaterial[slot]
    if (!(texture instanceof THREE.Texture) || !getPascalTextureRef(texture)) continue

    let placeholder = placeholderCache.get(texture)
    if (!placeholder) {
      placeholder = createReferencePlaceholder(texture)
      placeholderCache.set(texture, placeholder)
    }
    textureMaterial[slot] = placeholder
  }
}

/** GLTFExporter serializes images via canvas drawImage/createImageBitmap,
 *  which reject a DataTexture's raw `{data,width,height}` image — so in DOM
 *  environments the placeholder must be canvas-backed. The DataTexture branch
 *  covers non-DOM runs (bun tests), where the exporter itself never runs. */
function createPlaceholderCanvas(): OffscreenCanvas | HTMLCanvasElement | null {
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(1, 1)
      : typeof document !== 'undefined'
        ? Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
        : null
  if (!canvas) return null
  const ctx = canvas.getContext('2d') as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null
  if (!ctx) return null
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 1, 1)
  return canvas
}

function createReferencePlaceholder(
  texture: THREE.Texture,
  ref = getPascalTextureRef(texture),
): THREE.Texture {
  if (!ref) throw new Error('Cannot create a placeholder for an invalid Pascal texture reference')

  const canvas = createPlaceholderCanvas()
  const placeholder = canvas
    ? new THREE.Texture(canvas)
    : new THREE.DataTexture(
        new Uint8Array([255, 255, 255, 255]),
        1,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType,
      )
  placeholder.name = texture.name
  placeholder.mapping = texture.mapping
  placeholder.channel = texture.channel
  placeholder.wrapS = texture.wrapS
  placeholder.wrapT = texture.wrapT
  placeholder.magFilter = texture.magFilter
  placeholder.minFilter = texture.minFilter
  placeholder.anisotropy = texture.anisotropy
  placeholder.offset.copy(texture.offset)
  placeholder.repeat.copy(texture.repeat)
  placeholder.center.copy(texture.center)
  placeholder.rotation = texture.rotation
  placeholder.matrixAutoUpdate = texture.matrixAutoUpdate
  placeholder.matrix.copy(texture.matrix)
  placeholder.generateMipmaps = texture.generateMipmaps
  placeholder.premultiplyAlpha = texture.premultiplyAlpha
  placeholder.flipY = texture.flipY
  placeholder.unpackAlignment = texture.unpackAlignment
  placeholder.colorSpace = texture.colorSpace
  placeholder.userData = { pascalTextureRef: ref }
  placeholder.needsUpdate = true
  return placeholder
}

// --- Animation clip baking ----------------------------------------------

/**
 * Portable normalization freezes morph deformation into plain vertices
 * (`freezeDeformedMeshes`), so a clip track that drives morph weights has no
 * weights left to drive, and GLTFExporter throws on it. Drop those tracks (a
 * clip with none left goes too) and keep the stamped `clips` lists true to the file.
 */
function dropFrozenMorphTracks(prepared: GlbExport): string[] {
  const droppedClips = new Set<string>()
  const thinnedClips = new Set<string>()
  prepared.animations = prepared.animations.flatMap((clip) => {
    const tracks = clip.tracks.filter((track) => {
      const { nodeName, propertyName } = THREE.PropertyBinding.parseTrackName(track.name)
      if (propertyName !== 'morphTargetInfluences') return true
      const target = THREE.PropertyBinding.findNode(prepared.scene, nodeName) as
        | THREE.Mesh
        | undefined
      return Boolean(target?.morphTargetInfluences?.length)
    })
    if (tracks.length === clip.tracks.length) return [clip]
    if (tracks.length === 0) {
      droppedClips.add(clip.name)
      return []
    }
    thinnedClips.add(clip.name)
    return [new THREE.AnimationClip(clip.name, clip.duration, tracks, clip.blendMode)]
  })
  if (droppedClips.size > 0) {
    prepared.scene.traverse((object) => {
      const clips = object.userData.clips as string[] | undefined
      if (!Array.isArray(clips) || !clips.some((name) => droppedClips.has(name))) return
      const kept = clips.filter((name) => !droppedClips.has(name))
      if (kept.length > 0) object.userData.clips = kept
      else delete object.userData.clips
      if (!kept.some((name) => name.endsWith(': open'))) delete object.userData.openable
    })
  }
  const affected = [...droppedClips, ...thinnedClips]
  return affected.length > 0
    ? [
        `Portable files freeze morph deformation, so these animations lost their morph motion: ${affected.join(', ')}.`,
      ]
    : []
}

function bakeAnimationClips(
  cloneByOriginal: Map<THREE.Object3D, THREE.Object3D>,
  nodes: Record<string, AnyNode>,
  registryEntries: readonly RegistryEntry[],
): { clips: THREE.AnimationClip[]; clipNamesByNode: Map<string, string[]> } {
  const clips: THREE.AnimationClip[] = []
  const clipNamesByNode = new Map<string, string[]>()

  for (const [id, original] of registryEntries) {
    const node = nodes[id]
    const target = cloneByOriginal.get(original)
    if (!node || !target) continue

    // A window or door built from a script carries its clips like an authored item.
    const scripted = hasNativeTrait(node, 'wallCut') && node.source
    const clip =
      bakeRegistryAnimationClips(node, target) ??
      (scripted
        ? bakeItemClip(id, target)
        : isNativeDoor(node)
          ? bakeDoorClip(id, node, target)
          : isNativeWindow(node)
            ? bakeWindowClip(id, node as WindowNode, target)
            : node.type === 'item'
              ? bakeItemClip(id, target)
              : null)

    if (clip) {
      const nodeClips = Array.isArray(clip) ? clip : [clip]
      clips.push(...nodeClips)
      clipNamesByNode.set(
        id,
        nodeClips.map((c) => c.name),
      )
    }
  }

  return { clips, clipNamesByNode }
}

function bakeRegistryAnimationClips(
  node: AnyNode,
  object: THREE.Object3D,
): THREE.AnimationClip | THREE.AnimationClip[] | null | undefined {
  return nodeRegistry.forNode(node)?.exportAnimation?.({ node, object })
}

/**
 * Re-emit an item's clips (a fan's spin, an authored object's motions) onto the
 * baked subtree. Source clips target the item GLB's nodes by name (`lamp_018`);
 * since every instance shares those names, we rebind each track to the
 * specific cloned node's uuid so instances animate independently. Clips are
 * named per node (`<id>: <name>`; the viewer drives `<id>: loop`).
 */
function bakeItemClip(id: string, itemObject: THREE.Object3D): THREE.AnimationClip[] | null {
  const entries = itemClipRegistry.get(id)
  if (!entries?.length) return null

  // The catalog node names (e.g. "lamp_018") repeat across every instance of the
  // item, and the glTF export→import roundtrip rebinds clip tracks by node name —
  // so a shared name would make all fans share one clip. Uniquify each targeted
  // node's name per item once (clips may share targets), then bind by uuid.
  const renamed = new Map<string, THREE.Object3D>()
  const clips: THREE.AnimationClip[] = []
  for (const entry of entries) {
    const tracks: THREE.KeyframeTrack[] = []
    for (const track of entry.clip.tracks) {
      const dot = track.name.lastIndexOf('.')
      if (dot < 0) continue
      const targetName = track.name.slice(0, dot)
      const property = track.name.slice(dot + 1)
      let targetNode = renamed.get(targetName)
      if (!targetNode) {
        const found = itemObject.getObjectByName(targetName)
        if (!found) continue
        found.name = `${id}__${targetName}`
        renamed.set(targetName, found)
        targetNode = found
      }
      const retargeted = track.clone()
      retargeted.name = `${targetNode.uuid}.${property}`
      tracks.push(retargeted)
    }
    if (tracks.length === 0) continue
    const clip = new THREE.AnimationClip(`${id}: ${entry.name}`, entry.clip.duration, tracks)
    clip.userData = { loop: entry.loop }
    clips.push(clip)
  }
  return clips.length > 0 ? clips : null
}

/**
 * Bake a door's open motion. Swing doors (hinged/double/french) carry a
 * `pascalSwingLeaf` marker and bake a single quaternion track per leaf;
 * operation doors (sliding/pocket/barn/folding/garage-*) build their moving
 * parts in named groups posed by `poseDoorMovingParts`, sampled here into
 * keyframes (their motion is non-linear, e.g. the sectional's overhead curve).
 */
function bakeDoorClip(
  id: string,
  node: AnyNode,
  doorObject: THREE.Object3D,
): THREE.AnimationClip | null {
  if (isNativeDoor(node) && isOperationDoorType((node as DoorNode).doorType)) {
    return bakeOperationDoorClip(id, node as DoorNode, doorObject)
  }
  return bakeSwingDoorClip(id, node, doorObject)
}

/** Number of keyframes sampled across an operation door's 0→1 open motion. */
const OPERATION_DOOR_SAMPLES = 16

/**
 * Sample an operation door's open motion into keyframe tracks by posing the
 * export clone with `poseDoorMovingParts` at evenly-spaced fractions. Only the
 * named moving groups change (their children are rigid), so a track is emitted
 * per group whose position / rotation / scale actually moves. The clone is left
 * posed closed so the GLB's rest state is shut.
 */
function bakeOperationDoorClip(
  id: string,
  node: DoorNode,
  doorObject: THREE.Object3D,
): THREE.AnimationClip | null {
  if (!poseDoorMovingParts(node, doorObject, 0)) return null

  const objects: THREE.Object3D[] = []
  doorObject.traverse((object) => objects.push(object))
  const basePoses = objects.map((object) => ({
    position: object.position.clone(),
    quaternion: object.quaternion.clone(),
    scale: object.scale.clone(),
  }))

  const times: number[] = []
  const positionSamples = objects.map(() => [] as number[])
  const quaternionSamples = objects.map(() => [] as number[])
  const scaleSamples = objects.map(() => [] as number[])

  for (let step = 0; step <= OPERATION_DOOR_SAMPLES; step++) {
    const t = step / OPERATION_DOOR_SAMPLES
    times.push(t)
    poseDoorMovingParts(node, doorObject, t)
    for (let i = 0; i < objects.length; i++) {
      const object = objects[i]!
      positionSamples[i]!.push(...object.position.toArray())
      quaternionSamples[i]!.push(...object.quaternion.toArray())
      scaleSamples[i]!.push(...object.scale.toArray())
    }
  }

  const tracks: THREE.KeyframeTrack[] = []
  for (let i = 0; i < objects.length; i++) {
    const object = objects[i]!
    const base = basePoses[i]!
    if (samplesMovePosition(positionSamples[i]!, base.position)) {
      tracks.push(
        new THREE.VectorKeyframeTrack(`${object.uuid}.position`, times, positionSamples[i]!),
      )
    }
    if (samplesMoveQuaternion(quaternionSamples[i]!, base.quaternion)) {
      tracks.push(
        new THREE.QuaternionKeyframeTrack(
          `${object.uuid}.quaternion`,
          times,
          quaternionSamples[i]!,
        ),
      )
    }
    if (samplesMoveScale(scaleSamples[i]!, base.scale)) {
      tracks.push(new THREE.VectorKeyframeTrack(`${object.uuid}.scale`, times, scaleSamples[i]!))
    }
  }

  poseDoorMovingParts(node, doorObject, 0)

  if (tracks.length === 0) return null
  return openClip(id, tracks)
}

function samplesMovePosition(flat: number[], base: THREE.Vector3): boolean {
  const point = new THREE.Vector3()
  for (let i = 0; i < flat.length; i += 3) {
    point.set(flat[i]!, flat[i + 1]!, flat[i + 2]!)
    if (point.distanceToSquared(base) > POSE_EPSILON) return true
  }
  return false
}

function samplesMoveQuaternion(flat: number[], base: THREE.Quaternion): boolean {
  const quaternion = new THREE.Quaternion()
  for (let i = 0; i < flat.length; i += 4) {
    quaternion.set(flat[i]!, flat[i + 1]!, flat[i + 2]!, flat[i + 3]!)
    if (base.angleTo(quaternion) > POSE_EPSILON) return true
  }
  return false
}

function samplesMoveScale(flat: number[], base: THREE.Vector3): boolean {
  const point = new THREE.Vector3()
  for (let i = 0; i < flat.length; i += 3) {
    point.set(flat[i]!, flat[i + 1]!, flat[i + 2]!)
    if (point.distanceToSquared(base) > POSE_EPSILON) return true
  }
  return false
}

/**
 * Bake a swing door's open motion. Each marked leaf is rotated from closed
 * (rest pose) to its fully-open angle and emitted as a 1-second quaternion
 * track; the leaf is left at the closed pose so the GLB's rest state is shut.
 */
function bakeSwingDoorClip(
  id: string,
  node: AnyNode,
  doorObject: THREE.Object3D,
): THREE.AnimationClip | null {
  const tracks: THREE.KeyframeTrack[] = []

  doorObject.traverse((object) => {
    const marker = object.userData.pascalSwingLeaf as SwingLeafMarker | undefined
    if (marker?.axis !== 'y') return

    object.rotation.y = 0
    const closed = object.quaternion.clone()
    object.rotation.y = marker.openRotationY
    const open = object.quaternion.clone()
    object.rotation.y = 0

    tracks.push(
      new THREE.QuaternionKeyframeTrack(
        `${object.uuid}.quaternion`,
        [0, 1],
        [...closed.toArray(), ...open.toArray()],
      ),
    )
  })

  if (tracks.length === 0) return null
  return openClip(id, tracks)
}

/**
 * Wrap an open motion in a named 1-second clip. The name is keyed by the node id
 * (`<id>: open`), NOT the node's display name: clip names must be unique because
 * the baked viewer drives playback by clip name (`useAnimations` maps name →
 * action), so two same-named openables (e.g. several "Window 1"s) would collapse
 * to a single action and a trigger on one would animate another. The
 * human-readable name lives in `extras.label` instead. glTF has no core loop
 * flag — the player decides — so we stamp `extras.loop = false` (via the clip's
 * userData, which `GLTFExporter` serialises onto the animation): Pascal's
 * `/viewer` and any extras-aware consumer play it once and hold the open pose; a
 * dumb glTF player still loops. Consumers map a clip back to its node by walking
 * up from a channel's target to the nearest ancestor carrying `extras.pascalId`.
 */
function openClip(id: string, tracks: THREE.KeyframeTrack[]): THREE.AnimationClip {
  const clip = new THREE.AnimationClip(`${id}: open`, 1, tracks)
  clip.userData = { loop: false }
  return clip
}

/** Shutters share a toggle, independently of the sash's open clip. */
function bakeWindowClip(
  id: string,
  node: WindowNode,
  windowObject: THREE.Object3D,
): THREE.AnimationClip[] {
  const clips: THREE.AnimationClip[] = []
  restoreWindowRollerShutter(node, windowObject)
  const sash = bakeWindowOpenClip(id, node, windowObject)
  if (sash) clips.push(sash)
  const hinged = Boolean(node.shutters && node.shutters !== 'none')
  const roller = node.rollerShutter === 'box' || node.rollerShutter === 'concealed'
  if (!hinged && !roller) return clips

  const leaves: THREE.Object3D[] = []
  windowObject.traverse((part) => {
    if (['shutter-left', 'shutter-right', 'shutter-outer'].includes(part.name)) leaves.push(part)
  })
  const rotations = new Map(leaves.map((leaf) => [leaf, [] as number[]]))
  // A midpoint disambiguates the direction of a half-turn for quaternion interpolation.
  for (const value of [0, 0.5, 1]) {
    poseWindowMovingParts(node, windowObject, 0, value)
    for (const leaf of leaves) rotations.get(leaf)!.push(...leaf.quaternion.toArray())
  }
  poseWindowMovingParts(node, windowObject, 0)
  const tracks: THREE.KeyframeTrack[] = leaves.map(
    (leaf) =>
      new THREE.QuaternionKeyframeTrack(
        `${leaf.uuid}.quaternion`,
        [0, 0.5, 1],
        rotations.get(leaf)!,
      ),
  )
  if (roller) {
    restoreWindowRollerShutter({ ...node, rollerShutterOpen: 0 }, windowObject)
    const curtain = windowObject.getObjectByName('window-roller-curtain')
    if (curtain) {
      // Fixed topology: compress the full curtain towards its top, inside the lintel/box.
      curtain.position.y = node.height / 2
      for (const child of curtain.children) child.position.y -= node.height / 2
      curtain.scale.y = 1 - 0.98 * (node.rollerShutterOpen ?? 1)
      tracks.push(
        new THREE.VectorKeyframeTrack(`${curtain.uuid}.scale`, [0, 1], [1, 1, 1, 1, 0.02, 1]),
      )
    }
  }
  if (tracks.length) {
    const clip = new THREE.AnimationClip(`${id}: shutters`, 1, tracks)
    clip.userData = { loop: false }
    clips.push(clip)
  }
  return clips
}

/**
 * Bake a window's open motion generically: snapshot every part's pose closed,
 * pose the subtree open, and emit a track for whichever parts actually moved
 * (translation for sliding/hung sashes, rotation for casement/awning/louvre).
 * Reusing the live `poseWindowMovingParts` keeps one source of truth for window
 * kinematics. The sash is left closed; shutters keep their saved rest pose.
 */
function bakeWindowOpenClip(
  id: string,
  node: WindowNode,
  windowObject: THREE.Object3D,
): THREE.AnimationClip | null {
  poseWindowMovingParts(node, windowObject, 0)

  const closedPoses = new Map<
    THREE.Object3D,
    { position: THREE.Vector3; quaternion: THREE.Quaternion }
  >()
  windowObject.traverse((object) => {
    closedPoses.set(object, {
      position: object.position.clone(),
      quaternion: object.quaternion.clone(),
    })
  })

  if (!poseWindowMovingParts(node, windowObject, 1)) return null

  const tracks: THREE.KeyframeTrack[] = []
  windowObject.traverse((object) => {
    const closed = closedPoses.get(object)
    if (!closed) return

    if (object.position.distanceToSquared(closed.position) > POSE_EPSILON) {
      tracks.push(
        new THREE.VectorKeyframeTrack(
          `${object.uuid}.position`,
          [0, 1],
          [...closed.position.toArray(), ...object.position.toArray()],
        ),
      )
    }
    if (closed.quaternion.angleTo(object.quaternion) > POSE_EPSILON) {
      tracks.push(
        new THREE.QuaternionKeyframeTrack(
          `${object.uuid}.quaternion`,
          [0, 1],
          [...closed.quaternion.toArray(), ...object.quaternion.toArray()],
        ),
      )
    }
  })

  poseWindowMovingParts(node, windowObject, 0)

  if (tracks.length === 0) return null
  return openClip(id, tracks)
}

// --- Identity stamping ---------------------------------------------------

/**
 * Replace every clone's userData with `{}`, then stamp identity onto the nodes
 * that `sceneRegistry` tracks. Wiping first guarantees no editor/runtime marker
 * (e.g. `pascalSwingLeaf`, cached-material flags) leaks into glTF extras — the
 * file describes itself with exactly the fields a consumer needs.
 */
function stampIdentity(
  scene: THREE.Object3D,
  cloneByOriginal: Map<THREE.Object3D, THREE.Object3D>,
  nodes: Record<string, AnyNode>,
  clipNamesByNode: Map<string, string[]>,
  registryEntries: readonly RegistryEntry[],
  includeNodeMetadata: boolean,
) {
  scene.traverse((object) => {
    const presentationId = object.userData.pascalPresentationId
    const label = object.userData.label
    const motion = object.userData.proceduralMotion as
      | {
          nodeId: string
          partId: string
          groupId: string
          kind: 'hinge' | 'slide' | 'spin'
          clip?: string
          activeWindow?: [number, number]
        }
      | undefined
    const surfaceNodeId = object.userData.surfaceNodeId
    const surfaceNodeIds = object.userData.surfaceNodeIds
    const plainIfcRole = object.userData.ifcRole
    const ifcRole = object.userData.pascalIfcRole
    const ifcParts = object.userData.pascalIfcParts
    const slotId = object.userData.slotId
    object.userData =
      typeof presentationId === 'string' ? { pascalPresentationId: presentationId, label } : {}
    if (
      Array.isArray(surfaceNodeIds) &&
      surfaceNodeIds.every((id) => typeof id === 'string' && nodes[id])
    )
      object.userData.surfaceNodeIds = surfaceNodeIds
    if (typeof surfaceNodeId === 'string' && nodes[surfaceNodeId])
      object.userData.surfaceNodeId = surfaceNodeId
    if (typeof plainIfcRole === 'string') object.userData.ifcRole = plainIfcRole
    if (typeof ifcRole === 'string') object.userData.pascalIfcRole = ifcRole
    if (Array.isArray(ifcParts) && ifcParts.every(isIfcRolePart))
      object.userData.pascalIfcParts = ifcParts
    if (typeof slotId === 'string') object.userData.slotId = slotId
    if (motion) {
      object.userData.proceduralMotion = {
        nodeId: motion.nodeId,
        partId: motion.partId,
        groupId: motion.groupId,
        kind: motion.kind,
        ...(motion.clip && clipNamesByNode.get(motion.nodeId)?.includes(motion.clip)
          ? { clip: motion.clip }
          : {}),
        ...(motion.activeWindow ? { activeWindow: motion.activeWindow } : {}),
      }
    }
  })

  // Open-plan room groups, computed once: /viewer lights each group as one space (see rooms.ts).
  const openPlanGroups = openPlanRoomGroups(nodes)
  for (const [id, original] of registryEntries) {
    const node = nodes[id]
    const target = cloneByOriginal.get(original)
    if (!node || !target) continue

    target.name = id
    // Stamp a human label for every node (catalog name for items, a type label
    // otherwise) so the viewer breadcrumb/hover read names, not raw pascalIds.
    const label = nodeDisplayLabel(node)
    const extras: Record<string, unknown> = { pascalId: id, ...publishedKind(node), label }
    // Camera bookmarks ride on the identity node (any kind can carry one) so the
    // baked viewer flies to a saved pose on selection without a side file.
    if (node.camera) extras.camera = node.camera
    if (includeNodeMetadata && node.metadata && Object.keys(node.metadata).length > 0) {
      // A non-JSON value must not make GLTFExporter drop all of the node's extras.
      try {
        extras.metadata = JSON.parse(JSON.stringify(node.metadata))
      } catch (cause) {
        throw new Error(`GLB export cannot encode metadata for node "${id}" as JSON.`, { cause })
      }
    }
    // Levels carry no stored name; stamp the editor's display name ("Level 1")
    // so the baked viewer's level/breadcrumb UI reads the same labels. Force the
    // node visible: the bake must capture every floor regardless of the editor's
    // current level mode (solo/hidden floors would otherwise be dropped by
    // GLTFExporter's `onlyVisible`).
    if (node.type === 'level') {
      extras.label = getLevelDisplayName(node as LevelNode)
      target.visible = true
    }
    // Every node that baked clips lists them, whatever its kind, so the viewer
    // can play them. Only nodes that actually baked an open clip are openable. A
    // cased opening (no leaf), fixed window, or static cabinet produces no clip,
    // so it stays unflagged — the file never claims a part opens when nothing
    // moves; an ambient loop (a fan's spin) is listed without the flag.
    const clipNames = clipNamesByNode.get(id)
    if (clipNames?.length) {
      if (clipNames.some((name) => name.endsWith(': open'))) extras.openable = true
      if (isNativeWindow(node) && clipNames.includes(`${id}: shutters`)) {
        extras.shutters = true
        extras.shuttersOpen =
          node.shutters && node.shutters !== 'none'
            ? (node.shutterOpen ?? 1)
            : (node.rollerShutterOpen ?? 1)
        if (node.rollerShutter === 'box' || node.rollerShutter === 'concealed') {
          extras.rollerShutterOpen = node.rollerShutterOpen ?? 1
          extras.rollerShutterAnimation = 'top-pivot-scale-y'
        }
      }
      extras.clips = clipNames
    }
    if (node.type === 'zone') {
      // Zone fills are stripped from the bake; /viewer rebuilds the room from
      // this polygon. Force the identity node visible so GLTFExporter's
      // `onlyVisible` keeps it even when the editor had zones hidden at export.
      const zone = node as ZoneNode
      extras.polygon = zone.polygon
      if (zone.holes?.length) extras.holes = zone.holes
      extras.color = zone.color
      // Open-air rooms (porch/deck/patio, or left open on a side) are lit as outdoors in /viewer,
      // the same as the live editor; stamp it so the bake matches (core `isOpenAirRoom`).
      if (isOpenAirRoom(nodes, zone)) extras.open = true
      const group = openPlanGroups.get(id)
      if (group) extras.group = group
      target.visible = true
    }
    if (node.type === 'spawn') {
      // The spawn marker's visible mesh lives on a non-scene overlay layer (and
      // is pruned), so this identity node is an empty transform. Keep it + force
      // visible so the baked walkthrough can read its world position/yaw and
      // start the player there (`extras.rotation` mirrors the node's yaw).
      extras.rotation = (node as { rotation?: number }).rotation ?? 0
      target.visible = true
    }
    target.userData = { ...target.userData, ...extras }
  }
}
