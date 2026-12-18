'use client'

import {
  type AnimationEffect,
  type AnyNodeId,
  artifactUrl,
  deriveSlotId,
  type GeometryContext,
  getScaledDimensions,
  type Interactive,
  type ItemNode,
  isCutterName,
  isSlotMaterialName,
  itemClipRegistry,
  LIBRARY_MATERIAL_REF_PREFIX,
  type LightEffect,
  SCENE_MATERIAL_REF_PREFIX,
  sceneRegistry,
  toLibraryMaterialRef,
  useInteractive,
  useLiveNode,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import { proceduralSlotColor } from '@pascal-app/core/procedural-items'
import {
  type ColorPreset,
  catalogLightSource,
  configureKtx2Support,
  createDefaultMaterial,
  createSurfaceRoleMaterial,
  ErrorBoundary,
  getViewerConfig,
  glassMaterial,
  itemVisualBounds,
  lod0Locked,
  materialCastsShadow,
  NodeRenderer,
  notifyRoomMaterialsChanged,
  projectedLevel,
  type RenderShading,
  registerVisualOwner,
  resolveCdnUrl,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
  ScriptedClips,
  stampPascalTextureRef,
  useClipActions,
  useItemLightPool,
  useNodeEvents,
  useViewer,
  type VisualLevel,
  visualArtifact,
} from '@pascal-app/viewer'
import { useAnimations } from '@react-three/drei'
import { Clone } from '@react-three/drei/core/Clone'
import { useFrame, useLoader, useThree } from '@react-three/fiber'
import {
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { AnimationAction, AnimationClip, Group, Material, Mesh, Object3D } from 'three'
import { MathUtils, Texture, Group as ThreeGroup } from 'three'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { positionLocal, smoothstep, time } from 'three/tsl'
import { BlockFaceHostFrame } from '../shared/block-face-host'
import { canRegisterItemLight } from '../shared/item-light-placement'
import { RoofFaceHostFrame } from '../shared/roof-face-host'
import {
  cancelItemModelLoad,
  getItemResourceFailures,
  getUnavailableItemAsset,
  ItemGLTFLoader,
} from './model-loader'
import { UnusedModels } from './unused-models'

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

const captureItemMeshMaterials = (mesh: Mesh): CapturedItemMaterialData => {
  const userData = mesh.userData as ItemMeshUserData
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

const isCapturedMaterialArray = (
  captured: CapturedItemMaterialData,
): captured is CapturedMultiItemMaterialData => Array.isArray(captured.authoredMaterials)

const isLegacyGlassMaterial = (material: Material): boolean =>
  material === glassMaterial || material.name.toLowerCase() === 'glass'

const clampGeometryGroups = (mesh: Mesh, matCount: number): void => {
  if (mesh.geometry.groups.length === 0) return

  const needsClamp = mesh.geometry.groups.some(
    (group) => group.materialIndex !== undefined && group.materialIndex >= matCount,
  )
  if (!needsClamp) return

  mesh.geometry = mesh.geometry.clone()
  for (const group of mesh.geometry.groups) {
    if (group.materialIndex !== undefined && group.materialIndex >= matCount) {
      group.materialIndex = 0
    }
  }
}

function usesFarSidecar(node: ItemNode) {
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
    nodeSlots,
    sceneMaterials,
    shading,
    textures,
  }: {
    flatProxy: boolean
    colorPreset: ColorPreset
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
    if (override) return override
    const curated = resolveMaterialRef(curatedRef, sceneMaterials, shading)
    if (curated) return curated
    return authoredMaterial
  }
  // Colored (textures on): show the item's real authored material — its
  // textures, vertex colours, and default colours — for every item, not just
  // slot-authored ones (no more strip-to-clay default).
  return authoredMaterial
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

/**
 * Expected network and malformed nonbinary JSON failures resolve through
 * ItemGLTFLoader as an unavailable scene so they never become React render
 * errors. Other parser and renderer failures still reach this boundary.
 */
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

  useEffect(() => {
    if (!renderFailed) return
    markSettled()
    useViewer.getState().reportItemLoadFailure(node.id, url)
    return () => useViewer.getState().clearItemLoadFailure(node.id)
  }, [markSettled, node.id, renderFailed, url])

  if (!url)
    return <UnavailableItemModel events={events} markSettled={markSettled} node={node} url={url} />

  return (
    <ErrorBoundary
      fallback={<BrokenItemFallback events={events} node={node} />}
      onError={() => setRenderFailed(true)}
      scope="item-model"
    >
      <Suspense fallback={<PreviewModel node={node} />}>
        <ModelRenderer events={events} markSettled={markSettled} node={node} />
      </Suspense>
    </ErrorBoundary>
  )
}

function TierModel({
  node,
  group,
  setSettled,
}: {
  node: ItemNode
  group: RefObject<Group>
  setSettled: (value: boolean) => void
}) {
  const source = node.source!
  const lods = source.manifest.lods!
  const get = useThree((state) => state.get)
  const [present, setPresent] = useState<string | null | undefined>()
  const [baseFailed, setBaseFailed] = useState(false)
  const failedSidecars = useRef(new Set<string>()).current
  const tier = useRef<VisualLevel>(0)
  const bounds = useMemo(() => itemVisualBounds(node), [node])
  const request = useRef<{ hash: string | null; promise: Promise<void> } | null>(null)
  const commit = useRef<{ hash: string | null; done: () => void } | null>(null)
  const change = useCallback(
    (hash: string | null) => {
      if (request.current?.hash === hash) return request.current.promise
      commit.current?.done()
      commit.current = null
      const ticket = { hash, promise: Promise.resolve() }
      request.current = ticket
      ticket.promise = (async () => {
        try {
          if (hash) {
            const url = resolveCdnUrl(artifactUrl(hash))
            if (!url) throw new Error('Unresolved visual artifact')
            const release = retainItemModel(
              url,
              hash === source.artifact ? lods.lod0.geometryBytes : undefined,
            )
            let model: GLTF | undefined
            try {
              model = await readItemModel(url, get().gl)
              if (getUnavailableItemAsset(model)) throw new Error('Unavailable visual artifact')
              if (request.current !== ticket || displayed.current === hash) return
              if (hash === source.artifact) setBaseFailed(false)
              await new Promise<void>((resolve) => {
                commit.current = { hash, done: resolve }
                setPresent(hash)
              })
            } finally {
              release(model)
            }
            return
          }
          if (request.current !== ticket) return
          if (displayed.current === hash) return
          await new Promise<void>((resolve) => {
            commit.current = { hash, done: resolve }
            setPresent(hash)
          })
        } catch (error) {
          if (request.current === ticket) request.current = null
          throw error
        }
      })()
      return ticket.promise
    },
    [get, source.artifact, lods],
  )
  const displayed = useRef<string | null | undefined>(undefined)
  const settled = useCallback(
    (ok: boolean) => {
      setSettled(ok)
      if (ok) {
        displayed.current = present
        if (commit.current?.hash === present) commit.current?.done()
      }
    },
    [setSettled, present],
  )
  const markBaseFailedSettled = useCallback(() => setSettled(true), [setSettled])
  const select = () => {
    if (!group.current || baseFailed) return
    const { camera, size } = get()
    group.current.updateWorldMatrix(true, false)
    const level = lod0Locked()
      ? 0
      : projectedLevel(bounds, group.current.matrixWorld, camera, size.height, tier.current)
    tier.current = level
    const desired = visualArtifact(lods, source.artifact, level)
    const hash = desired && failedSidecars.has(desired) ? source.artifact : desired
    void change(hash).catch(() => {
      if (hash && hash !== source.artifact) {
        failedSidecars.add(hash)
        void change(source.artifact).catch(() => setBaseFailed(true))
      } else {
        setBaseFailed(true)
      }
    })
  }
  useFrame(select)
  useLayoutEffect(() => {
    setBaseFailed(false)
  }, [source.artifact])
  useLayoutEffect(() => {
    const off = registerVisualOwner(
      () => change(source.artifact),
      () => get().invalidate(),
    )
    return () => {
      off()
      request.current = null
      commit.current?.done()
    }
  }, [change, source.artifact, get])
  useLayoutEffect(() => {
    if (present === null) settled(true)
  }, [present, settled])
  const view = useMemo(
    () => (present ? { ...node, asset: { ...node.asset, src: artifactUrl(present) } } : null),
    [node, present],
  )
  if (baseFailed) {
    const baseUrl = resolveCdnUrl(artifactUrl(source.artifact)) || ''
    return (
      <group>
        <UnavailableItemModel
          events={true}
          markSettled={markBaseFailedSettled}
          node={node}
          url={baseUrl}
        />
      </group>
    )
  }
  return <group>{view ? <ModelWithRetry node={view} setSettled={settled} /> : null}</group>
}

const ItemBody = ({ node }: { node: ItemNode }) => {
  const ref = useRef<Group>(null!)

  useRegistry(node.id, node.type, ref)

  // "Settled" = the model resolved, terminally failed (skipped), or was never
  // expected. `ItemSystem` holds the dirty mark until then, so scene-ready
  // (and headless bakes) wait for real item content instead of exporting the
  // loading placeholder. A model swap un-settles (ModelWithRetry's mount
  // effect via its URL key) so the replacement load is awaited too.
  const setSettled = useCallback((value: boolean) => {
    const group = ref.current as (Group & { userData: Record<string, unknown> }) | null
    if (group) group.userData.itemModelSettled = value
  }, [])

  const roomClearPreview =
    (node as ItemNode & { roomClearPreview?: unknown }).roomClearPreview === true

  useEffect(() => {
    if (roomClearPreview) setSettled(true)
  }, [roomClearPreview, setSettled])

  return (
    <group position={node.position} ref={ref} rotation={node.rotation} visible={node.visible}>
      {roomClearPreview ? (
        <ClearPreviewModel node={node} />
      ) : (
        <>
          {node.source?.manifest.lods &&
          !node.source.manifest.animations.length &&
          !node.source.manifest.lights.length &&
          !node.source.manifest.cutout &&
          !node.source.manifest.collider &&
          !node.asset.interactive ? (
            <TierModel group={ref} node={node} setSettled={setSettled} />
          ) : (
            <ModelWithRetry key={node.asset.src ?? 'no-src'} node={node} setSettled={setSettled} />
          )}
          {node.children?.map((childId) => (
            <NodeRenderer key={childId} nodeId={childId as AnyNodeId} />
          ))}
        </>
      )}
    </group>
  )
}

export const ItemRenderer = ({ node: storeNode }: { node: ItemNode }) => {
  const node = useLiveNode(storeNode)
  const content = <ItemBody node={node} />
  // A floor-exit override is still mounted beneath the stored block until commit.
  const faceNode =
    node.parentId !== storeNode.parentId &&
    useScene.getState().nodes[node.parentId as AnyNodeId]?.type === 'level' &&
    useScene.getState().nodes[storeNode.parentId as AnyNodeId]?.type === 'block'
      ? storeNode
      : node
  if (!faceNode.surfaceBinding && faceNode.blockFaceId && faceNode.parentId) {
    return (
      <BlockFaceHostFrame blockId={faceNode.parentId} faceId={faceNode.blockFaceId}>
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
  gltf: { scene, nodes, animations, userData },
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

  // Mounting past the suspense gate means the GLB resolved — the item's build
  // work is done (`ItemSystem` may clear its dirty mark, scene-ready may fire).
  useEffect(() => {
    // Clip presence, not just the effect path: with no animEffect,
    // <ItemAnimation> still autoplays the first clip, and the node batch must
    // keep such items out of static batches (shared/node-batch/candidates).
    const group = sceneRegistry.nodes.get(node.id)
    if (group) group.userData.itemHasAnimations = animations.length > 0
    const failedResources = getItemResourceFailures({ userData })
    if (failedResources.length)
      useViewer.getState().reportItemLoadFailure(node.id, failedResources[0]!)
    markSettled()
    if (failedResources.length) return () => useViewer.getState().clearItemLoadFailure(node.id)
  }, [markSettled, node.id, animations, userData])
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const sceneMaterials = useScene((s) => s.materials)
  // Freeze the interactive definition at mount — asset schemas don't change at runtime
  const interactiveRef = useRef(node.asset.interactive)

  if (nodes.cutout) {
    nodes.cutout.visible = false
  }

  const handlers = useNodeEvents(node, 'item')

  useEffect(() => {
    if (!node.parentId) return
    useScene.getState().markDirty(node.parentId as AnyNodeId)
  }, [node.parentId])

  useEffect(() => {
    const interactive = interactiveRef.current
    if (!interactive) return
    useInteractive.getState().initItem(node.id, interactive)
    return () => useInteractive.getState().removeItem(node.id)
  }, [node.id])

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

    const materialOptions = {
      flatProxy: usesFarSidecar(node),
      colorPreset,
      nodeSlots: node.slots,
      sceneMaterials,
      shading,
      textures,
    }

    for (const { mesh, captured } of meshEntries) {
      let hasLegacyGlass = false

      if (isCapturedMaterialArray(captured)) {
        const nextMaterials = captured.authoredMaterials.map((authoredMaterial, index) =>
          resolveItemMaterial(
            authoredMaterial,
            captured.slotIds[index] ?? null,
            captured.curatedRefs[index],
            materialOptions,
          ),
        )
        mesh.material = nextMaterials
        hasLegacyGlass = nextMaterials.some(isLegacyGlassMaterial)
        clampGeometryGroups(mesh, nextMaterials.length)
      } else {
        const nextMaterial = resolveItemMaterial(
          captured.authoredMaterials,
          captured.slotIds,
          captured.curatedRefs,
          materialOptions,
        )
        mesh.material = nextMaterial
        hasLegacyGlass = isLegacyGlassMaterial(nextMaterial)
      }

      mesh.castShadow = materialCastsShadow(mesh.material)
      mesh.receiveShadow = !hasLegacyGlass
    }
    notifyRoomMaterialsChanged(root)
  }, [shading, textures, colorPreset, node.slots, sceneMaterials])

  const interactive = interactiveRef.current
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
        <Clone
          dispose={null}
          object={scene}
          position={node.asset.offset}
          ref={ref}
          rotation={node.asset.rotation}
          scale={node.asset.scale || [1, 1, 1]}
          {...(events ? handlers : {})}
        />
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
          canRegister={canRegisterItemLight(node.metadata)}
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
        next.play()
      }
    }
  }, [targetClip, actions])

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
  const actions = useClipActions(animations, rootRef)
  return <ScriptedClips actions={actions} interactive={interactive} nodeId={nodeId} />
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

// Keep unused full-detail models warm until their combined geometry and texture budget is full.
const unusedFullDetail = new UnusedModels(64 * 1024 * 1024)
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
  { count: number; fullDetailBytes?: number; source?: GLTF; timer?: ReturnType<typeof setTimeout> }
>()

function retainItemModel(url: string, fullDetailBytes?: number): (source?: GLTF) => void {
  unusedFullDetail.take(url)
  let entry = itemModelConsumers.get(url)
  if (!entry) {
    entry = { count: 0 }
    itemModelConsumers.set(url, entry)
  }
  if (fullDetailBytes !== undefined) entry.fullDetailBytes = fullDetailBytes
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
      if (entry.fullDetailBytes !== undefined && entry.source)
        unusedFullDetail.hold(url, entry.fullDetailBytes + modelTextureBytes(entry.source), dispose)
      else dispose()
    }, 0)
  }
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

/** Shared GLB source; only static primitives enter compiler pages. */
export async function loadCompiledItem(
  node: ItemNode,
  ctx: GeometryContext,
): Promise<{ root: Object3D; release: () => void } | null> {
  const appearance = ctx.extensions?.['pascal:viewer'] as {
    renderer: unknown
    shading: RenderShading
    textures: boolean
    colorPreset: ColorPreset
  }
  const url = resolveCdnUrl(node.asset.src)
  if (!url) return null
  const release = retainItemModel(
    url,
    node.source && node.asset.src === artifactUrl(node.source.artifact)
      ? node.source.manifest.lods?.lod0.geometryBytes
      : undefined,
  )
  let gltf: GLTF
  try {
    gltf = await readItemModel(url, appearance.renderer)
  } catch (error) {
    release()
    throw error
  }
  const reject = () => {
    release(gltf)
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
    root.scale.fromArray(node.scale)
    const asset = new ThreeGroup()
    asset.position.fromArray(node.asset.offset ?? [0, 0, 0])
    asset.rotation.fromArray([...(node.asset.rotation ?? [0, 0, 0]), 'XYZ'])
    asset.scale.fromArray(node.asset.scale ?? [1, 1, 1])
    root.add(asset)
    const scene = gltf.scene.clone(true)
    asset.add(scene)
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
      const materials = authored.map((material, index) =>
        resolveItemMaterial(material, slots[index]!, curatedRefFromMaterial(material), {
          ...appearance,
          flatProxy: usesFarSidecar(node),
          nodeSlots: node.slots,
          sceneMaterials: ctx.materials ?? {},
        }),
      )
      mesh.material = Array.isArray(mesh.material) ? materials : materials[0]!
      mesh.userData = { ...mesh.userData, slotId: slots }
      mesh.castShadow = materialCastsShadow(mesh.material)
      mesh.receiveShadow = !materials.some(isLegacyGlassMaterial)
    })
    root.updateMatrixWorld(true)
    return { root, release: () => release(gltf) }
  } catch (error) {
    release(gltf)
    throw error
  }
}
