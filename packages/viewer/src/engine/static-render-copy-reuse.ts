import type { InstancedMesh, Mesh, Object3D } from 'three'
import { pageContents } from './compiler/page-contents'
import type { Claim, CrossStoreyMesh } from './static-render-cross-storey'
import type { MergeBucket, MergeSource } from './static-render-merge'
import { versionOf } from './static-render-types'

/** Copies are renewed while frames are drawn, and one frame builds at least a whole chunk. */
export const MAX_COPY_CHUNK_VERTS = 32768

/** Everything that decides what a bucket adds to a merged mesh. */
export type CopyIdentity = {
  /** The draw state it shares with the rest of its chunk. */
  group: string
  key: string
  /** At most, for the whole bucket. */
  bytes: number
}

/** What a chunk was built from. */
export type CopiedChunk = {
  group: string
  /** Every bucket with a part in the chunk, and those parts. */
  buckets: ReadonlySet<string>
  parts: ReadonlySet<string>
  verts: number
  bytes: number
}

/** Keys are long and most sources have one part, so that one is not hashed under another name. */
export const partKey = (copyKey: string, instance: number) =>
  instance === 0 ? copyKey : `${copyKey}#${instance}`

/** Changes with any buffer or matrix that a copy of `mesh` is written from. */
function contentOf(mesh: Mesh): string {
  const { geometry, matrixWorld } = mesh
  const { index, attributes } = geometry
  let content = `${mesh.id}|${geometry.id}|${index?.id}:${index?.version}`
  for (const name in attributes) {
    const attribute = attributes[name]!
    const buffer = 'data' in attribute ? `${attribute.data.uuid}+${attribute.offset}` : attribute.id
    content += `|${name}:${buffer}:${versionOf(attribute)}`
  }
  if ('isInstancedMesh' in mesh) {
    const { count, instanceMatrix } = mesh as InstancedMesh
    content += `|${count}:${instanceMatrix.id}:${instanceMatrix.version}`
  }
  const page = pageContents(mesh)
  if (page) content += `|page:${page.version}`
  return `${content}|${matrixWorld.elements}|`
}

const strideOf = ({ attrs }: MergeBucket) => attrs.reduce((sum, a) => sum + a.itemSize * 4, 0)

/** What `buildMergedChunk` writes at most. No chunk of copies is large enough for 32-bit indices. */
function copyBytes(bucket: MergeBucket): number {
  const stride = strideOf(bucket)
  return bucket.sources.reduce((sum, { geometry, fullGeometry, count }) => {
    const { count: verts } = geometry.attributes.position!
    return sum + (fullGeometry ? verts : Math.min(verts, count)) * stride + count * 2
  }, 0)
}

export function identifyCopies(
  mesh: Mesh,
  levelId: string,
  buckets: readonly MergeBucket[],
  groupOf: (bucket: MergeBucket) => string,
): CopyIdentity[] {
  const content = contentOf(mesh)
  return buckets.map((bucket) => {
    const group = groupOf(bucket)
    const { start, count } = bucket.sources[0]!
    const key = `${content}${levelId}|${group}|${start}:${count}`
    return { group, key, bytes: copyBytes(bucket) }
  })
}

type CopiedUnit = {
  source: Object3D | null
  mergeSource: MergeSource
  verts: number
  copyKey: string | null
  instance: number
}

/**
 * Describes a chunk that was just built, or returns null when it must not outlive its round: a
 * chunk reads its buffers some frames after the keys were taken, and a source rewritten in between
 * can return to the state of its key.
 */
export function describeCopy(
  template: MergeBucket,
  group: string,
  units: readonly CopiedUnit[],
): CopiedChunk | null {
  const buckets = new Set<string>()
  const parts = new Set<string>()
  let verts = 0
  let indices = 0
  for (const { source, mergeSource, verts: added, copyKey, instance } of units) {
    if (!source || copyKey === null) return null
    if (!buckets.has(copyKey) && !copyKey.startsWith(contentOf(source as Mesh))) return null
    buckets.add(copyKey)
    parts.add(partKey(copyKey, instance))
    verts += added
    indices += mergeSource.count
  }
  return { group, buckets, parts, verts, bytes: verts * strideOf(template) + indices * 2 }
}

/** The chunks a new build of `claims` would write again, byte for byte. */
function survivors(chunks: readonly CrossStoreyMesh[], claims: readonly Claim[]) {
  const wanted = new Set(claims.flatMap(({ entries }) => entries.map(({ copy }) => copy!.key)))
  return chunks.filter(({ copied }) => {
    if (!copied) return false
    for (const key of copied.buckets) if (!wanted.has(key)) return false
    return true
  })
}

export function partsOf(chunks: readonly CrossStoreyMesh[]): Set<string> {
  const parts = new Set<string>()
  for (const { copied } of chunks) for (const part of copied!.parts) parts.add(part)
  return parts
}

/** The bytes of `claims` that no chunk has yet, by the group they will be built in. */
function missingBytes(claims: readonly Claim[], built: ReadonlySet<string>): Map<string, number> {
  const missing = new Map<string, number>()
  for (const { bucket, copy } of claims.flatMap(({ entries }) => entries)) {
    const { group, key, bytes } = copy!
    const { length } = bucket.sources
    let absent = 0
    for (let i = 0; i < length; i++) if (!built.has(partKey(key, i))) absent++
    if (absent > 0) missing.set(group, (missing.get(group) ?? 0) + (bytes * absent) / length)
  }
  return missing
}

/**
 * Picks the `current` chunks that a new round can take over. Small ones are given up when what
 * their group builds anyway can absorb them, or every round would leave a chunk, and a draw,
 * behind. Each at most doubles what it joins, so few bytes are written twice.
 */
export function takeOver(
  current: readonly CrossStoreyMesh[],
  claims: readonly Claim[],
): CrossStoreyMesh[] {
  const chunks = survivors(current, claims)
  const pools = missingBytes(claims, partsOf(chunks))
  const absorbed = new Set<CrossStoreyMesh>()
  for (const chunk of [...chunks].sort((a, b) => a.copied!.bytes - b.copied!.bytes)) {
    const { group, verts, bytes } = chunk.copied!
    const pool = pools.get(group) ?? 0
    if (verts > MAX_COPY_CHUNK_VERTS / 2 || bytes > pool) continue
    absorbed.add(chunk)
    pools.set(group, pool + bytes)
  }
  return chunks.filter((chunk) => !absorbed.has(chunk))
}
