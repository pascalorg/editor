'use client'

import {
  emitter,
  getDrawnNode,
  isFullDetailCaptureSessionOn,
  planRock,
  type RockNode,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import {
  hideFromScene,
  isSupportedThreeRevision,
  lod0Locked,
  registerVisualOwner,
  SCENE_LAYER,
  SHADOW_ONLY_LAYER,
  showInScene,
  useViewer,
  useViewerEngine,
} from '@pascal-app/viewer'
import type { ViewerEngine } from '@pascal-app/viewer/engine'
import { useFrame, useThree } from '@react-three/fiber'
import { useLayoutEffect, useRef } from 'react'
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  type Group,
  LOD,
  Matrix3,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Sphere,
  Vector3,
} from 'three'
import { AttributeType } from 'three/src/renderers/common/Constants.js'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import {
  batchView,
  isEligibleVisibility,
  isNodeInteractionExcluded,
  isObjectVisibleChain,
} from '../shared/batch-watch'
import { nextRockFarState, RockSources, rockLodDistance } from './batch-sources'
import { computeRockGeologyData, createBatchedRockMaterial, type RockGeologyData } from './geology'

type HeldRock = {
  targets: Object3D[]
  shadowMesh: Object3D | null
}

type EligibleRock = {
  id: string
  node: RockNode
  host: Object3D
  lod: LOD
  poolKey: string
  nearMesh: Mesh
  farMesh: Mesh
  shadowMesh: Object3D | null
  targets: Object3D[]
  geology: RockGeologyData
  distanceSq: number
  wantFar: boolean
  matrix: Matrix4
  staticSig: string
  excluded: boolean
}

type LevelSize = { vertices: number; indices: number }

type RockLayout = {
  nodeId: string
  staticSig?: string
  nearSize: LevelSize
  farSize: LevelSize
}

type RockSlice = RockLayout & {
  ordinal: number
  packed: boolean
  near?: { start: number; indices: Uint32Array }
  farVertex: number
  farStart: number
  farIndices: Uint32Array
  isFar: boolean
  nearActive: boolean
  farActive: boolean
  shadowActive: boolean
}

type RockBatchPool = {
  key: string
  nearMesh: Mesh
  farMesh: Mesh
  shadowMesh: Mesh<BufferGeometry, MeshBasicMaterial>
  nearMaterial: MeshStandardNodeMaterial
  farMaterial: MeshStandardNodeMaterial
  farIndexAttr: BufferAttribute
  shadowIndexAttr: BufferAttribute
  slices: RockSlice[]
  sliceByNode: Map<string, RockSlice>
  nearPack?: LevelBuffers
  farPack: LevelBuffers
  eagerCPU: boolean
  nearPrepared: boolean
  remaining: number
  nearActiveCount: number
  farActiveCount: number
  shadowActiveCount: number
}

export type RockBatchStats = {
  pools: number
  batchedRocks: number
  nearActive: number
  farActive: number
  shadowActive: number
  geometryRebuilds: number
  indexUploads: number
}

const IDENTITY_MAT = new Matrix4()
const TMP_ROOT_INV = new Matrix4()
const TMP_NORM_MAT = new Matrix3()
const TMP_VEC = new Vector3()

function noopRaycast() {}

export { isNodeInteractionExcluded, nextRockFarState }

function rockPoolKey(rock: RockNode): string {
  return `${rock.rockType}:${Boolean(rock.strata)}:${rock.moss > 0}:${rock.lichen > 0}`
}

function writeSliceIndices(
  indexAttr: BufferAttribute,
  start: number,
  indices: Uint32Array,
  active: boolean,
) {
  const arr = indexAttr.array as Uint16Array | Uint32Array
  if (active) arr.set(indices, start)
  else arr.fill(0, start, start + indices.length)
  indexAttr.addUpdateRange(start, indices.length)
  indexAttr.needsUpdate = true
}

function applyRockSliceRange(
  pool: RockBatchPool,
  slice: RockSlice,
  wantNear: boolean,
  wantFar: boolean,
  wantShadow: boolean,
): boolean {
  let uploaded = false
  if (slice.nearActive !== wantNear) {
    slice.nearActive = wantNear
    pool.nearActiveCount += wantNear ? 1 : -1
    const near = slice.near!
    writeSliceIndices(pool.nearMesh.geometry.index!, near.start, near.indices, wantNear)
    uploaded = true
  }
  if (slice.farActive !== wantFar) {
    slice.farActive = wantFar
    pool.farActiveCount += wantFar ? 1 : -1
    writeSliceIndices(pool.farIndexAttr, slice.farStart, slice.farIndices, wantFar)
    uploaded = true
  }
  if (slice.shadowActive !== wantShadow) {
    slice.shadowActive = wantShadow
    pool.shadowActiveCount += wantShadow ? 1 : -1
    writeSliceIndices(pool.shadowIndexAttr, slice.farStart, slice.farIndices, wantShadow)
    uploaded = true
  }
  return uploaded
}

type LevelBuffers = ReturnType<typeof allocateLevel>

function levelSize(geometry: BufferGeometry): LevelSize {
  const vertices = geometry.attributes.position!.count
  return { vertices, indices: geometry.index?.count ?? vertices }
}

function matchesSize(geometry: BufferGeometry, size: LevelSize) {
  const count = geometry.attributes.position?.count
  return count === size.vertices && (geometry.index?.count ?? count) === size.indices
}

// A dirty, mounted source already has a deterministic topology. Reserve its
// canonical slot without tessellating it or hiding it before it is ready.
function poolLayout(ready: EligibleRock[], waiting?: Map<string, RockNode>) {
  const layout: RockLayout[] = ready.map((rock) => ({
    nodeId: rock.id,
    staticSig: rock.staticSig,
    nearSize: levelSize(rock.nearMesh.geometry),
    farSize: levelSize(rock.farMesh.geometry),
  }))
  if (waiting) {
    for (const node of waiting.values()) {
      const { near, far } = planRock(node).estimate
      layout.push({
        nodeId: node.id,
        nearSize: { vertices: near.vertices, indices: near.triangles * 3 },
        farSize: { vertices: far.vertices, indices: far.triangles * 3 },
      })
    }
  }
  return layout.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
}

function allocateLevel(members: RockLayout[], level: 'nearSize' | 'farSize') {
  let vertices = 0
  let indices = 0
  const offsets = members.map((member) => {
    const size = member[level]
    const offset = { vertex: vertices, start: indices }
    vertices += size.vertices
    indices += size.indices
    return offset
  })
  return { ...levelArrays(vertices, indices, level === 'farSize' && vertices <= 65535), offsets }
}

function levelArrays(vertices: number, indices: number, compact = false) {
  return {
    positions: new Float32Array(vertices * 3),
    normals: new Float32Array(vertices * 3),
    rockLocal: new Float32Array(vertices * 4),
    seed: new Float32Array(vertices * 3),
    params: new Float32Array(vertices * 4),
    traceB: new Float32Array(vertices),
    indices: compact ? new Uint16Array(indices) : new Uint32Array(indices),
  }
}

function packRock(
  src: EligibleRock,
  geometry: BufferGeometry,
  { positions, normals, rockLocal, seed, params, traceB }: LevelBuffers,
  vertexCursor: number,
  sliceIndices: Uint32Array,
) {
  const posAttr = geometry.getAttribute('position')
  if (!posAttr) return
  const normAttr = geometry.getAttribute('normal')
  const idxAttr = geometry.getIndex()
  const vCount = posAttr.count
  const iCount = sliceIndices.length
  const isIdentity = src.matrix.equals(IDENTITY_MAT)
  const mirrored = !isIdentity && src.matrix.determinant() < 0
  if (!isIdentity) TMP_NORM_MAT.getNormalMatrix(src.matrix)

  const g = src.geology
  for (let i = 0; i < vCount; i++) {
    const dstV = vertexCursor + i
    const v3 = dstV * 3
    const v4 = dstV * 4

    if (isIdentity) {
      positions[v3] = posAttr.getX(i)
      positions[v3 + 1] = posAttr.getY(i)
      positions[v3 + 2] = posAttr.getZ(i)
      if (normAttr) {
        normals[v3] = normAttr.getX(i)
        normals[v3 + 1] = normAttr.getY(i)
        normals[v3 + 2] = normAttr.getZ(i)
      } else {
        normals[v3 + 1] = 1
      }
    } else {
      TMP_VEC.fromBufferAttribute(posAttr, i).applyMatrix4(src.matrix)
      positions[v3] = TMP_VEC.x
      positions[v3 + 1] = TMP_VEC.y
      positions[v3 + 2] = TMP_VEC.z
      if (normAttr) {
        TMP_VEC.fromBufferAttribute(normAttr, i).applyMatrix3(TMP_NORM_MAT).normalize()
        normals[v3] = TMP_VEC.x
        normals[v3 + 1] = TMP_VEC.y
        normals[v3 + 2] = TMP_VEC.z
      } else {
        normals[v3 + 1] = 1
      }
    }

    rockLocal[v4] = posAttr.getX(i) - g.cx
    rockLocal[v4 + 1] = posAttr.getY(i) - g.footY
    rockLocal[v4 + 2] = posAttr.getZ(i) - g.cz
    rockLocal[v4 + 3] = g.spanH

    seed[v3] = g.sx
    seed[v3 + 1] = g.sy
    seed[v3 + 2] = g.sz

    params[v4] = g.weather
    params[v4 + 1] = g.moss
    params[v4 + 2] = g.lichen
    params[v4 + 3] = g.traceA

    traceB[dstV] = g.traceB
  }

  for (let i = 0; i < iCount; i++) {
    sliceIndices[i] = vertexCursor + (idxAttr ? idxAttr.getX(i) : i)
  }
  if (mirrored) {
    for (let i = 0; i + 2 < iCount; i += 3) {
      const tmp = sliceIndices[i + 1]!
      sliceIndices[i + 1] = sliceIndices[i + 2]!
      sliceIndices[i + 2] = tmp
    }
  }
}

function buildGeometryFromArrays(arrays: ReturnType<typeof levelArrays>): {
  geometry: BufferGeometry
  indexAttr: BufferAttribute
} {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(arrays.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(arrays.normals, 3))
  geometry.setAttribute('aRockLocal', new BufferAttribute(arrays.rockLocal, 4))
  geometry.setAttribute('aRockSeed', new BufferAttribute(arrays.seed, 3))
  geometry.setAttribute('aRockParams', new BufferAttribute(arrays.params, 4))
  geometry.setAttribute('aRockTraceB', new BufferAttribute(arrays.traceB, 1))
  const indexAttr = new BufferAttribute(arrays.indices, 1)
  geometry.setIndex(indexAttr)
  return { geometry, indexAttr }
}

function disposeGeometry(geometry: BufferGeometry) {
  geometry.dispose()
  // Staged attributes can predate Three's first-draw disposal listener.
  for (const attr of Object.values(geometry.attributes)) {
    if (attr instanceof BufferAttribute) attr.dispose()
  }
  geometry.index?.dispose()
}

function disposePool(pool: RockBatchPool, root: Group | null) {
  for (const mesh of [pool.nearMesh, pool.farMesh, pool.shadowMesh]) {
    mesh.removeFromParent()
    if (root?.children.includes(mesh)) root.remove(mesh)
    disposeGeometry(mesh.geometry)
  }
  pool.nearMaterial.dispose()
  pool.farMaterial.dispose()
  pool.shadowMesh.material.dispose()
}

// Three r187 copies the entire array at first draw, even with update ranges.
// Reserve empty native storage once and register it with Three's own version
// and disposal tracking. No renderer methods are patched. These rock streams
// have Float32 vertices and a whole number of paired triangles per rock,
// keeping even the compact Uint16 index ranges four-byte aligned.
declare const GPUBufferUsage: Record<'COPY_SRC' | 'COPY_DST' | 'VERTEX' | 'INDEX', number>

type RockRenderer = {
  _attributes: { update(attribute: BufferAttribute, type: number): void }
  backend: {
    isWebGPUBackend?: boolean
    isWebGLBackend?: boolean
    device?: GPUDevice
    gl?: WebGL2RenderingContext
    get(attribute: BufferAttribute): {
      buffer?: GPUBuffer
      bufferGPU?: WebGLBuffer
      byteLength?: number
    }
    createAttribute(attribute: BufferAttribute): void
    createIndexAttribute(attribute: BufferAttribute): void
  }
}

function rockRenderer(renderer: unknown) {
  const r = renderer as RockRenderer | undefined
  if (
    !isSupportedThreeRevision('rock-batch-gpu-uploads') ||
    !r?._attributes?.update ||
    !r.backend?.get
  )
    return
  const b = r.backend
  if ((b.isWebGPUBackend && b.device) || (b.isWebGLBackend && b.gl)) return r
}

function reserveAttribute(r: RockRenderer, attr: BufferAttribute, index: boolean) {
  const backend = r.backend
  const array = attr.array
  if (backend.isWebGPUBackend && backend.device) {
    const usage =
      GPUBufferUsage.COPY_DST |
      GPUBufferUsage.COPY_SRC |
      (index ? GPUBufferUsage.INDEX : GPUBufferUsage.VERTEX)
    backend.get(attr).buffer = backend.device.createBuffer({ size: array.byteLength, usage })
  } else {
    // Let the backend establish the VAO target, component type and unique
    // buffer ID. Allocate the payload by size without disturbing the VAO.
    const gl = backend.gl!
    attr.array = array.subarray(0, 0)
    try {
      if (index) backend.createIndexAttribute(attr)
      else backend.createAttribute(attr)
    } finally {
      attr.array = array
    }
    const data = backend.get(attr)
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, data.bufferGPU!)
    gl.bufferData(gl.COPY_WRITE_BUFFER, array.byteLength, attr.usage)
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null)
    data.byteLength = array.byteLength
  }
  r._attributes.update(attr, index ? AttributeType.INDEX : AttributeType.VERTEX)
}

function writeVertices(geometry: BufferGeometry, start: number, count: number) {
  for (const attr of Object.values(geometry.attributes)) {
    if (!(attr instanceof BufferAttribute)) continue
    attr.addUpdateRange(start * attr.itemSize, count * attr.itemSize)
    attr.needsUpdate = true
  }
}

function reserveGeometry(renderer: RockRenderer, geometry: BufferGeometry) {
  for (const attr of Object.values(geometry.attributes)) {
    if (attr instanceof BufferAttribute) reserveAttribute(renderer, attr, false)
  }
  reserveAttribute(renderer, geometry.index!, true)
}

// Flush admitted ranges even if their mesh is currently off-camera.
function flushPool(pool: RockBatchPool, renderer: RockRenderer | undefined) {
  for (const mesh of [pool.nearMesh, pool.farMesh, pool.shadowMesh]) {
    const geometry = mesh.geometry
    if (renderer) {
      for (const attr of Object.values(geometry.attributes))
        if (attr instanceof BufferAttribute && attr.updateRanges.length)
          renderer._attributes.update(attr, AttributeType.VERTEX)
      if (geometry.index!.updateRanges.length)
        renderer._attributes.update(geometry.index!, AttributeType.INDEX)
    }
    if (mesh !== pool.nearMesh && !pool.remaining && !mesh.frustumCulled) {
      geometry.computeBoundingBox()
      geometry.computeBoundingSphere()
      mesh.frustumCulled = true
    }
  }
}

// Six Float32 attributes (3 + 3 + 4 + 3 + 4 + 1) and Uint32 near indices.
function nearBytes({ vertices, indices }: LevelSize) {
  return 4 * (vertices * 18 + indices)
}

function rockBytes(rock: EligibleRock, farIndexSize: number, slice?: RockSlice) {
  const far = rock.farMesh.geometry
  const count = far.attributes.position?.count ?? 0
  const farIndexBytes = farIndexSize * (far.index?.count ?? count)
  // The shadow stream shares CPU positions but owns its GPU buffer and index.
  let bytes = slice?.packed
    ? farIndexBytes + (slice.shadowActive ? 0 : farIndexBytes)
    : count * (18 + 3) * 4 + 2 * farIndexBytes
  if (slice?.near) bytes += slice.near.indices.byteLength
  else if (!rock.wantFar) bytes += nearBytes(slice?.nearSize ?? levelSize(rock.nearMesh.geometry))
  return bytes
}

function createPool(
  poolKey: string,
  ready: EligibleRock[],
  waiting?: Map<string, RockNode>,
  renderer?: RockRenderer,
) {
  const sorted = poolLayout(ready, waiting)
  const farPack = allocateLevel(sorted, 'farSize')
  const farGeo = buildGeometryFromArrays(farPack)
  const shadowGeo = new BufferGeometry()
  shadowGeo.setAttribute('position', new BufferAttribute(farPack.positions, 3))
  const shadowIndexAttr = new BufferAttribute(farPack.indices.slice(), 1)
  shadowGeo.setIndex(shadowIndexAttr)

  const sample = ready[0]!.node
  const matOptions = {
    rockType: sample.rockType,
    strata: Boolean(sample.strata),
    moss: sample.moss,
    lichen: sample.lichen,
  }
  const nearMaterial = createBatchedRockMaterial({ ...matOptions, level: 'near' })
  const farMaterial = createBatchedRockMaterial({ ...matOptions, level: 'far' })

  // Compile the actual near pipeline on one degenerate triangle during idle
  // fill. No pool-sized near vertex or index storage exists until first use.
  const warmup = buildGeometryFromArrays(levelArrays(1, 3)).geometry
  const nearMesh = new Mesh(warmup, nearMaterial)
  nearMesh.name = 'rock-batch-near'
  nearMesh.castShadow = false
  nearMesh.receiveShadow = true
  nearMesh.layers.set(SCENE_LAYER)
  nearMesh.raycast = noopRaycast
  nearMesh.userData = { pascalExport: 'strip' }

  const farMesh = new Mesh(farGeo.geometry, farMaterial)
  farMesh.name = 'rock-batch-far'
  farMesh.castShadow = false
  farMesh.receiveShadow = true
  farMesh.layers.set(SCENE_LAYER)
  farMesh.raycast = noopRaycast
  farMesh.userData = { pascalExport: 'strip' }

  const shadowMesh = new Mesh(shadowGeo, new MeshBasicMaterial())
  shadowMesh.name = 'rock-batch-shadow'
  shadowMesh.castShadow = true
  shadowMesh.receiveShadow = false
  shadowMesh.layers.set(SHADOW_ONLY_LAYER)
  shadowMesh.raycast = noopRaycast
  shadowMesh.userData = { pascalExport: 'strip' }

  const slices: RockSlice[] = []
  const sliceByNode = new Map<string, RockSlice>()
  for (const [i, member] of sorted.entries()) {
    const far = farPack.offsets[i]!
    const slice: RockSlice = {
      ordinal: i,
      ...member,
      packed: false,
      farVertex: far.vertex,
      farStart: far.start,
      farIndices: new Uint32Array(member.farSize.indices),
      isFar: true,
      nearActive: false,
      farActive: false,
      shadowActive: false,
    }
    slices.push(slice)
    sliceByNode.set(member.nodeId, slice)
  }
  const pool: RockBatchPool = {
    key: poolKey,
    nearMesh,
    farMesh,
    shadowMesh,
    nearMaterial,
    farMaterial,
    farIndexAttr: farGeo.indexAttr,
    shadowIndexAttr,
    slices,
    sliceByNode,
    farPack,
    remaining: sorted.length,
    eagerCPU:
      !renderer && sorted.reduce((sum, rock) => sum + nearBytes(rock.nearSize), 0) <= 1024 ** 2,
    nearPrepared: false,
    nearActiveCount: 0,
    farActiveCount: 0,
    shadowActiveCount: 0,
  }
  for (const mesh of [nearMesh, farMesh, shadowMesh]) {
    mesh.frustumCulled = false
    if (renderer && mesh !== nearMesh) reserveGeometry(renderer, mesh.geometry)
  }
  return pool
}

function packNear(pool: RockBatchPool, slice: RockSlice, rock: EligibleRock, bounds: Box3) {
  const pack = pool.nearPack!
  const offset = pack.offsets[slice.ordinal]!
  const source = rock.nearMesh.geometry
  const indices = new Uint32Array(slice.nearSize.indices)
  packRock(rock, source, pack, offset.vertex, indices)
  slice.near = { start: offset.start, indices }
  const count = source.attributes.position!.count
  const geometry = pool.nearMesh.geometry
  writeVertices(geometry, offset.vertex, count)
  // A sparse near stream grows out of order. Never cull new rocks against
  // the first slice's bounds or rescan an entire empty pool on each switch.
  for (let i = offset.vertex; i < offset.vertex + count; i++) {
    bounds.expandByPoint(TMP_VEC.fromArray(pack.positions, i * 3))
  }
}

function ensureNear(
  pool: RockBatchPool,
  slice: RockSlice,
  rock: EligibleRock,
  rockById: Map<string, EligibleRock>,
  renderer?: RockRenderer,
) {
  const mesh = pool.nearMesh
  if (!pool.nearPack) {
    pool.nearPack = allocateLevel(pool.slices, 'nearSize')
    disposeGeometry(mesh.geometry)
    mesh.geometry = buildGeometryFromArrays(pool.nearPack).geometry
    mesh.geometry.boundingBox = new Box3()
    mesh.geometry.boundingSphere = new Sphere()
    mesh.frustumCulled = true
    if (renderer) reserveGeometry(renderer, mesh.geometry)
    else {
      // Without range staging, first draw copies the whole geometry anyway.
      // Keep canonical complete arrays for standalone CPU consumers.
      for (const s of pool.slices) {
        if (s.packed) packNear(pool, s, rockById.get(s.nodeId)!, mesh.geometry.boundingBox)
      }
    }
  }
  const bounds = mesh.geometry.boundingBox!
  if (!slice.near) packNear(pool, slice, rock, bounds)
  bounds.getBoundingSphere(mesh.geometry.boundingSphere!)
}

export class RockBatchController {
  private pools = new Map<string, RockBatchPool>()
  private held = new Map<string, HeldRock>()
  private farState = new Map<string, boolean>()
  private sources = new RockSources(useScene)
  private geometryRebuilds = 0
  private indexUploads = 0
  captureActive = false

  syncExcluded(root: Group | null): void {
    const viewer = useViewer.getState()
    if (
      viewer.isExporting ||
      !viewer.textures ||
      lod0Locked() ||
      isFullDetailCaptureSessionOn() ||
      this.captureActive
    ) {
      this.releaseAll(root)
      return
    }
    if (this.held.size === 0) return

    const excludedIds: string[] = []
    for (const id of this.held.keys()) {
      if (isNodeInteractionExcluded(id)) excludedIds.push(id)
    }
    if (excludedIds.length === 0) return

    const dirtyPools = new Set<RockBatchPool>()
    for (const id of excludedIds) {
      const entry = this.held.get(id)
      if (entry) {
        for (const target of entry.targets) showInScene(target, 'batched')
        if (entry.shadowMesh) entry.shadowMesh.visible = true
        this.held.delete(id)
      }
      for (const pool of this.pools.values()) {
        const slice = pool.sliceByNode.get(id)
        if (!slice) continue
        if (applyRockSliceRange(pool, slice, false, false, false)) {
          dirtyPools.add(pool)
        }
      }
    }

    for (const pool of dirtyPools) {
      pool.nearMesh.visible = pool.nearActiveCount > 0
      pool.farMesh.visible = pool.farActiveCount > 0
      pool.shadowMesh.visible = pool.shadowActiveCount > 0
      this.indexUploads++
    }
  }

  releaseAll(root: Group | null) {
    this.sources.forget()
    if (root) root.visible = false
    for (const entry of this.held.values()) {
      for (const target of entry.targets) showInScene(target, 'batched')
      if (entry.shadowMesh) entry.shadowMesh.visible = true
    }
    this.held.clear()
  }

  dispose(root: Group | null) {
    this.releaseAll(root)
    for (const pool of this.pools.values()) {
      disposePool(pool, root)
    }
    this.pools.clear()
    this.farState.clear()
  }

  stats(): RockBatchStats {
    let batchedRocks = 0
    let nearActive = 0
    let farActive = 0
    let shadowActive = 0
    for (const pool of this.pools.values()) {
      batchedRocks += pool.shadowActiveCount
      nearActive += pool.nearActiveCount
      farActive += pool.farActiveCount
      shadowActive += pool.shadowActiveCount
    }
    return {
      pools: this.pools.size,
      batchedRocks,
      nearActive,
      farActive,
      shadowActive,
      geometryRebuilds: this.geometryRebuilds,
      indexUploads: this.indexUploads,
    }
  }

  update(
    root: Group,
    camera: Camera,
    engine?:
      | (Pick<ViewerEngine, 'frameBudget' | 'residency'> &
          Partial<Pick<ViewerEngine, 'viewRequest'>>)
      | null,
    invalidate?: () => void,
    renderer?: unknown,
  ): void {
    const viewer = useViewer.getState()
    const suspended =
      lod0Locked() ||
      isFullDetailCaptureSessionOn() ||
      this.captureActive ||
      viewer.isExporting ||
      !viewer.textures
    if (suspended) {
      this.releaseAll(root)
      return
    }

    root.visible = true
    root.updateWorldMatrix(true, false)
    const eye = camera.getWorldPosition(new Vector3())
    const isOrtho = Boolean((camera as { isOrthographicCamera?: boolean }).isOrthographicCamera)
    const view = batchView(engine?.viewRequest, invalidate)
    if (this.sources.stands(root, eye, isOrtho, this.farState, view)) return
    const useRootInv = !root.matrixWorld.equals(IDENTITY_MAT)
    if (useRootInv) TMP_ROOT_INV.copy(root.matrixWorld).invert()

    const budget = engine?.frameBudget
    const hidden: Object3D[] = []
    let settled = true
    const { nodes, dirtyNodes } = useScene.getState()
    const byPoolKey = new Map<string, EligibleRock[]>()
    const rockById = new Map<string, EligibleRock>()
    const pendingPools = new Map<string, Map<string, RockNode>>()
    const rockIds = sceneRegistry.byType.rock
    if (rockIds) {
      for (const id of rockIds) {
        const rawNode = nodes[id]
        if (rawNode?.type !== 'rock' || rawNode.visible === false) continue

        const obj = sceneRegistry.nodes.get(id)
        if (!obj) continue
        if (!isObjectVisibleChain(obj)) {
          hidden.push(obj)
          continue
        }

        const lod = obj.getObjectByName('rock-lod')
        const nearMesh = lod?.getObjectByName('rock-body-near')
        const farMesh = lod?.getObjectByName('rock-body-far')
        if (!(lod instanceof LOD) || !(nearMesh instanceof Mesh) || !(farMesh instanceof Mesh)) {
          settled = false
          // A mounted rock awaiting its geometry will join this material pool.
          if (dirtyNodes.has(id) && isEligibleVisibility(obj) && !isNodeInteractionExcluded(id)) {
            const node = getDrawnNode(rawNode) as RockNode
            const key = rockPoolKey(node)
            let waiting = pendingPools.get(key)
            if (!waiting) {
              waiting = new Map()
              pendingPools.set(key, waiting)
            }
            waiting.set(id, node)
          }
          continue
        }
        const shadowMesh = obj.getObjectByName('rock-shadow') ?? null
        const targets: Object3D[] = [lod, nearMesh, farMesh]
        if (!isEligibleVisibility(obj) || !targets.every(isEligibleVisibility)) {
          settled = false
          continue
        }

        const node = getDrawnNode(rawNode) as RockNode
        const poolKey = rockPoolKey(node)
        const geology =
          (nearMesh.userData.rockGeology as RockGeologyData | undefined) ??
          computeRockGeologyData(node)

        nearMesh.updateWorldMatrix(true, false)
        const matrix = nearMesh.matrixWorld.clone()
        if (useRootInv) matrix.premultiply(TMP_ROOT_INV)
        const worldCenter = TMP_VEC.setFromMatrixPosition(lod.matrixWorld)

        const staticSig = `${id}:${nearMesh.geometry.uuid}:${farMesh.geometry.uuid}:${geology.cx}:${geology.footY}:${geology.cz}:${geology.spanH}:${geology.sx}:${geology.sy}:${geology.sz}:${geology.weather}:${geology.moss}:${geology.lichen}:${matrix.elements.map((v) => v.toFixed(4)).join(',')}`

        const distanceSq = eye.distanceToSquared(worldCenter)
        const lodDistance = rockLodDistance(node)
        // Track the desired LOD through a deferred frame too, including a
        // return into the hysteresis band before the upload gets its turn.
        const wantFar = nextRockFarState(
          Math.sqrt(distanceSq),
          lodDistance,
          this.farState.get(id) ?? false,
          isOrtho,
        )
        this.farState.set(id, wantFar)
        const entry: EligibleRock = {
          id,
          node,
          host: obj,
          lod,
          poolKey,
          nearMesh,
          farMesh,
          shadowMesh,
          targets,
          geology,
          distanceSq,
          wantFar,
          matrix,
          staticSig,
          excluded: isNodeInteractionExcluded(id),
        }
        rockById.set(id, entry)
        const list = byPoolKey.get(poolKey)
        if (list) list.push(entry)
        else byPoolKey.set(poolKey, [entry])
      }
    }

    const nextHeld = new Map<string, HeldRock>()
    const staging = budget && rockRenderer(renderer)
    const pending = []
    for (const [key, pool] of this.pools) {
      const members = byPoolKey.get(key)
      // Invalid slices must stop drawing immediately, even when their
      // replacement is deferred. The mounted sources take over below.
      if (
        !members ||
        members.length < 2 ||
        pool.slices.some((slice) => {
          const current = rockById.get(slice.nodeId)
          if (slice.staticSig === undefined) {
            if (!current) return !pendingPools.get(key)?.has(slice.nodeId)
            if (
              !matchesSize(current.farMesh.geometry, slice.farSize) ||
              !matchesSize(current.nearMesh.geometry, slice.nearSize)
            )
              return true
            slice.staticSig = current.staticSig
          }
          return current?.poolKey !== key || current.staticSig !== slice.staticSig
        })
      ) {
        disposePool(pool, root)
        this.pools.delete(key)
      }
    }

    const rebuilds = new Map<string, EligibleRock[]>()
    for (const [key, members] of byPoolKey) {
      if (members.length < 2) continue
      const pool = this.pools.get(key)
      const active = members.filter((rock) => !rock.excluded)
      // Only overlap CPU builds with a new staged pool when this frame has
      // idle time. Never make geometry wait for a speculative upload turn.
      const waiting = pendingPools.get(key)
      const rebuild =
        (!waiting || (!pool && staging && budget?.canPrewarm)) &&
        active.length >= 2 &&
        active.some((r) => !pool?.sliceByNode.has(r.id))
      if (rebuild) rebuilds.set(key, active)
      // Before sizing a staggered pool, conservatively bill Uint32 indices.
      let farIndexSize = pool?.farIndexAttr.array.BYTES_PER_ELEMENT ?? 4
      if (rebuild) {
        const vertices = active.reduce(
          (sum, r) => sum + r.farMesh.geometry.attributes.position!.count,
          0,
        )
        farIndexSize = !waiting && vertices <= 65535 ? 2 : 4
      }
      for (const rock of members) {
        const slice = pool?.sliceByNode.get(rock.id)
        if (rock.excluded) {
          if (pool && slice && applyRockSliceRange(pool, slice, false, false, false))
            this.indexUploads++
          continue
        }
        if (!rebuild && (!slice || (slice.shadowActive && slice.isFar === rock.wantFar))) continue
        if (waiting && !slice?.packed && rock.wantFar && !budget?.canPrewarm) continue
        const bytes = rockBytes(rock, farIndexSize, rebuild ? undefined : slice)
        pending.push({
          key: rock.id,
          rock,
          bytes,
          distanceSq: rock.distanceSq,
          priority: engine?.residency.batchPriority(rock.distanceSq) ?? 0,
        })
      }
    }
    if (budget && pending.length) budget.orderBatches('rock-batches', pending)
    const created = new Set<RockBatchPool>()
    const packed = new Set<RockBatchPool>()
    const switched = new Set<RockBatchPool>()
    // A stationary far-only publication may contain several small adjacent
    // jobs in priority order. Moving and capture frames retain one job per
    // admission. All producers still share the normal byte and time limits.
    let admitted = 0
    for (const [i, { key, rock, bytes }] of pending.entries()) {
      if (budget && i >= admitted) {
        let total = bytes
        admitted = i + 1
        if (rock.wantFar && budget.canPrewarm) {
          const limit = Math.min(384 * 1024, budget.remainingBytes)
          while (admitted < pending.length && admitted < i + 12) {
            const next = pending[admitted]!
            if (
              !next.rock.wantFar ||
              next.rock.poolKey !== rock.poolKey ||
              total + next.bytes > limit
            )
              break
            total += next.bytes
            admitted++
          }
        }
        if (!budget.tryStartBatch('rock-batches', key, total)) {
          invalidate?.()
          break
        }
      }
      // Defer allocation as well as packing. A new material must not pay
      // for its whole GPU reservation until its closest slice is admitted.
      const members = rebuilds.get(rock.poolKey)
      if (members) {
        const previous = this.pools.get(rock.poolKey)
        const replacement = createPool(
          rock.poolKey,
          members,
          pendingPools.get(rock.poolKey),
          staging,
        )
        if (previous) disposePool(previous, root)
        this.pools.set(rock.poolKey, replacement)
        created.add(replacement)
        root.add(replacement.nearMesh, replacement.farMesh, replacement.shadowMesh)
        this.geometryRebuilds++
        rebuilds.delete(rock.poolKey)
      }
      const pool = this.pools.get(rock.poolKey)!
      const slice = pool.sliceByNode.get(key)!
      if (!slice.packed) {
        packRock(rock, rock.farMesh.geometry, pool.farPack, slice.farVertex, slice.farIndices)
        // A pool begun on a paced frame can finish on a standalone draw.
        // Its already-uploaded vertices still need explicit update ranges.
        if (budget || !created.has(pool)) {
          const farCount = rock.farMesh.geometry.attributes.position!.count
          writeVertices(pool.farMesh.geometry, slice.farVertex, farCount)
          writeVertices(pool.shadowMesh.geometry, slice.farVertex, farCount)
        }
        slice.packed = true
        pool.remaining--
        packed.add(pool)
      } else switched.add(pool)
      // Small, synchronous CPU-only consumers inspect both canonical levels.
      const eager = !renderer && !budget && pool.eagerCPU
      if ((!rock.wantFar || eager || (!staging && pool.nearPack)) && !slice.near)
        ensureNear(pool, slice, rock, rockById, staging)
      slice.isFar = rock.wantFar
      applyRockSliceRange(pool, slice, !slice.isFar, slice.isFar, true)
    }
    if (created.size && this.pools.size > 1) {
      // The material encountered first in the scene can be the last one
      // admitted. Keep the same sibling order as a synchronous cold build.
      const order = new Map<Object3D, number>()
      for (const key of byPoolKey.keys()) {
        const pool = this.pools.get(key)
        if (!pool) continue
        for (const mesh of [pool.nearMesh, pool.farMesh, pool.shadowMesh])
          order.set(mesh, order.size)
      }
      root.children.sort((a, b) => (order.get(a) ?? -1) - (order.get(b) ?? -1))
    }
    for (const pool of this.pools.values()) {
      if (!budget && created.has(pool)) {
        // The synchronous path uploads the complete arrays on first draw.
        pool.nearMesh.geometry.index!.clearUpdateRanges()
        pool.farIndexAttr.clearUpdateRanges()
        pool.shadowIndexAttr.clearUpdateRanges()
      }
      if (packed.has(pool) || switched.has(pool)) flushPool(pool, staging)
      if (switched.has(pool)) this.indexUploads++
      // A dormant near material would otherwise compile on the first Walk
      // draw. Warm it once on the tiny placeholder during stationary fill.
      const warmNear =
        !!staging &&
        !pool.nearPrepared &&
        !pool.nearPack &&
        pool.remaining <= pool.slices.length / 2 &&
        packed.has(pool) &&
        !!budget?.canPrewarm
      pool.nearMesh.visible = pool.nearActiveCount > 0 || warmNear
      pool.nearPrepared ||= pool.nearMesh.visible
      if (warmNear || pool.nearMesh.geometry.drawRange.count === 3)
        pool.nearMesh.geometry.setDrawRange(0, warmNear ? 3 : Infinity)
      pool.farMesh.visible = pool.farActiveCount > 0
      pool.shadowMesh.visible = pool.shadowActiveCount > 0
      for (const slice of pool.slices) {
        if (!slice.shadowActive) continue
        const current = rockById.get(slice.nodeId)!
        nextHeld.set(current.id, { targets: current.targets, shadowMesh: current.shadowMesh })
      }
    }

    // Release any previously held rock that left the active batch (excluded, rebuilt, deleted).
    for (const [id, prev] of this.held) {
      const next = nextHeld.get(id)
      const sameTargets =
        next !== undefined &&
        next.targets.length === prev.targets.length &&
        next.targets.every((t, idx) => t === prev.targets[idx]) &&
        next.shadowMesh === prev.shadowMesh
      if (!sameTargets) {
        for (const target of prev.targets) showInScene(target, 'batched')
        if (prev.shadowMesh) prev.shadowMesh.visible = true
      }
    }
    for (const [id, next] of nextHeld) {
      const prev = this.held.get(id)
      const alreadyHeld =
        prev !== undefined &&
        prev.targets.length === next.targets.length &&
        prev.targets.every((t, idx) => t === next.targets[idx]) &&
        prev.shadowMesh === next.shadowMesh
      if (!alreadyHeld) {
        for (const target of next.targets) hideFromScene(target, 'batched')
        if (next.shadowMesh) next.shadowMesh.visible = false
      }
    }
    this.held = nextHeld

    for (const id of this.farState.keys()) {
      if (!rockById.has(id)) this.farState.delete(id)
    }
    // A pool published in this frame still has draws to prepare or put away in the next one.
    if (settled && !pending.length && !created.size)
      this.sources.remember(root, rockById.values(), hidden)
    else this.sources.forget()
  }
}

export default function RockBatchSystem() {
  const rootRef = useRef<Group | null>(null)
  const controllerRef = useRef<RockBatchController | null>(null)
  const engine = useViewerEngine()
  const invalidate = useThree((state) => state.invalidate)

  if (!controllerRef.current) {
    controllerRef.current = new RockBatchController()
  }

  useLayoutEffect(() => {
    const controller = controllerRef.current!
    const root = rootRef.current

    const releaseVisual = registerVisualOwner(
      () => {
        controller.releaseAll(rootRef.current)
        return Promise.resolve()
      },
      () => invalidate(),
    )

    // `after-capture` names no capture, so the ones in flight are counted: a release one of them
    // took lifts only when the last of them ends, whatever order they end in.
    let captures = 0
    const onBeforeCapture = (event?: { preserveLod?: boolean }) => {
      captures++
      // A routine look keeps the scene as drawn: the batches go on drawing through it.
      if (event?.preserveLod === true) return
      controller.captureActive = true
      controller.releaseAll(rootRef.current)
    }
    const onAfterCapture = () => {
      if (captures > 0) captures--
      if (captures > 0 || !controller.captureActive) return
      controller.captureActive = false
      invalidate()
    }
    emitter.on('thumbnail:before-capture', onBeforeCapture)
    emitter.on('thumbnail:after-capture', onAfterCapture)

    const unsubScene = useScene.subscribe(() => invalidate())
    const unsubViewer = useViewer.subscribe((state, prev) => {
      if (
        state.selection.selectedIds !== prev.selection.selectedIds ||
        state.previewSelectedIds !== prev.previewSelectedIds ||
        state.externalSelectedIds !== prev.externalSelectedIds ||
        state.pointedIds !== prev.pointedIds ||
        state.hoveredId !== prev.hoveredId ||
        state.isExporting !== prev.isExporting ||
        state.textures !== prev.textures ||
        state.geometryRevision !== prev.geometryRevision ||
        state.cameraMode !== prev.cameraMode
      ) {
        controller.syncExcluded(rootRef.current)
        invalidate()
      }
    })
    const unsubTransforms = useDrawnTransforms.subscribe(() => {
      controller.syncExcluded(rootRef.current)
      invalidate()
    })
    const unsubOverrides = useDrawnOverrides.subscribe(() => {
      controller.syncExcluded(rootRef.current)
      invalidate()
    })

    invalidate()

    return () => {
      releaseVisual()
      emitter.off('thumbnail:before-capture', onBeforeCapture)
      emitter.off('thumbnail:after-capture', onAfterCapture)
      unsubScene()
      unsubViewer()
      unsubTransforms()
      unsubOverrides()
      controller.dispose(root)
    }
  }, [invalidate])

  useFrame(({ camera, gl }) => {
    const root = rootRef.current
    const controller = controllerRef.current
    if (!root || !controller) return
    controller.update(root, camera, engine, invalidate, gl)
  }, 4.6)

  return <group name="rock-batch-root" ref={rootRef} userData={{ pascalExport: 'strip' }} />
}
