'use client'

import {
  type AnimationEffect,
  type AnyNodeId,
  artifactUrl,
  deriveSlotId,
  findLevelAncestorId,
  type GeometryContext,
  getScaledDimensions,
  type Interactive,
  type ItemNode,
  isCutterName,
  isFullDetailCaptureSessionOn,
  isSlotMaterialName,
  itemClipRegistry,
  LIBRARY_MATERIAL_REF_PREFIX,
  type LightEffect,
  registerSoundEmitter,
  SCENE_MATERIAL_REF_PREFIX,
  sceneRegistry,
  setItemAnimationActive,
  toLibraryMaterialRef,
  useInteractive,
  useLiveNode,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import { proceduralSlotColor } from '@pascal-app/core/procedural-items'
import {
  type AttachedWaterReflector,
  type ColorPreset,
  catalogLightSource,
  configureKtx2Support,
  createDefaultMaterial,
  createSurfaceRoleMaterial,
  createWaterReflectorMaterial,
  ErrorBoundary,
  getActiveDaylightAtmosphere,
  getLodCaptureView,
  getViewerConfig,
  getViewerVisualBudget,
  glassMaterial,
  linkedVisualSources,
  lod0Locked,
  materialCastsShadow,
  NodeRenderer,
  notifyRoomMaterialsChanged,
  type RenderShading,
  registerVisualOwner,
  resolveCdnUrl,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
  resolveTransversalPresentation,
  SCENE_LAYER,
  ScriptedClips,
  stampPascalTextureRef,
  subscribeActiveDaylightAtmosphere,
  useClipActions,
  useItemLightPool,
  useNodeEvents,
  useViewer,
  useViewerEngine,
  type VisualLevel,
} from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { useAnimations } from '@react-three/drei'
import { Clone } from '@react-three/drei/core/Clone'
import { type RootState, useFrame, useLoader, useThree } from '@react-three/fiber'
import {
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type {
  AnimationAction,
  AnimationClip,
  Group,
  Material,
  Mesh,
  MeshPhysicalMaterial,
  Object3D,
} from 'three'
import {
  Box3,
  MathUtils,
  MeshStandardMaterial,
  Plane,
  Texture,
  Group as ThreeGroup,
  Vector3,
} from 'three'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { positionLocal, smoothstep, time } from 'three/tsl'
import { ClippingGroup } from 'three/webgpu'
import { useShallow } from 'zustand/react/shallow'
import { BlockFaceHostFrame } from '../shared/block-face-host'
import { canRegisterItemLight } from '../shared/item-light-placement'
import { releaseFromBatch } from '../shared/node-batch/release'
import {
  clipsForClone,
  clipTargets,
  isStaticBulb,
  mergeStaticMeshes,
} from '../shared/node-batch/static-meshes'
import { RoofFaceHostFrame } from '../shared/roof-face-host'
import { isItemExteriorGlazing } from './exterior-glazing'
import {
  cancelItemModelLoad,
  getItemResourceFailures,
  getUnavailableItemAsset,
  ItemGLTFLoader,
} from './model-loader'
import {
  type ItemMaterialSource,
  itemSceneMaterialIds,
  pickSceneMaterials,
} from './scene-material-scope'
import {
  type TierEngineLike,
  type TierModelRegistration,
  useScheduledTierModel,
} from './tier-model-scheduler'
import { UnusedModels } from './unused-models'
import { itemLoadSphere, itemTierMesh, itemVisualBounds, itemVisualUrls } from './visual-tiers'

type MutableMaterial = Material & {
  depthTest?: boolean
  opacity?: number
  opacityNode?: unknown
  transparent?: boolean
  wireframe?: boolean
}

type CapturedSingleItemMaterialData = {
  captured: true
  authoredMaterials: Material
  curatedRefs: string | undefined
  slotIds: string | null
}

type CapturedMultiItemMaterialData = {
  captured: true
  authoredMaterials: Material[]
  curatedRefs: (string | undefined)[]
  slotIds: (string | null)[]
}

type CapturedItemMaterialData = CapturedSingleItemMaterialData | CapturedMultiItemMaterialData

type ItemMeshUserData = Mesh['userData'] & {
  pascalItemMaterialCapture?: CapturedItemMaterialData
  slotId?: string | null | (string | null)[]
}

type SceneMaterials = ReturnType<typeof useScene.getState>['materials']

const getAuthoredSlotId = (material: Material): string | null =>
  isSlotMaterialName(material.name) ? deriveSlotId(material.name) : null

function curatedRefFromMaterial(material: Material): string | undefined {
  const raw = (material.userData as { pascal_material?: unknown }).pascal_material
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  if (raw.startsWith(LIBRARY_MATERIAL_REF_PREFIX) || raw.startsWith(SCENE_MATERIAL_REF_PREFIX)) {
    return raw
  }
  return toLibraryMaterialRef(raw)
}

/** The slot materials a model authors, one entry for each distinct slot and curated ref. */
function itemMaterialSources(model: Object3D): ItemMaterialSource[] {
  const sources = new Map<string, ItemMaterialSource>()
  model.traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const slotId = material ? getAuthoredSlotId(material) : null
      if (slotId === null) continue
      const curatedRef = curatedRefFromMaterial(material)
      sources.set(`${slotId}\0${curatedRef ?? ''}`, { slotId, curatedRef })
    }
  })
  return [...sources.values()]
}

const captureItemMeshMaterials = (mesh: Mesh): CapturedItemMaterialData => {
  // Drei Clone can share the loader object's userData. The capture contains live
  // Material references and must never be serialized by a subsequent scene.clone().
  const userData: ItemMeshUserData = { ...mesh.userData }
  mesh.userData = userData
  const captured = userData.pascalItemMaterialCapture
  if (captured?.captured) {
    userData.slotId = captured.slotIds
    return captured
  }

  if (Array.isArray(mesh.material)) {
    const authoredMaterials = mesh.material.slice()
    const slotIds = authoredMaterials.map(getAuthoredSlotId)
    const curatedRefs = authoredMaterials.map(curatedRefFromMaterial)
    const next: CapturedItemMaterialData = {
      captured: true,
      authoredMaterials,
      curatedRefs,
      slotIds,
    }
    userData.pascalItemMaterialCapture = next
    userData.slotId = slotIds
    return next
  }

  const slotId = getAuthoredSlotId(mesh.material)
  const curatedRef = curatedRefFromMaterial(mesh.material)
  const next: CapturedItemMaterialData = {
    captured: true,
    authoredMaterials: mesh.material,
    curatedRefs: curatedRef,
    slotIds: slotId,
  }
  userData.pascalItemMaterialCapture = next
  userData.slotId = slotId
  return next
}

function mergeItemParts(
  root: Object3D,
  entries: { mesh: Mesh; captured: CapturedItemMaterialData }[],
  clips: AnimationClip[],
) {
  const parts = new Map<Object3D, Mesh[]>()
  const excluded = clipTargets(root, clips)
  for (const { mesh } of entries) {
    if (excluded.has(mesh)) continue
    if (
      Object.keys(mesh.userData).some(
        (key) => !['name', 'slotId', 'pascalItemMaterialCapture'].includes(key),
      )
    )
      continue
    let part: Object3D | null = root
    for (let ancestor = mesh.parent; ancestor && ancestor !== root; ancestor = ancestor.parent) {
      const data = ancestor.userData
      const name = typeof data.name === 'string' ? data.name : ancestor.name
      if (
        isCutterName(name) ||
        name === 'collider' ||
        !ancestor.visible ||
        ancestor.renderOrder !== 0
      ) {
        part = null
        break
      }
      // Keep source geometry under the authored part for picking and export.
      // NodeBatchStore merges the visible draws across parts, including emitters.
      if (
        typeof data.pascal?.part === 'string' &&
        Object.keys(data).every((key) => ['name', 'type', 'label', 'pascal'].includes(key)) &&
        Object.keys(data.pascal).length === 1
      ) {
        if (part === root) part = ancestor
      } else if (Object.keys(data).some((key) => key !== 'name')) {
        part = null
        break
      }
    }
    if (!part) continue
    const group = parts.get(part)
    if (group) group.push(mesh)
    else parts.set(part, [mesh])
  }
  const restores = Array.from(parts, ([part, meshes]) =>
    mergeStaticMeshes(part, meshes, true, true),
  )
  return () => {
    for (const restore of restores) restore()
  }
}

const isCapturedMaterialArray = (
  captured: CapturedItemMaterialData,
): captured is CapturedMultiItemMaterialData => Array.isArray(captured.authoredMaterials)

const isLegacyGlassMaterial = (material: Material): boolean =>
  material === glassMaterial || material.name.toLowerCase() === 'glass'

type ClampedGeometry = {
  mesh: Mesh
  original: Mesh['geometry']
  clone: Mesh['geometry']
}

const clampGeometryGroups = (mesh: Mesh, matCount: number): ClampedGeometry | null => {
  if (mesh.geometry.groups.length === 0) return null

  const needsClamp = mesh.geometry.groups.some(
    (group) => group.materialIndex !== undefined && group.materialIndex >= matCount,
  )
  if (!needsClamp) return null

  const original = mesh.geometry
  const clone = original.clone()
  for (const group of clone.groups) {
    if (group.materialIndex !== undefined && group.materialIndex >= matCount) {
      group.materialIndex = 0
    }
  }
  mesh.geometry = clone
  return { mesh, original, clone }
}

const itemGlassClones = new WeakMap<Material, Material>()
const itemExteriorGlazingClones = new WeakMap<Material, Material>()

/** Clipping-plane constant far outside any scene: the plane keeps everything. */
const TRANSVERSAL_CLIP_OPEN = 1e6

const GLAZING_NAME = /(?:glass|glazing)/i

type PhysicalLike = MeshPhysicalMaterial & { isMeshPhysicalNodeMaterial?: boolean }

/**
 * Exterior opening panes need the standard-material daylight path (`classifyDaylightGlass`
 * ignores physical materials). A non-transmissive physical pane only paid for clearcoat/IOR
 * lobes it never used, so it is rebuilt as a standard pane with the same look.
 */
function exteriorPaneFromPhysical(material: PhysicalLike): Material {
  const existing = itemExteriorGlazingClones.get(material)
  if (existing) return existing
  const parameters = Object.fromEntries(
    Object.entries({
      name: material.name,
      color: material.color,
      opacity: material.opacity,
      roughness: material.roughness,
      metalness: material.metalness,
      side: material.side,
      map: material.map,
      normalMap: material.normalMap,
      normalScale: material.normalMap ? material.normalScale : undefined,
      roughnessMap: material.roughnessMap,
    }).filter(([, value]) => value !== undefined),
  )
  const pane = new MeshStandardMaterial({ ...parameters, transparent: true, depthWrite: false })
  pane.userData = { ...material.userData, isGlass: true, isOpeningGlass: true }
  itemExteriorGlazingClones.set(material, pane)
  return pane
}

export function withItemGlassRole(
  material: Material,
  slotId: string | null,
  exteriorGlazing: boolean,
): Material {
  const glass =
    slotId === 'glass' ||
    (exteriorGlazing && (GLAZING_NAME.test(slotId ?? '') || GLAZING_NAME.test(material.name ?? '')))
  if (!glass || material.transparent !== true) return material
  const physical = material as PhysicalLike
  if (
    exteriorGlazing &&
    (physical.isMeshPhysicalNodeMaterial || physical.isMeshPhysicalMaterial) &&
    !((physical.transmission ?? 0) > 0)
  ) {
    return exteriorPaneFromPhysical(physical)
  }
  if (physical.isMeshPhysicalNodeMaterial) return material
  const cache = exteriorGlazing ? itemExteriorGlazingClones : itemGlassClones
  if (
    !exteriorGlazing &&
    material.userData?.isGlass === true &&
    !material.userData?.isOpeningGlass
  ) {
    return material
  }
  const existing = cache.get(material)
  if (existing) return existing
  const clone = material.clone()
  clone.userData = {
    ...material.userData,
    isGlass: true,
    ...(exteriorGlazing ? { isOpeningGlass: true } : {}),
  }
  if (exteriorGlazing) clone.depthWrite = false
  clone.needsUpdate = true
  cache.set(material, clone)
  return clone
}

function usesFarSidecar(node: ItemNode) {
  const catalog = node.asset.visualLods?.far
  if (!node.source && catalog?.proxy)
    return node.asset.src === (catalog.url ?? (catalog.hash && artifactUrl(catalog.hash)))
  const far = node.source?.manifest.lods?.lod2
  return far?.kind === 'mesh' && node.asset.src === artifactUrl(far.artifact)
}
const resolveItemMaterial = (
  authoredMaterial: Material,
  slotId: string | null,
  curatedRef: string | undefined,
  {
    flatProxy,
    colorPreset,
    exteriorGlazing,
    nodeSlots,
    sceneMaterials,
    shading,
    textures,
  }: {
    flatProxy: boolean
    colorPreset: ColorPreset
    exteriorGlazing: boolean
    nodeSlots: ItemNode['slots']
    sceneMaterials: SceneMaterials
    shading: RenderShading
    textures: boolean
  },
): Material => {
  // Monochrome (textures off): collapse to the themed furnishing clay colour.
  if (!textures) return createSurfaceRoleMaterial('furnishing', colorPreset)
  if (flatProxy) {
    const color =
      (
        authoredMaterial as Material & { color?: { getHexString: () => string } }
      ).color?.getHexString() ?? 'ffffff'
    return resolveSlotDefaultMaterial(
      proceduralSlotColor(slotId ? nodeSlots?.[slotId] : undefined, '#' + color, sceneMaterials),
      shading,
    )
  }
  // Authored material names do not opt an asset into a Pascal preset.
  if (slotId != null) {
    const override = resolveMaterialRef(nodeSlots?.[slotId], sceneMaterials, shading)
    if (override) return withItemGlassRole(override, slotId, exteriorGlazing)
    const curated = resolveMaterialRef(curatedRef, sceneMaterials, shading)
    if (curated) return withItemGlassRole(curated, slotId, exteriorGlazing)
    return withItemGlassRole(authoredMaterial, slotId, exteriorGlazing)
  }
  // Colored (textures on): show the item's real authored material — its
  // textures, vertex colours, and default colours — for every item, not just
  // slot-authored ones (no more strip-to-clay default). Unslotted exterior panes
  // named as glazing still take the opening-glass role.
  return exteriorGlazing ? withItemGlassRole(authoredMaterial, null, true) : authoredMaterial
}

const BrokenItemFallback = ({ node, events = true }: { node: ItemNode; events?: boolean }) => {
  const handlers = useNodeEvents(node, 'item')
  const shading = useViewer((s) => s.shading)
  const isExporting = useViewer((s) => s.isExporting)
  const [w, h, d] = getScaledDimensions(node)
  const material = useMemo(() => {
    const next = createDefaultMaterial('#ef4444', 1, shading) as MutableMaterial
    next.opacity = 0.6
    next.transparent = true
    next.wireframe = true
    next.needsUpdate = true
    return next
  }, [shading])

  // Debug affordance only — a bake must never ship the red placeholder box
  // (observed baked into a prod artifact when an item GLB 504'd mid-capture).
  if (isExporting) return null

  return (
    <mesh position-y={h / 2} {...(events ? handlers : {})}>
      <boxGeometry args={[w, h, d]} />
      <primitive attach="material" object={material} />
    </mesh>
  )
}

let itemDracoLoader: DRACOLoader | null = null

const configureItemModelLoader = (loader: ItemGLTFLoader, renderer: unknown) => {
  configureKtx2Support(loader, renderer)
  if (!itemDracoLoader) {
    itemDracoLoader = new DRACOLoader(loader.manager)
  }
  itemDracoLoader.setDecoderPath(getViewerConfig().decoders.dracoPath)
  loader.setDRACOLoader(itemDracoLoader)
}

type LoadedItemGltf = GLTF & {
  materials: Record<string, Material>
  nodes: Record<string, Object3D>
}

const ITEM_TEXTURE_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
  'alphaMap',
  'lightMap',
  'bumpMap',
  'displacementMap',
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

function getItemTextureImageIndex(gltf: LoadedItemGltf, texture: Texture): number | null {
  const association = gltf.parser?.associations.get(texture)
  const textureIndex = association?.textures
  if (!Number.isInteger(textureIndex)) return null

  const textureDef = gltf.parser.json.textures?.[textureIndex as number]
  const imageIndex =
    textureDef?.extensions?.KHR_texture_basisu?.source ??
    textureDef?.extensions?.EXT_texture_webp?.source ??
    textureDef?.extensions?.EXT_texture_avif?.source ??
    textureDef?.source
  return Number.isInteger(imageIndex) && imageIndex >= 0 ? imageIndex : null
}

function stampItemTextureReferences(gltf: LoadedItemGltf, src: string) {
  if (!gltf.parser?.associations) return

  const stamped = new Set<Texture>()
  gltf.scene.traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const material of materials) {
      const textureMaterial = material as Material & Record<string, unknown>
      for (const slot of ITEM_TEXTURE_SLOTS) {
        const texture = textureMaterial[slot]
        if (!(texture instanceof Texture)) continue
        if (stamped.has(texture)) continue
        const imageIndex = getItemTextureImageIndex(gltf, texture)
        if (imageIndex === null) continue
        if (
          stampPascalTextureRef(texture, {
            kind: 'item-glb',
            src,
            slot,
            imageIndex,
          })
        ) {
          stamped.add(texture)
        }
      }
    }
  })
}

const useItemGltf = (url: string): LoadedItemGltf => {
  const renderer = useThree((state) => state.gl)
  const gltf = useLoader(ItemGLTFLoader, url, (loader) =>
    configureItemModelLoader(loader, renderer),
  ) as LoadedItemGltf
  useEffect(() => {
    const release = retainItemModel(url)
    itemModelConsumers.get(url)!.source = gltf
    // Held from here on by this renderer.
    handedOver.get(url)?.()
    return () => release(gltf)
  }, [gltf, url])
  return useMemo(() => {
    stampItemTextureReferences(gltf, url)
    return gltf
  }, [gltf, url])
}

type DeferredUnavailableCleanup = {
  consumers: number
  timer: ReturnType<typeof setTimeout> | null
}

const unavailableAssetConsumers = new Map<string, DeferredUnavailableCleanup>()
const unavailableFailureConsumers = new Map<string, DeferredUnavailableCleanup>()

const retainUnavailableConsumer = (
  entries: Map<string, DeferredUnavailableCleanup>,
  key: string,
) => {
  const entry = entries.get(key) ?? { consumers: 0, timer: null }
  if (entry.timer !== null) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  entry.consumers += 1
  entries.set(key, entry)
}

const releaseUnavailableConsumer = (
  entries: Map<string, DeferredUnavailableCleanup>,
  key: string,
  onLastRelease: () => void,
) => {
  const entry = entries.get(key)
  if (!entry) return
  entry.consumers = Math.max(0, entry.consumers - 1)
  if (entry.consumers > 0 || entry.timer !== null) return

  // A zero-delay release distinguishes a real unmount from Strict Mode's
  // immediate setup-cleanup-setup cycle and same-tick replacements.
  entry.timer = setTimeout(() => {
    if (entry.consumers > 0 || entries.get(key) !== entry) return
    entries.delete(key)
    onLastRelease()
  }, 0)
}

const UnavailableItemModel = ({
  markSettled,
  node,
  url,
  events,
}: {
  markSettled: () => void
  node: ItemNode
  url: string
  events: boolean
}) => {
  useEffect(() => {
    retainUnavailableConsumer(unavailableFailureConsumers, node.id)
    if (url) retainUnavailableConsumer(unavailableAssetConsumers, url)
    markSettled()
    useViewer.getState().reportItemLoadFailure(node.id, url)
    return () => {
      releaseUnavailableConsumer(unavailableFailureConsumers, node.id, () =>
        useViewer.getState().clearItemLoadFailure(node.id),
      )
      if (url) {
        releaseUnavailableConsumer(unavailableAssetConsumers, url, () => {
          cancelItemModelLoad(url)
          useLoader.clear(ItemGLTFLoader, url)
        })
      }
    }
  }, [markSettled, node.id, url])

  return <BrokenItemFallback events={events} node={node} />
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** A picture is being taken: whatever it needs loads now, in full. */
const captureHeld = () =>
  lod0Locked() || isFullDetailCaptureSessionOn() || getLodCaptureView() !== null

/** The item as the lighter mesh it shows until the one for `level` has loaded, if it has any. */
function silhouetteOf(node: ItemNode, level: VisualLevel, pixels: number): ItemNode | null {
  const mesh = itemTierMesh(node, level, pixels)
  return mesh && mesh.file !== node.asset.src ? mesh.load(node) : null
}

function screenPixels(node: ItemNode, { camera, gl, size }: RootState) {
  const parent = sceneRegistry.nodes.get(node.parentId ?? '')
  parent?.updateWorldMatrix(true, false)
  const { models } = getViewerVisualBudget(gl)
  return models.pixelsOf(itemLoadSphere(node, parent?.matrixWorld), camera, size.height)
}

/** Loads the lighter mesh of an item and holds it until the returned function is called, if usable. */
async function loadSilhouette(far: ItemNode, state: RootState): Promise<(() => void) | null> {
  const url = resolveCdnUrl(far.asset.src)
  if (!url) return null
  const arrived = getViewerVisualBudget(state.gl).models.expectSilhouette()
  const turn = awaitTurn('outlines', far, state)
  const release = retainItemModel(url, itemTierBytes(far, far.asset.src))
  try {
    await turn.ready
    const model = await readItemModel(url, state.gl)
    // Never captured, so a missing texture is no reason to leave the place empty.
    if (!getUnavailableItemAsset(model)) return () => release(model)
    release(model)
  } catch {
    release()
  } finally {
    turn.end()
    arrived()
  }
  return null
}

/** Resolves when the camera wants this item's mesh next. Call `end` once it has loaded. */
function awaitTurn(
  lane: 'outlines' | 'models',
  node: ItemNode,
  { camera, gl }: RootState,
  src = node.asset.src,
) {
  const turn = deferred()
  const parent = sceneRegistry.nodes.get(node.parentId ?? '')?.matrixWorld
  const queue = getViewerVisualBudget(gl)[lane]
  queue.camera ??= camera
  const sphere = itemLoadSphere(node, parent)
  const end = queue.request({ sphere, file: src, id: node.id }, turn.resolve)
  return { ready: turn.promise, end }
}

const Held = ({ until }: { until: Promise<void> }): null => {
  throw until
}

/**
 * Tiers leave an item with lights or controls alone, but a lighter mesh stands in for it: the
 * item is on screen, lit and usable, while the full model waits for its turn. In a scene that is
 * `opening`, an item without a lighter mesh takes its turn among those meshes.
 */
function useStandIn(
  node: ItemNode,
  url: string,
  enabled: boolean,
  opening: boolean,
  markSettled: () => void,
) {
  const get = useThree((state) => state.get)
  const [{ far, waiting }] = useState(() => {
    const waits =
      enabled && !itemVisualUrls(node) && !itemModelConsumers.get(url)?.source && !captureHeld()
    const far = waits ? silhouetteOf(node, 0, Infinity) : null
    return { far, waiting: far ?? (waits && opening ? node : null) }
  })
  const [shown, setShown] = useState<ItemNode | null>(null)
  const [open, setOpen] = useState(!waiting)
  const model = useState(() => deferred())[0]
  const opened = useState(() => deferred())[0]
  useEffect(() => {
    if (!waiting) return
    let live = true
    let turn: ReturnType<typeof awaitTurn> | undefined
    const gone = deferred()
    const start = () => {
      if (live) setOpen(true)
      opened.resolve()
    }
    const load = async () => {
      if (far) {
        const first = silhouetteOf(far, 0, screenPixels(far, get())) ?? far
        const dropFar = await loadSilhouette(first, get())
        void Promise.race([model.promise, gone.promise]).then(() => dropFar?.())
        if (!live) return
        if (dropFar) setShown(first)
      }
      turn = awaitTurn(far ? 'models' : 'outlines', waiting, get())
      await Promise.race([turn.ready, opened.promise])
      if (!live) return turn.end()
      // Loaded here, not by the render: a turn is over before React shows what it brought.
      const release = retainItemModel(url)
      const loaded = await readItemModel(url, get().gl).catch(() => undefined)
      turn.end(start)
      await Promise.race([model.promise, gone.promise])
      release(loaded)
    }
    void load()
    const settle = () => {
      start()
      return Promise.race([model.promise, gone.promise])
    }
    const off = registerVisualOwner(settle, undefined, settle)
    void model.promise.then(off)
    return () => {
      live = false
      turn?.end()
      off()
      gone.resolve()
    }
  }, [far, get, model, opened, url, waiting])
  const markModel = useCallback(() => {
    model.resolve()
    if (shown) releaseFromBatch(node.id)
    markSettled()
  }, [model, shown, markSettled, node.id])
  return {
    held: open ? null : opened.promise,
    markModel,
    view: far ? shown && { ...node, asset: { ...node.asset, src: shown.asset.src } } : node,
  }
}

// ItemGLTFLoader resolves unavailable assets; the boundary catches other render errors.
const ModelWithRetry = ({
  node,
  setSettled,
  events = true,
}: {
  node: ItemNode
  setSettled: (value: boolean) => void
  /** False when a host node (a scripted window or door) owns the pointer events. */
  events?: boolean
}) => {
  const [renderFailed, setRenderFailed] = useState(false)
  const url = resolveCdnUrl(node.asset.src) || ''
  const markSettled = useCallback(() => setSettled(true), [setSettled])

  // Clear before child passive completion effects; a parent passive clear would run after them.
  useLayoutEffect(() => {
    setSettled(false)
  }, [setSettled])

  // While a scene opens, a box the size of a roof hides more than the gap it fills.
  const [opening] = useState(() => Boolean(useScene.getState().hydrationToken))
  const { held, markModel, view } = useStandIn(node, url, events, opening, markSettled)

  useEffect(() => {
    if (!renderFailed) return
    markModel()
    useViewer.getState().reportItemLoadFailure(node.id, url)
    return () => useViewer.getState().clearItemLoadFailure(node.id)
  }, [markModel, node.id, renderFailed, url])

  if (!url)
    return <UnavailableItemModel events={events} markSettled={markSettled} node={node} url={url} />

  return (
    <ErrorBoundary
      fallback={<BrokenItemFallback events={events} node={node} />}
      onError={() => setRenderFailed(true)}
      scope="item-model"
    >
      <Suspense
        fallback={
          view === node ? (
            opening ? null : (
              <PreviewModel node={node} />
            )
          ) : (
            view && <ModelRenderer events={events} markSettled={markSettled} node={view} />
          )
        }
      >
        {held ? (
          <Held until={held} />
        ) : (
          <ModelRenderer events={events} markSettled={markModel} node={node} />
        )}
      </Suspense>
    </ErrorBoundary>
  )
}

function TierModel({
  node,
  urls,
  group,
  setSettled,
}: {
  node: ItemNode
  urls: readonly [string, string | null, string | null]
  group: RefObject<Group>
  setSettled: (value: boolean) => void
}) {
  const engine = useViewerEngine()
  const base = urls[0]
  const get = useThree((state) => state.get)
  const [present, setPresent] = useState<string | null | undefined>()
  const [baseFailed, setBaseFailed] = useState(false)
  const failedSidecars = useRef(new Set<string>()).current
  const tier = useRef<VisualLevel>(0)
  const projection = useRef({ foreground: false, distanceSq: 0, pixels: 0 })
  const bounds = useMemo(() => itemVisualBounds(node), [node])
  const request = useRef<{ src: string | null; promise: Promise<void> } | null>(null)
  const commit = useRef<{ src: string | null; done: () => void } | null>(null)
  const hurry = useRef<(() => void) | null>(null)
  // A lighter mesh is on screen and the finer one waits its turn: nothing is missing meanwhile.
  const standing = useRef(false)
  const change = useCallback(
    (src: string | null) => {
      if (captureHeld()) hurry.current?.()
      if (request.current?.src === src) return request.current.promise
      hurry.current?.()
      standing.current = false
      commit.current?.done()
      commit.current = null
      const ticket = { src, promise: Promise.resolve() }
      request.current = ticket
      const show = (next: string | null) =>
        new Promise<void>((resolve) => {
          commit.current = { src: next, done: resolve }
          setPresent(next)
        })
      ticket.promise = (async () => {
        let turn: ReturnType<typeof awaitTurn> | undefined
        const wait = deferred()
        try {
          if (src) {
            const url = resolveCdnUrl(src)
            if (!url) throw new Error('Unresolved visual artifact')
            // An empty place first gets a lighter mesh, and so does one whose far mesh would read
            // as blocks by now; the mesh it needs then takes its turn.
            const level = src === base ? 0 : tier.current
            const empty = displayed.current === undefined
            const near = !level && displayed.current === latest.current.urls[2]
            const waits = (empty || near) && !captureHeld() && !itemModelConsumers.get(url)?.source
            const far =
              waits && silhouetteOf(node, level, near ? Infinity : screenPixels(node, get()))
            if (far && far.asset.src !== src && far.asset.src !== displayed.current) {
              hurry.current = wait.resolve
              const loading = loadSilhouette(far, get())
              const shown = await Promise.race([loading, wait.promise])
              if (request.current === ticket && shown) await show(far.asset.src)
              void loading.then((dropFar) => dropFar?.())
              if (request.current !== ticket) return
              if (shown) {
                standing.current = true
                turn = awaitTurn('models', node, get(), src)
                await Promise.race([turn.ready, wait.promise])
                if (request.current !== ticket) return
              }
            } else if (waits && empty) {
              hurry.current = wait.resolve
              turn = awaitTurn('outlines', node, get(), src)
              await Promise.race([turn.ready, wait.promise])
              if (request.current !== ticket) return
            }
            const release = retainItemModel(url, itemTierBytes(node, src))
            let model: GLTF | undefined
            try {
              model = await readItemModel(url, get().gl)
              if (turn) await Promise.race([new Promise<void>(turn.end), wait.promise])
              if (
                getUnavailableItemAsset(model) ||
                (src !== base && getItemResourceFailures(model).length)
              )
                throw new Error('Unavailable visual artifact')
              if (request.current !== ticket || displayed.current === src) return
              if (src === base) setBaseFailed(false)
              await show(src)
            } finally {
              release(model)
            }
            return
          }
          if (request.current !== ticket) return
          if (displayed.current === src) return
          await show(src)
        } catch (error) {
          if (request.current === ticket) request.current = null
          throw error
        } finally {
          turn?.end()
          if (request.current === ticket || !request.current) standing.current = false
        }
      })()
      return ticket.promise
    },
    [base, get, node],
  )
  const displayed = useRef<string | null | undefined>(undefined)
  const settled = useCallback(
    (ok: boolean) => {
      setSettled(ok)
      if (ok) {
        // Tier changes are presentation-only. There is no document edit to
        // re-offer a newly mounted mesh (including a return from a null tier).
        if (displayed.current !== present) releaseFromBatch(node.id)
        displayed.current = present
        if (commit.current?.src === present) commit.current?.done()
      }
    },
    [setSettled, present, node.id],
  )
  const markBaseFailedSettled = useCallback(() => setSettled(true), [setSettled])
  const latest = useRef({
    baseFailed,
    engine: engine as TierEngineLike,
    urls,
    lods: node.source?.manifest.lods,
    base,
    change,
    bounds,
    markPending: () => {},
  })
  latest.current.baseFailed = baseFailed
  latest.current.engine = engine as TierEngineLike
  latest.current.urls = urls
  latest.current.lods = node.source?.manifest.lods
  latest.current.base = base
  latest.current.change = change
  latest.current.bounds = bounds

  const triggerChange = useCallback(
    (src: string | null) => {
      return latest.current.change(src).catch(() => {
        const curBase = latest.current.base
        if (src && src !== curBase) {
          failedSidecars.add(src)
          latest.current.markPending()
          get().invalidate()
          return latest.current.change(curBase).catch(() => {
            setBaseFailed(true)
            get().invalidate()
          })
        } else {
          setBaseFailed(true)
          get().invalidate()
        }
      })
    },
    [failedSidecars, get],
  )

  const registration = useMemo<TierModelRegistration>(
    () => ({
      group,
      get bounds() {
        return latest.current.bounds
      },
      get urls() {
        return latest.current.urls
      },
      get lods() {
        return latest.current.lods
      },
      failedSidecars,
      get base() {
        return latest.current.base
      },
      projection: projection.current,
      isActive: () => !latest.current.baseFailed,
      getDisplayed: () =>
        standing.current && !captureHeld() ? request.current?.src : displayed.current,
      // A capture asks again for what is under way, and so waits for it.
      getRequestedSrc: () => (standing.current && captureHeld() ? undefined : request.current?.src),
      getTier: () => tier.current,
      setTier: (level) => {
        tier.current = level
      },
      getEngine: () => latest.current.engine,
      triggerChange,
    }),
    [failedSidecars, group, triggerChange],
  )

  latest.current.markPending = useScheduledTierModel(
    registration,
    node,
    bounds,
    urls,
    baseFailed,
    present,
  ).markPending
  useLayoutEffect(() => {
    setBaseFailed(false)
  }, [base])
  useLayoutEffect(() => {
    const off = registerVisualOwner(
      () => change(base),
      () => get().invalidate(),
    )
    return () => {
      off()
      request.current = null
      commit.current?.done()
    }
  }, [change, base, get])
  useLayoutEffect(() => {
    if (present === null) settled(true)
  }, [present, settled])
  const holder = useRef<Group>(null)
  useLayoutEffect(() => {
    const root = holder.current
    if (!root) return
    linkedVisualSources.set(root, {
      viewer: get,
      templateNodeId: node.id,
      bounds,
      lods: node.source?.manifest.lods,
      hash: (level) => urls[level],
      load: async (src) => {
        const loaded = await loadStaticItem(
          { ...node, asset: { ...node.asset, src } },
          {
            resolve: () => undefined,
            children: [],
            siblings: [],
            parent: null,
            materials: useScene.getState().materials,
            extensions: { 'pascal:viewer': { ...useViewer.getState(), renderer: get().gl } },
          },
        )
        // Compiled placements scale the shared template themselves; a linked copy hangs it as it is.
        loaded?.root.scale.fromArray(node.scale)
        loaded?.root.updateMatrixWorld(true)
        return loaded
      },
    })
    return () => {
      linkedVisualSources.delete(root)
    }
  }, [bounds, get, urls, node])
  const view = useMemo(
    () => (present ? { ...node, asset: { ...node.asset, src: present } } : null),
    [node, present],
  )
  if (baseFailed) {
    const baseUrl = resolveCdnUrl(base) || ''
    return (
      <group ref={holder}>
        <UnavailableItemModel
          events={true}
          markSettled={markBaseFailedSettled}
          node={node}
          url={baseUrl}
        />
      </group>
    )
  }
  return (
    <group ref={holder}>{view ? <ModelWithRetry node={view} setSettled={settled} /> : null}</group>
  )
}

const ItemBody = ({ node }: { node: ItemNode }) => {
  const ref = useRef<Group>(null!)

  useRegistry(node.id, node.type, ref)

  // ItemSystem holds the dirty mark through load or terminal failure, including URL swaps.
  const setSettled = useCallback((value: boolean) => {
    const group = ref.current as (Group & { userData: Record<string, unknown> }) | null
    if (group) group.userData.itemModelSettled = value
  }, [])

  const roomClearPreview =
    (node as ItemNode & { roomClearPreview?: unknown }).roomClearPreview === true

  // Building- and site-hosted transversal assemblies (`shaft`, `structure`, `envelope`) live
  // outside individual LevelNodes: they follow the shared presentation rule for stacked,
  // hide-above cutaways, solo, and exploded modes, sliced to the selected floor's band by a
  // ClippingGroup rather than vanishing whole.
  const levelMode = useViewer((s) => s.levelMode)
  const hideAbove = useViewer((s) => s.hideLevelsAboveSelection)
  const selectedLevelId = useViewer((s) => s.selection.levelId)
  const isTransversal = Boolean(node.transversal)
  // A primitive key keeps storey-height and building edits fresh without re-rendering on
  // unrelated scene changes.
  const presentationKey = useScene((s) => {
    if (!isTransversal) return ''
    const p = resolveTransversalPresentation(node, s.nodes, {
      levelMode,
      hideAbove,
      selectedLevelId,
    })
    return p.visible ? `${p.clipBand?.minY ?? '-'}:${p.clipBand?.maxY ?? '-'}` : 'hidden'
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: presentationKey tracks scene edits read through getState().
  const transversalPresentation = useMemo(
    () =>
      resolveTransversalPresentation(node, useScene.getState().nodes, {
        levelMode,
        hideAbove,
        selectedLevelId,
      }),
    [node, levelMode, hideAbove, selectedLevelId, presentationKey],
  )
  const clipGroup = useMemo(() => {
    if (!isTransversal) return null
    const group = new ClippingGroup()
    group.clippingPlanes = [
      new Plane(new Vector3(0, -1, 0), TRANSVERSAL_CLIP_OPEN),
      new Plane(new Vector3(0, 1, 0), TRANSVERSAL_CLIP_OPEN),
    ]
    group.enabled = false
    group.clipShadows = false
    group.layers.mask = 1 << SCENE_LAYER
    return group
  }, [isTransversal])
  const invalidate = useThree((s) => s.invalidate)

  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return
    if (!clipGroup) {
      delete root.userData.transversalClipGroup
      return
    }
    root.userData.transversalClipGroup = clipGroup
    // Three keeps fragments where normal·p + constant >= 0: plane 0 `(0,-1,0)` keeps
    // y <= maxY, plane 1 `(0,1,0)` keeps y >= minY (world space).
    const band = transversalPresentation.visible ? transversalPresentation.clipBand : null
    const enabled = band !== null && (band.minY !== null || band.maxY !== null)
    clipGroup.clippingPlanes[0]!.constant = band?.maxY ?? TRANSVERSAL_CLIP_OPEN
    clipGroup.clippingPlanes[1]!.constant = band?.minY != null ? -band.minY : TRANSVERSAL_CLIP_OPEN
    clipGroup.enabled = enabled
    clipGroup.clipShadows = false
    clipGroup.layers.mask = enabled ? -1 : 1 << SCENE_LAYER
    invalidate()
  }, [clipGroup, transversalPresentation, invalidate])

  useEffect(() => {
    if (roomClearPreview) setSettled(true)
  }, [roomClearPreview, setSettled])

  const urls = useMemo(() => itemVisualUrls(node), [node])
  const body = roomClearPreview ? (
    <ClearPreviewModel node={node} />
  ) : (
    <>
      {urls ? (
        <TierModel
          group={ref}
          key={JSON.stringify(urls)}
          node={node}
          urls={urls}
          setSettled={setSettled}
        />
      ) : (
        <ModelWithRetry key={node.asset.src ?? 'no-src'} node={node} setSettled={setSettled} />
      )}
      {node.children?.map((childId) => (
        <NodeRenderer key={childId} nodeId={childId as AnyNodeId} />
      ))}
    </>
  )

  return (
    <group
      position={node.position}
      ref={ref}
      rotation={node.rotation}
      visible={node.visible && transversalPresentation.visible}
    >
      {clipGroup ? <primitive object={clipGroup}>{body}</primitive> : body}
    </group>
  )
}

export const ItemRenderer = ({ node: storeNode }: { node: ItemNode }) => {
  const node = useLiveNode(storeNode)
  const content = <ItemBody node={node} />
  if (!node.surfaceBinding && node.blockFaceId && node.parentId) {
    return (
      <BlockFaceHostFrame blockId={node.parentId} faceId={node.blockFaceId}>
        {content}
      </BlockFaceHostFrame>
    )
  }
  if (node.surfaceBinding || !node.roofSegmentId) return content
  return (
    <RoofFaceHostFrame roofFace={node.roofFace} roofSegmentId={node.roofSegmentId}>
      {content}
    </RoofFaceHostFrame>
  )
}

const previewOpacity = smoothstep(0.42, 0.55, positionLocal.y.add(time.mul(-0.2)).mul(10).fract())
const previewMaterialCache = new Map<RenderShading, Material>()

function getPreviewMaterial(shading: RenderShading): Material {
  const cached = previewMaterialCache.get(shading)
  if (cached) return cached

  const material = createDefaultMaterial('#cccccc', 1, shading) as MutableMaterial
  material.depthTest = false
  material.opacityNode = previewOpacity
  material.transparent = true
  material.needsUpdate = true
  previewMaterialCache.set(shading, material)
  return material
}

const PreviewModel = ({ node, invalid }: { node: ItemNode; invalid?: boolean }) => {
  const shading = useViewer((s) => s.shading)
  const isExporting = useViewer((s) => s.isExporting)
  const [w, h, d] = getScaledDimensions(node)
  // Loading placeholder — must never land in an exported GLB.
  if (isExporting) return null
  return (
    <mesh material={invalid ? undefined : getPreviewMaterial(shading)} position-y={h / 2}>
      {invalid && <meshBasicMaterial color="#ef4444" transparent opacity={0.5} />}
      <boxGeometry args={[w, h, d]} />
    </mesh>
  )
}

const LoadedItemPreview = ({ node, invalid }: { node: ItemNode; invalid?: boolean }) => {
  const gltf = useItemGltf(resolveCdnUrl(node.asset.src) || '')
  if (getUnavailableItemAsset(gltf)) return <PreviewModel node={node} invalid={invalid} />
  return (
    <group rotation={node.rotation} scale={node.scale}>
      <Clone
        dispose={null}
        object={gltf.scene}
        inject={
          invalid ? <meshBasicMaterial color="#ef4444" transparent opacity={0.5} /> : undefined
        }
        position={node.asset.offset}
        rotation={node.asset.rotation}
        scale={node.asset.scale || [1, 1, 1]}
      />
    </group>
  )
}

export const ItemPreview = ({ node, invalid }: { node: ItemNode; invalid?: boolean }) => {
  const url = resolveCdnUrl(node.asset.src) || ''
  if (!url) return <PreviewModel node={node} invalid={invalid} />
  return (
    <Suspense fallback={<PreviewModel node={node} invalid={invalid} />}>
      <ErrorBoundary
        fallback={<PreviewModel node={node} invalid={invalid} />}
        scope="item-preview-model"
      >
        <LoadedItemPreview node={node} invalid={invalid} />
      </ErrorBoundary>
    </Suspense>
  )
}

/** The family supplies the resolved parent-space pose; this preview supplies only the model. */
export const SurfaceItemPreview = ({ node, invalid }: { node: ItemNode; invalid?: boolean }) => (
  <ItemPreview node={{ ...node, rotation: [0, 0, 0] }} invalid={invalid} />
)

const ClearPreviewModel = ({ node }: { node: ItemNode }) => {
  const shading = useViewer((s) => s.shading)
  const [w, h, d] = getScaledDimensions(node)
  const material = useMemo(() => {
    const next = createDefaultMaterial('#ef4444', 1, shading) as MutableMaterial
    next.depthTest = false
    next.opacity = 0.35
    next.transparent = true
    next.wireframe = true
    next.needsUpdate = true
    return next
  }, [shading])

  return (
    <mesh material={material} position-y={h / 2}>
      <boxGeometry args={[w, h, d]} />
    </mesh>
  )
}

const ModelRenderer = ({
  node,
  markSettled,
  events,
}: {
  node: ItemNode
  markSettled: () => void
  events: boolean
}) => {
  const gltf = useItemGltf(resolveCdnUrl(node.asset.src) || '')
  const unavailable = getUnavailableItemAsset(gltf)
  if (unavailable) {
    return (
      <UnavailableItemModel
        events={events}
        markSettled={markSettled}
        node={node}
        url={unavailable.url}
      />
    )
  }
  return <LoadedModelRenderer events={events} gltf={gltf} markSettled={markSettled} node={node} />
}

const LoadedModelRenderer = ({
  gltf: { scene, nodes, animations: sourceClips, userData },
  node,
  markSettled,
  events,
}: {
  gltf: LoadedItemGltf
  node: ItemNode
  markSettled: () => void
  events: boolean
}) => {
  const ref = useRef<Group>(null!)

  if (nodes.cutout) {
    nodes.cutout.visible = false
  }

  // Own the static hierarchy so consolidation never reparents loader-cache objects or
  // React-managed Clone children. Skins keep Drei's skeleton-aware clone path.
  const { staticScene, animations } = useMemo(() => {
    let hasSkin = false
    scene.traverse((object) => {
      if ('isSkinnedMesh' in object) hasSkin = true
    })
    const staticScene = hasSkin ? null : scene.clone()
    return {
      staticScene,
      animations: staticScene ? clipsForClone(scene, staticScene, sourceClips) : sourceClips,
    }
  }, [scene, sourceClips])

  // Mounting past the suspense gate means the GLB resolved — the item's build
  // work is done (`ItemSystem` may clear its dirty mark, scene-ready may fire).
  useEffect(() => {
    // Wall geometry observations need to know about clips even while playback is idle.
    const group = sceneRegistry.nodes.get(node.id)
    if (group) {
      group.userData.itemHasAnimations = animations.length > 0
      group.traverse((child) => {
        child.userData.ambientMotion = animations.length > 0
      })
    }
    const failedResources = getItemResourceFailures({ userData })
    if (failedResources.length)
      useViewer.getState().reportItemLoadFailure(node.id, failedResources[0]!)
    markSettled()
    if (failedResources.length) return () => useViewer.getState().clearItemLoadFailure(node.id)
  }, [markSettled, node.id, animations, userData])
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const planarReflections = useViewer(
    (s) => s.renderQuality === 'high' || s.renderQuality === 'ultra',
  )
  const daylightAtmosphere = useSyncExternalStore(
    subscribeActiveDaylightAtmosphere,
    getActiveDaylightAtmosphere,
    getActiveDaylightAtmosphere,
  )
  // Only the scene materials this item resolves. Subscribed to the whole record, every item
  // re-resolved its materials and left the node batch whenever any one material was edited.
  const materialSources = useMemo(() => itemMaterialSources(scene), [scene])
  const sceneMaterialIds = useScene(
    useShallow((s) => itemSceneMaterialIds(node.slots, materialSources, s.materials)),
  )
  const sceneMaterials = useScene(
    useShallow((s) => pickSceneMaterials(s.materials, sceneMaterialIds)),
  ) as SceneMaterials
  // The node batch reads these to tell which members an edited material reaches: the refs a
  // model curates are on no node.
  useEffect(() => {
    const group = sceneRegistry.nodes.get(node.id)
    if (!group) return
    group.userData.sceneMaterialIds = sceneMaterialIds
    return () => {
      if (group.userData.sceneMaterialIds === sceneMaterialIds)
        delete group.userData.sceneMaterialIds
    }
  }, [node.id, sceneMaterialIds])
  const canRegisterLights = canRegisterItemLight(node.metadata)

  const handlers = useNodeEvents(node, 'item')
  const { interactive } = node.asset
  const lit = Boolean(interactive?.effects.some((effect) => effect.kind === 'light'))

  useEffect(() => {
    if (!node.parentId) return
    useScene.getState().markDirty(node.parentId as AnyNodeId)
  }, [node.parentId])

  // Another scene is loaded with the switches as they come.
  const unset = useInteractive((state) => !(node.id in state.items))
  useEffect(() => {
    if (unset && interactive) useInteractive.getState().initItem(node.id, interactive)
  }, [node.id, unset, interactive])

  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return

    const meshEntries: { mesh: Mesh; captured: CapturedItemMaterialData }[] = []

    root.traverse((child) => {
      if (!(child as Mesh).isMesh) return

      const mesh = child as Mesh
      // `cutout` drives wall openings, `collider` the walkthrough; neither renders.
      const name = typeof mesh.userData.name === 'string' ? mesh.userData.name : mesh.name
      const helper = isCutterName(name) || name === 'collider'
      if (helper) child.visible = false

      const captured = captureItemMeshMaterials(mesh)
      if (!helper) meshEntries.push({ mesh, captured })
    })

    const exteriorGlazing = isItemExteriorGlazing(node)
    const materialOptions = {
      flatProxy: usesFarSidecar(node),
      colorPreset,
      exteriorGlazing,
      nodeSlots: node.slots,
      sceneMaterials,
      shading,
      textures,
    }

    const waterReflectors: AttachedWaterReflector[] = []
    const clampedGeometries: ClampedGeometry[] = []
    const waterWorldBox = new Box3()
    const waterWorldSize = new Vector3()
    const canAttachWaterReflector =
      shading === 'rendered' && planarReflections && daylightAtmosphere !== null

    const attachWaterReflectorIfEligible = (
      mesh: Mesh,
      slotId: string | null,
      resolvedMaterial: Material,
    ): Material => {
      if (!canAttachWaterReflector || slotId !== 'water' || !resolvedMaterial.transparent) {
        return resolvedMaterial
      }
      mesh.updateWorldMatrix(true, false)
      waterWorldBox.setFromObject(mesh)
      waterWorldBox.getSize(waterWorldSize)
      if (waterWorldSize.x * waterWorldSize.z < 1) {
        return resolvedMaterial
      }
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
      const topLocalY = mesh.geometry.boundingBox?.max.y ?? 0
      const attached = createWaterReflectorMaterial({
        source: resolvedMaterial,
        mesh,
        topLocalY,
      })
      waterReflectors.push(attached)
      return attached.material
    }

    for (const { mesh, captured } of meshEntries) {
      let hasLegacyGlass = false

      if (isCapturedMaterialArray(captured)) {
        const nextMaterials = captured.authoredMaterials.map((authoredMaterial, index) => {
          const slotId = captured.slotIds[index] ?? null
          const resolved = resolveItemMaterial(
            authoredMaterial,
            slotId,
            captured.curatedRefs[index],
            materialOptions,
          )
          return attachWaterReflectorIfEligible(mesh, slotId, resolved)
        })
        mesh.material = nextMaterials
        hasLegacyGlass = nextMaterials.some(isLegacyGlassMaterial)
        const clamped = clampGeometryGroups(mesh, nextMaterials.length)
        if (clamped) clampedGeometries.push(clamped)
      } else {
        const nextMaterial = resolveItemMaterial(
          captured.authoredMaterials,
          captured.slotIds,
          captured.curatedRefs,
          materialOptions,
        )
        const appliedMaterial = attachWaterReflectorIfEligible(mesh, captured.slotIds, nextMaterial)
        mesh.material = appliedMaterial
        hasLegacyGlass = isLegacyGlassMaterial(appliedMaterial)
      }

      mesh.castShadow = materialCastsShadow(mesh.material)
      mesh.receiveShadow = !hasLegacyGlass
    }
    const restore = staticScene && mergeItemParts(root, meshEntries, animations)
    // Register the final static bulbs before the daylight scan can install a
    // private switch material. The feed continues to own the actual switches.
    const lamps: (() => void)[] = []
    if (staticScene && !animations.length && canRegisterLights && lit) {
      root.traverse((child) => {
        const mesh = child as Mesh
        if (!isStaticBulb(mesh) || RenderCompiler.managedEmitter(mesh)) return
        lamps.push(RenderCompiler.retainLamp(mesh))
      })
    }
    notifyRoomMaterialsChanged(root)
    return () => {
      for (const release of lamps) release()
      if (restore) {
        releaseFromBatch(node.id)
        restore()
      }
      for (const { mesh, original, clone } of clampedGeometries) {
        if (mesh.geometry === clone) mesh.geometry = original
        clone.dispose()
      }
      for (const attached of waterReflectors) attached.dispose()
    }
  }, [
    staticScene,
    animations,
    node.id,
    shading,
    textures,
    colorPreset,
    node.slots,
    node.metadata?.exteriorGlazing,
    canRegisterLights,
    lit,
    node.asset.category,
    node.transversal,
    sceneMaterials,
    planarReflections,
    daylightAtmosphere,
  ])

  const animEffect =
    interactive?.effects.find((e): e is AnimationEffect => e.kind === 'animation') ?? null
  const lightEffects =
    interactive?.effects.filter((e): e is LightEffect => e.kind === 'light') ?? []

  // Expose this item's clips to the GLB bake: the GLB owns them and they are
  // not in the scene graph, so the export can't find them without this
  // registry. A catalog item bakes its ambient clip (a fan's spin); an
  // authored object bakes every clip, its opening played once.
  const scripted = Boolean(node.source)
  useEffect(() => {
    const entries = scripted
      ? animations.map((clip) => ({
          clip,
          loop: clip.name !== 'open' && clip.name !== 'close',
          name: clip.name,
        }))
      : (() => {
          const clipName = animEffect ? (animEffect.clips.on ?? animEffect.clips.loop) : undefined
          const clip = clipName ? animations.find((c) => c.name === clipName) : undefined
          return clip ? [{ clip, loop: true, name: 'loop' }] : []
        })()
    if (entries.length === 0) return
    itemClipRegistry.set(node.id, entries)
    return () => {
      itemClipRegistry.delete(node.id)
    }
  }, [node.id, animEffect, animations, scripted])

  // useGLTF caches scenes, and Clone shares child geometry/material references.
  // Undo can unmount one item while another clone of the same asset still needs them.
  return (
    <>
      <group scale={node.scale}>
        {staticScene ? (
          <primitive
            object={staticScene}
            dispose={null}
            ref={ref}
            position={node.asset.offset}
            rotation={node.asset.rotation}
            scale={node.asset.scale || [1, 1, 1]}
            {...(events ? handlers : {})}
          />
        ) : (
          <Clone
            dispose={null}
            object={scene}
            position={node.asset.offset}
            ref={ref}
            rotation={node.asset.rotation}
            scale={node.asset.scale || [1, 1, 1]}
            {...(events ? handlers : {})}
          />
        )}
      </group>
      {animations.length > 0 && scripted && interactive && (
        <ScriptedAnimations
          animations={animations}
          interactive={interactive}
          nodeId={node.id}
          rootRef={ref}
        />
      )}
      {animations.length > 0 && !scripted && (
        <ItemAnimation
          animations={animations}
          animEffect={animEffect}
          interactive={interactive ?? null}
          nodeId={node.id}
          rootRef={ref}
        />
      )}
      {lightEffects.map((effect, i) => (
        <ItemLightRegistrar
          effect={effect}
          index={i}
          interactive={interactive!}
          key={i}
          nodeId={node.id}
          canRegister={canRegisterLights}
          localScale={scripted ? node.scale : undefined}
        />
      ))}
    </>
  )
}

const ItemAnimation = ({
  nodeId,
  animEffect,
  interactive,
  animations,
  rootRef,
}: {
  nodeId: AnyNodeId
  animEffect: AnimationEffect | null
  interactive: Interactive | null
  animations: AnimationClip[]
  rootRef: RefObject<Group>
}) => {
  const { actions } = useAnimations(animations, rootRef)
  const activeClipRef = useRef<string | null>(null)
  const fadingOutRef = useRef<AnimationAction | null>(null)

  useEffect(() => {
    return () => {
      setItemAnimationActive(nodeId, false)
    }
  }, [nodeId])

  // Reactive: derive target clip name — only re-renders when the clip name itself changes
  const targetClip = useInteractive((s) => {
    const values = s.items[nodeId]?.controlValues
    if (!animEffect) return animations[0]?.name ?? null
    const toggleIndex = interactive!.controls.findIndex((c) => c.kind === 'toggle')
    const isOn = toggleIndex >= 0 ? Boolean(values?.[toggleIndex]) : false
    return isOn
      ? (animEffect.clips.on ?? null)
      : (animEffect.clips.off ?? animEffect.clips.loop ?? null)
  })

  // When target clip changes: kick off the transition
  useEffect(() => {
    // Cancel any ongoing fade-out immediately
    if (fadingOutRef.current) {
      fadingOutRef.current.timeScale = 0
      fadingOutRef.current = null
    }
    // Move current clip to fade-out
    if (activeClipRef.current && activeClipRef.current !== targetClip) {
      const old = actions[activeClipRef.current]
      if (old?.isRunning()) fadingOutRef.current = old
    }
    // Start new clip at timeScale 0.01 (as 0 would cause isRunning to be false and thus not play at all), then fade in to 1
    activeClipRef.current = targetClip
    if (targetClip) {
      const next = actions[targetClip]
      if (next) {
        next.timeScale = 0.01
        setItemAnimationActive(nodeId, true)
        next.play()
      }
    }
  }, [targetClip, actions, nodeId])

  // The effect's sound, heard while its clip actually plays: the `on` clip, or the `loop` that runs
  // while the toggle is off. Never the `off` clip, nor a door's open-close, nor a clip the model
  // lacks.
  const sound = animEffect && animEffect.mode !== 'open-close' ? animEffect.sound : undefined
  useEffect(() => {
    if (!sound || !targetClip || !animEffect) return
    if (targetClip !== animEffect.clips.on && targetClip !== animEffect.clips.loop) return
    const action = actions[targetClip]
    const object = rootRef.current
    if (!action || !object) return
    return registerSoundEmitter(`${nodeId}:${targetClip}`, {
      sound,
      object,
      // Follows the clip's fade in and out.
      level: () => (action.isRunning() ? action.timeScale : 0),
      // Read when heard: the item may have moved to another level meanwhile.
      levelId: () => findLevelAncestorId(nodeId as AnyNodeId, useScene.getState().nodes),
    })
  }, [sound, targetClip, animEffect, actions, rootRef, nodeId])

  // useFrame: only lerping — no logic
  useFrame((_, delta) => {
    if (fadingOutRef.current) {
      const action = fadingOutRef.current
      action.timeScale = MathUtils.lerp(action.timeScale, 0, Math.min(delta * 5, 1))
      if (action.timeScale < 0.01) {
        action.timeScale = 0
        fadingOutRef.current = null
      }
    }
    if (activeClipRef.current) {
      const action = actions[activeClipRef.current]
      if (action?.isRunning() && action.timeScale < 1) {
        action.timeScale = MathUtils.lerp(action.timeScale, 1, Math.min(delta * 5, 1))
        if (1 - action.timeScale < 0.01) action.timeScale = 1
      }
    }
    const activeAction = activeClipRef.current ? actions[activeClipRef.current] : null
    const running = Boolean(
      (fadingOutRef.current &&
        fadingOutRef.current.isRunning() &&
        fadingOutRef.current.timeScale !== 0) ||
        (activeAction && activeAction.isRunning() && activeAction.timeScale !== 0),
    )
    setItemAnimationActive(nodeId, running)
  })

  return null
}

/** An authored object's clips, played through the shared `ScriptedClips`. */
const ScriptedAnimations = ({
  nodeId,
  interactive,
  animations,
  rootRef,
}: {
  nodeId: AnyNodeId
  interactive: Interactive
  animations: AnimationClip[]
  rootRef: RefObject<Group>
}) => {
  const actions = useClipActions(animations, rootRef, nodeId)
  const onPlay = useCallback(() => setItemAnimationActive(nodeId, true), [nodeId])
  return (
    <ScriptedClips onPlay={onPlay} actions={actions} interactive={interactive} nodeId={nodeId} />
  )
}

const ItemLightRegistrar = ({
  nodeId,
  effect,
  interactive,
  index,
  canRegister,
  localScale,
}: {
  nodeId: AnyNodeId
  effect: LightEffect
  interactive: Interactive
  index: number
  canRegister: boolean
  localScale?: [number, number, number]
}) => {
  useEffect(() => {
    if (!canRegister) return
    const key = `${nodeId}:${index}`
    useItemLightPool
      .getState()
      .register(catalogLightSource(key, nodeId, effect, interactive, localScale))
    return () => useItemLightPool.getState().unregister(key)
  }, [nodeId, index, effect, interactive, canRegister, localScale])

  return null
}

/**
 * An artifact rendered through the item's model path (GLB, paint slots,
 * clips, lights, load settling) for a node that is not an item: a window or
 * door built from a script. `view` is that node seen as an item; the host
 * node keeps its own registry entry and pointer events.
 */
export const ScriptedModel = ({
  view,
  setSettled,
}: {
  view: ItemNode
  setSettled: (value: boolean) => void
}) => <ModelWithRetry events={false} key={view.asset.src} node={view} setSettled={setSettled} />

export default ItemRenderer

// Re-entering either side of a tier boundary should reuse the same GLTF
// attributes. All representations share one bounded idle budget.
function itemTierBytes({ source, asset }: ItemNode, src: string) {
  if (!source && asset.visualLods) {
    const { base, mid, far } = asset.visualLods
    for (const tier of [base, mid, far]) {
      if (tier && src === (tier.url ?? (tier.hash && artifactUrl(tier.hash))))
        return tier.geometryBytes
    }
    return
  }
  const lods = source?.manifest.lods
  if (!lods || !source) return
  if (src === artifactUrl(source.artifact)) return lods.lod0.geometryBytes
  for (const tier of [lods.lod1, lods.lod2]) {
    if (tier?.kind === 'mesh' && src === artifactUrl(tier.artifact)) return tier.cost.geometryBytes
  }
}

const unusedTiers = new UnusedModels(64 * 1024 * 1024)
function modelTextureBytes(source: GLTF) {
  const textures = new Set<Texture>()
  source.scene.traverse((obj) => {
    const mesh = obj as Mesh
    if (!mesh.isMesh) return
    for (const material of [mesh.material].flat())
      for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value)
  })
  let bytes = 0
  for (const tex of textures) {
    const image = tex.image as { width?: number; height?: number } | null
    bytes += (image?.width ?? 0) * (image?.height ?? 0) * 6
  }
  return bytes
}

const itemModelConsumers = new Map<
  string,
  { count: number; tierBytes?: number; source?: GLTF; timer?: ReturnType<typeof setTimeout> }
>()

function retainItemModel(url: string, tierBytes?: number): (source?: GLTF) => void {
  unusedTiers.take(url)
  let entry = itemModelConsumers.get(url)
  if (!entry) {
    entry = { count: 0 }
    itemModelConsumers.set(url, entry)
  }
  if (tierBytes !== undefined) entry.tierBytes = tierBytes
  if (entry.timer) clearTimeout(entry.timer)
  entry.count++
  let released = false
  return (source) => {
    if (released) return
    released = true
    if (source) entry.source = source
    if (--entry.count) return
    entry.timer = setTimeout(() => {
      if (entry.count || itemModelConsumers.get(url) !== entry) return
      const dispose = () => {
        itemModelConsumers.delete(url)
        useLoader.clear(ItemGLTFLoader, url)
        const resources = new Set<{ dispose(): void }>()
        entry.source?.scene.traverse((object) => {
          const mesh = object as Mesh
          if (!mesh.isMesh) return
          resources.add(mesh.geometry)
          for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
            resources.add(material)
            for (const value of Object.values(material))
              if (value instanceof Texture) resources.add(value)
          }
        })
        for (const resource of resources) resource.dispose()
      }
      if (entry.tierBytes !== undefined && entry.source)
        unusedTiers.hold(url, entry.tierBytes + modelTextureBytes(entry.source), dispose)
      else dispose()
    }, 0)
  }
}

/** Models the compiler could not use, kept loaded until the renderer that draws them has mounted. */
const handedOver = new Map<string, () => void>()
/** Only for a renderer that never comes, as when the item was deleted meanwhile. */
const HAND_OVER_MS = 30_000

function handOver(url: string, release: () => void): void {
  handedOver.get(url)?.()
  const done = () => {
    clearTimeout(timer)
    if (handedOver.get(url) === done) handedOver.delete(url)
    release()
  }
  const timer = setTimeout(done, HAND_OVER_MS)
  handedOver.set(url, done)
}

// R3F's loader is a Suspense cache read (no React dispatcher). Await the same
// thrown promise outside React so fallback and compiler loads share one source.
async function readItemModel(url: string, renderer: unknown): Promise<GLTF> {
  const read = useLoader
  for (;;) {
    try {
      return read(ItemGLTFLoader, url, (loader) => configureItemModelLoader(loader, renderer))
    } catch (pending) {
      if (!pending || typeof (pending as Promise<unknown>).then !== 'function') throw pending
      await pending
    }
  }
}

/** Shared GLB source; static primitives and catalog/script LOD tiers enter compiler pages. */
export async function loadCompiledItem(
  node: ItemNode,
  ctx: GeometryContext,
): Promise<{ root: Object3D; release: () => void } | null> {
  return loadStaticItem(node, ctx)
}

async function loadStaticItem(node: ItemNode, ctx: GeometryContext) {
  const appearance = ctx.extensions?.['pascal:viewer'] as {
    renderer: unknown
    shading: RenderShading
    textures: boolean
    colorPreset: ColorPreset
  }
  const url = resolveCdnUrl(node.asset.src)
  if (!url) return null
  const release = retainItemModel(url, itemTierBytes(node, node.asset.src))
  let gltf: GLTF
  try {
    gltf = await readItemModel(url, appearance.renderer)
  } catch (error) {
    release()
    throw error
  }
  // Let go at once, it was loaded a second time for the renderer, with every retry of a failing one.
  const reject = () => {
    handOver(url, () => release(gltf))
    return null
  }
  try {
    if (
      gltf.animations.length ||
      getUnavailableItemAsset(gltf) ||
      getItemResourceFailures(gltf).length
    )
      return reject()
    let unsupported = false
    gltf.scene.traverse((object) => {
      const mesh = object as Mesh & { isSkinnedMesh?: boolean }
      const name = typeof object.userData.name === 'string' ? object.userData.name : object.name
      if (isCutterName(name)) unsupported = true
      if (mesh.isSkinnedMesh || mesh.morphTargetInfluences?.length) unsupported = true
      if (mesh.isMesh && Array.isArray(mesh.material)) {
        const materialCount = mesh.material.length
        const count = mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position').count
        if (
          mesh.geometry.groups.some(
            (group) =>
              (group.materialIndex ?? 0) >= materialCount ||
              group.start < 0 ||
              group.start + group.count > count,
          )
        )
          unsupported = true
      }
    })
    if (unsupported) return reject()
    stampItemTextureReferences(gltf as LoadedItemGltf, url)
    const root = new ThreeGroup()
    const asset = new ThreeGroup()
    asset.position.fromArray(node.asset.offset ?? [0, 0, 0])
    asset.rotation.fromArray([...(node.asset.rotation ?? [0, 0, 0]), 'XYZ'])
    asset.scale.fromArray(node.asset.scale ?? [1, 1, 1])
    root.add(asset)
    const scene = gltf.scene.clone(true)
    asset.add(scene)
    const sources: ItemMaterialSource[] = []
    scene.traverse((object) => {
      const mesh = object as Mesh
      if (!mesh.isMesh) return
      const name = typeof mesh.userData.name === 'string' ? mesh.userData.name : mesh.name
      if (isCutterName(name) || name === 'collider') {
        mesh.visible = false
        return
      }
      const authored = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      const slots = authored.map(getAuthoredSlotId)
      const exteriorGlazing = isItemExteriorGlazing(node)
      const materials = authored.map((material, index) => {
        const curatedRef = curatedRefFromMaterial(material)
        sources.push({ slotId: slots[index]!, curatedRef })
        return resolveItemMaterial(material, slots[index]!, curatedRef, {
          ...appearance,
          flatProxy: usesFarSidecar(node),
          exteriorGlazing,
          nodeSlots: node.slots,
          sceneMaterials: ctx.materials ?? {},
        })
      })
      mesh.material = Array.isArray(mesh.material) ? materials : materials[0]!
      mesh.userData = { ...mesh.userData, slotId: slots }
      mesh.castShadow = materialCastsShadow(mesh.material)
      mesh.receiveShadow = !materials.some(isLegacyGlassMaterial)
    })
    // The refs a model curates are on no node: its compiler dependencies are read from here.
    root.userData.pascalSceneMaterialIds = itemSceneMaterialIds(
      node.slots,
      sources,
      ctx.materials ?? {},
    )
    root.updateMatrixWorld(true)
    return { root, release: () => release(gltf) }
  } catch (error) {
    release(gltf)
    throw error
  }
}
