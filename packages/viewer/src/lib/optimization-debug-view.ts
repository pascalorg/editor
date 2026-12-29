import { type AnyNodeId, nodeRegistry, useScene } from '@pascal-app/core'
import type { ManifestLodsV1 } from '@pascal-app/core/schema'
import {
  BatchedMesh,
  Box3,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Color,
  type InstancedBufferGeometry,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  type LOD,
  type Material,
  Matrix4,
  Mesh,
  NoToneMapping,
  type Object3D,
  Scene,
  SkinnedMesh,
  Vector3,
  WebGLCoordinateSystem,
} from 'three'
import {
  cameraPosition,
  color,
  normalViewGeometry,
  positionWorld,
  select,
  vec3,
  vec4,
} from 'three/tsl'
import {
  MeshBasicNodeMaterial,
  type MeshPhysicalNodeMaterial,
  type WebGPURenderer,
} from 'three/webgpu'
import type { RenderCompiler } from '../engine/compiler/render-compiler'
import { BATCHED_LAYER, SCENE_LAYER, SHADOW_ONLY_LAYER } from './layers'
import { linkedVisualSources } from './linked-visual'
import { resolvePomHeight } from './pbr-pom'
import type {
  LodCounts,
  LodTier,
  OptimizationCounts,
  OptimizationDebugMode,
} from './perf-panel-store'
import { modelLayerMask } from './scene-visibility'

export type { OptimizationDebugMode } from './perf-panel-store'

export const debugColors = {
  bundle: '#10ce89',
  instance: '#37caff',
  batch: '#ffac28',
  single: '#ff434d',
  lod0: '#50e17d',
  lod1: '#30d5ff',
  lod2: '#ffe14d',
  proxy: '#ff8a2b',
  linked: '#b873ff',
  noLod: '#f43f5e',
  kept: '#93e9ac',
  hidden: '#ff4858',
  frustum: '#ffef24',
  pom: '#ff4925',
  physical: '#ffda36',
  standard: '#4bdd83',
} as const
type Tint = keyof typeof debugColors
// Match the world-space march cutoff in pbr-pom.ts (including orthographic views).
export const POM_BAND_METRES = 15

export function bundleTint(mesh: Mesh, bundled: boolean): Tint {
  if (bundled) return 'bundle'
  if ((mesh as BatchedMesh).isBatchedMesh) return 'batch'
  const data = mesh.userData
  if (
    (mesh as InstancedMesh).isInstancedMesh ||
    data.nodeBatch ||
    data.glbBatch ||
    data.compilerMerged
  )
    return 'instance'
  return 'single'
}

function nodeLods(id: string) {
  const node = useScene.getState().nodes[id as AnyNodeId]
  return node ? nodeRegistry.forNode(node)?.compiledAsset?.tiers?.(node)?.lods : undefined
}

// The compiler publishes the requested level. A reuse chain can still draw the
// base artifact, and a cull tier never supplies an alternative mesh.
function manifestTint(lods: ManifestLodsV1, level: number): LodTier {
  const { lod1, lod2 } = lods
  if (level === 2 && lod2.kind === 'mesh') return 'lod2'
  if (level === 2 && lod2.kind === 'reuse') level = lod2.level
  if (level === 1 && lod1.kind === 'mesh') return 'lod1'
  return lod1.kind === 'mesh' || lod2.kind === 'mesh' ? 'lod0' : 'noLod'
}

function levelTint(level: number | undefined, multi: boolean): LodTier {
  if (level === 2) return 'lod2'
  if (level === 1) return 'lod1'
  return multi ? 'lod0' : 'noLod'
}

function compilerTint(mesh: Mesh, multi: boolean, compiler?: RenderCompiler): LodTier | undefined {
  if (!mesh.userData.compilerPage) return
  const page = compiler?.pages.get(mesh.userData.pageId)
  if (!page || page.mesh !== mesh) return
  // A page can mix untagged and level-zero entries. Only paint it green
  // when every owner has a lower tier.
  let result: LodTier | undefined
  for (const entry of page.entries.values()) {
    if (entry.visualLevel === undefined) return 'noLod'
    const lods = nodeLods(entry.nodeId)
    const tint = lods ? manifestTint(lods, entry.visualLevel) : levelTint(entry.visualLevel, multi)
    if (tint === 'noLod' || (result && result !== tint)) return 'noLod'
    result = tint
  }
  return result
}

// TierModel registers the holder, not the loaded child. Compare the mounted
// model to its manifest so an in-flight swap still shows the resident tier.
function mountedTint(holder: Object3D): LodTier | undefined {
  const source = linkedVisualSources.get(holder)
  if (!source) return
  const base = source.hash(0)
  const mid = source.hash(1)
  const far = source.hash(2)
  if ((!mid || mid === base) && (!far || far === base)) return 'noLod'
  const lods = source.templateNodeId && nodeLods(source.templateNodeId)
  if (!lods) return 'lod0'
  let count = 0
  holder.traverse((child) => {
    if ((child as Mesh).isMesh) count += triangles(child as Mesh)
  })
  if (count === lods.lod0.drawnTriangles) return 'lod0'
  if (lods.lod1.kind === 'mesh' && count === lods.lod1.cost.drawnTriangles) return 'lod1'
  if (lods.lod2.kind === 'mesh' && count === lods.lod2.cost.drawnTriangles) return 'lod2'
  return 'lod0'
}

function landscapeTint(mesh: Mesh): LodTier | undefined {
  const { treeLod, lawnLod } = mesh.userData
  if (treeLod === 'near' || lawnLod === 'near') return 'lod0'
  if (treeLod === 'far' || lawnLod === 'mid') return 'lod1'
  if (lawnLod === 'far') return 'lod2'
  const name = mesh.name
  if (name === 'rock-batch-near') return 'lod0'
  if (name === 'rock-batch-far') return 'lod1'
  if (mesh.parent?.name !== 'lawn-detail') return
  if (name.startsWith('lawn-blades-near-') || name === 'lawn-flowers') return 'lod0'
  if (name.startsWith('lawn-blades-mid-')) return 'lod1'
  // Turf remains under the blades at all distances. Its ground-only state is far.
  if (name.startsWith('lawn-ground')) {
    let tier: LodTier = 'noLod'
    for (const blade of mesh.parent.children) {
      if (!blade.name.startsWith('lawn-blades-')) continue
      if (tier === 'noLod') tier = 'lod2'
      if (!blade.visible) continue
      if (blade.name.startsWith('lawn-blades-near-')) return 'lod0'
      tier = 'lod1'
    }
    return tier
  }
}

export function lodTint(mesh: Mesh, compiler?: RenderCompiler): LodTier {
  let tier: number | undefined
  let multi = false
  let manifest: ManifestLodsV1 | undefined
  let registered: LodTier | undefined
  let proxy = false
  let child: Object3D = mesh
  for (let node: Object3D | null = mesh; node; node = node.parent) {
    const data = node.userData
    if (data.linkedTemplate || data.linkedVisual || data.linkedVisualBatch) return 'linked'
    if (
      data.linkedLevelProxy ||
      data.linkedLevelProxyChild ||
      data.linkedBatchedProxy ||
      data.linkedFurnitureProxy ||
      data.hlod ||
      data.proxy
    )
      proxy = true
    const tagged = data.visualLevel ?? data.lodLevel ?? data.lod
    if (typeof tagged === 'number') tier ??= tagged
    if (
      data.hasLod ||
      data.hasProxy ||
      data.lodCount > 1 ||
      (Array.isArray(data.lods) && data.lods.length > 1)
    )
      multi = true
    if (data.lods?.lod1 && data.lods.lod2) manifest ??= data.lods
    registered ??= mountedTint(node)
    if ((node as LOD).isLOD) {
      const levels = (node as LOD).levels
      const index = levels.findIndex((level) => level.object === child)
      if (index >= 0 && levels.length > 1) {
        multi = true
        tier ??= index
      }
    }
    child = node
  }
  if (proxy || (tier ?? 0) > 2) return 'proxy'
  const published =
    compilerTint(mesh, multi, compiler) ??
    (manifest ? manifestTint(manifest, tier ?? 0) : registered)
  if (published) return published
  return landscapeTint(mesh) ?? levelTint(tier, multi)
}

export function shadingTint(material: Material, distance: number): Tint {
  const m = material as MeshPhysicalNodeMaterial
  if (
    !m.transparent &&
    !m.userData.__pomPlaceholder &&
    !m.userData.__isFarPomVariant &&
    m.userData.__pomScale > 0.0005 &&
    resolvePomHeight(m)
  )
    return distance < POM_BAND_METRES ? 'pom' : 'standard'
  return m.anisotropy > 0 ||
    m.clearcoat > 0 ||
    m.iridescence > 0 ||
    m.sheen > 0 ||
    m.anisotropyNode ||
    m.clearcoatNode ||
    m.iridescenceNode ||
    m.sheenNode
    ? 'physical'
    : 'standard'
}

const edges = [0, 1, 1, 3, 3, 2, 2, 0, 4, 5, 5, 7, 7, 6, 6, 4, 0, 4, 1, 5, 2, 6, 3, 7]

export function frustumPositions(camera: Camera, positions = new Float32Array(edges.length * 3)) {
  const near = camera.reversedDepth ? 1 : camera.coordinateSystem === WebGLCoordinateSystem ? -1 : 0
  const far = camera.reversedDepth ? 0 : 1
  const point = new Vector3()
  for (const [i, corner] of edges.entries()) {
    point
      .set(corner & 1 ? 1 : -1, corner & 2 ? 1 : -1, corner & 4 ? far : near)
      .applyMatrix4(camera.projectionMatrixInverse)
      .applyMatrix4(camera.matrixWorld)
      .toArray(positions, i * 3)
  }
  return positions
}

function wires(tint: 'frustum' | 'hidden') {
  const line = new LineSegments(
    new BufferGeometry(),
    new LineBasicMaterial({
      color: debugColors[tint],
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: tint === 'frustum' ? 1 : 0.48,
      toneMapped: false,
    }),
  )
  line.frustumCulled = false
  line.renderOrder = tint === 'frustum' ? 2 : 1
  return line
}

// r187 types the pipeline's lists as unknown. Only the active renderItems prefix
// belongs to this projection. Entries past the cursor are pooled across frames.
type RenderListEntry = {
  object: Mesh
  material?: Material
  group?: { materialIndex?: number } | null
}
type RenderList = {
  scene: Scene
  camera: Camera
  renderItems: RenderListEntry[]
  renderItemsIndex: number
  opaque: RenderListEntry[]
  transparent: RenderListEntry[]
  bundles: { renderList: RenderList }[]
}

// r187 exposes only the whole batch publicly. Its submitted prefix contains the
// actual instance IDs after per-object culling, even for merged WebGPU draws.
type Batch = BatchedMesh & {
  _instanceInfo: { active: boolean; visible: boolean; geometryIndex: number }[]
  _geometryInfo: { count: number; boundingBox: Box3 | null }[]
  _indirectTexture: { image: { data: Uint32Array } }
  _multiDrawCount: number
  _visibilityChanged: boolean
}

export function formatDebugCount(value: number | null | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value.toLocaleString()
    : '—'
}

function instanceCount(mesh: Mesh) {
  const geometry = mesh.geometry as InstancedBufferGeometry
  if (!geometry.isInstancedBufferGeometry)
    return (mesh as InstancedMesh).isInstancedMesh ? (mesh as InstancedMesh).count : 1
  // Infinity is Three's default sentinel, not an actual draw count. A
  // divisor repeats one attribute record across meshPerAttribute instances.
  let count = geometry.instanceCount
  if (count === Infinity) {
    for (const attribute of Object.values(geometry.attributes)) {
      const buffer = 'data' in attribute ? attribute.data : attribute
      if ('meshPerAttribute' in buffer && typeof buffer.meshPerAttribute === 'number')
        count = Math.min(count, buffer.count * buffer.meshPerAttribute)
    }
    // An unpopulated instanced geometry has no drawable instances yet.
    if (count === Infinity) return 0
  }
  return count
}

function triangles(mesh: Mesh) {
  if ((mesh as BatchedMesh).isBatchedMesh) {
    const batch = mesh as Batch
    let count = 0
    for (const slot of batch._instanceInfo) {
      if (slot.active) count += batch._geometryInfo[slot.geometryIndex]!.count
    }
    return count / 3
  }
  const { index, attributes, drawRange } = mesh.geometry
  const count = (index ?? attributes.position)?.count ?? 0
  const instances = instanceCount(mesh)
  if (!Number.isSafeInteger(instances) || instances <= 0) return 0
  const start = drawRange.start
  const end = Math.min(count, start + drawRange.count)
  const materials = mesh.material
  if (!Array.isArray(materials)) return Math.max(0, Math.floor((end - start) / 3)) * instances
  let total = 0
  for (const group of mesh.geometry.groups) {
    if (!materials[group.materialIndex ?? 0]?.visible) continue
    const size = Math.min(end, group.start + group.count) - Math.max(start, group.start)
    if (size > 0) total += Math.floor(size / 3)
  }
  return total * instances
}

function disposeCopy(mesh: Mesh) {
  // BatchedMesh.dispose() also destroys its geometry, which belongs to the viewer.
  if (mesh instanceof BatchedMesh) mesh.geometry = mesh.userData.ownedGeometry
  mesh.dispose()
}

function newCopy(source: Mesh) {
  let copy: Mesh
  if ((source as BatchedMesh).isBatchedMesh) {
    const batch = new BatchedMesh(
      (source as BatchedMesh).maxInstanceCount,
      0,
      0,
      (source as BatchedMesh).material,
    )
    batch.userData.ownedGeometry = batch.geometry
    batch.sortObjects = batch.perObjectFrustumCulled = false
    copy = batch
  } else if ((source as InstancedMesh).isInstancedMesh) {
    copy = new InstancedMesh(
      source.geometry,
      source.material,
      (source as InstancedMesh).instanceMatrix.count,
    )
  } else if ((source as SkinnedMesh).isSkinnedMesh) {
    const skin = source as SkinnedMesh
    const peer = new SkinnedMesh(source.geometry, source.material)
    peer.skeleton = skin.skeleton
    peer.bindMatrix.copy(skin.bindMatrix)
    copy = peer
  } else copy = new Mesh(source.geometry, source.material)
  copy.matrixAutoUpdate = copy.matrixWorldAutoUpdate = copy.frustumCulled = false
  return copy
}

function updateCopy(source: Mesh, copy: Mesh, total: number, pose: Matrix4) {
  copy.matrixWorld.copy(source.matrixWorld)
  copy.geometry = source.geometry
  copy.morphTargetInfluences = source.morphTargetInfluences
  if (copy instanceof BatchedMesh) {
    const src = source as Batch
    const dst = copy as Batch
    dst._geometryInfo = src._geometryInfo
    dst._instanceInfo.length = src._multiDrawCount
    let vertices = 0
    for (let i = 0; i < src._multiDrawCount; i++) {
      const id = src._indirectTexture.image.data[i]!
      const slot = src._instanceInfo[id]!
      dst._instanceInfo[i] = slot
      dst.setMatrixAt(i, src.getMatrixAt(id, pose))
      vertices += src._geometryInfo[slot.geometryIndex]!.count
    }
    dst._visibilityChanged = true
    return vertices / 3
  }
  if (copy instanceof InstancedMesh) {
    const src = source as InstancedMesh
    copy.count = src.count
    if (
      copy.userData.attribute !== src.instanceMatrix ||
      copy.userData.version !== src.instanceMatrix.version
    ) {
      copy.userData.attribute = src.instanceMatrix
      copy.userData.version = src.instanceMatrix.version
      copy.instanceMatrix.array.set(src.instanceMatrix.array)
      copy.instanceMatrix.needsUpdate = true
    }
  }
  if (copy instanceof SkinnedMesh)
    copy.bindMatrixInverse.copy((source as SkinnedMesh).bindMatrixInverse)
  return total
}

// Exclude outline depth, offscreen captures and auxiliary MRTs with the same camera.
function isBeautyTarget(renderer: WebGPURenderer) {
  const target = renderer.getRenderTarget()
  const mrt = renderer.getMRT()
  return (
    (!mrt || mrt.has('output')) &&
    (!target || 'isPostProcessingRenderTarget' in target || target.texture.name === 'output')
  )
}

function emptyLodCounts(): LodCounts {
  return {
    lod0: { meshes: 0, triangles: 0 },
    lod1: { meshes: 0, triangles: 0 },
    lod2: { meshes: 0, triangles: 0 },
    proxy: { meshes: 0, triangles: 0 },
    linked: { meshes: 0, triangles: 0 },
    noLod: { meshes: 0, triangles: 0 },
  }
}

function emptyCounts(): OptimizationCounts {
  return {
    visibleMeshes: 0,
    hiddenMeshes: 0,
    visibleTriangles: 0,
    hiddenTriangles: 0,
    nearPom: 0,
    farPom: 0,
  }
}

/**
 * Observe the unmodified beauty submission, then draw detached peers. Swapping
 * materials on live meshes would itself invalidate bundles, shadows and probes.
 * Only mounted while a diagnostic view is active.
 */
export class OptimizationDebugView {
  private readonly display = new Scene()
  private readonly copies = new Map<Mesh, Mesh>()
  private readonly materials = new Map<string, Material>()
  private readonly hidden = wires('hidden')
  private readonly frustum = wires('frustum')
  private readonly pose = new Matrix4()
  private readonly eye = new Vector3()
  private readonly box = new Box3()
  private readonly instanceBox = new Box3()
  private readonly localBoxes = new WeakMap<object, { version: number; box: Box3 }>()
  private readonly drawn = new Set<Mesh>()
  private readonly bundled = new Set<Mesh>()
  private readonly drawnMaterials = new Map<Mesh, Map<number, Material>>()
  private pending?: RenderList
  private captured = false
  private hasCullingPose = false
  private readonly corners = new Float32Array(edges.length * 3)
  private counts = emptyCounts()
  private readonly detach: () => void

  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly source: Scene,
    getCamera: () => Camera,
    private readonly compiler?: RenderCompiler,
  ) {
    this.frustum.geometry.setAttribute('position', new BufferAttribute(this.corners, 3))
    this.display.matrixWorldAutoUpdate = false
    this.display.background = new Color('#151d2b')
    const pipeline = renderer.drawingPipeline
    const begin = pipeline.beginRenderList
    const own = Object.hasOwn(pipeline, 'beginRenderList')
    const view = this
    // finishRenderList is itself wrapped by RenderBundles. Read *after* that
    // wrapper has moved admitted draws, before a zone/outline pass reuses the list.
    const observe: typeof begin = function (this: typeof pipeline, raw) {
      const list = raw as RenderList
      if (list === view.pending) view.collect()
      begin.call(this, raw)
      if (
        list.scene === source &&
        list.camera === getCamera() &&
        !source.overrideMaterial &&
        list.camera.layers.isEnabled(SCENE_LAYER) &&
        renderer.opaque &&
        renderer.transparent &&
        isBeautyTarget(renderer)
      ) {
        view.pending = list
      }
    }
    pipeline.beginRenderList = observe
    this.detach = () => {
      if (pipeline.beginRenderList !== observe) return
      if (own) pipeline.beginRenderList = begin
      else delete (pipeline as Partial<typeof pipeline>).beginRenderList
    }
  }

  private recordDrawnMaterial(object: Mesh, material: Material | undefined, slot = 0) {
    if (!material) return
    let slots = this.drawnMaterials.get(object)
    if (!slots) {
      slots = new Map<number, Material>()
      this.drawnMaterials.set(object, slots)
    }
    slots.set(slot, material)
  }

  private collect() {
    const list = this.pending
    if (!list) return
    this.pending = undefined
    this.captured = true
    this.drawn.clear()
    this.bundled.clear()
    this.drawnMaterials.clear()
    for (const { object, material, group } of list.opaque) {
      this.drawn.add(object)
      this.recordDrawnMaterial(object, material, group?.materialIndex ?? 0)
    }
    for (const { object, material, group } of list.transparent) {
      this.drawn.add(object)
      this.recordDrawnMaterial(object, material, group?.materialIndex ?? 0)
    }
    // RenderBundles moves admitted items out of opaque but leaves the original
    // projection intact. On replay Three can have emptied the bundle's own list.
    if (!list.bundles.length) return
    for (let i = 0; i < list.renderItemsIndex; i++) {
      const { object, material, group } = list.renderItems[i]!
      if (!this.drawn.has(object)) this.bundled.add(object)
      this.drawn.add(object)
      this.recordDrawnMaterial(object, material, group?.materialIndex ?? 0)
    }
    for (const { renderList } of list.bundles) {
      for (const { object, material, group } of renderList.opaque) {
        this.drawn.add(object)
        this.bundled.add(object)
        this.recordDrawnMaterial(object, material, group?.materialIndex ?? 0)
      }
      for (const { object, material, group } of renderList.transparent) {
        this.drawn.add(object)
        this.recordDrawnMaterial(object, material, group?.materialIndex ?? 0)
      }
    }
  }

  private paint(original: Material, tint: Tint) {
    const glass =
      original.transparent ||
      (original as MeshPhysicalNodeMaterial).transmission > 0 ||
      original.userData.isGlass ||
      original.userData.isOpeningGlass
    const key = [tint, original.side, glass, original.visible, original.colorWrite].join('/')
    let material = this.materials.get(key)
    if (!material) {
      const paint = new MeshBasicNodeMaterial({
        side: original.side,
        transparent: !!glass,
        depthWrite: !glass,
        toneMapped: false,
        visible: original.visible && original.colorWrite,
      })
      // Use a fragment output so authored vertex/instance colors cannot change
      // the diagnostic category. A little directional contrast keeps edges legible.
      const base =
        tint === 'pom'
          ? select(
              cameraPosition.sub(positionWorld).length().lessThan(POM_BAND_METRES),
              color(debugColors.pom),
              color(debugColors.standard),
            )
          : color(debugColors[tint])
      const light = normalViewGeometry
        .dot(vec3(0.35, 0.8, 0.48))
        .mul(0.32)
        .add(0.68)
      paint.fragmentNode = vec4(base.mul(light), glass ? 0.22 : 1)
      this.materials.set(key, paint)
      material = paint
    }
    return material
  }

  // Hidden levels can miss Three's lazy bounds computation. Keep fallback
  // boxes local to the inspector and never rescan static vertex buffers per frame.
  private bounds(mesh: Mesh) {
    const { box } = this
    const aggregate = mesh as InstancedMesh
    if (aggregate.boundingBox) return box.copy(aggregate.boundingBox).applyMatrix4(mesh.matrixWorld)
    const position = mesh.geometry.attributes.position!
    let local = mesh.geometry.boundingBox
    if (!local) {
      const version = 'data' in position ? position.data.version : position.version
      let cached = this.localBoxes.get(position)
      if (!cached || cached.version !== version) {
        cached = { version, box: new Box3().setFromBufferAttribute(position as BufferAttribute) }
        this.localBoxes.set(position, cached)
      }
      local = cached.box
    }
    if (aggregate.isInstancedMesh) {
      box.makeEmpty()
      for (let i = 0; i < aggregate.count; i++) {
        aggregate.getMatrixAt(i, this.pose)
        box.union(this.instanceBox.copy(local).applyMatrix4(this.pose))
      }
    } else if ((mesh as Batch).isBatchedMesh) {
      box.makeEmpty()
      const batch = mesh as Batch
      for (const [i, slot] of batch._instanceInfo.entries()) {
        if (!slot.active) continue
        batch.getMatrixAt(i, this.pose)
        const shape = batch._geometryInfo[slot.geometryIndex]!.boundingBox ?? local
        box.union(this.instanceBox.copy(shape).applyMatrix4(this.pose))
      }
    } else box.copy(local)
    return box.applyMatrix4(mesh.matrixWorld)
  }

  private rebuild(mode: OptimizationDebugMode, camera: Camera) {
    const scene = this.display
    scene.children.length = 0
    const counts = emptyCounts()
    if (mode === 'lod') counts.lod = emptyLodCounts()
    this.eye.setFromMatrixPosition(camera.matrixWorld)
    let vertices = 0
    const visit = (node: Object3D) => {
      if (node.userData.compilerProxy) return
      for (const child of node.children) visit(child)
      const mesh = node as Mesh
      if (
        !mesh.isMesh ||
        !mesh.geometry.attributes.position ||
        mesh.layers.isEnabled(BATCHED_LAYER) ||
        (!(modelLayerMask(mesh) & (1 << SCENE_LAYER)) &&
          !mesh.layers.isEnabled(SHADOW_ONLY_LAYER) &&
          !(mesh.userData.compilerPage && mesh.layers.mask === 0))
      )
        return
      const total = triangles(mesh)
      if (!Number.isSafeInteger(total) || total <= 0) return
      const kept =
        this.drawn.has(mesh) &&
        (!(mesh as BatchedMesh).isBatchedMesh || (mesh as Batch)._multiDrawCount > 0)
      if (!kept) {
        counts.hiddenMeshes++
        counts.hiddenTriangles += total
        if (mode === 'culling') vertices = this.appendBox(this.bounds(mesh), vertices)
        return
      }
      let copy = this.copies.get(mesh)
      if (
        !copy ||
        (copy instanceof InstancedMesh &&
          copy.instanceMatrix.count !== (mesh as InstancedMesh).instanceMatrix.count) ||
        (copy instanceof BatchedMesh &&
          copy.maxInstanceCount !== (mesh as BatchedMesh).maxInstanceCount)
      ) {
        if (copy) disposeCopy(copy)
        copy = newCopy(mesh)
        this.copies.set(mesh, copy)
      }
      const visible = updateCopy(mesh, copy, total, this.pose)
      counts.visibleMeshes++
      counts.visibleTriangles += visible
      counts.hiddenTriangles += total - visible
      let tint: Tint = 'kept'
      if (mode === 'bundles') tint = bundleTint(mesh, this.bundled.has(mesh))
      if (counts.lod) {
        tint = lodTint(mesh, this.compiler)
        counts.lod[tint].meshes++
        counts.lod[tint].triangles += visible
      }
      const submitted = this.drawnMaterials.get(mesh)
      let meshDistance: number | undefined
      const paint = (material: Material, slotIndex = 0) => {
        const slotDrawn =
          !submitted ||
          (Array.isArray(mesh.material) ? submitted.has(slotIndex) : submitted.size > 0)
        const slotSubmitted = submitted?.get(slotIndex)
        const effective =
          slotSubmitted && slotSubmitted !== material
            ? slotSubmitted
            : !Array.isArray(mesh.material) && submitted?.size === 1
              ? submitted.values().next().value!
              : material
        const shader = shadingTint(effective, 0)
        if (slotDrawn && shader === 'pom' && material.visible) {
          meshDistance ??= this.bounds(mesh).distanceToPoint(this.eye)
          if (meshDistance < POM_BAND_METRES) counts.nearPom++
          else counts.farPom++
        }
        return this.paint(material, mode === 'shading' ? shader : tint)
      }
      copy.material = Array.isArray(mesh.material)
        ? mesh.material.map((material, slotIndex) => paint(material, slotIndex))
        : paint(mesh.material, 0)
      scene.children.push(copy)
    }
    visit(this.source)
    for (const [mesh, copy] of this.copies) {
      if (!this.drawn.has(mesh)) {
        disposeCopy(copy)
        this.copies.delete(mesh)
      }
    }
    if (vertices) {
      this.hidden.geometry.setDrawRange(0, vertices)
      this.hidden.geometry.attributes.position!.needsUpdate = true
      scene.children.push(this.hidden)
    }
    // A URL can arm freeze before the first scene publication.
    this.hasCullingPose = mode === 'culling' && counts.visibleMeshes + counts.hiddenMeshes > 0
    if (this.hasCullingPose) {
      frustumPositions(camera, this.corners)
      this.frustum.geometry.attributes.position!.needsUpdate = true
      scene.children.push(this.frustum)
    }
    this.counts = counts
  }

  private appendBox(box: Box3, start: number) {
    if (box.isEmpty()) return start
    const line = this.hidden
    let positions = line.geometry.attributes.position
    if (!positions || positions.count < start + edges.length) {
      const array = new Float32Array(Math.max(384, start * 2) * 3)
      if (positions) array.set(positions.array)
      line.geometry.dispose()
      line.geometry = new BufferGeometry()
      positions = new BufferAttribute(array, 3)
      line.geometry.setAttribute('position', positions)
    }
    const { min, max } = box
    for (const i of edges)
      positions.setXYZ(start++, i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z)
    return start
  }

  render(camera: Camera, mode: Exclude<OptimizationDebugMode, 'off'>, freeze = false) {
    const renderer = this.renderer
    // Freeze the displayed frame. A fresh projection after an idle gap can
    // temporarily release occlusion holds while the culler rebuilds its history.
    if (!(mode === 'culling' && freeze && this.hasCullingPose)) {
      this.collect()
      if (!this.captured) return null
      this.rebuild(mode, camera)
    }
    this.frustum.visible = freeze
    this.pending = undefined
    this.captured = false
    const { toneMapping, autoClear, sortObjects } = renderer
    const info = renderer.info.render
    const { frameCalls, drawCalls, triangles, lines, points } = info
    try {
      renderer.autoClear = true
      renderer.toneMapping = NoToneMapping
      renderer.sortObjects = false
      renderer.render(this.display, camera)
    } finally {
      renderer.sortObjects = sortObjects
      renderer.toneMapping = toneMapping
      renderer.autoClear = autoClear
      Object.assign(info, { frameCalls, drawCalls, triangles, lines, points })
    }
    return this.counts
  }

  dispose() {
    this.detach()
    for (const mesh of this.copies.values()) disposeCopy(mesh)
    this.copies.clear()
    for (const material of this.materials.values()) material.dispose()
    this.materials.clear()
    for (const line of [this.hidden, this.frustum]) {
      line.dispose()
      line.geometry.dispose()
      line.material.dispose()
    }
    this.display.children.length = 0
    this.display.dispose()
    this.drawn.clear()
    this.bundled.clear()
    this.drawnMaterials.clear()
    this.pending = undefined
  }
}
