import {
  type BatchedMesh,
  Box3,
  type BufferGeometry,
  type InstancedMesh,
  type Material,
  type Mesh,
  type Object3D,
  Vector3,
} from 'three'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { hasWideUvSpan } from '../lib/materials/anti-tiling'
import { pageContents } from './compiler/page-contents'
import { affordClaims, groupClaims } from './static-render-copy-budget'
import {
  type CopiedChunk,
  type CopyIdentity,
  describeCopy,
  identifyCopies,
  MAX_COPY_CHUNK_VERTS,
  partKey,
  partsOf,
  takeOver,
} from './static-render-copy-reuse'
import { drawMatrices, lonelyTemplates } from './static-render-copy-sources'
import {
  buildMergedChunk,
  classifyMaterial,
  effectiveRange,
  getAttrSpecs,
  isDisplaced,
  MAX_CHUNK_VERTS,
  type MergeBucket,
  type MergeSource,
  measureSource,
  type VertexMap,
} from './static-render-merge'
import { nativeDrawCount } from './static-render-mesh-classify'
import { bucketOfPage, COMPILED_STOREY, type SeenPages } from './static-render-page-copies'
import type { FrameView } from './static-render-steady'
import {
  createDynamicSource,
  type DynamicSource,
  listTransversalMeshes,
  willBeIntact,
} from './static-render-transversal'
import {
  type BakedSlice,
  COLOR,
  COLOR_LAYERS,
  type CrossStoreyStats,
  createRangedMesh,
  dispatchObjectDispose,
  HIDDEN,
  isDynamicLevelChild,
  type LiveEntry,
  type MeshRange,
  publishRanges,
  type RangedMesh,
  SHADOW,
} from './static-render-types'

const SHADOW_ONLY_MASK = 1 << SHADOW_ONLY_LAYER
/** Interior reveals toggle single sources, so smaller meshes keep hidden vertices out of a draw. */
const MAX_INTERIOR_CHUNK_VERTS = 65536
/** Below this, one mesh per storey costs as few draws and keeps storey-exact culling. */
export const CROSS_STOREY_MIN_LEVELS = 3
/** A larger source fills a chunk with fewer than three storeys, so copying it saves nothing. */
const MAX_DYNAMIC_SOURCE_VERTS = Math.floor(MAX_CHUNK_VERTS / CROSS_STOREY_MIN_LEVELS)

export type CrossStoreySegment = MeshRange & {
  levelId: string
  gate: Object3D | null
  /** The mesh whose own state reveals this range. Null for ranges that follow their storey. */
  source: Object3D | null
}

export type CrossStoreyMesh = RangedMesh<CrossStoreySegment> & {
  clipped: boolean
  /** Copies sources their owner still rewrites: a range shows only while its source is intact. */
  dynamic: boolean
  /** What a copy was built from, while a later round may still take it over. */
  copied: CopiedChunk | null
  /** Every range follows its storey, so only another set of storeys can change what is drawn. */
  byStorey: boolean
  storeysShown: string | null
}

export type StoreyBucket = {
  slice: BakedSlice
  order: number
  bucket: MergeBucket
  /** Only for copies. */
  copy?: CopyIdentity
}

type Unit = {
  levelId: string
  gate: Object3D | null
  source: Object3D | null
  mergeSource: MergeSource
  verts: number
  map: VertexMap
  copyKey: string | null
  instance: number
}

function canCrossStoreys(bucket: MergeBucket): boolean {
  return (
    !bucket.transversalRoot &&
    !isDisplaced(bucket.material) &&
    classifyMaterial(bucket.material, true) === 'ok'
  )
}

/** Everything a draw or a per-object uniform can observe. Materials match by identity only. */
function bucketKey(bucket: MergeBucket): string {
  const attrs = bucket.attrs.map((a) => `${a.name}:${a.itemSize}`).join(',')
  return [
    bucket.material.id,
    Number(bucket.castShadow),
    Number(bucket.receiveShadow),
    bucket.layerMask,
    bucket.renderOrder,
    attrs,
    Number(bucket.clipped),
    Number(bucket.interiorHeld),
    Number(bucket.wideUv),
    Number(bucket.transversalRoot !== null),
  ].join('|')
}

/** `built` holds the parts of copies that another chunk already has. */
function unitsOf({ slice, bucket, copy }: StoreyBucket, built?: ReadonlySet<string>): Unit[] {
  const bySource = new Map<Object3D | null, Unit[]>()
  const { gate, interiorHeld, sources } = bucket
  const copyKey = copy?.key ?? null
  for (const [instance, mergeSource] of sources.entries()) {
    if (copyKey !== null && built?.has(partKey(copyKey, instance))) continue
    const source = interiorHeld || copy ? (mergeSource.sourceMesh ?? null) : null
    const measured = measureSource(mergeSource)
    const unit = { levelId: slice.key, gate, source, mergeSource, ...measured, copyKey, instance }
    const list = bySource.get(source)
    if (list) list.push(unit)
    else bySource.set(source, [unit])
  }
  return [...bySource.values()].flat()
}

function growBounds(bounds: Box3, { mergeSource: { geometry, matrix } }: Unit): void {
  if (!geometry.boundingBox) geometry.computeBoundingBox()
  bounds.union(new Box3().copy(geometry.boundingBox!).applyMatrix4(matrix))
}

const _point = new Vector3()

function boundsOfRange({ index, attributes }: BufferGeometry, start: number, count: number): Box3 {
  const bounds = new Box3()
  for (let i = start; i < start + count; i++) {
    bounds.expandByPoint(_point.fromBufferAttribute(attributes.position!, index!.getX(i)))
  }
  return bounds
}

/** What one merged mesh will hold. */
type Chunk = { template: MergeBucket; units: Unit[] }

function buildMesh({ template, units }: Chunk, dynamic: boolean): CrossStoreyMesh {
  const segments: CrossStoreySegment[] = []
  let verts = 0
  let indices = 0
  for (const unit of units) {
    let segment = segments[segments.length - 1]
    if (
      !segment ||
      segment.levelId !== unit.levelId ||
      segment.gate !== unit.gate ||
      segment.source !== unit.source
    ) {
      const { levelId, gate, source } = unit
      segment = { levelId, gate, source, start: indices, count: 0, bounds: new Box3() }
      segments.push(segment)
    }
    segment.count += unit.mergeSource.count
    if (!dynamic) growBounds(segment.bounds, unit)
    verts += unit.verts
    indices += unit.mergeSource.count
  }
  const mesh = buildMergedChunk(
    { ...template, gate: null },
    units.map((unit) => unit.mergeSource),
    verts,
    indices,
    units.map((unit) => unit.map),
  )
  mesh.userData.crossStorey = true
  mesh.userData.staticBakedMesh = true
  if (dynamic) {
    // The source box also covers vertices its owner keeps in reserve, and reading it would cache it.
    for (const segment of segments) {
      segment.bounds = boundsOfRange(mesh.geometry, segment.start, segment.count)
    }
  }
  const byStorey = !dynamic && segments.every(({ gate, source }) => !gate && !source)
  const { clipped } = template
  const copied = dynamic ? describeCopy(template, bucketKey(template), units) : null
  const ranged = createRangedMesh(mesh, segments)
  return { ...ranged, clipped, dynamic, copied, byStorey, storeysShown: null }
}

function planGroup(entries: StoreyBucket[], built?: ReadonlySet<string>): Chunk[] {
  const chunks: Chunk[] = []
  entries.sort((a, b) => a.slice.bakedY - b.slice.bakedY || a.order - b.order)
  const template = entries[0]!.bucket
  const held = template.interiorHeld ? MAX_INTERIOR_CHUNK_VERTS : MAX_CHUNK_VERTS
  const cap = built ? MAX_COPY_CHUNK_VERTS : held
  let units: Unit[] = []
  let verts = 0
  const emit = () => {
    if (units.length) chunks.push({ template, units })
    units = []
    verts = 0
  }
  for (let i = 0; i < entries.length; ) {
    const slice = entries[i]!.slice
    const storey: Unit[] = []
    for (; i < entries.length && entries[i]!.slice === slice; i++) {
      storey.push(...unitsOf(entries[i]!, built))
    }
    const storeyVerts = storey.reduce((sum, unit) => sum + unit.verts, 0)
    if (verts > 0 && verts + storeyVerts > cap) emit()
    for (const unit of storey) {
      if (verts > 0 && verts + unit.verts > cap) emit()
      units.push(unit)
      verts += unit.verts
    }
  }
  emit()
  return chunks
}

const storeyCount = (entries: readonly StoreyBucket[]) =>
  new Set(entries.map((entry) => entry.slice)).size

/**
 * Claims every per-level bucket that repeats on enough storeys and builds one mesh per vertex
 * cap instead of one per storey. Unclaimed buckets stay in place for the per-level flush.
 */
export function claimCrossStoreyBuckets(
  bucketsBySlice: ReadonlyMap<string, Map<string, MergeBucket>>,
  sliceByKey: ReadonlyMap<string, BakedSlice>,
  out: CrossStoreyMesh[],
): void {
  const groups = new Map<string, (StoreyBucket & { release: () => void })[]>()
  let order = 0
  for (const [sliceKey, buckets] of bucketsBySlice) {
    const slice = sliceByKey.get(sliceKey)
    if (!slice?.levelObj) continue
    order++
    for (const [key, bucket] of buckets) {
      if (!canCrossStoreys(bucket)) continue
      const groupKey = bucketKey(bucket)
      const entry = { slice, order, bucket, release: () => buckets.delete(key) }
      const group = groups.get(groupKey)
      if (group) group.push(entry)
      else groups.set(groupKey, [entry])
    }
  }
  for (const entries of groups.values()) {
    if (storeyCount(entries) < CROSS_STOREY_MIN_LEVELS) continue
    for (const { release } of entries) release()
    for (const chunk of planGroup(entries)) out.push(buildMesh(chunk, false))
  }
}

type DynamicCandidate = {
  mesh: Mesh
  slice: BakedSlice
  clipped: boolean
  compiled: boolean
  /** The live transversal root `mesh` sits under, if any. */
  transversal?: LiveEntry
}

/** Lists one storey at a time, so a planner that stops between two walks the rest later. */
function* listDynamicMeshes(
  sliceByKey: ReadonlyMap<string, BakedSlice>,
  candidates: WeakSet<Object3D>,
): Generator<DynamicCandidate, void> {
  let found: DynamicCandidate[] = []
  const visitCompiled = (node: Object3D, owner: BakedSlice | undefined) => {
    if (!node.visible) return
    const slice = node.name.startsWith(COMPILED_STOREY)
      ? (owner ?? sliceByKey.get(node.name.slice(COMPILED_STOREY.length)))
      : owner
    if ('isMesh' in node) {
      candidates.add(node)
      if (slice) found.push({ mesh: node as Mesh, slice, clipped: false, compiled: true })
    } else if (node.renderOrder === 0) {
      for (const child of node.children) visitCompiled(child, slice)
    }
  }
  for (const slice of sliceByKey.values()) {
    const { levelObj, clipped } = slice
    for (const { mesh, entry } of listTransversalMeshes(slice)) {
      const { clipped } = entry
      found.push({ mesh, slice, clipped, compiled: false, transversal: entry })
    }
    for (const root of slice.compilerRoots) visitCompiled(root, levelObj ? slice : undefined)
    for (const { container, clipped } of slice.linkedTemplateContainers) {
      for (const child of container.children) candidates.add(child)
      for (const mesh of lonelyTemplates(container)) {
        found.push({ mesh, slice, clipped, compiled: false })
      }
    }
    for (const child of levelObj?.children ?? []) {
      if (!child.visible || !('isMesh' in child) || child.userData.linkedTemplate) continue
      if (isDynamicLevelChild(child)) {
        found.push({ mesh: child as Mesh, slice, clipped, compiled: false })
      }
    }
    for (const { mesh } of found) candidates.add(mesh)
    yield* found
    found = []
  }
}

/** One bucket per drawn group, or null when any part of `mesh` must keep its native draw. */
function splitSource({ mesh, clipped, transversal }: DynamicCandidate): MergeBucket[] | null {
  const { geometry, material } = mesh
  if ((mesh.layers.mask & COLOR_LAYERS) === 0 || mesh.children.length > 0) return null
  const page = pageContents(mesh)
  if (page) {
    const bucket = bucketOfPage(mesh as Mesh as BatchedMesh, page, clipped)
    return bucket && [bucket]
  }
  if ('isBatchedMesh' in mesh || nativeDrawCount(mesh)) return null
  const attrs = getAttrSpecs(geometry)
  const matrices = attrs && drawMatrices(mesh)
  if (!attrs || !matrices?.length) return null
  const groups = Array.isArray(material) ? geometry.groups : [{ start: 0, count: Infinity }]
  // Three turns the faces of a whole mesh, whatever the matrices of its instances are.
  const detNegative = mesh.matrixWorld.determinant() < 0
  const buckets: MergeBucket[] = []
  for (const group of groups) {
    if (group.count === 0) continue
    const index = 'materialIndex' in group ? (group.materialIndex ?? 0) : 0
    const drawn: Material | undefined = Array.isArray(material) ? material[index] : material
    const range = effectiveRange(geometry, group.start, group.count)
    if (!drawn || !range || classifyMaterial(drawn, false) !== 'ok') return null
    const [start, count, fullGeometry] = range
    buckets.push({
      material: drawn,
      castShadow: mesh.castShadow,
      receiveShadow: mesh.receiveShadow,
      layerMask: mesh.layers.mask,
      renderOrder: mesh.renderOrder,
      attrs,
      gate: null,
      transversalRoot: transversal?.object ?? null,
      clipped,
      interiorHeld: false,
      wideUv: hasWideUvSpan(geometry, drawn),
      sources: matrices.map((matrix) => {
        return { geometry, start, count, fullGeometry, matrix, detNegative, sourceMesh: mesh }
      }),
    })
  }
  return buckets.length ? buckets : null
}

export type CopyPlan = {
  /** What is left to build, next to the chunks of the last round that still hold their part. */
  chunks: Chunk[]
  kept: CrossStoreyMesh[]
  /** Sources of the storeys, and of each transversal, as they were when the plan was made. */
  sources: DynamicSource[]
  merged: Map<LiveEntry, Map<Object3D, DynamicSource>>
  /** Everything there was to choose from. */
  candidates: WeakSet<Object3D>
  /** Of those, the batched pages of the compiler as they were. */
  seenPages: SeenPages
  claims: Claim[]
}

export type CopyPlanning = Generator<void, CopyPlan>

export type Claim = {
  candidate: DynamicCandidate
  source: DynamicSource
  entries: StoreyBucket[]
  bytes: number
  /** A batched page of the compiler. Even alone it costs a draw for each part, and its copy one. */
  batched: boolean
}

/**
 * Chooses which compiled pages, item batches, linked templates and opaque parts of
 * transversals to copy, among those that share a material. A run of ranges never costs more draws
 * than the originals it stands for, so two of them already pay. A source is taken whole or not at
 * all, so its native draw can be skipped without losing a group. Claims in `earlier` whose source
 * is only hidden stay, or looking at one part of the scene would cost the copies of the others.
 * With the `current` copies, only what they lack is built. What is not `still` waits for a later
 * round. Yields where the work can be interrupted: what changes meanwhile fails `isIntact` once the
 * plan is used, and draws natively.
 */
export function* planCopies(
  sliceByKey: ReadonlyMap<string, BakedSlice>,
  earlier: readonly Claim[] = [],
  current: readonly CrossStoreyMesh[] = [],
  still: (mesh: Object3D) => boolean = () => true,
): CopyPlanning {
  const candidates = new WeakSet<Object3D>()
  const seenPages: SeenPages = new WeakMap()
  const order = new Map([...sliceByKey.values()].map((slice, i) => [slice, i]))
  const claims: Claim[] = []
  for (const candidate of listDynamicMeshes(sliceByKey, candidates)) {
    yield
    const { mesh, slice } = candidate
    if (!still(mesh)) continue
    const batched = pageContents(mesh) !== undefined
    const count = 'isInstancedMesh' in mesh ? (mesh as InstancedMesh).count : 1
    const verts = count * (mesh.geometry.attributes.position?.count ?? 0)
    if (!batched && verts > MAX_DYNAMIC_SOURCE_VERTS) continue
    mesh.updateWorldMatrix(true, false)
    const source = createDynamicSource(mesh, slice.key, candidate.compiled)
    if (batched) seenPages.set(mesh, source)
    const buckets = splitSource(candidate)
    if (!buckets) continue
    const copies = identifyCopies(mesh, slice.key, buckets, bucketKey)
    const at = { slice, order: order.get(slice)! }
    const entries = buckets.map((bucket, i) => ({ ...at, bucket, copy: copies[i]! }))
    const bytes = copies.reduce((sum, copy) => sum + copy.bytes, 0)
    claims.push({ candidate, source, entries, bytes, batched })
  }
  const listed = new Set(claims.map(({ candidate }) => candidate.mesh))
  for (const claim of earlier) {
    yield
    const { mesh, transversal, slice: then } = claim.candidate
    const slice = sliceByKey.get(then.key)
    if (!slice || listed.has(mesh) || !willBeIntact(claim.source)) continue
    if (transversal && !slice.liveObjects.includes(transversal)) continue
    const entries = claim.entries.map((entry) => ({ ...entry, slice, order: order.get(slice)! }))
    claims.push({ ...claim, candidate: { ...claim.candidate, slice }, entries })
    candidates.add(mesh)
  }

  yield
  const claimed = affordClaims(claims)
  const kept = takeOver(current, claimed)
  const built = partsOf(kept)
  const chunks: Chunk[] = []
  for (const group of groupClaims(claimed).values()) {
    yield
    chunks.push(...planGroup(group, built))
  }

  const sources: DynamicSource[] = []
  const merged = new Map<LiveEntry, Map<Object3D, DynamicSource>>()
  for (const { candidate, source } of claimed) {
    const { mesh, transversal } = candidate
    if (!transversal) {
      sources.push(source)
      continue
    }
    const siblings = merged.get(transversal)
    if (siblings) siblings.set(mesh, source)
    else merged.set(transversal, new Map([[mesh, source]]))
  }
  return { chunks, kept, sources, merged, candidates, seenPages, claims: claimed }
}

/** Builds the planned chunks `out` lacks, for about `budgetMs`. Returns whether it has them all. */
export function buildCopies(
  { chunks }: CopyPlan,
  out: CrossStoreyMesh[],
  budgetMs = Infinity,
): boolean {
  const start = performance.now()
  while (out.length < chunks.length) {
    out.push(buildMesh(chunks[out.length]!, true))
    if (performance.now() - start >= budgetMs) break
  }
  return out.length === chunks.length
}

function segmentState(
  segment: CrossStoreySegment,
  level: number,
  view: FrameView,
  shadowsRendering: boolean,
  intact: ReadonlySet<Object3D> | null,
): number {
  if (intact) return intact.has(segment.source!) ? COLOR : HIDDEN
  if (level === HIDDEN) return HIDDEN
  if (segment.gate && !view.shows(segment.gate)) return HIDDEN
  const { source } = segment
  if (!source) return level
  if (!view.shows(source)) return HIDDEN
  if (level === SHADOW) return SHADOW
  if ((source.layers.mask & COLOR_LAYERS) !== 0) return COLOR
  return shadowsRendering && (source.layers.mask & SHADOW_ONLY_MASK) !== 0 ? SHADOW : HIDDEN
}

/**
 * Publishes the visible index ranges for this frame and submits every mesh with something to
 * draw. Only group objects change: no vertex, index or instance buffer is written.
 */
export function syncAndCollectCrossStorey(
  meshes: readonly CrossStoreyMesh[],
  view: FrameView,
  visibleLevels: ReadonlySet<string>,
  shadowOnlyLevels: ReadonlySet<string>,
  shadowsRendering: boolean,
  sectionClipActive: boolean,
  active: Object3D[],
  clippedActive: Object3D[],
  stats: CrossStoreyStats,
  intact: ReadonlySet<Object3D>,
): void {
  stats.crossStoreyMeshes = meshes.length
  stats.crossStoreySegments = 0
  stats.crossStoreyColorRuns = 0
  stats.crossStoreyShadowRuns = 0
  const storeysShown = `${[...visibleLevels]}|${[...shadowOnlyLevels]}`
  for (const entry of meshes) {
    const { mesh, segments } = entry
    let levelId: string | null = null
    let level = HIDDEN
    const unchanged = entry.byStorey && entry.storeysShown === storeysShown
    entry.storeysShown = storeysShown
    const publish = (i: number) => {
      const segment = segments[i]!
      if (segment.levelId !== levelId) {
        levelId = segment.levelId
        level = visibleLevels.has(levelId) ? COLOR : shadowOnlyLevels.has(levelId) ? SHADOW : HIDDEN
      }
      const copied = entry.dynamic ? intact : null
      return segmentState(segment, level, view, shadowsRendering, copied)
    }
    if (unchanged) mesh.geometry.groups = entry.colorGroups
    else publishRanges(entry, publish)
    stats.crossStoreySegments += segments.length
    stats.crossStoreyColorRuns += entry.colorRuns.length
    stats.crossStoreyShadowRuns += entry.shadowRuns.length
    if (entry.shadowRuns.length === 0) continue
    mesh.visible = true
    if (sectionClipActive && entry.clipped) clippedActive.push(mesh)
    else active.push(mesh)
  }
}

export function disposeCrossStoreyMeshes(meshes: readonly CrossStoreyMesh[]): void {
  for (const { mesh } of meshes) {
    dispatchObjectDispose(mesh)
    mesh.geometry.dispose()
  }
}
