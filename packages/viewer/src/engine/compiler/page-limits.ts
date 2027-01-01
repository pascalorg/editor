import { Box3, DoubleSide, type Material, Vector3 } from 'three'
import type { CompilerPrimitive } from './types'

export type PageLimits = Readonly<{ slots: number; vertices: number }>
const PAGE_LIMITS: PageLimits = { slots: 4096, vertices: 262144 }
/** A page is uploaded whole, so what publishes often opens a new one before it outgrows a frame. */
const SMALL_PAGE: PageLimits = { slots: 512, vertices: 32768 }
const TIER_PAGE_VERTICES = SMALL_PAGE.vertices
/** Small enough that a frame still has most of its share for the details that replace it. */
const LEFT_PAGE_VERTICES = TIER_PAGE_VERTICES / 2

export function samplesBackdrop(material: Material): boolean {
  const m = material as Material & {
    transmission?: number
    transmissionNode?: { isNode?: boolean }
    backdropNode?: { isNode?: boolean }
  }
  return (
    (m.transmission ?? 0) > 0 ||
    m.transmissionNode?.isNode === true ||
    m.backdropNode?.isNode === true
  )
}

const WALLS_AND_OPENINGS = new Set(['wall', 'door', 'window'])
const RESHAPED = new Set([...WALLS_AND_OPENINGS, 'slab', 'ceiling', 'column'])

/** Whether a part follows a hand: a drag publishes its page again at every step. */
export function reshaped(entry: CompilerPrimitive): boolean {
  return RESHAPED.has(entry.nodeType ?? '')
}

/**
 * Whether a part belongs to a wall, a door or a window. These change their draw in place: a wall
 * is cut away, a leaf swings and its panes sort with those around it. Their pages keep one slot
 * per part in a sorted batch, where the pages of everything else are packed to need few draws.
 */
export function wallOrOpening(entry: CompilerPrimitive): boolean {
  return WALLS_AND_OPENINGS.has(entry.nodeType ?? '')
}

/** What a page may hold. Pages never mix kinds of different limits: see `pageKind`. */
export function pageLimits(entry: CompilerPrimitive, tierOnly = false): PageLimits {
  if (reshaped(entry)) return SMALL_PAGE
  return tierOnly ? { ...PAGE_LIMITS, vertices: TIER_PAGE_VERTICES } : PAGE_LIMITS
}

function pageKind(entry: CompilerPrimitive): string {
  if (wallOrOpening(entry)) return 'opening'
  return reshaped(entry) ? 'reshaped' : ''
}

/** Whether a part draws alone, in a page of its own. */
export function separate(entry: CompilerPrimitive): boolean {
  if (entry.animated) return true
  if (wallOrOpening(entry)) return false
  return !!(
    entry.part.mutable ||
    samplesBackdrop(entry.material) ||
    (entry.material.transparent && entry.material.side === DoubleSide)
  )
}

/** Panes of walls and openings share a batch, which sorts them by depth for each camera. */
export function sortedBatch(entry: CompilerPrimitive): boolean {
  return (
    wallOrOpening(entry) &&
    (entry.material.transparent || !!(entry.material as { transmission?: number }).transmission)
  )
}

/** Any other glass keeps the depth Three would sort each slot by. */
export function sortedAlone(entry: CompilerPrimitive): boolean {
  return entry.material.transparent && !wallOrOpening(entry)
}

// Three sorts transparent drawables by their geometry sphere center. Only adjacent,
// single-sided slots of the same node with the same world sort point may share a draw.
const sortCenters = new WeakMap<Float32Array, Vector3>()
export function glassSortPoint(entry: CompilerPrimitive, target: Vector3): Vector3 {
  const positions = entry.part.positions
  let center = sortCenters.get(positions)
  if (!center) {
    // Match BufferGeometry.computeBoundingSphere even if the authored bounds include padding.
    center = new Box3().setFromArray(positions).getCenter(new Vector3())
    sortCenters.set(positions, center)
  }
  return target.copy(center).applyMatrix4(entry.matrix)
}

/** Whether a page draws one merged geometry, against one slot per part or the part itself. */
export function mergesPage(entries: ReadonlyMap<string, CompilerPrimitive>): boolean {
  const first: CompilerPrimitive = entries.values().next().value!
  if (separate(first) || sortedBatch(first)) return false
  if (wallOrOpening(first)) return !first.repeated
  if (sortedAlone(first)) return entries.size > 1
  return !first.repeated || mergeRepeatedPage(entries)
}

const scratch = new Vector3()

/**
 * Repeated shapes of one material share pages (each holds one or more geometries, within
 * the instance and vertex bounds). The renderer builds a pipeline per BatchedMesh and pass, so a
 * page per shape hash made thousands of builds for an element scene.
 */
export function bucketKey(entry: CompilerPrimitive, cell: string): string {
  const p = entry.part
  let layout = entry.repeated ? 'repeated' : 'unique'
  if (separate(entry)) layout = entry.key
  else if (sortedBatch(entry)) layout = 'glass'
  else if (sortedAlone(entry))
    layout = `glass:${entry.nodeId}:${glassSortPoint(entry, scratch).toArray().join(',')}`
  // mergePage synthesizes indices for non-indexed sources. Only native batches
  // require their input geometries to agree on the presence of an index.
  const indexed = (entry.repeated || sortedBatch(entry)) && !!p.indices
  return `${cell}:${pageKind(entry)}:${entry.visualLevel ?? 0}:${entry.material.uuid}:${entry.alternateMaterial?.uuid ?? ''}:${!!p.metadata?.shadowOnly}:${!!p.uvs}:${!!p.uvs2}:${!!p.colors}:${indexed}:${!!p.castShadow}:${!!p.receiveShadow}:${p.renderOrder ?? 0}:${layout}`
}

// A repeated page is usually cheaper instanced. When many different small
// shapes share a cell, WebGPU still encodes one draw per shape. Cap the
// *expanded* payload so dense GLTF repeats keep their single vertex allocation.
function mergeRepeatedPage(entries: ReadonlyMap<string, CompilerPrimitive>): boolean {
  if (entries.size < 3) return false
  let vertices = 0
  const hashes = new Set<string>()
  for (const entry of entries.values()) {
    vertices += entry.part.positions.length / 3
    if (vertices > 16384) return false
    hashes.add(entry.geometryHash)
  }
  return hashes.size >= 3 && hashes.size * 4 >= entries.size
}

/**
 * Splits the page that tier swaps leave, once and as it is uploaded again anyway. The swaps that
 * follow then upload only the small page they leave. Copies of one shape stay together.
 */
export function splitLeftPage(
  entries: Map<string, CompilerPrimitive>,
): Map<string, CompilerPrimitive>[] {
  const shapes = new Map<string, [string, CompilerPrimitive][]>()
  for (const pair of entries) {
    const [key, entry] = pair
    if (entry.material.transparent) return [entries]
    const shape = entry.repeated ? entry.geometryHash : key
    const copies = shapes.get(shape)
    if (copies) copies.push(pair)
    else shapes.set(shape, [pair])
  }
  const pages: Map<string, CompilerPrimitive>[] = []
  let space = 0
  for (const copies of shapes.values()) {
    const vertices = copies[0]![1].part.positions.length / 3
    if (!pages.length || vertices > space) {
      pages.push(new Map())
      space = LEFT_PAGE_VERTICES
    }
    space -= vertices
    for (const [key, entry] of copies) pages.at(-1)!.set(key, entry)
  }
  return pages
}
